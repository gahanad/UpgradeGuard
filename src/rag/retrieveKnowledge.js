import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_COLLECTION_NAME,
  createChromaClient,
  createDefaultEmbeddingFunction,
  getKnowledgeCollection,
  withChromaTimeout,
} from './chromaClient.js';
import { formatEvidence } from './formatEvidence.js';

/**
 * Maximum vector distance allowed for unfiltered natural-language queries
 * to be treated as relevant evidence (empirically calibrated with ChromaDB v1.5.9
 * and 384-dim @chroma-core/default-embed vectors: relevant ~0.25–0.35, unrelated ~0.95–1.00).
 * Queries beyond this threshold return status: "no_match".
 */
export const DEFAULT_MAX_DISTANCE = 0.65;

function buildQueryText(input) {
  if (typeof input === 'string') {
    return input.trim();
  }

  const parts = [];
  if (input.ruleId) {
    parts.push(input.ruleId);
  }
  if (input.title) {
    parts.push(input.title);
  }
  if (input.matchedCode) {
    parts.push(input.matchedCode);
  }
  if (input.message) {
    parts.push(input.message);
  }

  return parts.join(' ').trim();
}

function normalizeQueryResults(rawResult) {
  const ids = rawResult.ids?.[0] ?? [];
  const documents = rawResult.documents?.[0] ?? [];
  const metadatas = rawResult.metadatas?.[0] ?? [];
  const distances = rawResult.distances?.[0] ?? [];

  const matches = [];
  for (let i = 0; i < ids.length; i += 1) {
    matches.push({
      id: ids[i],
      document: documents[i] ?? '',
      metadata: metadatas[i] ?? {},
      distance: typeof distances[i] === 'number' ? distances[i] : null,
    });
  }

  return matches;
}

/**
 * Retrieve verified Node.js migration evidence for a scanner finding
 * or a natural-language query.
 *
 * When `finding.ruleId` is supplied, strict `where: { ruleId }` metadata
 * filtering prevents semantically similar but unrelated rules from being
 * returned as proof for the finding.
 *
 * @param {object|string} input - Scanner finding object or query string
 * @param {object} [options]
 * @param {number} [options.nResults=3]
 * @param {number} [options.maxDistance=DEFAULT_MAX_DISTANCE]
 * @param {string} [options.collectionName]
 * @param {object} [options.client]
 * @param {object} [options.embeddingFunction]
 * @returns {Promise<{
 *   status: 'matched'|'no_match',
 *   query: { ruleId: string|null, queryText: string },
 *   matches: Array<object>,
 *   message: string|null
 * }>}
 */
export async function retrieveKnowledge(input, options = {}) {
  const isObject = input !== null && typeof input === 'object';
  const ruleId = isObject && input.ruleId ? String(input.ruleId).trim() : null;
  const queryText = buildQueryText(input);
  const nResults = options.nResults ?? 3;
  const maxDistance = options.maxDistance ?? DEFAULT_MAX_DISTANCE;

  if (!queryText && !ruleId) {
    return {
      status: 'no_match',
      query: { ruleId: null, queryText: '' },
      matches: [],
      message: 'Empty query provided.',
    };
  }

  const collection = await withChromaTimeout(
    getKnowledgeCollection({
      client: options.client ?? createChromaClient(),
      collectionName: options.collectionName ?? DEFAULT_COLLECTION_NAME,
      embeddingFunction:
        options.embeddingFunction ?? createDefaultEmbeddingFunction(),
    }),
    'ChromaDB getOrCreateCollection',
    options.timeoutMs,
  );

  const totalCount = await withChromaTimeout(
    collection.count(),
    'ChromaDB collection.count',
    options.timeoutMs,
  );
  if (totalCount === 0) {
    return {
      status: 'no_match',
      query: { ruleId, queryText },
      matches: [],
      message: 'Knowledge collection is empty. Run npm run rag:ingest first.',
    };
  }

  const effectiveQueryText = queryText || ruleId;
  const queryArgs = {
    queryTexts: [effectiveQueryText],
    nResults: Math.min(nResults, totalCount),
    ...(ruleId ? { where: { ruleId } } : {}),
  };

  const rawResult = await withChromaTimeout(
    collection.query(queryArgs),
    'ChromaDB collection.query',
    options.timeoutMs,
  );
  const allMatches = normalizeQueryResults(rawResult);

  if (allMatches.length === 0) {
    return {
      status: 'no_match',
      query: { ruleId, queryText: effectiveQueryText },
      matches: [],
      message: ruleId
        ? `No verified migration documentation found for rule ${ruleId}.`
        : 'No matching migration documentation found.',
    };
  }

  // When ruleId is provided, metadata filtering guarantees rule relevance.
  // For open natural-language queries, enforce a distance threshold so
  // unrelated queries are not falsely presented as confirmed evidence.
  const filteredMatches = ruleId
    ? allMatches.filter((m) => m.metadata?.ruleId === ruleId)
    : allMatches.filter(
        (m) => m.distance === null || m.distance <= maxDistance,
      );

  if (filteredMatches.length === 0) {
    return {
      status: 'no_match',
      query: { ruleId, queryText: effectiveQueryText },
      matches: [],
      message:
        'Retrieved candidates were not semantically close enough to serve as verified evidence.',
    };
  }

  return {
    status: 'matched',
    query: { ruleId, queryText: effectiveQueryText },
    matches: filteredMatches,
    message: ruleId
      ? `Filtered strictly by ruleId=${ruleId}.`
      : 'Semantic vector search across all verified rules.',
  };
}

function parseCliInput(argv) {
  const raw = argv.join(' ').trim();
  if (!raw) {
    return null;
  }

  if (/^DEP\d{4}$/i.test(raw)) {
    const ruleId = raw.toUpperCase();
    return { ruleId, matchedCode: '' };
  }

  return raw;
}

async function runCli() {
  const input = parseCliInput(process.argv.slice(2));
  if (!input) {
    console.log(
      [
        'UpgradeGuard RAG Query CLI',
        '',
        'Usage:',
        '  npm run rag:query -- DEP0178',
        '  npm run rag:query -- "dirent path removed in node 24"',
      ].join('\n'),
    );
    return;
  }

  try {
    const result = await retrieveKnowledge(input);
    console.log(formatEvidence(result));
  } catch (error) {
    console.error(`RAG query failed: ${error.message}`);
    console.error('  Why:  The local ChromaDB server may not be running or reachable.');
    console.error(
      '  Next: Start ChromaDB with "npm run rag:serve" (Windows) or ".venv/bin/chroma run --path ./knowledge/chroma-data --host 127.0.0.1 --port 8000" (POSIX), and ensure "npm run rag:ingest" has been run.',
    );
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  runCli();
}
