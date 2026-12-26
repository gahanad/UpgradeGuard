import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_RECORDS_DIR = path.resolve(
  __dirname,
  '../../knowledge/node-22-to-24/records',
);

const REQUIRED_FIELDS = [
  'ruleId',
  'title',
  'description',
  'affectedApi',
  'introducedDeprecation',
  'affectedFrom',
  'severity',
  'migrationGuidance',
  'examples',
  'officialSourceUrl',
  'officialSourceName',
  'sourceVersion',
  'verifiedAt',
];

function validateRecord(record, filePath) {
  for (const field of REQUIRED_FIELDS) {
    if (record[field] === undefined || record[field] === null || record[field] === '') {
      throw new Error(`Knowledge record ${filePath} is missing required field "${field}".`);
    }
  }
  if (!('removedIn' in record)) {
    throw new Error(
      `Knowledge record ${filePath} must explicitly define "removedIn" (string or null).`,
    );
  }
  if (
    typeof record.officialSourceUrl !== 'string' ||
    !record.officialSourceUrl.startsWith('https://nodejs.org/')
  ) {
    throw new Error(
      `Knowledge record ${filePath} must use an official https://nodejs.org/ source URL.`,
    );
  }
}

/**
 * Load and validate structured Node.js migration JSON records.
 *
 * @param {string} [recordsDir]
 * @returns {Promise<Array<object>>}
 */
export async function loadKnowledgeRecords(recordsDir = DEFAULT_RECORDS_DIR) {
  const entries = await fs.readdir(recordsDir, { withFileTypes: true });
  const jsonFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const records = [];

  for (const fileName of jsonFiles) {
    const fullPath = path.join(recordsDir, fileName);
    const raw = await fs.readFile(fullPath, 'utf8');
    const parsed = JSON.parse(raw);
    validateRecord(parsed, fullPath);
    records.push(parsed);
  }

  return records;
}
