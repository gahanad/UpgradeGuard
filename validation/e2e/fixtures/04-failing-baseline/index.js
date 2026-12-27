import fs from 'node:fs';

export function checkAccess(filePath) {
  fs.accessSync(filePath, fs.F_OK);
  return true;
}
