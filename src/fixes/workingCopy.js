import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * All isolated working copies live strictly inside UpgradeGuard's own output
 * directory (gitignored), never inside the scanned target project.
 */
export const DEFAULT_WORKSPACE_PARENT_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/workspaces',
);

/**
 * Deliberate working-copy exclusion policy:
 * - Dependency/env dirs (`node_modules`, `.venv`): large, platform-specific,
 *   and never patched by UpgradeGuard (we do not run package installs).
 * - VCS metadata (`.git`): prevents mutating repo history or hooks.
 * - Derived/temp/output dirs (`.tmp`, `tmp`, `temp`, `.upgradeguard-tmp`,
 *   `workspaces`, `.upgradeguard-data`, `coverage`, `dist`): transient or
 *   recursive artifacts.
 */
export const DEFAULT_COPY_EXCLUDE_DIRS = Object.freeze([
  'node_modules',
  '.git',
  '.tmp',
  'tmp',
  'temp',
  '.upgradeguard-tmp',
  'workspaces',
  '.upgradeguard-data',
  '.venv',
  'coverage',
  'dist',
]);

function isSubPath(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function buildRunFolderName() {
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `copy-${stamp}-${suffix}`;
}

/**
 * Create an isolated working copy of `targetPath` under `workspaceParentDir`.
 *
 * - Skips excluded directories listed in `excludeDirs`.
 * - Skips symbolic links (never follows links outside the target project).
 * - Removes any partial working copy if an error occurs during copying.
 * - Never modifies the original project.
 */
export async function createIsolatedWorkingCopy({
  targetPath,
  workspaceParentDir = DEFAULT_WORKSPACE_PARENT_DIR,
  excludeDirs = DEFAULT_COPY_EXCLUDE_DIRS,
} = {}) {
  const resolvedSource = path.resolve(targetPath);
  const resolvedParent = path.resolve(workspaceParentDir);
  const excludeSet = new Set(excludeDirs);

  const sourceStat = await fs.lstat(resolvedSource);
  if (sourceStat.isSymbolicLink()) {
    throw new Error(`Refusing to copy symbolic link target: ${resolvedSource}`);
  }

  const originalProjectDir = sourceStat.isFile()
    ? path.dirname(resolvedSource)
    : resolvedSource;

  const realSourceDir = await fs.realpath(originalProjectDir);
  await fs.mkdir(resolvedParent, { recursive: true });
  const realParent = await fs.realpath(resolvedParent);

  if (realParent === realSourceDir || isSubPath(realSourceDir, realParent)) {
    throw new Error(
      'Refusing to create a working copy inside the target project directory.',
    );
  }

  const workingCopyPath = path.join(realParent, buildRunFolderName());
  const skippedDirs = [];
  const skippedSymlinks = [];
  let filesCopied = 0;

  async function copyDirectory(srcDir, destDir, relPrefix) {
    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const srcEntryPath = path.join(srcDir, entry.name);
      const destEntryPath = path.join(destDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      // Never follow symlinks when creating the isolated working copy.
      const stat = await fs.lstat(srcEntryPath);
      if (stat.isSymbolicLink()) {
        skippedSymlinks.push(relPath);
        continue;
      }

      if (stat.isDirectory()) {
        if (excludeSet.has(entry.name)) {
          skippedDirs.push(relPath);
          continue;
        }
        await copyDirectory(srcEntryPath, destEntryPath, relPath);
        continue;
      }

      if (stat.isFile()) {
        await fs.copyFile(srcEntryPath, destEntryPath);
        filesCopied += 1;
      }
    }
  }

  try {
    await fs.mkdir(workingCopyPath, { recursive: true });
    if (sourceStat.isFile()) {
      const fileName = path.basename(resolvedSource);
      await fs.copyFile(resolvedSource, path.join(workingCopyPath, fileName));
      filesCopied = 1;
    } else {
      await copyDirectory(resolvedSource, workingCopyPath, '');
    }
  } catch (error) {
    // Ensure a failed copy does not leave behind a partial, misleading workspace.
    await fs.rm(workingCopyPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    originalProjectPath: resolvedSource,
    originalProjectDir,
    workingCopyPath,
    filesCopied,
    excludePolicy: [...excludeDirs],
    skippedDirs,
    skippedSymlinks,
  };
}
