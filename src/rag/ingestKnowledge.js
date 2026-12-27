import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_COLLECTION_NAME,
  createChromaClient,
  createDefaultEmbeddingFunction,
  getKnowledgeCollection,
} from './chromaClient.js';
import { chunkDocuments } from './chunkDocuments.js';
import { DEFAULT_RECORDS_DIR, loadKnowledgeRecords } from './loadKnowledge.js';

/**
 * Load verified migration records, chunk them, generate embeddings via
 * @chroma-core/default-embed, and upsert them deterministically into Chroma.
 *
 * Re-running ingestion updates existing chunk IDs rather than creating duplicates.
 */
export async function ingestKnowledge({
  recordsDir = DEFAULT_RECORDS_DIR,
  collectionName = DEFAULT_COLLECTION_NAME,
  client = createChromaClient(),
  embeddingFunction = createDefaultEmbeddingFunction(),
} = {}) {
  const records = await loadKnowledgeRecords(recordsDir);
  const chunks = chunkDocuments(records);

  const collection = await getKnowledgeCollection({
    client,
    collectionName,
    embeddingFunction,
  });

  if (chunks.length > 0) {
    await collection.upsert({
      ids: chunks.map((chunk) => chunk.id),
      documents: chunks.map((chunk) => chunk.text),
      metadatas: chunks.map((chunk) => chunk.metadata),
    });
  }

  const totalCount = await collection.count();

  return {
    collectionName,
    recordsLoaded: records.length,
    chunksUpserted: chunks.length,
    totalInCollection: totalCount,
    ids: chunks.map((chunk) => chunk.id),
  };
}

async function runCli() {
  try {
    const summary = await ingestKnowledge();
    console.log('UpgradeGuard RAG Ingestion Complete');
    console.log('===================================');
    console.log(`Collection:          ${summary.collectionName}`);
    console.log(`Records loaded:      ${summary.recordsLoaded}`);
    console.log(`Chunks upserted:     ${summary.chunksUpserted}`);
    console.log(`Total in collection: ${summary.totalInCollection}`);
    console.log(`Chunk IDs:           ${summary.ids.join(', ')}`);
  } catch (error) {
    console.error(`RAG ingestion failed: ${error.message}`);
    console.error('  Why:  The local ChromaDB server may not be running or reachable.');
    console.error(
      '  Next: Start ChromaDB with "npm run rag:serve" (Windows) or ".venv/bin/chroma run --path ./knowledge/chroma-data --host 127.0.0.1 --port 8000" (POSIX), then re-run "npm run rag:ingest".',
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
