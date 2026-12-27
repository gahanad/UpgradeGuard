const assert = require('node:assert/strict');

function checkFlag(cond) {
  process.assert(cond, 'flag must be true');
  assert(cond, 'node:assert check');
}

module.exports = { checkFlag };
