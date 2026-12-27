import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { analyzeProject } from '../src/core/analyzeProject.js';
import { checkDependencies } from '../src/dependencies/checkDependencies.js';
import { rollbackFromBackup } from '../src/fixes/backupManager.js';
import { createFixProposal } from '../src/fixes/createFixProposal.js';
import { APPROVAL_STATUS } from '../src/fixes/fixProposal.js';
import { createGeminiProvider } from '../src/llm/geminiProvider.js';
import { LLMProviderError } from '../src/llm/llmProvider.js';
import { buildRuntimeEnv } from '../src/runner/verifyRuntime.js';

const execFileAsync = promisify(execFile);
const tempDirs = [];

async function makeTempDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-sec-'));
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
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Phase 20 security hardening regressions', () => {
  it('S1: blocks path traversal in createFixProposal source snippet reading', async () => {
    const root = await makeTempDir({
      'project/index.js': 'const ok = 1;\n',
      'secret.txt': 'TOP_SECRET_VALUE\n',
    });
    const projectDir = path.join(root, 'project');

    const proposal = await createFixProposal({
      rootDir: projectDir,
      finding: {
        ruleId: 'DEP0176',
        title: 'Test',
        status: 'runtime-deprecated',
        severity: 'warning',
        filePath: '../secret.txt',
        line: 1,
        column: 1,
        matchedCode: 'TOP_SECRET_VALUE',
        suggestedReplacement: 'SAFE_VALUE',
        confidence: 'confirmed',
        sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
      },
    });

    assert.ok(proposal);
    assert.equal(proposal.originalSnippet, null);
    assert.equal(proposal.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);
  });

  it('S2: blocks path traversal when building LLM source context in analyzeProject', async () => {
    const root = await makeTempDir({
      'project/app.js': 'const clean = 1;\n',
      'outside.js': 'SECRET_OUTSIDE_TOKEN\n',
    });
    const projectDir = path.join(root, 'project');
    let capturedPrompt = '';

    await analyzeProject({
      targetDir: projectDir,
      rules: [
        {
          id: 'DEP0176',
          createVisitor: (ctx) => ({
            Program() {
              ctx.report({
                ruleId: 'DEP0176',
                title: 'Traversal test',
                status: 'runtime-deprecated',
                severity: 'warning',
                filePath: '../outside.js',
                line: 1,
                column: 1,
                matchedCode: 'fs.F_OK',
                suggestedReplacement: 'fs.constants.F_OK',
                sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
                confidence: 'confirmed',
              });
            },
          }),
        },
      ],
      retrieveFn: async () => ({
        status: 'matched',
        matches: [
          {
            id: 'DEP0176::chunk-0',
            document: 'Use fs.constants.F_OK.',
            metadata: {
              ruleId: 'DEP0176',
              isRemoved: false,
              introducedDeprecation: 'Runtime deprecation v24.0.0',
              affectedFrom: 'v24.0.0',
              officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
            },
          },
        ],
      }),
      enableAi: true,
      llmProvider: {
        name: 'mock',
        model: 'mock-1',
        async generateText(prompt) {
          capturedPrompt = prompt;
          return JSON.stringify({
            title: 'Traversal test',
            severity: 'warning',
            explanation: 'Grounded explanation.',
            impact: 'Warning only.',
            suggestedFix: 'fs.constants.F_OK',
            codeExample: null,
            confidence: 'confirmed',
            evidenceUsed: ['DEP0176::chunk-0'],
            limitations: [],
          });
        },
      },
    });

    assert.ok(capturedPrompt.length > 0);
    assert.equal(capturedPrompt.includes('SECRET_OUTSIDE_TOKEN'), false);
  });

  it('S3: rejects path traversal entries during rollbackFromBackup', async () => {
    const root = await makeTempDir({
      'project/a.js': 'orig\n',
      'backup/files/a.js': 'orig\n',
      'outside.txt': 'DO_NOT_OVERWRITE\n',
    });
    const projectDir = path.join(root, 'project');
    const backupDir = path.join(root, 'backup');

    const result = await rollbackFromBackup({
      originalProjectDir: projectDir,
      backupDir,
      modifiedRelPaths: ['../outside.txt', 'a.js'],
      manifest: {
        files: [
          {
            filePath: '../outside.txt',
            backupRelativePath: 'files/a.js',
            originalSha256: 'deadbeef',
            mode: 0o644,
          },
          {
            filePath: 'a.js',
            backupRelativePath: '../../outside.txt',
            originalSha256: 'deadbeef',
            mode: 0o644,
          },
        ],
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.restored.length, 0);
    assert.equal(result.failed.length, 2);
    assert.match(result.failed[0].reason, /escapes original project directory/i);
    assert.match(result.failed[1].reason, /escapes backup directory/i);
    assert.equal(
      await fs.readFile(path.join(root, 'outside.txt'), 'utf8'),
      'DO_NOT_OVERWRITE\n',
    );
  });

  it('S4: strips UpgradeGuard credential env vars from verification child environments', () => {
    const childEnv = buildRuntimeEnv('/nvm/v24.18.0', {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      GEMINI_API_KEY: 'secret-gemini',
      LLM_API_KEY: 'secret-llm',
      EMBEDDING_API_KEY: 'secret-embed',
      CUSTOM_FLAG: 'keep-me',
    });

    assert.equal(childEnv.GEMINI_API_KEY, undefined);
    assert.equal(childEnv.LLM_API_KEY, undefined);
    assert.equal(childEnv.EMBEDDING_API_KEY, undefined);
    assert.equal(childEnv.CUSTOM_FLAG, 'keep-me');
    assert.ok(childEnv.PATH.startsWith('/nvm/v24.18.0'));
  });

  it('S5: ignores dependency names attempting traversal outside node_modules', async () => {
    const root = await makeTempDir({
      'project/package.json': JSON.stringify({
        name: 'demo',
        dependencies: { '../escape': '1.0.0' },
      }),
      'project/node_modules/.keep': '',
      'escape/package.json': JSON.stringify({
        name: 'escape',
        version: '9.9.9',
        engines: { node: '<18' },
      }),
    });

    const report = await checkDependencies(path.join(root, 'project'));
    assert.equal(report.dependencies[0].installedVersion, null);
    assert.equal(report.dependencies[0].enginesCompatibility, 'unspecified');
  });

  it('rejects unmodified .env.example placeholder GEMINI_API_KEY before calling SDK', () => {
    assert.throws(
      () => createGeminiProvider({ apiKey: 'your_gemini_api_key_here' }),
      (err) => err instanceof LLMProviderError && err.code === 'MISSING_API_KEY',
    );
  });
});

describe('Phase 20 CLI validation regressions', () => {
  const cliPath = path.resolve('src/cli/index.js');

  async function runCli(args) {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args]);
      return { code: 0, stdout, stderr };
    } catch (error) {
      return {
        code: error.code ?? 1,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      };
    }
  }

  it('prints comprehensive help text with all 8 commands', async () => {
    const res = await runCli(['--help']);
    assert.equal(res.code, 0);
    for (const cmd of [
      'scan',
      'analyze',
      'proposals',
      'approve',
      'reject',
      'apply-approved',
      'verify',
      'apply-final',
    ]) {
      assert.match(res.stdout, new RegExp(`\\b${cmd}\\b`));
    }
    assert.match(res.stdout, /--allow-scripts/);
    assert.match(res.stdout, /--confirm/);
  });

  it('rejects invalid --timeout-ms, unknown flags, and non-exact verify versions with actionable errors', async () => {
    const badTimeout = await runCli([
      'verify',
      'fixtures/sample-project',
      '--working-copy',
      'fixtures/sample-project',
      '--source',
      '22.19.0',
      '--target',
      '24.18.0',
      '--timeout-ms',
      '0',
    ]);
    assert.notEqual(badTimeout.code, 0);
    assert.match(badTimeout.stderr, /Why:/);
    assert.match(badTimeout.stderr, /Next:/);

    const unknownFlag = await runCli(['scan', 'fixtures/sample-project', '--bogus']);
    assert.notEqual(unknownFlag.code, 0);
    assert.match(unknownFlag.stderr, /Unknown flag: --bogus/);

    const nonExactVerify = await runCli([
      'verify',
      'fixtures/sample-project',
      '--working-copy',
      'fixtures/sample-project',
      '--source',
      '22',
      '--target',
      '24',
    ]);
    assert.notEqual(nonExactVerify.code, 0);
    assert.match(nonExactVerify.stderr, /exact semantic version/i);
  });
});
