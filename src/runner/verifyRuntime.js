import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedWorkingCopy } from '../fixes/workingCopy.js';
import { discoverTestCommand } from './discoverTests.js';
import { DEFAULT_PROCESS_TIMEOUT_MS, runProcess } from './processRunner.js';
import { resolveNodeRuntime } from './resolveNodeRuntime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_VERIFICATION_PARENT_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/verification',
);

export const DEFAULT_RUNTIME_REPORTS_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/runtime-reports',
);

export const VERIFICATION_OUTCOME = Object.freeze({
  PASS: 'PASS',
  REGRESSION: 'REGRESSION',
  EXISTING_FAILURE: 'EXISTING_FAILURE',
  IMPROVED: 'IMPROVED',
  INCONCLUSIVE: 'INCONCLUSIVE',
});

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

const REDACTED_CHILD_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'LLM_API_KEY',
  'EMBEDDING_API_KEY',
]);

export function buildRuntimeEnv(nodeDir, sourceEnv = process.env) {
  const pathKey =
    Object.keys(sourceEnv).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const existingPath = sourceEnv[pathKey] || '';
  const childEnv = {
    ...sourceEnv,
    [pathKey]: `${nodeDir}${path.delimiter}${existingPath}`,
  };
  for (const key of REDACTED_CHILD_ENV_KEYS) {
    delete childEnv[key];
  }
  return childEnv;
}

function resolveInvocation(discovery, runtime) {
  if (discovery.executable === 'npm') {
    if (!runtime.npmCliPath) {
      return {
        ok: false,
        reason: `npm CLI was not found alongside Node.js ${runtime.version} at "${runtime.nodeDir}".`,
      };
    }
    return {
      ok: true,
      command: runtime.nodePath,
      args: [runtime.npmCliPath, ...discovery.args],
      display: discovery.display,
    };
  }

  if (discovery.executable === 'node') {
    return {
      ok: true,
      command: runtime.nodePath,
      args: discovery.args,
      display: `${runtime.nodePath} ${discovery.args.join(' ')}`.trim(),
    };
  }

  return {
    ok: true,
    command: discovery.executable,
    args: discovery.args,
    display: discovery.display,
  };
}

function summarizeRun(result, runtime, commandDisplay) {
  let status = 'passed';
  if (result.timedOut) {
    status = 'timed_out';
  } else if (result.error) {
    status = 'crashed';
  } else if (result.exitCode !== 0) {
    status = 'failed';
  }

  return {
    nodeVersion: runtime.version,
    nodePath: runtime.nodePath,
    commandDisplay,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error?.message ?? null,
    status,
  };
}

async function installDependenciesForCopy({
  copyDir,
  workspaceRoot,
  runtime,
  hasDeclaredDependencies,
  allowLifecycleScripts,
  allowNonReproducibleInstall,
  runProcessFn,
  installTimeoutMs,
}) {
  if (!hasDeclaredDependencies) {
    return {
      ok: true,
      status: 'skipped',
      commandDisplay: null,
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      reason: 'No dependencies declared in package.json; installation not required.',
    };
  }

  const hasLockfile = await pathExists(path.join(copyDir, 'package-lock.json'));

  if (!hasLockfile && !allowNonReproducibleInstall) {
    return {
      ok: false,
      status: 'unavailable',
      commandDisplay: null,
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      reason:
        'Missing package-lock.json: reproducible installation via "npm ci" is unavailable. Pass --allow-npm-install to explicitly permit non-reproducible "npm install".',
    };
  }

  if (!runtime.npmCliPath) {
    return {
      ok: false,
      status: 'failed',
      commandDisplay: null,
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      reason: `npm CLI not found alongside Node.js ${runtime.version}.`,
    };
  }

  const subcommand = hasLockfile ? 'ci' : 'install';
  const args = [runtime.npmCliPath, subcommand];
  if (!allowLifecycleScripts) {
    args.push('--ignore-scripts');
  }
  const commandDisplay = `npm ${subcommand}${allowLifecycleScripts ? '' : ' --ignore-scripts'}`;

  const installResult = await runProcessFn({
    command: runtime.nodePath,
    args,
    cwd: copyDir,
    workspaceRoot,
    env: buildRuntimeEnv(runtime.nodeDir),
    timeoutMs: installTimeoutMs,
  });

  if (installResult.timedOut || installResult.error || installResult.exitCode !== 0) {
    return {
      ok: false,
      status: installResult.timedOut ? 'timed_out' : 'failed',
      commandDisplay,
      exitCode: installResult.exitCode,
      durationMs: installResult.durationMs,
      stdout: installResult.stdout,
      stderr: installResult.stderr,
      reason:
        installResult.error?.message ||
        `Dependency installation failed with exit code ${installResult.exitCode}.`,
    };
  }

  return {
    ok: true,
    status: 'installed',
    commandDisplay,
    exitCode: installResult.exitCode,
    durationMs: installResult.durationMs,
    stdout: installResult.stdout,
    stderr: installResult.stderr,
    reason: null,
  };
}

/**
 * Deterministically compare baseline (source Node.js) and candidate (target Node.js)
 * test execution outcomes without blaming existing failures on the upgrade.
 */
export function compareRuntimeOutcomes(baseline, candidate) {
  if (!baseline || !candidate) {
    return {
      outcome: VERIFICATION_OUTCOME.INCONCLUSIVE,
      reasons: ['Missing baseline or candidate execution result.'],
    };
  }

  if (
    baseline.status === 'timed_out' ||
    candidate.status === 'timed_out' ||
    baseline.status === 'crashed' ||
    candidate.status === 'crashed'
  ) {
    const reasons = [];
    if (baseline.status === 'timed_out') reasons.push('Baseline test run timed out.');
    if (candidate.status === 'timed_out') reasons.push('Candidate test run timed out.');
    if (baseline.status === 'crashed') reasons.push(`Baseline process failed to run: ${baseline.error}`);
    if (candidate.status === 'crashed') reasons.push(`Candidate process failed to run: ${candidate.error}`);
    return { outcome: VERIFICATION_OUTCOME.INCONCLUSIVE, reasons };
  }

  const baselinePassed = baseline.exitCode === 0;
  const candidatePassed = candidate.exitCode === 0;

  if (baselinePassed && candidatePassed) {
    return {
      outcome: VERIFICATION_OUTCOME.PASS,
      reasons: ['Both baseline and candidate test runs passed.'],
    };
  }

  if (baselinePassed && !candidatePassed) {
    return {
      outcome: VERIFICATION_OUTCOME.REGRESSION,
      reasons: [
        `Baseline passed (exit 0) on Node.js ${baseline.nodeVersion}, but candidate failed (exit ${candidate.exitCode}) on Node.js ${candidate.nodeVersion}.`,
      ],
    };
  }

  if (!baselinePassed && !candidatePassed) {
    return {
      outcome: VERIFICATION_OUTCOME.EXISTING_FAILURE,
      reasons: [
        `Baseline already failed (exit ${baseline.exitCode}) on Node.js ${baseline.nodeVersion}; candidate also failed (exit ${candidate.exitCode}) on Node.js ${candidate.nodeVersion}. Do not attribute all failures to the upgrade.`,
      ],
    };
  }

  return {
    outcome: VERIFICATION_OUTCOME.IMPROVED,
    reasons: [
      `Baseline failed (exit ${baseline.exitCode}) on Node.js ${baseline.nodeVersion}, while candidate passed (exit 0) on Node.js ${candidate.nodeVersion}. Do not assume the upgrade alone fixed the issue.`,
    ],
  };
}

async function saveRuntimeReport(report, reportsDir) {
  await fs.mkdir(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const reportPath = path.join(reportsDir, `runtime-${stamp}-${suffix}.json`);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  return reportPath;
}

/**
 * Run isolated runtime verification comparing:
 * - Baseline copy (from originalProjectDir, unpatched) on exact sourceNodeVersion
 * - Candidate copy (from patchedWorkingCopyDir, Step 9 patched) on exact targetNodeVersion
 *
 * Neither originalProjectDir nor patchedWorkingCopyDir is ever executed in or modified.
 */
export async function verifyRuntime({
  originalProjectDir,
  patchedWorkingCopyDir,
  sourceNodeVersion,
  targetNodeVersion,
  testCommand = null,
  scriptName = null,
  allowLifecycleScripts = false,
  allowNonReproducibleInstall = false,
  timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
  installTimeoutMs = 120_000,
  verificationParentDir = DEFAULT_VERIFICATION_PARENT_DIR,
  reportsDir = DEFAULT_RUNTIME_REPORTS_DIR,
  saveReport = true,
  resolveNodeRuntimeFn = resolveNodeRuntime,
  runProcessFn = runProcess,
  nvmHome = undefined,
} = {}) {
  const timestamp = new Date().toISOString();
  const resolvedOriginal = path.resolve(originalProjectDir);
  const resolvedPatched = path.resolve(patchedWorkingCopyDir);

  const limitations = [
    'Passing a single test run does not guarantee full production compatibility.',
    'Dependency installation lifecycle scripts are disabled (--ignore-scripts) unless explicitly opted in; enabling them can execute arbitrary package code.',
  ];

  const baseReport = {
    timestamp,
    originalProjectPath: resolvedOriginal,
    patchedWorkingCopyPath: resolvedPatched,
    baselineCopyPath: null,
    candidateCopyPath: null,
    sourceNodeVersion: String(sourceNodeVersion ?? ''),
    targetNodeVersion: String(targetNodeVersion ?? ''),
    resolvedRuntimes: { source: null, target: null },
    selectedCommand: null,
    availableScripts: [],
    dependencyInstall: {
      lifecycleScriptsAllowed: Boolean(allowLifecycleScripts),
      baseline: null,
      candidate: null,
    },
    baseline: null,
    candidate: null,
    outcome: VERIFICATION_OUTCOME.INCONCLUSIVE,
    reasons: [],
    limitations,
    reportPath: null,
  };

  async function finalize(report) {
    if (saveReport && reportsDir) {
      report.reportPath = await saveRuntimeReport(report, reportsDir);
    }
    return report;
  }

  // Step 1: Resolve exact source and target Node.js runtimes (no silent fallback).
  let sourceRuntime;
  let targetRuntime;
  try {
    sourceRuntime = await resolveNodeRuntimeFn(sourceNodeVersion, {
      ...(nvmHome ? { nvmHome } : {}),
    });
    targetRuntime = await resolveNodeRuntimeFn(targetNodeVersion, {
      ...(nvmHome ? { nvmHome } : {}),
    });
  } catch (error) {
    baseReport.reasons.push(error.message);
    return finalize(baseReport);
  }

  baseReport.resolvedRuntimes = {
    source: { version: sourceRuntime.version, nodePath: sourceRuntime.nodePath },
    target: { version: targetRuntime.version, nodePath: targetRuntime.nodePath },
  };

  // Step 2: Create separate isolated verification copies (baseline & candidate).
  const runStamp = timestamp.replaceAll(/[:.]/g, '-');
  const runSuffix = crypto.randomBytes(4).toString('hex');
  const runRootDir = path.join(
    path.resolve(verificationParentDir),
    `run-${runStamp}-${runSuffix}`,
  );
  const baselineParent = path.join(runRootDir, 'baseline-parent');
  const candidateParent = path.join(runRootDir, 'candidate-parent');

  let baselineCopy;
  let candidateCopy;
  try {
    baselineCopy = await createIsolatedWorkingCopy({
      targetPath: resolvedOriginal,
      workspaceParentDir: baselineParent,
    });
    candidateCopy = await createIsolatedWorkingCopy({
      targetPath: resolvedPatched,
      workspaceParentDir: candidateParent,
    });
  } catch (error) {
    await fs.rm(runRootDir, { recursive: true, force: true }).catch(() => {});
    baseReport.reasons.push(`Failed to create verification copies: ${error.message}`);
    return finalize(baseReport);
  }

  baseReport.baselineCopyPath = baselineCopy.workingCopyPath;
  baseReport.candidateCopyPath = candidateCopy.workingCopyPath;

  // Step 3: Discover and validate the test command once (shared across both runs).
  const discovery = await discoverTestCommand({
    projectDir: baselineCopy.workingCopyPath,
    scriptName,
    explicitCommand: testCommand,
  });
  baseReport.availableScripts = discovery.availableScripts;

  if (!discovery.selected) {
    baseReport.reasons.push(discovery.reason);
    return finalize(baseReport);
  }
  baseReport.selectedCommand = discovery.display;

  // Step 4: Install dependencies independently inside each copy (respecting lockfile & opt-in).
  const baselineInstall = await installDependenciesForCopy({
    copyDir: baselineCopy.workingCopyPath,
    workspaceRoot: runRootDir,
    runtime: sourceRuntime,
    hasDeclaredDependencies: discovery.hasDeclaredDependencies,
    allowLifecycleScripts,
    allowNonReproducibleInstall,
    runProcessFn,
    installTimeoutMs,
  });
  baseReport.dependencyInstall.baseline = baselineInstall;

  if (!baselineInstall.ok) {
    baseReport.reasons.push(`Baseline dependency installation blocked/failed: ${baselineInstall.reason}`);
    return finalize(baseReport);
  }

  const candidateInstall = await installDependenciesForCopy({
    copyDir: candidateCopy.workingCopyPath,
    workspaceRoot: runRootDir,
    runtime: targetRuntime,
    hasDeclaredDependencies: discovery.hasDeclaredDependencies,
    allowLifecycleScripts,
    allowNonReproducibleInstall,
    runProcessFn,
    installTimeoutMs,
  });
  baseReport.dependencyInstall.candidate = candidateInstall;

  if (!candidateInstall.ok) {
    baseReport.reasons.push(`Candidate dependency installation blocked/failed: ${candidateInstall.reason}`);
    return finalize(baseReport);
  }

  // Step 5: Execute baseline (source Node.js) and candidate (target Node.js).
  const baselineInv = resolveInvocation(discovery, sourceRuntime);
  const candidateInv = resolveInvocation(discovery, targetRuntime);
  if (!baselineInv.ok || !candidateInv.ok) {
    if (!baselineInv.ok) baseReport.reasons.push(baselineInv.reason);
    if (!candidateInv.ok) baseReport.reasons.push(candidateInv.reason);
    return finalize(baseReport);
  }

  const baselineProc = await runProcessFn({
    command: baselineInv.command,
    args: baselineInv.args,
    cwd: baselineCopy.workingCopyPath,
    workspaceRoot: runRootDir,
    env: buildRuntimeEnv(sourceRuntime.nodeDir),
    timeoutMs,
  });
  baseReport.baseline = summarizeRun(baselineProc, sourceRuntime, baselineInv.display);

  const candidateProc = await runProcessFn({
    command: candidateInv.command,
    args: candidateInv.args,
    cwd: candidateCopy.workingCopyPath,
    workspaceRoot: runRootDir,
    env: buildRuntimeEnv(targetRuntime.nodeDir),
    timeoutMs,
  });
  baseReport.candidate = summarizeRun(candidateProc, targetRuntime, candidateInv.display);

  // Step 6: Compare baseline vs candidate outcomes.
  const comparison = compareRuntimeOutcomes(baseReport.baseline, baseReport.candidate);
  baseReport.outcome = comparison.outcome;
  baseReport.reasons = comparison.reasons;

  return finalize(baseReport);
}
