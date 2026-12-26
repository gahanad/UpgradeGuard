import {
  CONFIDENCE,
  SEVERITY,
  STATUS,
  createFinding,
} from '../../core/finding.js';
import { traverseAst } from '../../scanner/traverseAst.js';

const FS_MODULE_SPECIFIERS = new Set(['fs', 'node:fs']);
const FS_PROMISES_MODULE_SPECIFIERS = new Set(['fs/promises', 'node:fs/promises']);
const HTTP2_MODULE_SPECIFIERS = new Set(['http2', 'node:http2']);
const PROCESS_MODULE_SPECIFIERS = new Set(['process', 'node:process']);
const FS_ACCESS_CONSTANTS = new Set(['F_OK', 'R_OK', 'W_OK', 'X_OK']);
const STREAM_NAME_PATTERN = /^(h2|http2|client|server|req)?stream$/i;
const ARRAY_ELEMENT_METHODS = new Set([
  'forEach',
  'map',
  'filter',
  'find',
  'some',
  'every',
]);

const bindingsCache = new WeakMap();

/**
 * Resolve a static property name from a MemberExpression or ObjectPattern Property.
 * Returns null for dynamic/computed non-literal keys.
 */
function getPropertyName(propertyNode, computed) {
  if (!propertyNode) {
    return null;
  }
  if (!computed && propertyNode.type === 'Identifier') {
    return propertyNode.name;
  }
  if (
    computed &&
    propertyNode.type === 'Literal' &&
    typeof propertyNode.value === 'string'
  ) {
    return propertyNode.value;
  }
  return null;
}

function unwrapChain(node) {
  return node && node.type === 'ChainExpression' ? node.expression : node;
}

function unwrapAwait(node) {
  let current = node;
  while (current && current.type === 'AwaitExpression') {
    current = current.argument;
  }
  return unwrapChain(current);
}

function hasWithFileTypesTrue(optionsNode) {
  if (!optionsNode || optionsNode.type !== 'ObjectExpression') {
    return false;
  }
  for (const prop of optionsNode.properties) {
    if (prop.type !== 'Property') {
      continue;
    }
    const keyName = getPropertyName(prop.key, prop.computed);
    if (
      keyName === 'withFileTypes' &&
      prop.value?.type === 'Literal' &&
      prop.value.value === true
    ) {
      return true;
    }
  }
  return false;
}

function isFsPromisesObject(node, bindings) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (
    target.type === 'Identifier' &&
    bindings.fsPromisesNamespaces.has(target.name)
  ) {
    return true;
  }
  if (
    target.type === 'MemberExpression' &&
    getPropertyName(target.property, target.computed) === 'promises' &&
    isFsObject(target.object, bindings)
  ) {
    return true;
  }
  return false;
}

function isDirentReaddirCall(node, bindings) {
  const target = unwrapAwait(node);
  if (!target || target.type !== 'CallExpression') {
    return false;
  }
  if (!hasWithFileTypesTrue(target.arguments[1])) {
    return false;
  }

  const callee = unwrapChain(target.callee);
  if (callee.type === 'Identifier') {
    return bindings.readdirAliases.has(callee.name);
  }

  if (callee.type === 'MemberExpression') {
    const methodName = getPropertyName(callee.property, callee.computed);
    if (methodName === 'readdirSync' || methodName === 'readdir') {
      if (isFsObject(callee.object, bindings)) {
        return true;
      }
      if (methodName === 'readdir' && isFsPromisesObject(callee.object, bindings)) {
        return true;
      }
    }
  }

  return false;
}

function isDirentReceiver(node, bindings) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier' && bindings.direntVars.has(target.name)) {
    return true;
  }
  if (
    target.type === 'MemberExpression' &&
    target.computed &&
    target.object.type === 'Identifier' &&
    bindings.direntArrayVars.has(target.object.name)
  ) {
    return true;
  }
  return false;
}

function getRequireSpecifier(initNode) {
  if (
    initNode &&
    initNode.type === 'CallExpression' &&
    initNode.callee.type === 'Identifier' &&
    initNode.callee.name === 'require' &&
    initNode.arguments.length >= 1 &&
    initNode.arguments[0].type === 'Literal' &&
    typeof initNode.arguments[0].value === 'string'
  ) {
    return initNode.arguments[0].value;
  }
  return null;
}

function isObjectOptionWithPriority(argNode) {
  if (!argNode || argNode.type !== 'ObjectExpression') {
    return null;
  }
  for (const prop of argNode.properties) {
    if (prop.type !== 'Property') {
      continue;
    }
    const keyName = getPropertyName(prop.key, prop.computed);
    if (keyName === 'priority') {
      return prop;
    }
  }
  return null;
}

function isHttp2NamespaceOrCall(node, bindings, methodName) {
  if (!node) {
    return false;
  }
  const target = unwrapChain(node);
  if (target.type === 'Identifier') {
    const imported = bindings.http2NamedImports.get(target.name);
    return imported === methodName;
  }
  if (target.type === 'MemberExpression') {
    const propName = getPropertyName(target.property, target.computed);
    if (propName !== methodName) {
      return false;
    }
    return isHttp2Object(target.object, bindings);
  }
  return false;
}

function isHttp2Object(node, bindings) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  if (bindings.http2Namespaces.has(node.name)) {
    return true;
  }
  return node.name === 'http2' && !bindings.shadowedHttp2.has('http2');
}

function isFsObject(node, bindings) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  if (bindings.fsNamespaces.has(node.name)) {
    return true;
  }
  return node.name === 'fs' && !bindings.shadowedFs.has('fs');
}

function isProcessObject(node, bindings) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  if (bindings.processNamespaces.has(node.name)) {
    return true;
  }
  return node.name === 'process' && !bindings.shadowedProcess.has('process');
}

function isHttp2SessionExpr(node, bindings) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier' && bindings.http2Sessions.has(target.name)) {
    return true;
  }
  if (
    target.type === 'CallExpression' &&
    isHttp2NamespaceOrCall(target.callee, bindings, 'connect')
  ) {
    return true;
  }
  return false;
}

function isHttp2ServerExpr(node, bindings) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier' && bindings.http2Servers.has(target.name)) {
    return true;
  }
  if (
    target.type === 'CallExpression' &&
    (isHttp2NamespaceOrCall(target.callee, bindings, 'createServer') ||
      isHttp2NamespaceOrCall(target.callee, bindings, 'createSecureServer'))
  ) {
    return true;
  }
  return false;
}

function isHttp2StreamExpr(node, bindings) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier' && bindings.http2Streams.has(target.name)) {
    return true;
  }
  if (
    target.type === 'CallExpression' &&
    target.callee.type === 'MemberExpression' &&
    getPropertyName(target.callee.property, target.callee.computed) === 'request' &&
    isHttp2SessionExpr(target.callee.object, bindings)
  ) {
    return true;
  }
  return false;
}

/**
 * Perform a lightweight, file-local static binding and provenance pass
 * so Node.js rules can resolve common aliases (`import`, `require`) and
 * obvious HTTP/2 session/server/stream variables without executing code.
 */
function analyzeNodeBindings(ast) {
  const cached = bindingsCache.get(ast);
  if (cached) {
    return cached;
  }

  const bindings = {
    hasHttp2Import: false,
    fsNamespaces: new Set(),
    fsPromisesNamespaces: new Set(),
    readdirAliases: new Set(),
    direntArrayVars: new Set(),
    direntVars: new Set(),
    fsNamedAccessConstNodes: new WeakSet(),
    http2Namespaces: new Set(),
    http2NamedImports: new Map(),
    processNamespaces: new Set(),
    processAssertAliases: new Set(),
    shadowedFs: new Set(),
    shadowedHttp2: new Set(),
    shadowedProcess: new Set(),
    http2Sessions: new Set(),
    http2Servers: new Set(),
    http2Streams: new Set(),
  };

  function recordModuleBinding(source, idNode) {
    if (FS_PROMISES_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        bindings.fsPromisesNamespaces.add(idNode.name);
        if (idNode.name === 'fs') bindings.shadowedFs.add('fs');
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') {
            continue;
          }
          const keyName = getPropertyName(prop.key, prop.computed);
          if (
            keyName === 'readdir' &&
            prop.value &&
            prop.value.type === 'Identifier'
          ) {
            bindings.readdirAliases.add(prop.value.name);
          }
        }
      }
      return;
    }

    if (FS_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        bindings.fsNamespaces.add(idNode.name);
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') {
            continue;
          }
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName && FS_ACCESS_CONSTANTS.has(keyName)) {
            bindings.fsNamedAccessConstNodes.add(prop);
          }
          if (
            (keyName === 'readdir' || keyName === 'readdirSync') &&
            prop.value &&
            prop.value.type === 'Identifier'
          ) {
            bindings.readdirAliases.add(prop.value.name);
          }
        }
      }
      return;
    }

    if (HTTP2_MODULE_SPECIFIERS.has(source)) {
      bindings.hasHttp2Import = true;
      if (idNode.type === 'Identifier') {
        bindings.http2Namespaces.add(idNode.name);
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') {
            continue;
          }
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName && prop.value && prop.value.type === 'Identifier') {
            bindings.http2NamedImports.set(prop.value.name, keyName);
          }
        }
      }
      return;
    }

    if (PROCESS_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        bindings.processNamespaces.add(idNode.name);
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') {
            continue;
          }
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName === 'assert' && prop.value && prop.value.type === 'Identifier') {
            bindings.processAssertAliases.add(prop.value.name);
          }
        }
      }
      return;
    }

    // Track shadowed global/module names (e.g. `import fs from 'node:fs/promises'`)
    if (idNode.type === 'Identifier') {
      if (idNode.name === 'fs') bindings.shadowedFs.add('fs');
      if (idNode.name === 'http2') bindings.shadowedHttp2.add('http2');
      if (idNode.name === 'process') bindings.shadowedProcess.add('process');
    }
  }

  // Pass 1: Module imports and CommonJS require bindings.
  traverseAst(ast, {
    ImportDeclaration(node) {
      const source = node.source?.value;
      if (typeof source !== 'string') {
        return;
      }

      if (HTTP2_MODULE_SPECIFIERS.has(source)) {
        bindings.hasHttp2Import = true;
      }

      for (const spec of node.specifiers) {
        const localName = spec.local?.name;
        if (!localName) {
          continue;
        }

        if (FS_PROMISES_MODULE_SPECIFIERS.has(source)) {
          if (
            spec.type === 'ImportDefaultSpecifier' ||
            spec.type === 'ImportNamespaceSpecifier'
          ) {
            bindings.fsPromisesNamespaces.add(localName);
            if (localName === 'fs') bindings.shadowedFs.add('fs');
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value);
            if (importedName === 'readdir') {
              bindings.readdirAliases.add(localName);
            }
          }
        } else if (FS_MODULE_SPECIFIERS.has(source)) {
          if (
            spec.type === 'ImportDefaultSpecifier' ||
            spec.type === 'ImportNamespaceSpecifier'
          ) {
            bindings.fsNamespaces.add(localName);
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value);
            if (FS_ACCESS_CONSTANTS.has(importedName)) {
              bindings.fsNamedAccessConstNodes.add(spec);
            }
            if (importedName === 'readdir' || importedName === 'readdirSync') {
              bindings.readdirAliases.add(localName);
            }
          }
        } else if (HTTP2_MODULE_SPECIFIERS.has(source)) {
          if (
            spec.type === 'ImportDefaultSpecifier' ||
            spec.type === 'ImportNamespaceSpecifier'
          ) {
            bindings.http2Namespaces.add(localName);
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value);
            bindings.http2NamedImports.set(localName, importedName);
          }
        } else if (PROCESS_MODULE_SPECIFIERS.has(source)) {
          if (
            spec.type === 'ImportDefaultSpecifier' ||
            spec.type === 'ImportNamespaceSpecifier'
          ) {
            bindings.processNamespaces.add(localName);
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : String(spec.imported.value);
            if (importedName === 'assert') {
              bindings.processAssertAliases.add(localName);
            }
          }
        } else {
          if (localName === 'fs') bindings.shadowedFs.add('fs');
          if (localName === 'http2') bindings.shadowedHttp2.add('http2');
          if (localName === 'process') bindings.shadowedProcess.add('process');
        }
      }
    },

    VariableDeclarator(node) {
      const source = getRequireSpecifier(node.init);
      if (source) {
        recordModuleBinding(source, node.id);
      }
    },
  });

  // Pass 2: Simple HTTP/2 provenance and fs.readdir({ withFileTypes: true }) Dirent heuristic.
  traverseAst(ast, {
    VariableDeclarator(node) {
      if (!node.id || node.id.type !== 'Identifier' || !node.init) {
        return;
      }
      if (isHttp2SessionExpr(node.init, bindings)) {
        bindings.http2Sessions.add(node.id.name);
      } else if (isHttp2ServerExpr(node.init, bindings)) {
        bindings.http2Servers.add(node.id.name);
      } else if (isHttp2StreamExpr(node.init, bindings)) {
        bindings.http2Streams.add(node.id.name);
      } else if (isDirentReaddirCall(node.init, bindings)) {
        bindings.direntArrayVars.add(node.id.name);
      }
    },

    CallExpression(node) {
      // Track callback fs.readdir(dir, { withFileTypes: true }, (err, entries) => ...)
      if (isDirentReaddirCall(node, bindings)) {
        const callbackArg = node.arguments[2];
        if (
          callbackArg &&
          (callbackArg.type === 'ArrowFunctionExpression' ||
            callbackArg.type === 'FunctionExpression') &&
          callbackArg.params[1]?.type === 'Identifier'
        ) {
          bindings.direntArrayVars.add(callbackArg.params[1].name);
        }
      }

      const callee = unwrapChain(node.callee);
      if (callee.type !== 'MemberExpression') {
        return;
      }
      const method = getPropertyName(callee.property, callee.computed);

      // Track entries.forEach/map/filter/...((dirent) => ...)
      if (
        ARRAY_ELEMENT_METHODS.has(method) &&
        ((callee.object.type === 'Identifier' &&
          bindings.direntArrayVars.has(callee.object.name)) ||
          isDirentReaddirCall(callee.object, bindings))
      ) {
        const handlerArg = node.arguments[0];
        if (
          handlerArg &&
          (handlerArg.type === 'ArrowFunctionExpression' ||
            handlerArg.type === 'FunctionExpression') &&
          handlerArg.params[0]?.type === 'Identifier'
        ) {
          bindings.direntVars.add(handlerArg.params[0].name);
        }
      }

      if (!isHttp2ServerExpr(callee.object, bindings)) {
        return;
      }
      if (method !== 'on' && method !== 'once') {
        return;
      }
      const [eventArg, handlerArg] = node.arguments;
      if (
        eventArg &&
        eventArg.type === 'Literal' &&
        eventArg.value === 'stream' &&
        handlerArg &&
        (handlerArg.type === 'ArrowFunctionExpression' ||
          handlerArg.type === 'FunctionExpression') &&
        handlerArg.params[0]?.type === 'Identifier'
      ) {
        bindings.http2Streams.add(handlerArg.params[0].name);
      }
    },
  });

  // Pass 3: Track `for (const dirent of entries)` after direntArrayVars is populated.
  traverseAst(ast, {
    ForOfStatement(node) {
      const right = unwrapAwait(node.right);
      const isDirentIterable =
        (right?.type === 'Identifier' && bindings.direntArrayVars.has(right.name)) ||
        isDirentReaddirCall(right, bindings);
      if (!isDirentIterable) {
        return;
      }
      if (node.left?.type === 'VariableDeclaration') {
        const declarator = node.left.declarations[0];
        if (declarator?.id?.type === 'Identifier') {
          bindings.direntVars.add(declarator.id.name);
        }
      } else if (node.left?.type === 'Identifier') {
        bindings.direntVars.add(node.left.name);
      }
    },
  });

  bindingsCache.set(ast, bindings);
  return bindings;
}

/**
 * Rule 1: DEP0178 – dirent.path
 * Official source: https://nodejs.org/api/deprecations.html#DEP0178
 */
const dep0178DirentPathRule = {
  id: 'DEP0178',
  title: 'fs.Dirent.prototype.path removed',
  status: STATUS.REMOVED,
  severity: SEVERITY.WARNING,
  version: 'Node.js 24.0',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0178',
  createVisitor(context) {
    const bindings = analyzeNodeBindings(context.ast);

    return {
      MemberExpression(node) {
        const propName = getPropertyName(node.property, node.computed);
        if (propName !== 'path') {
          return;
        }

        const matchedCode = context.getSnippet(node);
        const objectSnippet = context.getSnippet(node.object);
        const isConfirmedDirent = isDirentReceiver(node.object, bindings);

        context.report(
          createFinding({
            ruleId: dep0178DirentPathRule.id,
            title: dep0178DirentPathRule.title,
            status: dep0178DirentPathRule.status,
            severity: isConfirmedDirent
              ? SEVERITY.ERROR
              : dep0178DirentPathRule.severity,
            version: dep0178DirentPathRule.version,
            filePath: context.filePath,
            line: node.loc.start.line,
            column: node.loc.start.column + 1,
            matchedCode,
            suggestedReplacement: `${objectSnippet}.parentPath`,
            sourceUrl: dep0178DirentPathRule.sourceUrl,
            confidence: isConfirmedDirent
              ? CONFIDENCE.CONFIRMED
              : CONFIDENCE.POTENTIAL,
            message: isConfirmedDirent
              ? 'Confirmed fs.Dirent .path access from readdir({ withFileTypes: true }). Replace with .parentPath.'
              : 'Potential fs.Dirent .path access. Receiver type cannot be proven statically; if this is an fs.Dirent instance, use .parentPath.',
          }),
        );
      },
    };
  },
};

/**
 * Rule 2: DEP0100 – process.assert
 * Official source: https://nodejs.org/api/deprecations.html#DEP0100
 */
const dep0100ProcessAssertRule = {
  id: 'DEP0100',
  title: 'process.assert() removed',
  status: STATUS.REMOVED,
  severity: SEVERITY.ERROR,
  version: 'Node.js 23',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0100',
  createVisitor(context) {
    const bindings = analyzeNodeBindings(context.ast);

    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        let matched = false;

        if (callee.type === 'MemberExpression') {
          const propName = getPropertyName(callee.property, callee.computed);
          if (propName === 'assert' && isProcessObject(callee.object, bindings)) {
            matched = true;
          }
        } else if (
          callee.type === 'Identifier' &&
          bindings.processAssertAliases.has(callee.name)
        ) {
          matched = true;
        }

        if (!matched) {
          return;
        }

        context.report(
          createFinding({
            ruleId: dep0100ProcessAssertRule.id,
            title: dep0100ProcessAssertRule.title,
            status: dep0100ProcessAssertRule.status,
            severity: dep0100ProcessAssertRule.severity,
            version: dep0100ProcessAssertRule.version,
            filePath: context.filePath,
            line: node.loc.start.line,
            column: node.loc.start.column + 1,
            matchedCode: context.getSnippet(node),
            suggestedReplacement: "Use assert() from 'node:assert' instead.",
            sourceUrl: dep0100ProcessAssertRule.sourceUrl,
            confidence: CONFIDENCE.CONFIRMED,
            message:
              'process.assert() was removed in Node.js 23. Import and use the node:assert module instead.',
          }),
        );
      },
    };
  },
};

/**
 * Rule 3: DEP0194 – HTTP/2 priority signaling
 * Official source: https://nodejs.org/api/deprecations.html#DEP0194
 */
const dep0194Http2PriorityRule = {
  id: 'DEP0194',
  title: 'HTTP/2 priority signaling removed',
  status: STATUS.REMOVED,
  severity: SEVERITY.ERROR,
  version: 'Node.js 24.2',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0194',
  createVisitor(context) {
    const bindings = analyzeNodeBindings(context.ast);

    function reportPriority(node, confidence, message, suggestedReplacement) {
      context.report(
        createFinding({
          ruleId: dep0194Http2PriorityRule.id,
          title: dep0194Http2PriorityRule.title,
          status: dep0194Http2PriorityRule.status,
          severity:
            confidence === CONFIDENCE.CONFIRMED
              ? SEVERITY.ERROR
              : SEVERITY.WARNING,
          version: dep0194Http2PriorityRule.version,
          filePath: context.filePath,
          line: node.loc.start.line,
          column: node.loc.start.column + 1,
          matchedCode: context.getSnippet(node),
          suggestedReplacement,
          sourceUrl: dep0194Http2PriorityRule.sourceUrl,
          confidence,
          message,
        }),
      );
    }

    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);

        // 1. http2.connect(authority, { priority: ... })
        if (isHttp2NamespaceOrCall(callee, bindings, 'connect')) {
          const priorityProp = isObjectOptionWithPriority(node.arguments[1]);
          if (priorityProp) {
            reportPriority(
              priorityProp,
              CONFIDENCE.CONFIRMED,
              'The priority option in http2.connect() was removed in Node.js 24.2.',
              'Remove the priority option from http2.connect().',
            );
          }
          return;
        }

        if (callee.type !== 'MemberExpression') {
          return;
        }

        const methodName = getPropertyName(callee.property, callee.computed);

        // 2. stream.priority(...)
        if (methodName === 'priority') {
          if (isHttp2StreamExpr(callee.object, bindings)) {
            reportPriority(
              node,
              CONFIDENCE.CONFIRMED,
              'HTTP/2 stream.priority() was removed in Node.js 24.2.',
              'Remove the stream.priority() call.',
            );
            return;
          }

          if (
            callee.object.type === 'Identifier' &&
            STREAM_NAME_PATTERN.test(callee.object.name)
          ) {
            reportPriority(
              node,
              CONFIDENCE.POTENTIAL,
              'Potential HTTP/2 stream.priority() call. Verify whether the receiver is an Http2Stream.',
              'Remove the call if this is an HTTP/2 stream.',
            );
          }
          return;
        }

        // 3. session.request(headers, { priority: ... })
        if (methodName === 'request') {
          const priorityProp = isObjectOptionWithPriority(node.arguments[1]);
          if (!priorityProp) {
            return;
          }

          if (isHttp2SessionExpr(callee.object, bindings)) {
            reportPriority(
              priorityProp,
              CONFIDENCE.CONFIRMED,
              'The priority option in HTTP/2 session.request() was removed in Node.js 24.2.',
              'Remove the priority option from session.request().',
            );
          } else if (bindings.hasHttp2Import) {
            reportPriority(
              priorityProp,
              CONFIDENCE.POTENTIAL,
              'Potential HTTP/2 session.request() priority option in a file importing http2.',
              'Remove the priority option if this targets an HTTP/2 session.',
            );
          }
          return;
        }

        // 4. client.settings({ priority: ... }) / session.settings({ priority: ... })
        if (methodName === 'settings') {
          const priorityProp = isObjectOptionWithPriority(node.arguments[0]);
          if (!priorityProp) {
            return;
          }

          if (isHttp2SessionExpr(callee.object, bindings)) {
            reportPriority(
              priorityProp,
              CONFIDENCE.CONFIRMED,
              'The priority setting in HTTP/2 session.settings() was removed in Node.js 24.2.',
              'Remove the priority option from session.settings().',
            );
          } else if (bindings.hasHttp2Import) {
            reportPriority(
              priorityProp,
              CONFIDENCE.POTENTIAL,
              'Potential HTTP/2 session.settings() priority option in a file importing http2.',
              'Remove the priority option if this targets an HTTP/2 session.',
            );
          }
        }
      },
    };
  },
};

/**
 * Rule 4: DEP0176 – fs access mode constants
 * Official source: https://nodejs.org/api/deprecations.html#DEP0176
 */
const dep0176FsAccessConstantsRule = {
  id: 'DEP0176',
  title: 'Direct fs access mode constant access is runtime-deprecated',
  status: STATUS.RUNTIME_DEPRECATED,
  severity: SEVERITY.WARNING,
  version: 'Node.js 24',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
  createVisitor(context) {
    const bindings = analyzeNodeBindings(context.ast);

    function reportConstant(node, matchedCode, suggestedReplacement, message) {
      context.report(
        createFinding({
          ruleId: dep0176FsAccessConstantsRule.id,
          title: dep0176FsAccessConstantsRule.title,
          status: dep0176FsAccessConstantsRule.status,
          severity: dep0176FsAccessConstantsRule.severity,
          version: dep0176FsAccessConstantsRule.version,
          filePath: context.filePath,
          line: node.loc.start.line,
          column: node.loc.start.column + 1,
          matchedCode,
          suggestedReplacement,
          sourceUrl: dep0176FsAccessConstantsRule.sourceUrl,
          confidence: CONFIDENCE.CONFIRMED,
          message,
        }),
      );
    }

    return {
      MemberExpression(node) {
        const propName = getPropertyName(node.property, node.computed);
        if (!propName || !FS_ACCESS_CONSTANTS.has(propName)) {
          return;
        }
        if (!isFsObject(node.object, bindings)) {
          return;
        }

        const fsAlias = node.object.name;
        reportConstant(
          node,
          context.getSnippet(node),
          `${fsAlias}.constants.${propName}`,
          `${fsAlias}.${propName} is runtime-deprecated (not removed) in Node.js 24. Use ${fsAlias}.constants.${propName}.`,
        );
      },

      ImportSpecifier(node) {
        if (!bindings.fsNamedAccessConstNodes.has(node)) {
          return;
        }
        const importedName =
          node.imported.type === 'Identifier'
            ? node.imported.name
            : String(node.imported.value);
        reportConstant(
          node,
          context.getSnippet(node),
          `import { constants } from 'node:fs'; // use constants.${importedName}`,
          `Direct import of ${importedName} from fs is runtime-deprecated (not removed) in Node.js 24. Use fs.constants.${importedName}.`,
        );
      },

      Property(node) {
        if (!bindings.fsNamedAccessConstNodes.has(node)) {
          return;
        }
        const keyName = getPropertyName(node.key, node.computed);
        reportConstant(
          node,
          context.getSnippet(node),
          `constants.${keyName}`,
          `Direct destructuring of ${keyName} from fs is runtime-deprecated (not removed) in Node.js 24. Use fs.constants.${keyName}.`,
        );
      },
    };
  },
};

/**
 * Extensible registry of verified Node.js 22 -> 24 migration rules.
 * Additional verified rules can be appended here without changing the scanner engine.
 */
export const node22To24Rules = Object.freeze([
  dep0178DirentPathRule,
  dep0100ProcessAssertRule,
  dep0194Http2PriorityRule,
  dep0176FsAccessConstantsRule,
]);

export function getNode22To24Rules() {
  return [...node22To24Rules];
}
