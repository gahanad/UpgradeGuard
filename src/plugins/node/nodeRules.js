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
const HTTP2_PSEUDO_HEADERS = new Set([
  ':path',
  ':method',
  ':scheme',
  ':authority',
  ':status',
]);
const STREAM_NAME_PATTERN = /^(h2|http2|client|server|req)?stream$/i;
const ARRAY_ELEMENT_METHODS = new Set([
  'forEach',
  'map',
  'filter',
  'find',
  'some',
  'every',
  'sort',
]);
const CALLBACK_WRAPPERS = new Set([
  'mustCall',
  'mustCallAtLeast',
  'mustSucceed',
]);
const FS_ERROR_FIRST_METHODS = new Set([
  'access',
  'stat',
  'lstat',
  'fstat',
  'open',
  'opendir',
  'readFile',
  'writeFile',
  'appendFile',
  'readdir',
  'mkdir',
  'rmdir',
  'rm',
  'unlink',
  'rename',
  'copyFile',
  'chmod',
  'chown',
  'realpath',
  'readlink',
  'symlink',
  'link',
  'truncate',
]);
const MAX_PROPAGATION_ROUNDS = 3;

const bindingsCache = new WeakMap();

class Scope {
  constructor(kind, parent = null) {
    this.kind = kind; // 'module' | 'function' | 'block' | 'catch'
    this.parent = parent;
    this.bindings = new Map();
  }

  define(name, info) {
    this.bindings.set(name, info);
  }

  lookup(name) {
    let current = this;
    while (current) {
      if (current.bindings.has(name)) {
        return current.bindings.get(name);
      }
      current = current.parent;
    }
    return null;
  }

  nearestFunctionOrModule() {
    let current = this;
    while (
      current &&
      current.kind !== 'function' &&
      current.kind !== 'module'
    ) {
      current = current.parent;
    }
    return current || this;
  }
}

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

function isFunctionNode(node) {
  return (
    node &&
    (node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression')
  );
}

function collectPatternIdentifiers(pattern, out = []) {
  if (!pattern) {
    return out;
  }
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      break;
    case 'AssignmentPattern':
      collectPatternIdentifiers(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternIdentifiers(pattern.argument, out);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el) collectPatternIdentifiers(el, out);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'Property') {
          collectPatternIdentifiers(prop.value, out);
        } else if (prop.type === 'RestElement') {
          collectPatternIdentifiers(prop.argument, out);
        }
      }
      break;
    default:
      break;
  }
  return out;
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

function isFsObject(node, scope, { requireExplicitBinding = false } = {}) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  const binding = scope ? scope.lookup(node.name) : null;
  if (binding) {
    return binding.kind === 'fs-namespace';
  }
  return !requireExplicitBinding && node.name === 'fs';
}

function isFsPromisesObject(node, scope) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    const binding = scope ? scope.lookup(target.name) : null;
    return binding?.kind === 'fs-promises-namespace';
  }
  if (
    target.type === 'MemberExpression' &&
    getPropertyName(target.property, target.computed) === 'promises' &&
    isFsObject(target.object, scope)
  ) {
    return true;
  }
  return false;
}

function isHttp2Object(node, scope) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  const binding = scope ? scope.lookup(node.name) : null;
  if (binding) {
    return binding.kind === 'http2-namespace';
  }
  return node.name === 'http2';
}

function isProcessObject(node, scope) {
  if (!node || node.type !== 'Identifier') {
    return false;
  }
  const binding = scope ? scope.lookup(node.name) : null;
  if (binding) {
    return binding.kind === 'process-namespace';
  }
  return node.name === 'process';
}

function isDirentReaddirCall(node, scope) {
  const target = unwrapAwait(node);
  if (!target || target.type !== 'CallExpression') {
    return false;
  }
  if (!hasWithFileTypesTrue(target.arguments[1])) {
    return false;
  }

  const callee = unwrapChain(target.callee);
  if (callee.type === 'Identifier') {
    const binding = scope ? scope.lookup(callee.name) : null;
    return binding?.kind === 'readdir-alias';
  }

  if (callee.type === 'MemberExpression') {
    const methodName = getPropertyName(callee.property, callee.computed);
    if (methodName === 'readdirSync' || methodName === 'readdir') {
      if (isFsObject(callee.object, scope)) {
        return true;
      }
      if (methodName === 'readdir' && isFsPromisesObject(callee.object, scope)) {
        return true;
      }
    }
  }

  return false;
}

function isOpendirCall(node, scope) {
  const target = unwrapAwait(node);
  if (!target || target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrapChain(target.callee);
  if (callee.type === 'Identifier') {
    const binding = scope ? scope.lookup(callee.name) : null;
    return binding?.kind === 'opendir-alias';
  }
  if (callee.type === 'MemberExpression') {
    const methodName = getPropertyName(callee.property, callee.computed);
    if (methodName === 'opendirSync' || methodName === 'opendir') {
      if (isFsObject(callee.object, scope)) {
        return true;
      }
      if (methodName === 'opendir' && isFsPromisesObject(callee.object, scope)) {
        return true;
      }
    }
  }
  return false;
}

function isFsDirExpr(node, scope) {
  const target = unwrapAwait(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'fs-dir';
  }
  if (isOpendirCall(target, scope)) {
    return true;
  }
  if (target.type === 'CallExpression' && target.callee.type === 'Identifier') {
    const fnBinding = scope?.lookup(target.callee.name);
    if (fnBinding?.kind === 'local-function' && fnBinding.returnsFsDir) {
      return true;
    }
  }
  return false;
}

function isDirReadCall(node, scope) {
  const target = unwrapAwait(node);
  if (!target || target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrapChain(target.callee);
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const methodName = getPropertyName(callee.property, callee.computed);
  if (methodName !== 'readSync' && methodName !== 'read') {
    return false;
  }
  return isFsDirExpr(callee.object, scope);
}

const ELEMENT_PRESERVING_ARRAY_METHODS = new Set([
  'filter',
  'slice',
  'sort',
  'reverse',
]);

function getDynamicImportSpecifier(node) {
  const target = unwrapAwait(node);
  if (
    target &&
    target.type === 'ImportExpression' &&
    target.source?.type === 'Literal' &&
    typeof target.source.value === 'string'
  ) {
    return target.source.value;
  }
  return null;
}

function recordDirentDestructuredPath(pattern, outSet) {
  if (!pattern || pattern.type !== 'ObjectPattern') {
    return false;
  }
  let added = false;
  for (const prop of pattern.properties) {
    if (prop.type !== 'Property') {
      continue;
    }
    if (getPropertyName(prop.key, prop.computed) === 'path' && !outSet.has(prop)) {
      outSet.add(prop);
      added = true;
    }
  }
  return added;
}

function isDirentArrayExpr(node, scope) {
  const target = unwrapAwait(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'dirent-array';
  }
  if (isDirentReaddirCall(target, scope)) {
    return true;
  }
  if (target.type === 'CallExpression' && target.callee.type === 'MemberExpression') {
    const method = getPropertyName(target.callee.property, target.callee.computed);
    if (
      ELEMENT_PRESERVING_ARRAY_METHODS.has(method) &&
      isDirentArrayExpr(target.callee.object, scope)
    ) {
      return true;
    }
  }
  if (target.type === 'CallExpression' && target.callee.type === 'Identifier') {
    const fnBinding = scope?.lookup(target.callee.name);
    if (fnBinding?.kind === 'local-function' && fnBinding.returnsDirentArray) {
      return true;
    }
  }
  return false;
}

function isDirentExpr(node, scope) {
  const target = unwrapAwait(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'dirent';
  }
  if (isDirReadCall(target, scope)) {
    return true;
  }
  if (
    target.type === 'MemberExpression' &&
    target.computed &&
    target.object.type === 'Identifier' &&
    scope?.lookup(target.object.name)?.kind === 'dirent-array'
  ) {
    return true;
  }
  if (target.type === 'CallExpression' && target.callee.type === 'Identifier') {
    const fnBinding = scope?.lookup(target.callee.name);
    if (fnBinding?.kind === 'local-function' && fnBinding.returnsDirent) {
      return true;
    }
  }
  return false;
}

function isDirentReceiver(node, scope) {
  return isDirentExpr(node, scope);
}

function isCallbackWrapperName(calleeNode) {
  const target = unwrapChain(calleeNode);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return CALLBACK_WRAPPERS.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    const propName = getPropertyName(target.property, target.computed);
    return propName ? CALLBACK_WRAPPERS.has(propName) : false;
  }
  return false;
}

/**
 * Unwrap a direct callback argument or a single-callback wrapper such as
 * `common.mustCall(fn)` / `common.mustSucceed(fn)`.
 * Returns the inner callback AST node (FunctionExpression, ArrowFunctionExpression,
 * or Identifier) or null if the argument cannot be safely unwrapped.
 */
function unwrapCallbackHandler(argNode) {
  if (!argNode) {
    return null;
  }
  if (
    argNode.type === 'ArrowFunctionExpression' ||
    argNode.type === 'FunctionExpression' ||
    argNode.type === 'Identifier'
  ) {
    return argNode;
  }
  if (
    argNode.type === 'CallExpression' &&
    isCallbackWrapperName(argNode.callee) &&
    argNode.arguments.length >= 1
  ) {
    const inner = argNode.arguments[0];
    if (
      inner.type === 'ArrowFunctionExpression' ||
      inner.type === 'FunctionExpression' ||
      inner.type === 'Identifier'
    ) {
      return inner;
    }
  }
  return null;
}

function isFsErrorFirstCall(callNode, scope) {
  if (!callNode || callNode.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrapChain(callNode.callee);
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const methodName = getPropertyName(callee.property, callee.computed);
  if (!methodName || !FS_ERROR_FIRST_METHODS.has(methodName)) {
    return false;
  }
  return isFsObject(callee.object, scope) || isFsPromisesObject(callee.object, scope);
}

/**
 * Check whether an expression is an array-producing `.map(...)` whose callback
 * unconditionally returns plain object literals (e.g. `{ name, path }`),
 * optionally followed by `.sort()` / `.filter()` / `.slice()`.
 */
function isPlainObjectArrayExpr(node) {
  const target = unwrapChain(node);
  if (!target || target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrapChain(target.callee);
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const method = getPropertyName(callee.property, callee.computed);
  if (method === 'sort' || method === 'reverse' || method === 'slice' || method === 'filter') {
    return isPlainObjectArrayExpr(callee.object);
  }
  if (method !== 'map') {
    return false;
  }
  const cb = target.arguments[0];
  if (
    !cb ||
    (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression')
  ) {
    return false;
  }
  if (cb.type === 'ArrowFunctionExpression' && cb.body.type !== 'BlockStatement') {
    return cb.body.type === 'ObjectExpression';
  }
  let sawReturn = false;
  let allObjectLiterals = true;
  traverseAst(cb.body, {
    ReturnStatement(retNode, ancestors) {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        if (ancestors[i] === cb.body) break;
        if (isFunctionNode(ancestors[i])) return;
      }
      sawReturn = true;
      if (!retNode.argument || retNode.argument.type !== 'ObjectExpression') {
        allObjectLiterals = false;
      }
    },
  });
  return sawReturn && allObjectLiterals;
}

/**
 * Collect the direct ReturnStatement expressions of a function (ignoring nested functions).
 */
function getDirectReturnExpressions(fnNode) {
  if (!fnNode || !fnNode.body) {
    return [];
  }
  if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
    return [fnNode.body];
  }
  const returns = [];
  traverseAst(fnNode.body, {
    ReturnStatement(retNode, ancestors) {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        if (ancestors[i] === fnNode.body) break;
        if (isFunctionNode(ancestors[i])) return;
      }
      returns.push(retNode.argument || null);
    },
  });
  return returns;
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

function hasHttp2PseudoHeader(headersNode, scope, bindings) {
  let objNode = null;
  if (headersNode?.type === 'ObjectExpression') {
    objNode = headersNode;
  } else if (headersNode?.type === 'Identifier') {
    const binding = scope?.lookup(headersNode.name);
    if (
      binding &&
      !bindings.reassignedBindings.has(binding) &&
      binding.objectLiteralNode
    ) {
      objNode = binding.objectLiteralNode;
    }
  }
  if (!objNode) {
    return false;
  }
  for (const prop of objNode.properties) {
    if (prop.type !== 'Property') {
      continue;
    }
    const keyName =
      !prop.computed &&
      prop.key?.type === 'Literal' &&
      typeof prop.key.value === 'string'
        ? prop.key.value
        : getPropertyName(prop.key, prop.computed);
    if (keyName && HTTP2_PSEUDO_HEADERS.has(keyName)) {
      return true;
    }
  }
  return false;
}

function resolvePriorityOption(argNode, scope, bindings) {
  const inlineProp = isObjectOptionWithPriority(argNode);
  if (inlineProp) {
    return { reportNode: inlineProp, priorityProp: inlineProp, isIndirect: false };
  }
  if (argNode?.type === 'Identifier') {
    const binding = scope?.lookup(argNode.name);
    if (
      binding &&
      !bindings.reassignedBindings.has(binding) &&
      binding.priorityProp
    ) {
      return {
        reportNode: argNode,
        priorityProp: binding.priorityProp,
        isIndirect: true,
      };
    }
  }
  return null;
}

function isHttp2NamespaceOrCall(node, scope, methodName) {
  if (!node) {
    return false;
  }
  const target = unwrapChain(node);
  if (target.type === 'Identifier') {
    const binding = scope?.lookup(target.name);
    return (
      binding?.kind === 'http2-named-import' && binding.imported === methodName
    );
  }
  if (target.type === 'MemberExpression') {
    const propName = getPropertyName(target.property, target.computed);
    if (propName !== methodName) {
      return false;
    }
    return isHttp2Object(target.object, scope);
  }
  return false;
}

function isHttp2SessionExpr(node, scope) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'http2-session';
  }
  if (
    target.type === 'CallExpression' &&
    isHttp2NamespaceOrCall(target.callee, scope, 'connect')
  ) {
    return true;
  }
  return false;
}

function isHttp2ServerExpr(node, scope) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'http2-server';
  }
  if (
    target.type === 'CallExpression' &&
    (isHttp2NamespaceOrCall(target.callee, scope, 'createServer') ||
      isHttp2NamespaceOrCall(target.callee, scope, 'createSecureServer'))
  ) {
    return true;
  }
  return false;
}

function isHttp2StreamExpr(node, scope) {
  const target = unwrapChain(node);
  if (!target) {
    return false;
  }
  if (target.type === 'Identifier') {
    return scope?.lookup(target.name)?.kind === 'http2-stream';
  }
  if (
    target.type === 'CallExpression' &&
    target.callee.type === 'MemberExpression' &&
    getPropertyName(target.callee.property, target.callee.computed) === 'request' &&
    isHttp2SessionExpr(target.callee.object, scope)
  ) {
    return true;
  }
  return false;
}

function isClearlyNonHttp2Expression(node) {
  if (!node) {
    return false;
  }
  return (
    node.type === 'ObjectExpression' ||
    node.type === 'ArrayExpression' ||
    node.type === 'Literal' ||
    node.type === 'TemplateLiteral' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ClassExpression'
  );
}

function functionReturnsClearlyNonHttp2(fnNode) {
  const returns = getDirectReturnExpressions(fnNode);
  if (returns.length === 0) {
    return false;
  }
  return returns.every((arg) => !arg || isClearlyNonHttp2Expression(arg));
}

function isClearlyNonHttp2Value(initNode, scope) {
  const target = unwrapChain(initNode);
  if (!target) {
    return false;
  }
  if (isClearlyNonHttp2Expression(target)) {
    return true;
  }
  if (target.type === 'CallExpression' && target.callee.type === 'Identifier') {
    const fnBinding = scope?.lookup(target.callee.name);
    if (fnBinding?.kind === 'local-function') {
      return functionReturnsClearlyNonHttp2(fnBinding.fnNode);
    }
  }
  return false;
}

function isModuleExportsTarget(node) {
  if (!node || node.type !== 'MemberExpression') {
    return false;
  }
  if (node.object.type === 'Identifier' && node.object.name === 'exports') {
    return true;
  }
  if (
    node.object.type === 'Identifier' &&
    node.object.name === 'module' &&
    getPropertyName(node.property, node.computed) === 'exports'
  ) {
    return true;
  }
  return false;
}

function isPropertyValuePosition(idNode, parent) {
  if (!parent) {
    return false;
  }
  if (parent.type === 'MemberExpression' && parent.property === idNode && !parent.computed) {
    return true;
  }
  if (parent.type === 'Property' && parent.key === idNode && !parent.computed) {
    return true;
  }
  if (
    parent.type === 'ImportSpecifier' ||
    parent.type === 'ImportDefaultSpecifier' ||
    parent.type === 'ImportNamespaceSpecifier'
  ) {
    return true;
  }
  if (parent.type === 'FunctionDeclaration' && parent.id === idNode) {
    return true;
  }
  if (parent.type === 'FunctionExpression' && parent.id === idNode) {
    return true;
  }
  if (parent.type === 'ClassDeclaration' && parent.id === idNode) {
    return true;
  }
  if (parent.type === 'VariableDeclarator' && parent.id === idNode) {
    return true;
  }
  if (
    parent.type === 'LabeledStatement' ||
    parent.type === 'BreakStatement' ||
    parent.type === 'ContinueStatement'
  ) {
    return true;
  }
  return false;
}

function isParameterIdentifier(idNode, parent) {
  if (!parent) {
    return false;
  }
  return isFunctionNode(parent) && parent.params.includes(idNode);
}

function isInsideDirentSubclass(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (
      (anc.type === 'ClassDeclaration' || anc.type === 'ClassExpression') &&
      anc.superClass
    ) {
      const sup = anc.superClass;
      if (sup.type === 'Identifier' && sup.name === 'Dirent') {
        return true;
      }
      if (
        sup.type === 'MemberExpression' &&
        getPropertyName(sup.property, sup.computed) === 'Dirent'
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Determine whether a `.path` MemberExpression is demonstrably NOT an
 * `fs.Dirent.prototype.path` access (so DEP0178 avoids noisy `potential` warnings).
 */
function isDemonstrablyNonDirentPathAccess(node, ancestors, scope) {
  const parent = ancestors[ancestors.length - 1] || null;

  // 1. Property write (`obj.path = value`) is never a read of fs.Dirent.prototype.path.
  if (
    parent &&
    parent.type === 'AssignmentExpression' &&
    parent.left === node
  ) {
    return true;
  }

  const obj = unwrapChain(node.object);
  if (!obj) {
    return false;
  }

  // 2. `this.path` outside a class extending `Dirent`.
  if (obj.type === 'ThisExpression' && !isInsideDirentSubclass(ancestors)) {
    return true;
  }

  // 3. `*.prototype.path` (unless literally `Dirent.prototype.path`).
  if (
    obj.type === 'MemberExpression' &&
    getPropertyName(obj.property, obj.computed) === 'prototype'
  ) {
    const protoOwner = obj.object;
    const isDirentProto =
      (protoOwner?.type === 'Identifier' && protoOwner.name === 'Dirent') ||
      (protoOwner?.type === 'MemberExpression' &&
        getPropertyName(protoOwner.property, protoOwner.computed) === 'Dirent');
    if (!isDirentProto) {
      return true;
    }
  }

  // 4. Identifiers provably bound to non-Dirent values (fs.Dir, module imports,
  //    Error objects, plain object arrays, etc.).
  if (obj.type === 'Identifier') {
    const binding = scope?.lookup(obj.name);
    if (
      binding &&
      (binding.kind === 'fs-dir' ||
        binding.kind === 'module-object' ||
        binding.kind === 'error-object' ||
        binding.kind === 'non-dirent' ||
        binding.kind === 'fs-namespace' ||
        binding.kind === 'fs-promises-namespace' ||
        binding.kind === 'http2-namespace' ||
        binding.kind === 'http2-session' ||
        binding.kind === 'http2-server' ||
        binding.kind === 'http2-stream' ||
        binding.kind === 'process-namespace')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Perform a file-local lexical scope and conservative bounded provenance pass
 * so Node.js rules accurately handle shadowed identifiers, aliases, opendir/Dir,
 * bounded multi-hop Dirent chains, wrapped HTTP/2 stream listeners, and
 * demonstrably non-Dirent `.path` receivers without executing scanned code.
 */
function analyzeNodeBindings(ast) {
  const cached = bindingsCache.get(ast);
  if (cached) {
    return cached;
  }

  const rootScope = new Scope('module', null);
  const nodeScopes = new WeakMap();
  const functionScopes = new WeakMap();
  const controlScopes = new WeakMap();
  const reassignedBindings = new WeakSet();
  const fsNamedAccessConstNodes = new WeakSet();
  const direntDestructuredPathProps = new WeakSet();
  const localFunctions = [];
  const varDeclarators = [];
  const forOfStatements = [];
  const streamListenerCallbacks = new WeakSet();
  const errorCallbackIds = new Set();

  const bindings = {
    hasHttp2Import: false,
    rootScope,
    nodeScopes,
    functionScopes,
    reassignedBindings,
    fsNamedAccessConstNodes,
    direntDestructuredPathProps,
  };

  function updateBinding(targetScope, name, info) {
    if (targetScope.bindings.has(name)) {
      const existing = targetScope.bindings.get(name);
      Object.assign(existing, info);
      return existing;
    }
    targetScope.define(name, info);
    return info;
  }

  function defineShadowPattern(targetScope, pattern) {
    for (const name of collectPatternIdentifiers(pattern)) {
      if (!targetScope.bindings.has(name)) {
        targetScope.define(name, { kind: 'shadow' });
      }
    }
  }

  function registerLocalFunction(targetScope, name, fnNode, exported = false) {
    const fnInfo = {
      kind: 'local-function',
      name,
      fnNode,
      exported,
      escapes: false,
      returnsDirentArray: false,
      returnsDirent: false,
      returnsFsDir: false,
      calls: [],
      arrayCallbackUses: [],
      http2StreamListenerUse: false,
      errorFirstCallbackUse: false,
    };
    targetScope.define(name, fnInfo);
    localFunctions.push(fnInfo);
    return fnInfo;
  }

  function recordModuleBinding(targetScope, source, idNode) {
    if (FS_PROMISES_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        targetScope.define(idNode.name, { kind: 'fs-promises-namespace' });
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') continue;
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName === 'readdir' && prop.value?.type === 'Identifier') {
            targetScope.define(prop.value.name, { kind: 'readdir-alias' });
          } else if (keyName === 'opendir' && prop.value?.type === 'Identifier') {
            targetScope.define(prop.value.name, { kind: 'opendir-alias' });
          } else {
            defineShadowPattern(targetScope, prop.value);
          }
        }
      }
      return;
    }

    if (FS_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        targetScope.define(idNode.name, { kind: 'fs-namespace' });
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') continue;
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName && FS_ACCESS_CONSTANTS.has(keyName)) {
            fsNamedAccessConstNodes.add(prop);
          }
          if (
            (keyName === 'readdir' || keyName === 'readdirSync') &&
            prop.value?.type === 'Identifier'
          ) {
            targetScope.define(prop.value.name, { kind: 'readdir-alias' });
          } else if (
            (keyName === 'opendir' || keyName === 'opendirSync') &&
            prop.value?.type === 'Identifier'
          ) {
            targetScope.define(prop.value.name, { kind: 'opendir-alias' });
          } else {
            defineShadowPattern(targetScope, prop.value);
          }
        }
      }
      return;
    }

    if (HTTP2_MODULE_SPECIFIERS.has(source)) {
      bindings.hasHttp2Import = true;
      if (idNode.type === 'Identifier') {
        targetScope.define(idNode.name, { kind: 'http2-namespace' });
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') continue;
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName && prop.value?.type === 'Identifier') {
            targetScope.define(prop.value.name, {
              kind: 'http2-named-import',
              imported: keyName,
            });
          } else {
            defineShadowPattern(targetScope, prop.value);
          }
        }
      }
      return;
    }

    if (PROCESS_MODULE_SPECIFIERS.has(source)) {
      if (idNode.type === 'Identifier') {
        targetScope.define(idNode.name, { kind: 'process-namespace' });
      } else if (idNode.type === 'ObjectPattern') {
        for (const prop of idNode.properties) {
          if (prop.type !== 'Property') continue;
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName === 'assert' && prop.value?.type === 'Identifier') {
            targetScope.define(prop.value.name, { kind: 'process-assert-alias' });
          } else {
            defineShadowPattern(targetScope, prop.value);
          }
        }
      }
      return;
    }

    // Any other require() shadows outer fs/process/http2 names and marks default
    // imports as module objects (never fs.Dirent instances).
    if (idNode.type === 'Identifier') {
      targetScope.define(idNode.name, { kind: 'module-object' });
    } else {
      defineShadowPattern(targetScope, idNode);
    }
  }

  // Pass 1: Build lexical scopes, record imports/requires, declarations, and local functions.
  const scopeStack = [rootScope];
  const pushedScopeNodes = new WeakSet();

  function currentScope() {
    return scopeStack[scopeStack.length - 1];
  }

  function pushScope(node, scope) {
    scopeStack.push(scope);
    pushedScopeNodes.add(node);
  }

  traverseAst(ast, {
    enter(node, ancestors) {
      const parent = ancestors[ancestors.length - 1] || null;
      const enclosingScope = currentScope();

      if (node.type === 'FunctionDeclaration') {
        nodeScopes.set(node, enclosingScope);
        const exported =
          parent?.type === 'ExportNamedDeclaration' ||
          parent?.type === 'ExportDefaultDeclaration';
        if (node.id?.type === 'Identifier') {
          registerLocalFunction(enclosingScope, node.id.name, node, exported);
        }
        const fnScope = new Scope('function', enclosingScope);
        functionScopes.set(node, fnScope);
        for (const param of node.params) {
          defineShadowPattern(fnScope, param);
        }
        pushScope(node, fnScope);
        return;
      }

      if (
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      ) {
        nodeScopes.set(node, enclosingScope);
        const fnScope = new Scope('function', enclosingScope);
        functionScopes.set(node, fnScope);
        if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
          fnScope.define(node.id.name, { kind: 'shadow' });
        }
        for (const param of node.params) {
          defineShadowPattern(fnScope, param);
        }
        pushScope(node, fnScope);
        return;
      }

      if (node.type === 'CatchClause') {
        nodeScopes.set(node, enclosingScope);
        const catchScope = new Scope('catch', enclosingScope);
        if (node.param?.type === 'Identifier') {
          catchScope.define(node.param.name, { kind: 'error-object' });
        } else if (node.param) {
          defineShadowPattern(catchScope, node.param);
        }
        pushScope(node, catchScope);
        return;
      }

      if (
        node.type === 'ForStatement' ||
        node.type === 'ForInStatement' ||
        node.type === 'ForOfStatement' ||
        node.type === 'SwitchStatement'
      ) {
        nodeScopes.set(node, enclosingScope);
        const loopScope = new Scope('block', enclosingScope);
        controlScopes.set(node, loopScope);
        if (node.type === 'ForOfStatement') {
          forOfStatements.push(node);
        }
        pushScope(node, loopScope);
        return;
      }

      if (
        node.type === 'BlockStatement' &&
        !isFunctionNode(parent) &&
        parent?.type !== 'CatchClause'
      ) {
        const blockScope = new Scope('block', enclosingScope);
        pushScope(node, blockScope);
        nodeScopes.set(node, blockScope);
        return;
      }

      nodeScopes.set(node, enclosingScope);

      if (node.type === 'ImportDeclaration') {
        const source = node.source?.value;
        if (typeof source !== 'string') {
          return;
        }
        if (HTTP2_MODULE_SPECIFIERS.has(source)) {
          bindings.hasHttp2Import = true;
        }
        for (const spec of node.specifiers) {
          const localName = spec.local?.name;
          if (!localName) continue;

          if (FS_PROMISES_MODULE_SPECIFIERS.has(source)) {
            if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              rootScope.define(localName, { kind: 'fs-promises-namespace' });
            } else if (spec.type === 'ImportSpecifier') {
              const importedName =
                spec.imported.type === 'Identifier'
                  ? spec.imported.name
                  : String(spec.imported.value);
              if (importedName === 'readdir') {
                rootScope.define(localName, { kind: 'readdir-alias' });
              } else if (importedName === 'opendir') {
                rootScope.define(localName, { kind: 'opendir-alias' });
              } else {
                rootScope.define(localName, { kind: 'shadow' });
              }
            }
          } else if (FS_MODULE_SPECIFIERS.has(source)) {
            if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              rootScope.define(localName, { kind: 'fs-namespace' });
            } else if (spec.type === 'ImportSpecifier') {
              const importedName =
                spec.imported.type === 'Identifier'
                  ? spec.imported.name
                  : String(spec.imported.value);
              if (FS_ACCESS_CONSTANTS.has(importedName)) {
                fsNamedAccessConstNodes.add(spec);
              }
              if (importedName === 'readdir' || importedName === 'readdirSync') {
                rootScope.define(localName, { kind: 'readdir-alias' });
              } else if (importedName === 'opendir' || importedName === 'opendirSync') {
                rootScope.define(localName, { kind: 'opendir-alias' });
              } else {
                rootScope.define(localName, { kind: 'shadow' });
              }
            }
          } else if (HTTP2_MODULE_SPECIFIERS.has(source)) {
            if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              rootScope.define(localName, { kind: 'http2-namespace' });
            } else if (spec.type === 'ImportSpecifier') {
              const importedName =
                spec.imported.type === 'Identifier'
                  ? spec.imported.name
                  : String(spec.imported.value);
              rootScope.define(localName, {
                kind: 'http2-named-import',
                imported: importedName,
              });
            }
          } else if (PROCESS_MODULE_SPECIFIERS.has(source)) {
            if (
              spec.type === 'ImportDefaultSpecifier' ||
              spec.type === 'ImportNamespaceSpecifier'
            ) {
              rootScope.define(localName, { kind: 'process-namespace' });
            } else if (spec.type === 'ImportSpecifier') {
              const importedName =
                spec.imported.type === 'Identifier'
                  ? spec.imported.name
                  : String(spec.imported.value);
              rootScope.define(
                localName,
                importedName === 'assert'
                  ? { kind: 'process-assert-alias' }
                  : { kind: 'shadow' },
              );
            }
          } else {
            rootScope.define(
              localName,
              spec.type === 'ImportNamespaceSpecifier' || spec.type === 'ImportDefaultSpecifier'
                ? { kind: 'module-object' }
                : { kind: 'shadow' },
            );
          }
        }
        return;
      }

      if (node.type === 'ClassDeclaration' && node.id?.type === 'Identifier') {
        enclosingScope.define(node.id.name, { kind: 'shadow' });
        return;
      }

      if (node.type === 'VariableDeclarator') {
        const varDecl = parent?.type === 'VariableDeclaration' ? parent : null;
        const targetScope =
          varDecl?.kind === 'var'
            ? enclosingScope.nearestFunctionOrModule()
            : enclosingScope;
        varDeclarators.push({ node, enclosingScope, targetScope });
        const requireSource = getRequireSpecifier(node.init);
        if (requireSource) {
          recordModuleBinding(targetScope, requireSource, node.id);
        } else if (
          node.id?.type === 'Identifier' &&
          (node.init?.type === 'ArrowFunctionExpression' ||
            node.init?.type === 'FunctionExpression')
        ) {
          const grandParent = ancestors[ancestors.length - 3] || null;
          const exported =
            grandParent?.type === 'ExportNamedDeclaration' ||
            grandParent?.type === 'ExportDefaultDeclaration';
          registerLocalFunction(targetScope, node.id.name, node.init, exported);
        } else {
          defineShadowPattern(targetScope, node.id);
        }
      }
    },

    leave(node) {
      if (pushedScopeNodes.has(node)) {
        scopeStack.pop();
      }
    },
  });

  // Pass 2: Track reassignments, exports, aliases, and initial single-file provenance.
  traverseAst(ast, {
    AssignmentExpression(node) {
      const scope = nodeScopes.get(node);
      for (const name of collectPatternIdentifiers(node.left)) {
        const binding = scope?.lookup(name);
        if (binding) {
          reassignedBindings.add(binding);
        }
      }
      if (isModuleExportsTarget(node.left)) {
        if (node.right.type === 'Identifier') {
          const b = scope?.lookup(node.right.name);
          if (b?.kind === 'local-function') {
            b.exported = true;
          }
        } else if (node.right.type === 'ObjectExpression') {
          for (const prop of node.right.properties) {
            if (prop.type === 'Property' && prop.value?.type === 'Identifier') {
              const b = scope?.lookup(prop.value.name);
              if (b?.kind === 'local-function') {
                b.exported = true;
              }
            }
          }
        }
      }
    },

    UpdateExpression(node) {
      if (node.argument?.type === 'Identifier') {
        const binding = nodeScopes.get(node)?.lookup(node.argument.name);
        if (binding) {
          reassignedBindings.add(binding);
        }
      }
    },

    // Identify error bindings via `err instanceof Error` or `err.code === 'ENOENT'`.
    BinaryExpression(node) {
      const scope = nodeScopes.get(node);
      if (
        node.operator === 'instanceof' &&
        node.left?.type === 'Identifier' &&
        node.right?.type === 'Identifier' &&
        /(Error|Exception)$/.test(node.right.name)
      ) {
        const binding = scope?.lookup(node.left.name);
        if (binding && binding.kind === 'shadow') {
          binding.kind = 'error-object';
        }
      }
    },

    CallExpression(node) {
      const scope = nodeScopes.get(node);
      const callee = unwrapChain(node.callee);

      // Recognize `assert.strictEqual(err.code, 'ENOENT')` style checks on error params.
      if (
        callee.type === 'MemberExpression' &&
        (getPropertyName(callee.property, callee.computed) === 'strictEqual' ||
          getPropertyName(callee.property, callee.computed) === 'equal') &&
        node.arguments[0]?.type === 'MemberExpression' &&
        getPropertyName(node.arguments[0].property, node.arguments[0].computed) === 'code' &&
        node.arguments[0].object?.type === 'Identifier' &&
        node.arguments[1]?.type === 'Literal' &&
        typeof node.arguments[1].value === 'string' &&
        /^E[A-Z0-9_]+$/.test(node.arguments[1].value)
      ) {
        const binding = scope?.lookup(node.arguments[0].object.name);
        if (binding && binding.kind === 'shadow') {
          binding.kind = 'error-object';
        }
      }
    },
  });

  function applyDeclaratorProvenance() {
    let changed = false;

    for (const { node, enclosingScope, targetScope } of varDeclarators) {
      if (!node.init) {
        continue;
      }

      if (
        node.id?.type === 'ObjectPattern' &&
        isProcessObject(node.init, enclosingScope)
      ) {
        for (const prop of node.id.properties) {
          if (prop.type !== 'Property') continue;
          const keyName = getPropertyName(prop.key, prop.computed);
          if (keyName === 'assert' && prop.value?.type === 'Identifier') {
            const prev = targetScope.bindings.get(prop.value.name)?.kind;
            if (prev !== 'process-assert-alias') {
              updateBinding(targetScope, prop.value.name, { kind: 'process-assert-alias' });
              changed = true;
            }
          }
        }
        continue;
      }

      // Support destructured `.path` directly from a proven fs.Dirent expression.
      if (
        node.id?.type === 'ObjectPattern' &&
        isDirentExpr(node.init, enclosingScope)
      ) {
        if (recordDirentDestructuredPath(node.id, direntDestructuredPathProps)) {
          changed = true;
        }
        continue;
      }

      // Support dynamic `const http2 = await import('node:http2')` and destructuring.
      const dynImportSource = getDynamicImportSpecifier(node.init);
      if (dynImportSource && HTTP2_MODULE_SPECIFIERS.has(dynImportSource)) {
        bindings.hasHttp2Import = true;
        if (node.id?.type === 'Identifier') {
          if (targetScope.bindings.get(node.id.name)?.kind !== 'http2-namespace') {
            updateBinding(targetScope, node.id.name, { kind: 'http2-namespace' });
            changed = true;
          }
        } else if (node.id?.type === 'ObjectPattern') {
          for (const prop of node.id.properties) {
            if (prop.type !== 'Property') continue;
            const keyName = getPropertyName(prop.key, prop.computed);
            if (keyName && prop.value?.type === 'Identifier') {
              if (targetScope.bindings.get(prop.value.name)?.kind !== 'http2-named-import') {
                updateBinding(targetScope, prop.value.name, {
                  kind: 'http2-named-import',
                  imported: keyName,
                });
                changed = true;
              }
            }
          }
        }
        continue;
      }

      if (node.id?.type !== 'Identifier') {
        continue;
      }
      const existing = targetScope.bindings.get(node.id.name);
      if (existing?.kind === 'local-function') {
        continue;
      }
      if (getRequireSpecifier(node.init)) {
        continue;
      }

      const init = unwrapChain(node.init);
      const prevKind = existing?.kind;

      // Local alias: `const assertFn = process.assert;`
      if (
        init?.type === 'MemberExpression' &&
        getPropertyName(init.property, init.computed) === 'assert' &&
        isProcessObject(init.object, enclosingScope)
      ) {
        if (prevKind !== 'process-assert-alias') {
          updateBinding(targetScope, node.id.name, { kind: 'process-assert-alias' });
          changed = true;
        }
        continue;
      }

      // Local options object literal (DEP0194 indirect priority/pseudo-headers).
      if (init?.type === 'ObjectExpression') {
        const priorityProp = isObjectOptionWithPriority(init);
        if (!existing?.objectLiteralNode) {
          updateBinding(targetScope, node.id.name, {
            kind: 'non-http2',
            objectLiteralNode: init,
            ...(priorityProp ? { priorityProp } : {}),
          });
          changed = true;
        }
        continue;
      }

      if (isHttp2SessionExpr(node.init, enclosingScope)) {
        if (prevKind !== 'http2-session') {
          updateBinding(targetScope, node.id.name, { kind: 'http2-session' });
          changed = true;
        }
      } else if (isHttp2ServerExpr(node.init, enclosingScope)) {
        if (prevKind !== 'http2-server') {
          updateBinding(targetScope, node.id.name, { kind: 'http2-server' });
          changed = true;
        }
      } else if (isHttp2StreamExpr(node.init, enclosingScope)) {
        if (prevKind !== 'http2-stream') {
          updateBinding(targetScope, node.id.name, { kind: 'http2-stream' });
          changed = true;
        }
      } else if (isFsDirExpr(node.init, enclosingScope)) {
        if (prevKind !== 'fs-dir') {
          updateBinding(targetScope, node.id.name, { kind: 'fs-dir' });
          changed = true;
        }
      } else if (isDirentExpr(node.init, enclosingScope)) {
        if (prevKind !== 'dirent') {
          updateBinding(targetScope, node.id.name, { kind: 'dirent' });
          changed = true;
        }
      } else if (isDirentArrayExpr(node.init, enclosingScope)) {
        if (prevKind !== 'dirent-array') {
          updateBinding(targetScope, node.id.name, { kind: 'dirent-array' });
          changed = true;
        }
      } else if (isPlainObjectArrayExpr(node.init)) {
        if (prevKind !== 'plain-object-array') {
          updateBinding(targetScope, node.id.name, { kind: 'plain-object-array' });
          changed = true;
        }
      } else if (isClearlyNonHttp2Value(node.init, enclosingScope)) {
        if (prevKind !== 'non-http2' && prevKind !== 'plain-object-array') {
          updateBinding(targetScope, node.id.name, { kind: 'non-http2' });
          changed = true;
        }
      }
    }

    return changed;
  }

  function applyCallAndLoopProvenance() {
    let changed = false;

    traverseAst(ast, {
      CallExpression(node) {
        const scope = nodeScopes.get(node);

        // Callback fs.readdir(dir, { withFileTypes: true }, (err, entries) => ...)
        if (isDirentReaddirCall(node, scope)) {
          const cb = unwrapCallbackHandler(node.arguments[2]);
          if (cb && cb.type !== 'Identifier') {
            const cbScope = functionScopes.get(cb);
            if (cb.params[0]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[0].name)?.kind === 'shadow') {
              updateBinding(cbScope, cb.params[0].name, { kind: 'error-object' });
              changed = true;
            }
            if (cb.params[1]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[1].name)?.kind !== 'dirent-array') {
              updateBinding(cbScope, cb.params[1].name, { kind: 'dirent-array' });
              changed = true;
            }
          }
        }

        // Callback fs.opendir(dir, [opts,] (err, dir) => ...)
        if (isOpendirCall(node, scope)) {
          const cbArg = node.arguments[node.arguments.length - 1];
          const cb = unwrapCallbackHandler(cbArg);
          if (cb && cb.type !== 'Identifier') {
            const cbScope = functionScopes.get(cb);
            if (cb.params[0]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[0].name)?.kind === 'shadow') {
              updateBinding(cbScope, cb.params[0].name, { kind: 'error-object' });
              changed = true;
            }
            if (cb.params[1]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[1].name)?.kind !== 'fs-dir') {
              updateBinding(cbScope, cb.params[1].name, { kind: 'fs-dir' });
              changed = true;
            }
          }
        }

        // Callback dir.read((err, dirent) => ...) on proven fs.Dir
        if (isDirReadCall(node, scope) && node.arguments.length >= 1) {
          const cb = unwrapCallbackHandler(node.arguments[0]);
          if (cb && cb.type !== 'Identifier') {
            const cbScope = functionScopes.get(cb);
            if (cb.params[0]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[0].name)?.kind === 'shadow') {
              updateBinding(cbScope, cb.params[0].name, { kind: 'error-object' });
              changed = true;
            }
            if (cb.params[1]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[1].name)?.kind !== 'dirent') {
              updateBinding(cbScope, cb.params[1].name, { kind: 'dirent' });
              changed = true;
            } else if (cb.params[1]?.type === 'ObjectPattern') {
              if (recordDirentDestructuredPath(cb.params[1], direntDestructuredPathProps)) {
                changed = true;
              }
            }
          }
        }

        // Generic fs.* error-first callbacks: mark param 0 as error-object.
        if (isFsErrorFirstCall(node, scope)) {
          const lastArg = node.arguments[node.arguments.length - 1];
          const cb = unwrapCallbackHandler(lastArg);
          if (cb && cb.type !== 'Identifier') {
            const cbScope = functionScopes.get(cb);
            if (cb.params[0]?.type === 'Identifier' && cbScope?.bindings.get(cb.params[0].name)?.kind === 'shadow') {
              updateBinding(cbScope, cb.params[0].name, { kind: 'error-object' });
              changed = true;
            }
          } else if (cb?.type === 'Identifier') {
            errorCallbackIds.add(cb);
          }
        }

        const callee = unwrapChain(node.callee);
        if (callee.type !== 'MemberExpression') {
          return;
        }
        const method = getPropertyName(callee.property, callee.computed);

        // Dynamic `import('node:http2').then((http2) => ...)` provenance.
        if (method === 'then') {
          const dynSource = getDynamicImportSpecifier(callee.object);
          if (dynSource && HTTP2_MODULE_SPECIFIERS.has(dynSource)) {
            bindings.hasHttp2Import = true;
            const cb = node.arguments[0];
            if (
              cb &&
              (cb.type === 'ArrowFunctionExpression' ||
                cb.type === 'FunctionExpression')
            ) {
              const cbScope = functionScopes.get(cb);
              const param0 = cb.params[0];
              if (param0?.type === 'Identifier') {
                if (cbScope?.bindings.get(param0.name)?.kind !== 'http2-namespace') {
                  updateBinding(cbScope, param0.name, { kind: 'http2-namespace' });
                  changed = true;
                }
              } else if (param0?.type === 'ObjectPattern') {
                for (const prop of param0.properties) {
                  if (prop.type !== 'Property') continue;
                  const keyName = getPropertyName(prop.key, prop.computed);
                  if (keyName && prop.value?.type === 'Identifier') {
                    if (cbScope?.bindings.get(prop.value.name)?.kind !== 'http2-named-import') {
                      updateBinding(cbScope, prop.value.name, {
                        kind: 'http2-named-import',
                        imported: keyName,
                      });
                      changed = true;
                    }
                  }
                }
              }
            }
            return;
          }
        }

        // Inline array iteration on proven dirent arrays.
        if (
          ARRAY_ELEMENT_METHODS.has(method) &&
          isDirentArrayExpr(callee.object, scope)
        ) {
          const handlerArg = node.arguments[0];
          if (
            handlerArg &&
            (handlerArg.type === 'ArrowFunctionExpression' ||
              handlerArg.type === 'FunctionExpression')
          ) {
            const handlerScope = functionScopes.get(handlerArg);
            const paramCount = method === 'sort' ? 2 : 1;
            for (let i = 0; i < paramCount; i += 1) {
              const p = handlerArg.params[i];
              if (
                p?.type === 'Identifier' &&
                handlerScope?.bindings.get(p.name)?.kind !== 'dirent'
              ) {
                updateBinding(handlerScope, p.name, { kind: 'dirent' });
                changed = true;
              } else if (p?.type === 'ObjectPattern') {
                if (recordDirentDestructuredPath(p, direntDestructuredPathProps)) {
                  changed = true;
                }
              }
            }
          }
        }

        // Inline array iteration on plain object arrays (e.g. `.map(() => ({ path })).map(d => d.path)`).
        if (
          ARRAY_ELEMENT_METHODS.has(method) &&
          ((callee.object.type === 'Identifier' &&
            scope?.lookup(callee.object.name)?.kind === 'plain-object-array') ||
            isPlainObjectArrayExpr(callee.object))
        ) {
          const handlerArg = node.arguments[0];
          if (
            handlerArg &&
            (handlerArg.type === 'ArrowFunctionExpression' ||
              handlerArg.type === 'FunctionExpression')
          ) {
            const handlerScope = functionScopes.get(handlerArg);
            const paramCount = method === 'sort' ? 2 : 1;
            for (let i = 0; i < paramCount; i += 1) {
              const p = handlerArg.params[i];
              if (
                p?.type === 'Identifier' &&
                handlerScope?.bindings.get(p.name)?.kind === 'shadow'
              ) {
                updateBinding(handlerScope, p.name, { kind: 'non-dirent' });
                changed = true;
              }
            }
          }
        }

        // server.on('stream', handler | common.mustCall(handler))
        if (
          isHttp2ServerExpr(callee.object, scope) &&
          (method === 'on' || method === 'once')
        ) {
          const [eventArg, handlerArg] = node.arguments;
          if (eventArg?.type === 'Literal' && eventArg.value === 'stream') {
            const unwrapped = unwrapCallbackHandler(handlerArg);
            if (!unwrapped) {
              return;
            }
            if (unwrapped.type === 'Identifier') {
              streamListenerCallbacks.add(unwrapped);
            } else {
              const handlerScope = functionScopes.get(unwrapped);
              if (
                unwrapped.params[0]?.type === 'Identifier' &&
                handlerScope?.bindings.get(unwrapped.params[0].name)?.kind !== 'http2-stream'
              ) {
                updateBinding(handlerScope, unwrapped.params[0].name, {
                  kind: 'http2-stream',
                });
                changed = true;
              }
            }
          }
        }
      },
    });

    for (const node of forOfStatements) {
      const outerScope = nodeScopes.get(node);
      const loopHeaderScope = controlScopes.get(node) || outerScope;
      const isDirentFor = isDirentArrayExpr(node.right, outerScope);
      const isFsDirForAwait = node.await && isFsDirExpr(node.right, outerScope);
      if (!isDirentFor && !isFsDirForAwait) {
        continue;
      }
      if (node.left?.type === 'VariableDeclaration') {
        const declarator = node.left.declarations[0];
        if (declarator?.id?.type === 'Identifier') {
          const targetScope =
            node.left.kind === 'var'
              ? outerScope.nearestFunctionOrModule()
              : loopHeaderScope;
          if (targetScope.bindings.get(declarator.id.name)?.kind !== 'dirent') {
            updateBinding(targetScope, declarator.id.name, { kind: 'dirent' });
            changed = true;
          }
        } else if (declarator?.id?.type === 'ObjectPattern') {
          if (recordDirentDestructuredPath(declarator.id, direntDestructuredPathProps)) {
            changed = true;
          }
        }
      } else if (node.left?.type === 'Identifier') {
        const existing = outerScope?.lookup(node.left.name);
        if (existing && existing.kind !== 'dirent') {
          existing.kind = 'dirent';
          changed = true;
        }
      }
    }

    return changed;
  }

  // Initial local provenance passes (run a second round when callbacks such as
  // dynamic `import('node:http2').then((http2) => ...)` introduce bindings).
  applyDeclaratorProvenance();
  if (applyCallAndLoopProvenance()) {
    applyDeclaratorProvenance();
    applyCallAndLoopProvenance();
  }

  // Pass 4: Collect all references to file-local functions once.
  if (localFunctions.length > 0) {
    traverseAst(ast, {
      Identifier(idNode, ancestors) {
        const parent = ancestors[ancestors.length - 1] || null;
        if (
          isPropertyValuePosition(idNode, parent) ||
          isParameterIdentifier(idNode, parent)
        ) {
          return;
        }
        const scope = nodeScopes.get(idNode);
        const binding = scope?.lookup(idNode.name);
        if (!binding || binding.kind !== 'local-function') {
          return;
        }
        if (
          parent?.type === 'ExportSpecifier' ||
          parent?.type === 'ExportDefaultDeclaration'
        ) {
          binding.exported = true;
          return;
        }
        if (streamListenerCallbacks.has(idNode)) {
          binding.http2StreamListenerUse = true;
          return;
        }
        if (errorCallbackIds.has(idNode)) {
          binding.errorFirstCallbackUse = true;
          return;
        }
        if (parent?.type === 'CallExpression' && parent.callee === idNode) {
          binding.calls.push({ callNode: parent, scope, args: parent.arguments });
          return;
        }
        if (
          parent?.type === 'CallExpression' &&
          parent.arguments[0] === idNode &&
          parent.callee.type === 'MemberExpression' &&
          ARRAY_ELEMENT_METHODS.has(
            getPropertyName(parent.callee.property, parent.callee.computed),
          )
        ) {
          binding.arrayCallbackUses.push({
            callNode: parent,
            scope,
            arrayExpr: parent.callee.object,
          });
          return;
        }
        binding.escapes = true;
      },
    });

    // Bounded fixed-point propagation (max 3 rounds) for return types,
    // multi-hop helper chains, wrapped HTTP/2 stream listeners, and fs params.
    for (let round = 0; round < MAX_PROPAGATION_ROUNDS; round += 1) {
      let changed = false;

      // Propagate return provenance for simple file-local helper functions.
      for (const fnInfo of localFunctions) {
        const fnScope = functionScopes.get(fnInfo.fnNode);
        if (!fnScope) continue;
        const returns = getDirectReturnExpressions(fnInfo.fnNode);
        if (returns.length === 0) continue;

        if (
          !fnInfo.returnsDirentArray &&
          returns.every((arg) => arg && isDirentArrayExpr(arg, nodeScopes.get(arg) || fnScope))
        ) {
          fnInfo.returnsDirentArray = true;
          changed = true;
        }
        if (
          !fnInfo.returnsFsDir &&
          returns.every((arg) => arg && isFsDirExpr(arg, nodeScopes.get(arg) || fnScope))
        ) {
          fnInfo.returnsFsDir = true;
          changed = true;
        }
        if (
          !fnInfo.returnsDirent &&
          returns.every((arg) => arg && isDirentExpr(arg, nodeScopes.get(arg) || fnScope))
        ) {
          fnInfo.returnsDirent = true;
          changed = true;
        }
      }

      // Propagate parameter provenance for non-exported, non-escaping helpers.
      for (const fnInfo of localFunctions) {
        if (fnInfo.exported || fnInfo.escapes) {
          continue;
        }
        const fnScope = functionScopes.get(fnInfo.fnNode);
        if (!fnScope) {
          continue;
        }

        // Wrapped or direct HTTP/2 stream listener callback.
        if (
          fnInfo.http2StreamListenerUse &&
          fnInfo.calls.length === 0 &&
          fnInfo.arrayCallbackUses.length === 0 &&
          !fnInfo.errorFirstCallbackUse &&
          fnInfo.fnNode.params[0]?.type === 'Identifier'
        ) {
          const pName = fnInfo.fnNode.params[0].name;
          if (fnScope.bindings.get(pName)?.kind !== 'http2-stream') {
            updateBinding(fnScope, pName, {
              kind: 'http2-stream',
              fromStreamListener: true,
            });
            changed = true;
          }
        }

        // Named error-first callback passed directly or via wrapper to fs.* API.
        if (
          fnInfo.errorFirstCallbackUse &&
          fnInfo.calls.length === 0 &&
          fnInfo.arrayCallbackUses.length === 0 &&
          !fnInfo.http2StreamListenerUse &&
          fnInfo.fnNode.params[0]?.type === 'Identifier'
        ) {
          const pName = fnInfo.fnNode.params[0].name;
          if (fnScope.bindings.get(pName)?.kind === 'shadow') {
            updateBinding(fnScope, pName, { kind: 'error-object' });
            changed = true;
          }
        }

        // Named callback passed exclusively to proven dirent arrays.
        if (
          fnInfo.arrayCallbackUses.length > 0 &&
          fnInfo.calls.length === 0 &&
          !fnInfo.http2StreamListenerUse &&
          !fnInfo.errorFirstCallbackUse
        ) {
          const allDirentArrays = fnInfo.arrayCallbackUses.every((use) =>
            isDirentArrayExpr(use.arrayExpr, use.scope),
          );
          if (allDirentArrays) {
            const p0 = fnInfo.fnNode.params[0];
            if (p0?.type === 'Identifier') {
              const pName = p0.name;
              if (fnScope.bindings.get(pName)?.kind !== 'dirent') {
                updateBinding(fnScope, pName, {
                  kind: 'dirent',
                  fromNamedCallback: true,
                });
                changed = true;
              }
            } else if (p0?.type === 'ObjectPattern') {
              if (recordDirentDestructuredPath(p0, direntDestructuredPathProps)) {
                changed = true;
              }
            }
          }
        }

        // Parameter provenance when all calls agree (no mixed/escaping sites).
        if (
          fnInfo.calls.length > 0 &&
          fnInfo.arrayCallbackUses.length === 0 &&
          !fnInfo.http2StreamListenerUse &&
          !fnInfo.errorFirstCallbackUse
        ) {
          for (let i = 0; i < fnInfo.fnNode.params.length; i += 1) {
            const param = fnInfo.fnNode.params[i];
            if (param.type !== 'Identifier') {
              continue;
            }
            const currentKind = fnScope.bindings.get(param.name)?.kind;
            if (
              fnInfo.calls.every(
                (call) =>
                  call.args.length > i &&
                  isFsObject(call.args[i], call.scope, { requireExplicitBinding: true }),
              )
            ) {
              if (currentKind !== 'fs-namespace') {
                updateBinding(fnScope, param.name, {
                  kind: 'fs-namespace',
                  fromParamProvenance: true,
                });
                changed = true;
              }
            } else if (
              fnInfo.calls.every(
                (call) =>
                  call.args.length > i &&
                  isDirentArrayExpr(call.args[i], call.scope),
              )
            ) {
              if (currentKind !== 'dirent-array') {
                updateBinding(fnScope, param.name, {
                  kind: 'dirent-array',
                  fromParamProvenance: true,
                });
                changed = true;
              }
            } else if (
              fnInfo.calls.every(
                (call) =>
                  call.args.length > i &&
                  isDirentExpr(call.args[i], call.scope),
              )
            ) {
              if (currentKind !== 'dirent') {
                updateBinding(fnScope, param.name, {
                  kind: 'dirent',
                  fromParamProvenance: true,
                });
                changed = true;
              }
            } else if (
              fnInfo.calls.every(
                (call) =>
                  call.args.length > i &&
                  isFsDirExpr(call.args[i], call.scope),
              )
            ) {
              if (currentKind !== 'fs-dir') {
                updateBinding(fnScope, param.name, {
                  kind: 'fs-dir',
                  fromParamProvenance: true,
                });
                changed = true;
              }
            }
          }
        }
      }

      if (applyDeclaratorProvenance()) changed = true;
      if (applyCallAndLoopProvenance()) changed = true;

      if (!changed) {
        break;
      }
    }
  }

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
      MemberExpression(node, ancestors) {
        const propName = getPropertyName(node.property, node.computed);
        if (propName !== 'path') {
          return;
        }

        const scope = bindings.nodeScopes.get(node);
        const isConfirmedDirent = isDirentReceiver(node.object, scope);
        if (
          !isConfirmedDirent &&
          isDemonstrablyNonDirentPathAccess(node, ancestors, scope)
        ) {
          return;
        }

        const matchedCode = context.getSnippet(node);
        const objectSnippet = context.getSnippet(node.object);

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
              ? 'Confirmed fs.Dirent .path access. Replace with .parentPath.'
              : 'Potential fs.Dirent .path access. Receiver type cannot be proven statically; if this is an fs.Dirent instance, use .parentPath.',
          }),
        );
      },

      Property(node) {
        if (!bindings.direntDestructuredPathProps.has(node)) {
          return;
        }
        context.report(
          createFinding({
            ruleId: dep0178DirentPathRule.id,
            title: dep0178DirentPathRule.title,
            status: dep0178DirentPathRule.status,
            severity: SEVERITY.ERROR,
            version: dep0178DirentPathRule.version,
            filePath: context.filePath,
            line: node.loc.start.line,
            column: node.loc.start.column + 1,
            matchedCode: context.getSnippet(node),
            suggestedReplacement: 'parentPath',
            sourceUrl: dep0178DirentPathRule.sourceUrl,
            confidence: CONFIDENCE.CONFIRMED,
            message:
              'Confirmed fs.Dirent destructured path property access. Replace with parentPath.',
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
        const scope = bindings.nodeScopes.get(node);
        const callee = unwrapChain(node.callee);
        let matched = false;

        if (callee.type === 'MemberExpression') {
          const propName = getPropertyName(callee.property, callee.computed);
          if (propName === 'assert' && isProcessObject(callee.object, scope)) {
            matched = true;
          }
        } else if (callee.type === 'Identifier') {
          const binding = scope?.lookup(callee.name);
          if (
            binding?.kind === 'process-assert-alias' &&
            !bindings.reassignedBindings.has(binding)
          ) {
            matched = true;
          }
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
        const scope = bindings.nodeScopes.get(node);
        const callee = unwrapChain(node.callee);

        // 1. http2.connect(authority, { priority: ... } | optsVar)
        if (isHttp2NamespaceOrCall(callee, scope, 'connect')) {
          const priorityMatch = resolvePriorityOption(
            node.arguments[1],
            scope,
            bindings,
          );
          if (priorityMatch) {
            reportPriority(
              priorityMatch.reportNode,
              CONFIDENCE.CONFIRMED,
              priorityMatch.isIndirect
                ? 'The priority option passed via variable to http2.connect() was removed in Node.js 24.2.'
                : 'The priority option in http2.connect() was removed in Node.js 24.2.',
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
          if (isHttp2StreamExpr(callee.object, scope)) {
            reportPriority(
              node,
              CONFIDENCE.CONFIRMED,
              'HTTP/2 stream.priority() was removed in Node.js 24.2.',
              'Remove the stream.priority() call.',
            );
            return;
          }

          if (callee.object.type === 'Identifier') {
            const receiverBinding = scope?.lookup(callee.object.name);
            if (receiverBinding?.kind === 'non-http2') {
              return;
            }
            if (STREAM_NAME_PATTERN.test(callee.object.name)) {
              reportPriority(
                node,
                CONFIDENCE.POTENTIAL,
                'Potential HTTP/2 stream.priority() call. Verify whether the receiver is an Http2Stream.',
                'Remove the call if this is an HTTP/2 stream.',
              );
            }
          }
          return;
        }

        // 3. session.request(headers, { priority: ... } | optsVar)
        //    Also detects non-string `priority` signaling option placed in the
        //    first headers/options argument when HTTP/2 context is established
        //    (ignoring RFC 9218 string HTTP `priority: 'u=3, i'` header values).
        if (methodName === 'request') {
          let priorityMatch = resolvePriorityOption(
            node.arguments[1],
            scope,
            bindings,
          );
          if (!priorityMatch) {
            const firstArgMatch = resolvePriorityOption(
              node.arguments[0],
              scope,
              bindings,
            );
            const isRfc9218HeaderString =
              firstArgMatch?.priorityProp?.value?.type === 'Literal' &&
              typeof firstArgMatch.priorityProp.value.value === 'string';
            if (firstArgMatch && !isRfc9218HeaderString) {
              priorityMatch = firstArgMatch;
            }
          }
          if (!priorityMatch) {
            return;
          }

          const hasPseudoHeaders =
            bindings.hasHttp2Import &&
            hasHttp2PseudoHeader(node.arguments[0], scope, bindings);

          if (isHttp2SessionExpr(callee.object, scope) || hasPseudoHeaders) {
            reportPriority(
              priorityMatch.reportNode,
              CONFIDENCE.CONFIRMED,
              priorityMatch.isIndirect
                ? 'The priority option passed via variable to HTTP/2 session.request() was removed in Node.js 24.2.'
                : 'The priority option in HTTP/2 session.request() was removed in Node.js 24.2.',
              'Remove the priority option from session.request().',
            );
          } else if (bindings.hasHttp2Import) {
            reportPriority(
              priorityMatch.reportNode,
              CONFIDENCE.POTENTIAL,
              'Potential HTTP/2 session.request() priority option in a file importing http2.',
              'Remove the priority option if this targets an HTTP/2 session.',
            );
          }
          return;
        }

        // 4. client.settings({ priority: ... } | optsVar)
        if (methodName === 'settings') {
          const priorityMatch = resolvePriorityOption(
            node.arguments[0],
            scope,
            bindings,
          );
          if (!priorityMatch) {
            return;
          }

          if (isHttp2SessionExpr(callee.object, scope)) {
            reportPriority(
              priorityMatch.reportNode,
              CONFIDENCE.CONFIRMED,
              priorityMatch.isIndirect
                ? 'The priority setting passed via variable to HTTP/2 session.settings() was removed in Node.js 24.2.'
                : 'The priority setting in HTTP/2 session.settings() was removed in Node.js 24.2.',
              'Remove the priority option from session.settings().',
            );
          } else if (bindings.hasHttp2Import) {
            reportPriority(
              priorityMatch.reportNode,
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
        const scope = bindings.nodeScopes.get(node);
        if (!isFsObject(node.object, scope)) {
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
