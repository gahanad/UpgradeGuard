import { DefaultEmbeddingFunction } from '@chroma-core/default-embed';
import { ChromaClient } from 'chromadb';

export const DEFAULT_COLLECTION_NAME = 'node_upgrade_knowledge';
export const DEFAULT_CHROMA_DATA_DIR = 'knowledge/chroma-data';
export const DEFAULT_CHROMA_HOST = process.env.CHROMA_HOST || '127.0.0.1';
export const DEFAULT_CHROMA_PORT = Number(process.env.CHROMA_PORT || 8000);
export const DEFAULT_CHROMA_SSL = process.env.CHROMA_SSL === 'true';
export const DEFAULT_CHROMA_TIMEOUT_MS = Number(
  process.env.CHROMA_TIMEOUT_MS || 15_000,
);

/**
 * Bound an async Chroma operation with a clean, cleared timeout timer so
 * stalled local connections fail fast instead of hanging indefinitely.
 */
export async function withChromaTimeout(
  promise,
  label = 'ChromaDB operation',
  timeoutMs = DEFAULT_CHROMA_TIMEOUT_MS,
) {
  let timer = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Create a local ChromaDB JS client configured via options or env vars.
 * Never requires Chroma Cloud or API keys.
 */
export function createChromaClient(options = {}) {
  return new ChromaClient({
    host: options.host ?? DEFAULT_CHROMA_HOST,
    port: options.port ?? DEFAULT_CHROMA_PORT,
    ssl: options.ssl ?? DEFAULT_CHROMA_SSL,
  });
}

/**
 * Instantiate the local default embedding function (@chroma-core/default-embed).
 * Uses the local ONNX/Transformers MiniLM model (384-dimensional vectors).
 */
export function createDefaultEmbeddingFunction() {
  return new DefaultEmbeddingFunction();
}

/**
 * Get or create the persistent migration knowledge collection in Chroma.
 */
export async function getKnowledgeCollection({
  client = createChromaClient(),
  collectionName = DEFAULT_COLLECTION_NAME,
  embeddingFunction = createDefaultEmbeddingFunction(),
} = {}) {
  return client.getOrCreateCollection({
    name: collectionName,
    embeddingFunction,
    metadata: {
      description: 'Verified official Node.js 22 -> 24 upgrade migration knowledge',
    },
  });
}

/**
 * Verify that the local Chroma server is reachable.
 */
export async function checkChromaHeartbeat(client = createChromaClient()) {
  return client.heartbeat();
}
