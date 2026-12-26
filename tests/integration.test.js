import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import {
  analyzeProject,
  formatAnalysisReport,
} from '../src/core/analyzeProject.js';
import { CONFIDENCE, SEVERITY } from '../src/core/finding.js';
import { getNode22To24Rules } from '../src/plugins/node/nodeRules.js';
import {
  checkChromaHeartbeat,
  createChromaClient,
  createDefaultEmbeddingFunction,
} from '../src/rag/chromaClient.js';
import { ingestKnowledge } from '../src/rag/ingestKnowledge.js';
import { scanFile } from '../src/scanner/scanProject.js';

const tempDirs = [];

async function createTempFile(filename, content) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-int-'));
  tempDirs.push(dir);
  const fullPath = path.join(dir, filename);
  await fs.writeFile(fullPath, content, 'utf8');
  return { dir, fullPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('DEP0178 withFileTypes Dirent heuristic', () => {
  it('promotes .path from fs.readdirSync(..., { withFileTypes: true }) for...of to confirmed', async () => {
    const code = [
      "import fs from 'node:fs';",
      'const entries = fs.readdirSync(".", { withFileTypes: true });',
      'for (const entry of entries) {',
      '  console.log(entry.path);',
      '}',
    ].join('\n');

    const { dir, fullPath } = await createTempFile('sync-dirent.mjs', code);
    const { findings, error } = await scanFile(fullPath, getNode22To24Rules(), dir);
    assert.equal(error, null);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, 'DEP0178');
    assert.equal(findings[0].confidence, CONFIDENCE.CONFIRMED);
    assert.equal(findings[0].severity, SEVERITY.ERROR);
    assert.equal(findings[0].line, 4);
  });

  it('promotes .path from fsPromises.readdir(..., { withFileTypes: true }).forEach and callback readdir to confirmed', async () => {
    const code = [
      "import fsp from 'node:fs/promises';",
      "import fs from 'node:fs';",
      'const items = await fsp.readdir(".", { withFileTypes: true });',
      'items.forEach((d) => console.log(d.path));',
      'fs.readdir(".", { withFileTypes: true }, (err, list) => {',
      '  console.log(list[0].path);',
      '});',
    ].join('\n');

    const { dir, fullPath } = await createTempFile('async-dirent.mjs', code);
    const { findings, error } = await scanFile(fullPath, getNode22To24Rules(), dir);
    assert.equal(error, null);
    assert.equal(findings.length, 2);
    assert.ok(findings.every((f) => f.confidence === CONFIDENCE.CONFIRMED));
    assert.deepEqual(
      findings.map((f) => f.line),
      [4, 6],
    );
  });

  it('keeps unknown receivers and withFileTypes: false as potential', async () => {
    const code = [
      "import fs from 'node:fs';",
      'const names = fs.readdirSync(".", { withFileTypes: false });',
      'for (const item of names) {',
      '  console.log(item.path);',
      '}',
      'console.log(req.path);',
    ].join('\n');

    const { dir, fullPath } = await createTempFile('potential-path.mjs', code);
    const { findings, error } = await scanFile(fullPath, getNode22To24Rules(), dir);
    assert.equal(error, null);
    assert.equal(findings.length, 2);
    assert.ok(findings.every((f) => f.confidence === CONFIDENCE.POTENTIAL));
    assert.ok(findings.every((f) => f.severity === SEVERITY.WARNING));
  });
});

describe('scanner-to-RAG orchestration', () => {
  const client = createChromaClient();
  const embeddingFunction = createDefaultEmbeddingFunction();

  before(async () => {
    await checkChromaHeartbeat(client);
    await ingestKnowledge({ client, embeddingFunction });
  });

  it('attaches verified official Chroma evidence to scanner findings while preserving fields', async () => {
    const result = await analyzeProject({
      targetDir: path.resolve('fixtures/sample-project'),
      includeDependencies: true,
      ragOptions: { client, embeddingFunction },
    });

    assert.equal(result.ragStatus, 'ok');
    assert.equal(result.ragError, null);
    assert.ok(result.findings.length >= 4);

    for (const finding of result.findings) {
      assert.ok(finding.filePath);
      assert.ok(finding.line >= 1);
      assert.ok(finding.confidence);
      assert.ok(finding.sourceUrl.startsWith('https://nodejs.org/'));
      assert.equal(finding.evidence.status, 'matched');
      assert.equal(
        finding.evidence.matches[0].metadata.ruleId,
        finding.ruleId,
      );
      assert.equal(
        finding.evidence.matches[0].metadata.officialSourceUrl,
        finding.sourceUrl,
      );
    }

    const dep0176 = result.findings.find((f) => f.ruleId === 'DEP0176');
    assert.equal(dep0176.evidence.removedIn, null);

    const dep0194 = result.findings.find((f) => f.ruleId === 'DEP0194');
    assert.equal(dep0194.evidence.removedIn, 'v24.2.0');
    assert.match(dep0194.evidence.introducedDeprecation, /v22\.17\.0/);

    const report = formatAnalysisReport(result);
    assert.match(report, /RAG status:\s+ok/);
    assert.match(report, /Evidence: MATCHED/);
    assert.match(report, /Dependency Compatibility Report \(Advisory\)/);
  });

  it('reports unavailable evidence without fabricating anything when Chroma fails', async () => {
    const result = await analyzeProject({
      targetDir: path.resolve('fixtures/sample-project'),
      retrieveFn: async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:8000');
      },
    });

    assert.equal(result.ragStatus, 'unavailable');
    assert.match(result.ragError, /ECONNREFUSED/);
    assert.ok(result.findings.length > 0);
    for (const finding of result.findings) {
      assert.equal(finding.evidence.status, 'unavailable');
      assert.deepEqual(finding.evidence.matches, []);
      assert.match(finding.evidence.message, /unavailable/i);
    }

    const report = formatAnalysisReport(result);
    assert.match(report, /RAG status:\s+unavailable/);
    assert.match(report, /Evidence: UNAVAILABLE/);
  });
});
