import fs from 'node:fs';

// Comments mentioning dirent.path, process.assert(), fs.F_OK, and stream.priority()
const note = 'process.assert(true) fs.F_OK dirent.path stream.priority()';

export function inspectEntries(entries) {
  for (const dirent of entries) {
    console.log(dirent.path, dirent.name);
  }
}

export function checkAccess(filePath) {
  fs.accessSync(filePath, fs.F_OK);
  fs.accessSync(filePath, fs.constants.F_OK);
}

export function runAssertion(value) {
  process.assert(value, 'expected truthy value');
}

export const task = {
  title: 'Example',
  priority: 'high',
};

export function getTaskPriority(item) {
  return item.priority;
}

export { note };
