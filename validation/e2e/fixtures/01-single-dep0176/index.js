import fs from 'node:fs';

export function fileExists(filePath) {
  try {
    fs.accessSync(filePath, fs.F_OK);
    return true;
  } catch {
    return false;
  }
}
