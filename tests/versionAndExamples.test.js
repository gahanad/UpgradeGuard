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
  assessVersionApplicability,
  normalizeNodeVersion,
} from '../src/core/nodeVersion.js';
import { buildAnalysisPrompt } from '../src/llm/buildAnalysisPrompt.js';

const dep0194Finding = {
  ruleId: 'DEP0194',
  title: 'HTTP/2 priority signaling removed',
  status: 'removed',
  severity: 'error',
  filePath: 'http2Client.mjs',
  line: 17,
  column: 3,
  matchedCode: 'req.priority({ weight: 16 })',
  suggestedReplacement: 'Remove the stream.priority() call.',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0194',
  confidence: 'confirmed',
};

const dep0194Evidence = {
  status: 'matched',
  matches: [
    {
      id: 'DEP0194::chunk-0',
      document:
        'Rule: DEP0194 — Deprecated in v22.17.0 (documentation-only); removed in v24.2.0.',
      metadata: {
        ruleId: 'DEP0194',
        title: 'HTTP/2 priority signaling removed',
        isRemoved: true,
        removedIn: 'v24.2.0',
        introducedDeprecation: 'v22.17.0 (documentation-only deprecation)',
        affectedFrom: 'v22.17.0; v24.2.0',
        officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0194',
      },
    },
  ],
};

const tempDirs = [];

async function createTempDir(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-ver-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('exact Node.js version awareness', () => {
  it('evaluates DEP0194 (v24.2.0 removal) accurately against 24.0.0, 24.2.0, and 24.18.0', () => {
    assert.equal(assessVersionApplicability('24.0.0', 'v24.2.0'), 'not_yet_effective');
    assert.equal(assessVersionApplicability('24.2.0', 'v24.2.0'), 'effective');
    assert.equal(assessVersionApplicability('24.18.0', 'v24.2.0'), 'effective');

    const prompt2400 = buildAnalysisPrompt({
      finding: dep0194Finding,
      sourceCode: 'req.priority({ weight: 16 });',
      evidence: dep0194Evidence,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.0.0',
    });
    assert.match(prompt2400.prompt, /Node\.js 22\.19\.0 \(exact\)/);
    assert.match(prompt2400.prompt, /Node\.js 24\.0\.0 \(exact\)/);
    assert.match(prompt2400.prompt, /NOT YET EFFECTIVE in Node\.js 24\.0\.0/);

    const prompt2420 = buildAnalysisPrompt({
      finding: dep0194Finding,
      sourceCode: 'req.priority({ weight: 16 });',
      evidence: dep0194Evidence,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.2.0',
    });
    assert.match(prompt2420.prompt, /EFFECTIVE in Node\.js 24\.2\.0/);

    const prompt24180 = buildAnalysisPrompt({
      finding: dep0194Finding,
      sourceCode: 'req.priority({ weight: 16 });',
      evidence: dep0194Evidence,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });
    assert.match(prompt24180.prompt, /EFFECTIVE in Node\.js 24\.18\.0/);
  });

  it('distinguishes major-only target versions and missing versions', () => {
    assert.equal(normalizeNodeVersion('24').precision, 'major-only');
    assert.equal(assessVersionApplicability('24', 'v24.2.0'), 'depends_on_minor_patch');

    const majorPrompt = buildAnalysisPrompt({
      finding: dep0194Finding,
      evidence: dep0194Evidence,
      sourceNodeVersion: '22',
      targetNodeVersion: '24',
    });
    assert.match(majorPrompt.prompt, /major-only/);
    assert.match(majorPrompt.prompt, /DEPENDS ON MINOR\/PATCH/);

    assert.equal(normalizeNodeVersion(null).precision, 'missing');
    assert.equal(assessVersionApplicability(null, 'v24.2.0'), 'unknown');

    const missingPrompt = buildAnalysisPrompt({
      finding: dep0194Finding,
      evidence: dep0194Evidence,
      sourceNodeVersion: '',
      targetNodeVersion: null,
    });
    assert.match(missingPrompt.prompt, /Missing version note/);
    assert.match(missingPrompt.prompt, /cannot be established/);
  });

  it('flows exact source and target versions through analyzeProject and the report', async () => {
    const dir = await createTempDir({
      'index.js': 'process.assert(true);\n',
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async () => ({ status: 'no_match', matches: [] }),
      enableAi: false,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });

    assert.equal(result.sourceNodeVersion, '22.19.0');
    assert.equal(result.targetNodeVersion, '24.18.0');
    assert.equal(result.sourceNodeVersionInfo.precision, 'exact');
    assert.equal(result.targetNodeVersionInfo.precision, 'exact');

    const report = formatAnalysisReport(result);
    assert.match(
      report,
      /Node upgrade:\s+Node\.js 22\.19\.0 \(exact\) -> Node\.js 24\.18\.0 \(exact\)/,
    );
  });
});

describe('code example quality constraints in buildAnalysisPrompt', () => {
  it('enforces minimal before/after examples, no duplicates, no unrelated refactoring, and no untested claims', () => {
    const built = buildAnalysisPrompt({
      finding: {
        ruleId: 'DEP0176',
        title: 'Direct fs access mode constant access is runtime-deprecated',
        status: 'runtime-deprecated',
        severity: 'warning',
        filePath: 'check.js',
        line: 2,
        column: 25,
        matchedCode: 'fs.F_OK',
        suggestedReplacement: 'fs.constants.F_OK',
        sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
        confidence: 'confirmed',
      },
      sourceCode: 'fs.accessSync(filePath, fs.F_OK);',
      evidence: {
        status: 'matched',
        matches: [
          {
            id: 'DEP0176::chunk-0',
            document: 'Use fs.constants.F_OK instead of fs.F_OK.',
            metadata: { ruleId: 'DEP0176', isRemoved: false, removedIn: '' },
          },
        ],
      },
    });

    assert.match(built.prompt, /minimal before-and-after format/i);
    assert.match(built.prompt, /Do NOT duplicate or repeat statements/i);
    assert.match(built.prompt, /Do NOT include unrelated surrounding functions/i);
    assert.match(built.prompt, /Do NOT invent imports or variables/i);
    assert.match(built.prompt, /Do NOT claim the suggested code was executed/i);
    assert.match(built.prompt, /fs\.accessSync\(filePath, fs\.F_OK\);/);
    assert.match(built.prompt, /fs\.accessSync\(filePath, fs\.constants\.F_OK\);/);
  });

  it('instructs preserving CommonJS style for .cjs and ESM style for .mjs', () => {
    const cjsPrompt = buildAnalysisPrompt({
      finding: {
        ruleId: 'DEP0176',
        filePath: 'legacy.cjs',
        severity: 'warning',
        confidence: 'confirmed',
        matchedCode: 'fileSystem.R_OK',
      },
      sourceCode: "const fileSystem = require('node:fs');\nfileSystem.accessSync(target, fileSystem.R_OK);",
      evidence: null,
    });
    assert.match(cjsPrompt.prompt, /CommonJS \(detected from \.cjs extension\)/);

    const esmPrompt = buildAnalysisPrompt({
      finding: dep0194Finding,
      sourceCode: "import http2 from 'node:http2';\nreq.priority({ weight: 16 });",
      evidence: dep0194Evidence,
    });
    assert.match(esmPrompt.prompt, /ESM \(detected from \.mjs extension\)/);
  });

  it('instructs returning codeExample as null when source context is missing', () => {
    const built = buildAnalysisPrompt({
      finding: dep0194Finding,
      sourceCode: null,
      evidence: dep0194Evidence,
    });
    assert.match(built.prompt, /No source-code context was supplied/i);
    assert.match(built.prompt, /Return "codeExample": null/i);
  });
});
