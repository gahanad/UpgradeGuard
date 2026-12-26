const fileSystem = require('node:fs');

function checkReadable(target, dirent) {
  fileSystem.accessSync(target, fileSystem.R_OK);
  process.assert(Boolean(target));
  return dirent.path;
}

module.exports = { checkReadable };
