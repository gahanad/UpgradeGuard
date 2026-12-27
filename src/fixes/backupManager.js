import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_BACKUP_PARENT_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/backups',
);

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function buildBackupFolderName() {
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `backup-${stamp}-${suffix}`;
}

/**
 * Create a unique, verified backup containing ONLY the files that will be
 * modified by final application. Never overwrites an existing backup.
 *
 * @param {object} params
 * @param {string} params.originalProjectDir
 * @param {Array<{ normalizedRelPath: string, fullPath: string, originalBuffer: Buffer, originalHash: string, mode: number }>} params.files
 * @param {string} [params.backupParentDir]
 * @param {Function} [params.writeFileFn] - Injectable for failure testing
 * @param {Function} [params.readFileFn] - Injectable for verification failure testing
 */
export async function createVerifiedBackup({
  originalProjectDir,
  files,
  backupParentDir = DEFAULT_BACKUP_PARENT_DIR,
  writeFileFn = fs.writeFile,
  readFileFn = fs.readFile,
} = {}) {
  const resolvedParent = path.resolve(backupParentDir);
  await fs.mkdir(resolvedParent, { recursive: true });

  const backupDir = path.join(resolvedParent, buildBackupFolderName());
  // Use recursive: false so we can never accidentally reuse or overwrite an existing backup dir.
  await fs.mkdir(backupDir, { recursive: false });

  const manifestFiles = [];

  try {
    for (const file of files) {
      const backupFilePath = path.join(backupDir, 'files', file.normalizedRelPath);
      await fs.mkdir(path.dirname(backupFilePath), { recursive: true });
      await writeFileFn(backupFilePath, file.originalBuffer, { mode: file.mode });

      // Verify backup contents match the exact original hash before proceeding.
      const verifyBuf = await readFileFn(backupFilePath);
      const backupHash = sha256Buffer(verifyBuf);
      if (backupHash !== file.originalHash) {
        throw new Error(
          `Backup verification hash mismatch for "${file.normalizedRelPath}" (expected ${file.originalHash}, got ${backupHash}).`,
        );
      }

      manifestFiles.push({
        filePath: file.normalizedRelPath,
        backupRelativePath: path.posix.join('files', file.normalizedRelPath),
        originalSha256: file.originalHash,
        mode: file.mode,
        size: file.originalBuffer.length,
      });
    }

    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      originalProjectDir: path.resolve(originalProjectDir),
      files: manifestFiles,
    };

    const manifestPath = path.join(backupDir, 'manifest.json');
    await writeFileFn(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    return {
      ok: true,
      backupDir,
      manifestPath,
      manifest,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      backupDir,
      manifestPath: null,
      manifest: null,
      error: error.message,
    };
  }
}

function isStrictSubPath(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Restore modified files from a verified backup directory and re-verify
 * every restored file's SHA-256 hash against the backup manifest.
 *
 * Never claims success unless every restored file's hash matches.
 */
export async function rollbackFromBackup({
  originalProjectDir,
  backupDir,
  modifiedRelPaths,
  manifest,
  writeFileFn = fs.writeFile,
  renameFn = fs.rename,
  readFileFn = fs.readFile,
} = {}) {
  const byPath = new Map((manifest?.files ?? []).map((f) => [f.filePath, f]));
  const restored = [];
  const failed = [];

  for (const relPath of modifiedRelPaths) {
    const entry = byPath.get(relPath);
    if (!entry) {
      failed.push({ filePath: relPath, reason: 'Missing backup manifest entry.' });
      continue;
    }

    if (
      !entry.backupRelativePath ||
      typeof entry.backupRelativePath !== 'string' ||
      entry.backupRelativePath.includes('\0') ||
      path.isAbsolute(entry.backupRelativePath) ||
      !isStrictSubPath(backupDir, path.resolve(backupDir, entry.backupRelativePath))
    ) {
      failed.push({ filePath: relPath, reason: 'Invalid backup manifest path (escapes backup directory).' });
      continue;
    }

    if (
      !relPath ||
      typeof relPath !== 'string' ||
      relPath.includes('\0') ||
      path.isAbsolute(relPath) ||
      /^[A-Za-z]:/.test(relPath) ||
      !isStrictSubPath(originalProjectDir, path.resolve(originalProjectDir, relPath))
    ) {
      failed.push({ filePath: relPath, reason: 'Invalid restore target path (escapes original project directory).' });
      continue;
    }

    const backupFilePath = path.resolve(backupDir, entry.backupRelativePath);
    const targetFilePath = path.resolve(originalProjectDir, relPath);
    const tempPath = path.join(
      path.dirname(targetFilePath),
      `.upgradeguard-rollback-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );

    try {
      const backupBuf = await readFileFn(backupFilePath);
      await writeFileFn(tempPath, backupBuf, { mode: entry.mode });
      await renameFn(tempPath, targetFilePath);

      const restoredBuf = await readFileFn(targetFilePath);
      const restoredHash = sha256Buffer(restoredBuf);
      if (restoredHash !== entry.originalSha256) {
        failed.push({
          filePath: relPath,
          reason: `Restored file hash mismatch (expected ${entry.originalSha256}, got ${restoredHash}).`,
        });
        continue;
      }

      restored.push(relPath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      failed.push({ filePath: relPath, reason: error.message });
    }
  }

  return {
    ok: failed.length === 0,
    restored,
    failed,
  };
}
