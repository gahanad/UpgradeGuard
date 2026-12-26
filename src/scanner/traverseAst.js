/**
 * Generic recursive ESTree AST traversal engine.
 *
 * Walks all child AST nodes without executing target code and without
 * requiring an external traversal library. Comments and whitespace are
 * omitted from the AST by Acorn, so structural visitors naturally ignore them.
 */

const IGNORED_KEYS = new Set(['loc', 'range', 'start', 'end', 'type']);

function isAstNode(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.type === 'string'
  );
}

/**
 * Traverse an ESTree AST depth-first, maintaining the ancestor chain.
 *
 * Each listener object may define:
 * - `enter(node, ancestors)`
 * - `leave(node, ancestors)`
 * - node-type handler methods such as `MemberExpression(node, ancestors)`
 *
 * @param {object} rootNode
 * @param {Array<object>|object} listeners
 */
export function traverseAst(rootNode, listeners) {
  const list = Array.isArray(listeners) ? listeners : [listeners];
  const ancestors = [];

  function visit(node) {
    if (!isAstNode(node)) {
      return;
    }

    for (const listener of list) {
      if (typeof listener.enter === 'function') {
        listener.enter(node, ancestors);
      }
      const typedHandler = listener[node.type];
      if (typeof typedHandler === 'function') {
        typedHandler(node, ancestors);
      }
    }

    ancestors.push(node);

    for (const key of Object.keys(node)) {
      if (IGNORED_KEYS.has(key)) {
        continue;
      }
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) {
            visit(item);
          }
        }
      } else if (isAstNode(child)) {
        visit(child);
      }
    }

    ancestors.pop();

    for (const listener of list) {
      if (typeof listener.leave === 'function') {
        listener.leave(node, ancestors);
      }
    }
  }

  visit(rootNode);
}
