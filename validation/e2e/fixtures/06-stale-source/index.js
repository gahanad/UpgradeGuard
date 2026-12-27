import fs from 'node:fs';

export function hasFile(target) {
  fs.accessSync(target, fs.F_OK);
  return true;
}
