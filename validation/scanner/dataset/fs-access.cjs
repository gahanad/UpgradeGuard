const fileApi = require('node:fs');

function checkFile(target) {
  fileApi.accessSync(target, fileApi.F_OK);
}

function checkComputed(target) {
  fileApi.accessSync(target, fileApi['X_OK']);
}

function checkViaParam(fsApi, target) {
  fsApi.accessSync(target, fsApi.X_OK);
}

function callIndirect(target) {
  checkViaParam(fileApi, target);
}

module.exports = { checkFile, checkComputed, callIndirect };
