const fs = require('node:fs');

function formatDirent(d) {
  return d.path;
}

function walkIndirect(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.map(formatDirent);
}

module.exports = { walkIndirect };
