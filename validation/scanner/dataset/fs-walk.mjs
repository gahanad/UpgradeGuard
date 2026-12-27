import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function listSyncWithDirent(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    results.push(path.join(entry.path, entry.name));
  }
  return results;
}

export async function listAsyncWithDirent(dir) {
  const items = await fsp.readdir(dir, { withFileTypes: true });
  return items.map((item) => item.path);
}
