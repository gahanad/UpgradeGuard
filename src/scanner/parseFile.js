import path from 'node:path';
import * as acorn from 'acorn';

function buildAcornOptions(sourceType) {
  return {
    ecmaVersion: 'latest',
    locations: true,
    ranges: false,
    sourceType,
    allowHashBang: true,
    allowReturnOutsideFunction: sourceType === 'script',
  };
}

function normalizeParseError(filePath, error) {
  return {
    filePath,
    message: error.message,
    line: error.loc ? error.loc.line : null,
    column: error.loc ? error.loc.column + 1 : null,
  };
}

/**
 * Parse a JavaScript source string into an ESTree AST using Acorn.
 * Never throws on syntax errors; returns a structured error object instead.
 *
 * Strategy:
 * - `.mjs` -> parse as ES module
 * - `.cjs` -> parse as script (CommonJS, allowing top-level return)
 * - `.js`  -> attempt ES module first, then fall back to script (CommonJS)
 *
 * @param {string} source
 * @param {string} filePath
 * @returns {{ ast: object|null, sourceType: string|null, error: object|null }}
 */
export function parseFile(source, filePath) {
  const ext = path.extname(filePath).toLowerCase();

  const attempts =
    ext === '.mjs'
      ? ['module']
      : ext === '.cjs'
        ? ['script']
        : ['module', 'script'];

  let bestError = null;
  let bestPos = -1;

  for (const sourceType of attempts) {
    try {
      const ast = acorn.parse(source, buildAcornOptions(sourceType));
      return { ast, sourceType, error: null };
    } catch (error) {
      const pos = typeof error.pos === 'number' ? error.pos : -1;
      if (!bestError || pos > bestPos) {
        bestError = error;
        bestPos = pos;
      }
    }
  }

  return {
    ast: null,
    sourceType: null,
    error: normalizeParseError(filePath, bestError),
  };
}
