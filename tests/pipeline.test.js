import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  analyzeProject,
  formatAnalysisReport,
} from '../src/core/analyzeProject.js';
import {
  LLMProviderError,
  createLlmProviderContract,
} from '../src/llm/llmProvider.js';

const tempDirs = [];

async function createTempProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-pipe-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

function makeEvidence(ruleId, overrides = {}) {
  const isDep0176 = ruleId === 'DEP0176';
  const id = `${ruleId}::chunk-0`;
  return {
    status: 'matched',
    message: `Filtered strictly by ruleId=${ruleId}.`,
    matches: [
      {
        id,
        document: isDep0176
          ? 'Rule: DEP0176 — fs.F_OK is runtime-deprecated (NOT removed in Node.js 24). Use fs.constants.F_OK.'
          : `Rule: ${ruleId} — Official migration evidence for ${ruleId}.`,
        metadata: {
          ruleId,
          title: `Official ${ruleId} record`,
          isRemoved: !isDep0176,
          removedIn: isDep0176 ? '' : 'v24.0.0',
          introducedDeprecation: isDep0176
            ? 'v20.8.0 (documentation-only); v24.0.0 (runtime deprecation)'
            : 'v23.0.0 (runtime deprecation)',
          affectedFrom: 'v24.0.0',
          officialSourceUrl: `https://nodejs.org/api/deprecations.html#${ruleId}`,
        },
        distance: 0.2,
      },
    ],
    ...overrides,
  };
}

function makeMockLlm(handler) {
  return createLlmProviderContract({
    name: 'mock-gemini',
    model: 'mock-flash',
    generateText: handler,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('full analysis pipeline (mocked scanner -> RAG -> LLM -> validation)', () => {
  it('completes scanner -> RAG -> LLM -> validation for multiple findings with separate evidence while preserving original metadata', async () => {
    const dir = await createTempProject({
      'app.mjs': [
        "import fs from 'node:fs';",
        'fs.accessSync("a", fs.F_OK);',
        'process.assert(true);',
      ].join('\n'),
      'package.json': JSON.stringify({
        name: 'pipe-demo',
        engines: { node: '>=18 <23' },
        dependencies: { 'legacy-pkg': '^1.0.0' },
      }),
      'package-lock.json': JSON.stringify({
        name: 'pipe-demo',
        lockfileVersion: 3,
        packages: {
          '': { name: 'pipe-demo' },
          'node_modules/legacy-pkg': {
            version: '1.0.0',
            engines: { node: '<24' },
          },
        },
      }),
    });

    const promptsSeen = [];
    const llmProvider = makeMockLlm(async (prompt) => {
      promptsSeen.push(prompt);
      if (prompt.includes('ruleId: DEP0176')) {
        return JSON.stringify({
          title: 'LLM title should not overwrite scanner title',
          severity: 'warning',
          explanation: 'fs.F_OK emits a runtime deprecation warning in Node.js 24.',
          impact: 'Still works in Node.js 24 with a warning.',
          suggestedFix: 'Use fs.constants.F_OK.',
          codeExample: 'fs.accessSync("a", fs.constants.F_OK);',
          confidence: 'confirmed',
          evidenceUsed: ['DEP0176::chunk-0'],
          limitations: ['Runtime warning suppression not checked statically.'],
        });
      }
      return JSON.stringify({
        title: 'process.assert removed',
        severity: 'error',
        explanation: 'process.assert() was removed in Node.js 23.',
        impact: 'Throws at runtime in Node.js 24.',
        suggestedFix: 'Import assert from node:assert.',
        codeExample: "import assert from 'node:assert';\nassert(true);",
        confidence: 'confirmed',
        evidenceUsed: ['DEP0100::chunk-0'],
        limitations: [],
      });
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async (finding) => makeEvidence(finding.ruleId),
      includeDependencies: true,
      enableAi: true,
      llmProvider,
      sourceNodeVersion: '22',
      targetNodeVersion: '24',
    });

    assert.equal(result.ragStatus, 'ok');
    assert.equal(result.aiStatus, 'ok');
    assert.equal(result.aiProvider, 'mock-gemini');
    assert.equal(result.aiModel, 'mock-flash');
    assert.equal(promptsSeen.length, 2);
    assert.equal(result.findings.length, 2);

    const dep0176 = result.findings.find((f) => f.ruleId === 'DEP0176');
    assert.equal(dep0176.filePath, 'app.mjs');
    assert.equal(dep0176.line, 2);
    assert.equal(dep0176.severity, 'warning');
    assert.equal(dep0176.confidence, 'confirmed');
    assert.equal(
      dep0176.title,
      'Direct fs access mode constant access is runtime-deprecated',
    );
    assert.equal(
      dep0176.sourceUrl,
      'https://nodejs.org/api/deprecations.html#DEP0176',
    );
    assert.equal(dep0176.aiAnalysis.status, 'completed');
    assert.deepEqual(dep0176.aiAnalysis.data.evidenceUsed, ['DEP0176::chunk-0']);

    const dep0100 = result.findings.find((f) => f.ruleId === 'DEP0100');
    assert.equal(dep0100.line, 3);
    assert.equal(dep0100.severity, 'error');
    assert.equal(dep0100.aiAnalysis.status, 'completed');
    assert.deepEqual(dep0100.aiAnalysis.data.evidenceUsed, ['DEP0100::chunk-0']);

    // Dependency advisories remain intact.
    assert.equal(result.dependencies.findings.length, 2);
    assert.ok(result.dependencies.findings.every((f) => f.advisory === true));

    const report = formatAnalysisReport(result);
    assert.match(report, /\[STATIC\] \[DEP0176\]/);
    assert.match(report, /AI Analysis \(mock-gemini\/mock-flash — advisory, NOT automatically verified\)/);
    assert.match(report, /unverified suggestion/);
    assert.match(report, /Evidence Refs: DEP0176::chunk-0/);
    assert.match(report, /Evidence Refs: DEP0100::chunk-0/);
    assert.match(report, /Dependency Compatibility Report \(Advisory\)/);
    assert.match(report, /legacy-pkg/);
  });

  it('skips LLM when RAG returns no matching evidence and preserves dependency advisories', async () => {
    const dir = await createTempProject({
      'index.js': 'process.assert(true);\n',
      'package.json': JSON.stringify({
        name: 'no-ev-app',
        engines: { node: '>=18 <23' },
      }),
    });

    let llmCalls = 0;
    const llmProvider = makeMockLlm(async () => {
      llmCalls += 1;
      return '{}';
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async () => ({
        status: 'no_match',
        matches: [],
        message: 'No verified migration documentation found.',
      }),
      includeDependencies: true,
      enableAi: true,
      llmProvider,
    });

    assert.equal(llmCalls, 0);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].aiAnalysis.status, 'unavailable');
    assert.equal(result.findings[0].aiAnalysis.reason, 'insufficient_evidence');
    assert.equal(result.dependencies.findings.length, 1);
    assert.equal(result.dependencies.findings[0].type, 'project-engines-mismatch');

    const report = formatAnalysisReport(result);
    assert.match(report, /AI Analysis: UNAVAILABLE \[insufficient_evidence\]/);
    assert.match(report, /project-engines-mismatch/);
  });

  it('handles LLM API failure without crashing and preserves original findings', async () => {
    const dir = await createTempProject({
      'index.js': 'process.assert(true);\n',
    });

    const llmProvider = makeMockLlm(async () => {
      throw new LLMProviderError('Gemini rate limit or quota exceeded.', {
        code: 'RATE_LIMIT',
        provider: 'mock-gemini',
        status: 429,
      });
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async (f) => makeEvidence(f.ruleId),
      enableAi: true,
      llmProvider,
    });

    assert.equal(result.aiStatus, 'partial');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].ruleId, 'DEP0100');
    assert.equal(result.findings[0].aiAnalysis.status, 'error');
    assert.equal(result.findings[0].aiAnalysis.code, 'RATE_LIMIT');
    assert.equal(result.findings[0].aiAnalysis.data, null);

    const report = formatAnalysisReport(result);
    assert.match(report, /AI Analysis: ERROR \[RATE_LIMIT\]/);
  });

  it('rejects malformed JSON and unsupported evidence IDs without attaching invalid output', async () => {
    const dir = await createTempProject({
      'a.js': 'process.assert(true);\n',
      'b.mjs': "import fs from 'node:fs';\nconsole.log(fs.F_OK);\n",
    });

    const llmProvider = makeMockLlm(async (prompt) => {
      if (prompt.includes('ruleId: DEP0100')) {
        return 'not valid json {{{';
      }
      return JSON.stringify({
        title: 'Bad citation',
        severity: 'warning',
        explanation: 'Uses a fabricated chunk ID.',
        impact: null,
        suggestedFix: null,
        codeExample: null,
        confidence: 'confirmed',
        evidenceUsed: ['DEP9999::chunk-0'],
        limitations: [],
      });
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async (f) => makeEvidence(f.ruleId),
      enableAi: true,
      llmProvider,
    });

    assert.equal(result.aiStatus, 'partial');
    const dep0100 = result.findings.find((f) => f.ruleId === 'DEP0100');
    assert.equal(dep0100.aiAnalysis.status, 'invalid');
    assert.equal(dep0100.aiAnalysis.data, null);
    assert.ok(dep0100.aiAnalysis.errors.some((e) => e.code === 'MALFORMED_JSON'));

    const dep0176 = result.findings.find((f) => f.ruleId === 'DEP0176');
    assert.equal(dep0176.aiAnalysis.status, 'invalid');
    assert.equal(dep0176.aiAnalysis.data, null);
    assert.ok(
      dep0176.aiAnalysis.errors.some((e) => e.code === 'UNSUPPORTED_EVIDENCE_ID'),
    );

    const report = formatAnalysisReport(result);
    assert.match(report, /AI Analysis: INVALID RESPONSE/);
    assert.match(report, /MALFORMED_JSON/);
    assert.match(report, /UNSUPPORTED_EVIDENCE_ID/);
  });

  it('supports disabling AI analysis explicitly without invoking any provider', async () => {
    const dir = await createTempProject({
      'index.js': 'process.assert(true);\n',
    });

    let llmCalls = 0;
    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async (f) => makeEvidence(f.ruleId),
      enableAi: false,
      llmProvider: makeMockLlm(async () => {
        llmCalls += 1;
        return '{}';
      }),
    });

    assert.equal(llmCalls, 0);
    assert.equal(result.aiStatus, 'disabled');
    assert.equal(result.findings[0].aiAnalysis.status, 'disabled');

    const report = formatAnalysisReport(result);
    assert.match(report, /AI status:\s+disabled/);
    assert.match(report, /AI Analysis: DISABLED/);
  });

  it('handles missing LLM credentials gracefully without crashing static scan or RAG', async () => {
    const dir = await createTempProject({
      'index.js': 'process.assert(true);\n',
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async (f) => makeEvidence(f.ruleId),
      enableAi: true,
      llmProviderFactory: () => {
        throw new LLMProviderError('Missing GEMINI_API_KEY.', {
          code: 'MISSING_API_KEY',
          provider: 'gemini',
        });
      },
    });

    assert.equal(result.ragStatus, 'ok');
    assert.equal(result.aiStatus, 'unavailable');
    assert.match(result.aiError, /GEMINI_API_KEY/);
    assert.equal(result.findings[0].aiAnalysis.status, 'unavailable');
    assert.equal(result.findings[0].aiAnalysis.reason, 'provider_unavailable');
  });

  it('emits structured progress events with elapsedMs for each pipeline stage', async () => {
    const dir = await createTempProject({
      'index.js': 'process.assert(true);\n',
    });

    const events = [];
    await analyzeProject({
      targetDir: dir,
      retrieveFn: async (f) => makeEvidence(f.ruleId),
      includeDependencies: true,
      enableAi: true,
      onProgress: (event) => events.push(event),
      llmProvider: makeMockLlm(async () =>
        JSON.stringify({
          title: 'process.assert removed',
          severity: 'error',
          explanation: 'Removed in Node.js 23.',
          impact: 'Throws in Node.js 24.',
          suggestedFix: 'Use node:assert.',
          codeExample: null,
          confidence: 'confirmed',
          evidenceUsed: ['DEP0100::chunk-0'],
          limitations: [],
        }),
      ),
    });

    const stages = events.map((e) => e.stage);
    assert.ok(stages.includes('start'));
    assert.ok(stages.includes('scan:done'));
    assert.ok(stages.includes('rag:done'));
    assert.ok(stages.includes('ai:start'));
    assert.ok(stages.includes('ai:received'));
    assert.ok(stages.includes('ai:valid'));
    assert.ok(stages.includes('deps:done'));
    assert.ok(stages.includes('done'));
    assert.equal(typeof events.find((e) => e.stage === 'scan:done').elapsedMs, 'number');
  });
});
