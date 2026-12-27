import fs, { R_OK } from 'node:fs';
import fsp from 'node:fs/promises';

export function checkNamedImport(target) {
  fs.accessSync(target, R_OK);
}

export function checkModernConstants(target) {
  fs.accessSync(target, fs.constants.F_OK | fs.constants.R_OK);
}

export async function checkPromisesConstants(target) {
  await fsp.access(target, fsp.constants.W_OK);
}

export function readDirentParentPath(entry) {
  return entry.parentPath;
}

export function definePathObject() {
  const info = { path: '/tmp' };
  return info.name;
}
