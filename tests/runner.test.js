import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { discoverTestCommand, parseSafeCommand } from '../src/runner/discoverTests.js';
import { formatRuntimeReport } from '../src/runner/formatRuntimeReport.js';
import {
  RuntimeResolutionError,
  resolveNodeRuntime,
} from '../src/runner/resolveNodeRuntime.js';
import {
  VERIFICATION_OUTCOME,
  verifyRuntime,
} from '../src/runner/verifyRuntime.js';

const tempDirs = [];

async function createTempDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-runner-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

function makeFakeResolver(overrides = {}) {
  return async (version) => {
    if (overrides[version]) {
      return overrides[version];
    }
    return {
      version,
      nodeDir: `C:\\nvm\\v${version}`,
      nodePath: `C:\\nvm\\v${version}\\node.exe`,
      npmCliPath: `C:\\nvm\\v${version}\\node_modules\\npm\\bin\\npm-cli.js`,
    };
  };
}

function makeProcResult(overrides = {}) {
  return {
    startedAt: '2026-12-26T14:00:00.000Z',
    endedAt: '2026-12-26T14:00:00.100Z',
    durationMs: 100,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: 'ok\n',
    stderr: '',
    error: null,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('resolveNodeRuntime', () => {
  it('resolves exact nvm-windows executable and verifies reported version', async () => {
    const result = await resolveNodeRuntime('22.19.0', {
      nvmHome: 'C:\\nvm',
      platform: 'win32',
      accessFn: async () => {},
      runProcessFn: async ({ command, args }) => {
        assert.equal(command, path.join('C:\\nvm', 'v22.19.0', 'node.exe'));
        assert.deepEqual(args, ['-v']);
        return makeProcResult({ stdout: 'v22.19.0\r\n' });
      },
    });

    assert.equal(result.version, '22.19.0');
    assert.equal(result.nodePath, path.join('C:\\nvm', 'v22.19.0', 'node.exe'));
    assert.ok(result.npmCliPath);
  });

  it('rejects non-exact versions, missing executables, and version mismatches', async () => {
    await assert.rejects(
      () => resolveNodeRuntime('24'),
      (err) => err instanceof RuntimeResolutionError && err.code === 'INVALID_VERSION',
    );

    await assert.rejects(
      () =>
        resolveNodeRuntime('22.19.0', {
          nvmHome: 'C:\\nvm',
          platform: 'win32',
          accessFn: async () => {
            throw new Error('ENOENT');
          },
        }),
      (err) => err instanceof RuntimeResolutionError && err.code === 'NODE_NOT_FOUND',
    );

    await assert.rejects(
      () =>
        resolveNodeRuntime('22.19.0', {
          nvmHome: 'C:\\nvm',
          platform: 'win32',
          accessFn: async () => {},
          runProcessFn: async () => makeProcResult({ stdout: 'v24.18.0\n' }),
        }),
      (err) => err instanceof RuntimeResolutionError && err.code === 'VERSION_MISMATCH',
    );
  });
});

describe('discoverTestCommand', () => {
  it('rejects shell chaining operators in explicit commands', () => {
    assert.equal(parseSafeCommand('node --test && calc').ok, false);
    assert.equal(parseSafeCommand('node --test; rm -rf /').ok, false);
    assert.equal(parseSafeCommand('node --test | cat').ok, false);
    assert.equal(parseSafeCommand('node --test').ok, true);
  });

  it('detects missing or placeholder test scripts without inventing commands', async () => {
    const emptyDir = await createTempDir({
      'package.json': JSON.stringify({ name: 'no-tests', scripts: {} }),
    });
    const r1 = await discoverTestCommand({ projectDir: emptyDir });
    assert.equal(r1.selected, false);

    const placeholderDir = await createTempDir({
      'package.json': JSON.stringify({
        name: 'placeholder-app',
        scripts: { test: 'echo "Error: no test specified" && exit 1' },
      }),
    });
    const r2 = await discoverTestCommand({ projectDir: placeholderDir });
    assert.equal(r2.selected, false);
  });
});

describe('verifyRuntime (mocked execution, isolated copies)', () => {
  async function createPair({ hasDeps = false, hasLockfile = false, testScript = 'node --test' } = {}) {
    const pkg = {
      name: 'fixture-app',
      ...(testScript !== null ? { scripts: { test: testScript } } : {}),
      ...(hasDeps ? { dependencies: { 'some-pkg': '1.0.0' } } : {}),
    };
    const origFiles = {
      'package.json': JSON.stringify(pkg),
      'index.cjs': "const fs = require('node:fs');\nfs.accessSync('x', fs.F_OK);\n",
      ...(hasLockfile ? { 'package-lock.json': '{"lockfileVersion":3}' } : {}),
    };
    const patchedFiles = {
      ...origFiles,
      'index.cjs': "const fs = require('node:fs');\nfs.accessSync('x', fs.constants.F_OK);\n",
    };

    const originalProjectDir = await createTempDir(origFiles);
    const patchedWorkingCopyDir = await createTempDir(patchedFiles);
    const outDir = await createTempDir({});
    return {
      originalProjectDir,
      patchedWorkingCopyDir,
      verificationParentDir: path.join(outDir, 'verification'),
      reportsDir: path.join(outDir, 'reports'),
    };
  }

  it('keeps baseline unpatched, candidate patched, originals untouched, and returns PASS when both pass', async () => {
    const pair = await createPair();
    const calls = [];

    const report = await verifyRuntime({
      ...pair,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async (opts) => {
        calls.push(opts);
        return makeProcResult({ exitCode: 0, stdout: 'pass' });
      },
    });

    assert.equal(report.outcome, VERIFICATION_OUTCOME.PASS);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, 'C:\\nvm\\v22.19.0\\node.exe');
    assert.equal(calls[1].command, 'C:\\nvm\\v24.18.0\\node.exe');
    assert.deepEqual(calls[0].args.slice(1), ['test']);
    assert.deepEqual(calls[1].args.slice(1), ['test']);

    // Verify baseline copy stayed unpatched and candidate copy kept the Step 9 patch.
    const baselineCode = await fs.readFile(path.join(report.baselineCopyPath, 'index.cjs'), 'utf8');
    const candidateCode = await fs.readFile(path.join(report.candidateCopyPath, 'index.cjs'), 'utf8');
    assert.match(baselineCode, /fs\.F_OK/);
    assert.match(candidateCode, /fs\.constants\.F_OK/);

    // Original project and Step 9 copy remain untouched.
    const origCode = await fs.readFile(path.join(pair.originalProjectDir, 'index.cjs'), 'utf8');
    assert.match(origCode, /fs\.F_OK/);

    // JSON report written separately.
    const saved = JSON.parse(await fs.readFile(report.reportPath, 'utf8'));
    assert.equal(saved.outcome, 'PASS');
    assert.equal(saved.sourceNodeVersion, '22.19.0');
    assert.equal(saved.targetNodeVersion, '24.18.0');

    const text = formatRuntimeReport(report);
    assert.match(text, /Outcome:\s+PASS/);
    assert.match(text, /22\.19\.0/);
    assert.match(text, /24\.18\.0/);
  });

  it('classifies REGRESSION, EXISTING_FAILURE, and IMPROVED accurately', async () => {
    const cases = [
      { base: 0, cand: 1, expected: VERIFICATION_OUTCOME.REGRESSION },
      { base: 1, cand: 1, expected: VERIFICATION_OUTCOME.EXISTING_FAILURE },
      { base: 1, cand: 0, expected: VERIFICATION_OUTCOME.IMPROVED },
    ];

    for (const c of cases) {
      const pair = await createPair();
      let idx = 0;
      const report = await verifyRuntime({
        ...pair,
        sourceNodeVersion: '22.19.0',
        targetNodeVersion: '24.18.0',
        resolveNodeRuntimeFn: makeFakeResolver(),
        runProcessFn: async () => {
          const exitCode = idx === 0 ? c.base : c.cand;
          idx += 1;
          return makeProcResult({ exitCode });
        },
      });
      assert.equal(report.outcome, c.expected);
    }
  });

  it('returns INCONCLUSIVE for missing test script, missing lockfile, and dependency install failure', async () => {
    // Missing test script
    const noTest = await createPair({ testScript: null });
    const rNoTest = await verifyRuntime({
      ...noTest,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async () => makeProcResult(),
    });
    assert.equal(rNoTest.outcome, VERIFICATION_OUTCOME.INCONCLUSIVE);
    assert.match(rNoTest.reasons[0], /test/i);

    // Missing lockfile with declared deps
    const noLock = await createPair({ hasDeps: true, hasLockfile: false });
    let noLockSpawned = false;
    const rNoLock = await verifyRuntime({
      ...noLock,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async () => {
        noLockSpawned = true;
        return makeProcResult();
      },
    });
    assert.equal(rNoLock.outcome, VERIFICATION_OUTCOME.INCONCLUSIVE);
    assert.equal(noLockSpawned, false);
    assert.match(rNoLock.reasons[0], /package-lock\.json/);

    // Dependency install failure (must NOT be classified as test failure!)
    const failInstall = await createPair({ hasDeps: true, hasLockfile: true });
    const rFailInstall = await verifyRuntime({
      ...failInstall,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async () => makeProcResult({ exitCode: 1, stderr: 'network error' }),
    });
    assert.equal(rFailInstall.outcome, VERIFICATION_OUTCOME.INCONCLUSIVE);
    assert.equal(rFailInstall.baseline, null);
    assert.equal(rFailInstall.dependencyInstall.baseline.status, 'failed');
  });

  it('requires explicit opt-in for lifecycle scripts during npm ci', async () => {
    const pairDefault = await createPair({ hasDeps: true, hasLockfile: true });
    const defaultArgs = [];
    await verifyRuntime({
      ...pairDefault,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      allowLifecycleScripts: false,
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async (opts) => {
        defaultArgs.push(opts.args);
        return makeProcResult({ exitCode: 0 });
      },
    });
    assert.ok(defaultArgs[0].includes('ci'));
    assert.ok(defaultArgs[0].includes('--ignore-scripts'));

    const pairOptIn = await createPair({ hasDeps: true, hasLockfile: true });
    const optInArgs = [];
    const optInReport = await verifyRuntime({
      ...pairOptIn,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      allowLifecycleScripts: true,
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async (opts) => {
        optInArgs.push(opts.args);
        return makeProcResult({ exitCode: 0 });
      },
    });
    assert.ok(optInArgs[0].includes('ci'));
    assert.equal(optInArgs[0].includes('--ignore-scripts'), false);
    assert.equal(optInReport.dependencyInstall.lifecycleScriptsAllowed, true);
  });

  it('returns INCONCLUSIVE on test timeout and process crash', async () => {
    const pairTimeout = await createPair();
    const rTimeout = await verifyRuntime({
      ...pairTimeout,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async () =>
        makeProcResult({
          timedOut: true,
          exitCode: null,
          error: new Error('Process timed out after 1000ms.'),
        }),
    });
    assert.equal(rTimeout.outcome, VERIFICATION_OUTCOME.INCONCLUSIVE);
    assert.equal(rTimeout.baseline.status, 'timed_out');

    const pairCrash = await createPair();
    const rCrash = await verifyRuntime({
      ...pairCrash,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
      resolveNodeRuntimeFn: makeFakeResolver(),
      runProcessFn: async () =>
        makeProcResult({
          exitCode: null,
          error: new Error('spawn ENOENT'),
        }),
    });
    assert.equal(rCrash.outcome, VERIFICATION_OUTCOME.INCONCLUSIVE);
    assert.equal(rCrash.baseline.status, 'crashed');
  });
});
