import fs from 'node:fs';

export function canRead(filePath) {
  try {
    fs.accessSync(filePath, fs.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function listDirs(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  return entries.map((entry) => `${entry.path}:${entry.name}`);
}

export function checkFlag(ok) {
  process.assert(ok, 'expected truthy');
}
