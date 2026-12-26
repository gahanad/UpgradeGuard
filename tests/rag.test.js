import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  DEFAULT_COLLECTION_NAME,
  checkChromaHeartbeat,
  createChromaClient,
  createDefaultEmbeddingFunction,
  getKnowledgeCollection,
} from '../src/rag/chromaClient.js';
import { chunkDocuments } from '../src/rag/chunkDocuments.js';
import { formatEvidence } from '../src/rag/formatEvidence.js';
import { ingestKnowledge } from '../src/rag/ingestKnowledge.js';
import { loadKnowledgeRecords } from '../src/rag/loadKnowledge.js';
import { retrieveKnowledge } from '../src/rag/retrieveKnowledge.js';

const client = createChromaClient();
const embeddingFunction = createDefaultEmbeddingFunction();

describe('knowledge loading and chunking', () => {
  it('loads all four verified migration records with official nodejs.org URLs', async () => {
    const records = await loadKnowledgeRecords();
    assert.equal(records.length, 4);

    const ruleIds = records.map((r) => r.ruleId).sort();
    assert.deepEqual(ruleIds, ['DEP0100', 'DEP0176', 'DEP0178', 'DEP0194']);

    for (const record of records) {
      assert.ok(
        record.officialSourceUrl.startsWith('https://nodejs.org/api/deprecations.html#DEP'),
        `Expected official URL for ${record.ruleId}`,
      );
      assert.ok(record.officialSourceName);
      assert.ok(record.verifiedAt);
    }

    const dep0176 = records.find((r) => r.ruleId === 'DEP0176');
    assert.equal(dep0176.removedIn, null);
    assert.match(dep0176.description, /NOT removed/i);

    const dep0194 = records.find((r) => r.ruleId === 'DEP0194');
    assert.match(dep0194.introducedDeprecation, /22\.17/);
    assert.match(dep0194.removedIn, /24\.2/);
  });

  it('produces unique deterministic chunk IDs preserving rule metadata and version info', async () => {
    const records = await loadKnowledgeRecords();
    const chunks = chunkDocuments(records);

    assert.ok(chunks.length >= 4);
    const ids = new Set(chunks.map((c) => c.id));
    assert.equal(ids.size, chunks.length);

    for (const chunk of chunks) {
      assert.ok(chunk.metadata.ruleId);
      assert.ok(chunk.metadata.officialSourceUrl.startsWith('https://nodejs.org/'));
      assert.ok(chunk.text.includes(chunk.metadata.ruleId));
      assert.ok(chunk.text.includes(chunk.metadata.affectedFrom));
    }
  });
});

describe('live ChromaDB RAG pipeline', () => {
  before(async () => {
    // Fail clearly if the local Chroma server is not running.
    await checkChromaHeartbeat(client);
  });

  it('ingests records into node_upgrade_knowledge and avoids duplicates on repeated runs', async () => {
    const first = await ingestKnowledge({
      client,
      embeddingFunction,
      collectionName: DEFAULT_COLLECTION_NAME,
    });
    assert.equal(first.recordsLoaded, 4);
    assert.ok(first.chunksUpserted >= 4);
    assert.equal(first.totalInCollection, first.chunksUpserted);

    const second = await ingestKnowledge({
      client,
      embeddingFunction,
      collectionName: DEFAULT_COLLECTION_NAME,
    });
    assert.equal(second.totalInCollection, first.totalInCollection);

    const collection = await getKnowledgeCollection({
      client,
      embeddingFunction,
      collectionName: DEFAULT_COLLECTION_NAME,
    });
    assert.equal(await collection.count(), first.totalInCollection);
  });

  it('retrieves DEP0100 documentation for a DEP0100 scanner finding', async () => {
    const result = await retrieveKnowledge(
      {
        ruleId: 'DEP0100',
        matchedCode: 'process.assert(true)',
        filePath: 'index.js',
        line: 12,
      },
      { client, embeddingFunction },
    );

    assert.equal(result.status, 'matched');
    assert.ok(result.matches.length >= 1);
    for (const match of result.matches) {
      assert.equal(match.metadata.ruleId, 'DEP0100');
      assert.equal(
        match.metadata.officialSourceUrl,
        'https://nodejs.org/api/deprecations.html#DEP0100',
      );
    }
    assert.match(result.matches[0].document, /v23\.0\.0/);
  });

  it('retrieves DEP0178 documentation for a DEP0178 scanner finding', async () => {
    const result = await retrieveKnowledge(
      {
        ruleId: 'DEP0178',
        matchedCode: 'dirent.path',
        filePath: 'index.js',
        line: 8,
      },
      { client, embeddingFunction },
    );

    assert.equal(result.status, 'matched');
    assert.equal(result.matches[0].metadata.ruleId, 'DEP0178');
    assert.match(result.matches[0].document, /parentPath/);
    assert.match(result.matches[0].document, /v24\.0\.0/);
  });

  it('retrieves DEP0178 for a natural-language query about dirent path removal', async () => {
    const result = await retrieveKnowledge(
      'Why was dirent path removed in Node.js 24 and what replaces it?',
      { client, embeddingFunction },
    );

    assert.equal(result.status, 'matched');
    assert.equal(result.matches[0].metadata.ruleId, 'DEP0178');
    assert.match(result.matches[0].document, /parentPath/);
  });

  it('describes DEP0176 as runtime-deprecated and NOT removed in Node.js 24', async () => {
    const result = await retrieveKnowledge(
      {
        ruleId: 'DEP0176',
        matchedCode: 'fs.F_OK',
        filePath: 'index.js',
        line: 13,
      },
      { client, embeddingFunction },
    );

    assert.equal(result.status, 'matched');
    const match = result.matches[0];
    assert.equal(match.metadata.ruleId, 'DEP0176');
    assert.equal(match.metadata.isRemoved, false);
    assert.equal(match.metadata.removedIn, '');
    assert.match(match.document, /NOT removed/i);
    assert.match(match.document, /fs\.constants/);

    const formatted = formatEvidence(result);
    assert.match(formatted, /runtime-deprecated \(NOT removed\)/i);
  });

  it('preserves DEP0194 version history (v22.17 deprecation and v24.2 removal)', async () => {
    const result = await retrieveKnowledge(
      {
        ruleId: 'DEP0194',
        matchedCode: 'stream.priority({ weight: 16 })',
        filePath: 'http2Client.mjs',
        line: 24,
      },
      { client, embeddingFunction },
    );

    assert.equal(result.status, 'matched');
    const match = result.matches[0];
    assert.equal(match.metadata.ruleId, 'DEP0194');
    assert.match(match.metadata.introducedDeprecation, /22\.17/);
    assert.match(match.metadata.removedIn, /24\.2/);
    assert.match(match.document, /22\.17/);
    assert.match(match.document, /24\.2/);
  });

  it('returns no_match for an unrelated natural-language query or unknown ruleId', async () => {
    const unrelated = await retrieveKnowledge(
      'Best recipe for baking sourdough bread with rosemary and garlic',
      { client, embeddingFunction },
    );
    assert.equal(unrelated.status, 'no_match');
    assert.equal(unrelated.matches.length, 0);

    const unknownRule = await retrieveKnowledge(
      {
        ruleId: 'DEP9999',
        matchedCode: 'process.assert(true)',
      },
      { client, embeddingFunction },
    );
    assert.equal(unknownRule.status, 'no_match');
    assert.equal(unknownRule.matches.length, 0);
  });
});
