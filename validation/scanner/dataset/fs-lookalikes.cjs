const flags = { F_OK: 0, R_OK: 4 };

function readCustomFlags() {
  return flags.F_OK + flags.R_OK;
}

function shadowedFsParam(fs) {
  return fs.F_OK;
}

module.exports = { readCustomFlags, shadowedFsParam };
