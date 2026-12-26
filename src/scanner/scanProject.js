import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from './parseFile.js';
import { traverseAst } from './traverseAst.js';

export const DEFAULT_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs']);

export const DEFAULT_SKIP_DIRS = Object.freeze([
  'node_modules',
  '.git',
  '.tmp',
  'tmp',
  'temp',
  '.upgradeguard-tmp',
  'workspaces',
]);

/**
 * Recursively collect supported JavaScript files under `targetDir`.
 * Skips configured directories such as `node_modules`, `.git`, and temp folders.
 *
 * @param {string} rootDir
 * @param {Set<string>} extensions
 * @param {Set<string>} skipDirs
 * @returns {Promise<string[]>}
 */
async function collectFiles(rootDir, extensions, skipDirs) {
  const results = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    // Sort for deterministic scan order across operating systems.
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          await walk(fullPath);
        }
        continue;
      }

      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extensions.has(ext)) {
          results.push(fullPath);
        }
      }
    }
  }

  await walk(rootDir);
  return results;
}

/**
 * Scan a single JavaScript file against a list of rule plugins.
 *
 * @param {string} filePath
 * @param {Array<object>} rules
 * @param {string} [rootDir]
 * @returns {Promise<{ findings: Array<object>, error: object|null }>}
 */
export async function scanFile(filePath, rules, rootDir = path.dirname(filePath)) {
  const source = await fs.readFile(filePath, 'utf8');
  const displayPath = path.relative(rootDir, filePath) || path.basename(filePath);
  const { ast, sourceType, error } = parseFile(source, filePath);

  if (error) {
    return {
      findings: [],
      error: {
        ...error,
        filePath: displayPath.replaceAll('\\', '/'),
      },
    };
  }

  const findings = [];
  const context = {
    ast,
    source,
    sourceType,
    filePath: displayPath.replaceAll('\\', '/'),
    absolutePath: filePath,
    report(finding) {
      findings.push(finding);
    },
    getSnippet(node) {
      return source.slice(node.start, node.end);
    },
  };

  const listeners = rules
    .map((rule) => rule.createVisitor(context))
    .filter(Boolean);

  if (listeners.length > 0) {
    traverseAst(ast, listeners);
  }

  return { findings, error: null };
}

/**
 * Scan a project directory recursively using the provided migration rules.
 *
 * @param {object} options
 * @param {string} options.targetDir
 * @param {Array<object>} options.rules
 * @param {Iterable<string>} [options.extensions]
 * @param {Iterable<string>} [options.skipDirs]
 * @returns {Promise<{
 *   targetDir: string,
 *   filesScanned: number,
 *   findings: Array<object>,
 *   errors: Array<object>,
 *   rulesApplied: string[]
 * }>}
 */
export async function scanProject({
  targetDir,
  rules = [],
  extensions = DEFAULT_EXTENSIONS,
  skipDirs = DEFAULT_SKIP_DIRS,
}) {
  const resolvedRoot = path.resolve(targetDir);
  const extSet = new Set([...extensions].map((e) => e.toLowerCase()));
  const skipSet = new Set(skipDirs);

  const stat = await fs.stat(resolvedRoot);
  const files = stat.isFile()
    ? [resolvedRoot]
    : await collectFiles(resolvedRoot, extSet, skipSet);
  const rootDir = stat.isFile() ? path.dirname(resolvedRoot) : resolvedRoot;

  const findings = [];
  const errors = [];

  for (const filePath of files) {
    const result = await scanFile(filePath, rules, rootDir);
    findings.push(...result.findings);
    if (result.error) {
      errors.push(result.error);
    }
  }

  return {
    targetDir: resolvedRoot,
    filesScanned: files.length,
    findings,
    errors,
    rulesApplied: rules.map((rule) => rule.id),
  };
}
