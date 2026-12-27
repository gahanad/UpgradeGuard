import { normalizeNodeVersion } from '../core/nodeVersion.js';
import {
  analyzeProject,
  formatAnalysisReport,
} from '../core/analyzeProject.js';
import {
  FINAL_APPLICATION_STATUS,
  applyFinalPatches,
  formatFinalReport,
} from '../fixes/applyFinalPatches.js';
import {
  applyApprovedPatches,
  formatPatchReport,
} from '../fixes/applyApprovedPatches.js';
import { createFixProposalsFromAnalysis } from '../fixes/createFixProposal.js';
import { APPROVAL_STATUS } from '../fixes/fixProposal.js';
import {
  DEFAULT_PROPOSALS_STORE_PATH,
  formatProposalDetails,
  formatProposalsList,
  getProposalById,
  updateProposalDecision,
  upsertProposals,
} from '../fixes/proposalStore.js';
import { loadEnv } from '../llm/env.js';
import { getNode22To24Rules } from '../plugins/node/nodeRules.js';
import { formatScanReport } from '../reports/formatReport.js';
import { formatRuntimeReport } from '../runner/formatRuntimeReport.js';
import { VERIFICATION_OUTCOME, verifyRuntime } from '../runner/verifyRuntime.js';
import { scanProject } from '../scanner/scanProject.js';

function printUsage() {
  console.log(
    [
      'UpgradeGuard – Upgrade Impact Checker (Node.js 22 -> 24)',
      '',
      'Requirements:',
      '  Node.js >=22.0.0 to run UpgradeGuard.',
      '  Exact semver Node.js runtimes (e.g., 22.19.0 and 24.18.0) via nvm for "verify".',
      '',
      'Usage:',
      '  npm start -- scan <target-directory>',
      '  npm start -- analyze <target-directory> [--ai | --no-ai] [--source <version>] [--target <version>] [--debug]',
      '  npm start -- proposals <target-directory> [--ai | --no-ai] [--source <version>] [--target <version>] [--debug]',
      '  npm start -- approve <proposal-id> [--reviewed] [--note "<reason>"]',
      '  npm start -- reject <proposal-id> [--note "<reason>"]',
      '  npm start -- apply-approved <target-directory>',
      '  npm start -- verify <original-project-directory> --working-copy <patched-copy> --source <version> --target <version> [options]',
      '  npm start -- apply-final <original-project-directory> --working-copy <patched-copy> --runtime-report <report-path> [--patch-report <path>] [--confirm]',
      '',
      'Commands:',
      '  scan            Static AST scan only (no ChromaDB, no LLM, no code execution).',
      '  analyze         AST scan + advisory dependency check + ChromaDB RAG (+ optional --ai).',
      '  proposals       Generate fix proposals into .upgradeguard-data/proposals.json (review only).',
      '  approve         Record approval for a proposal ID (no project files modified).',
      '  reject          Record rejection for a proposal ID (no project files modified).',
      '  apply-approved  Apply ONLY approved proposals to an isolated working copy.',
      '  verify          Run tests in isolated baseline (source) & candidate (target) copies.',
      '  apply-final     ONLY command that modifies the original project (requires PASS report, verified backup, and --confirm).',
      '',
      'Key Flags:',
      '  --ai / --no-ai            Enable/disable Gemini explanations (default: --no-ai).',
      '  --source <version>        Source Node.js version (default: 22; exact semver required for verify).',
      '  --target <version>        Target Node.js version (default: 24; exact semver required for verify).',
      '  --debug / --verbose       Print stage timings and progress logs to stderr.',
      '  --reviewed                Required to approve a proposal marked needs_review.',
      '  --note "<reason>"         Optional decision note saved in the proposal store.',
      '  --working-copy <path>     Patched working copy path from apply-approved.',
      '  --runtime-report <path>   JSON report path from verify.',
      '  --patch-report <path>     Optional Step 9 patch manifest JSON override.',
      '  --test-command "<cmd>"    Explicit test command (shell operators rejected).',
      '  --script <name>           Run a specific package.json script (e.g., test:unit).',
      '  --allow-scripts           Opt in to npm lifecycle scripts (disabled by default via --ignore-scripts).',
      '  --allow-npm-install       Allow non-reproducible npm install when package-lock.json is missing.',
      '  --timeout-ms <ms>         Positive integer timeout per verification command (default: 60000).',
      '  --confirm                 Required to actually write verified patches to the original project.',
      '',
      'Example Workflow:',
      '  npm start -- scan ./fixtures/sample-project',
      '  npm start -- analyze ./fixtures/sample-project --source 22.19.0 --target 24.18.0 --no-ai',
      '  npm start -- proposals ./fixtures/sample-project --source 22.19.0 --target 24.18.0 --no-ai',
      '  npm start -- approve <proposal-id>',
      '  npm start -- apply-approved ./fixtures/sample-project',
      '  npm start -- verify ./fixtures/sample-project --working-copy <path> --source 22.19.0 --target 24.18.0',
      '  npm start -- apply-final ./fixtures/sample-project --working-copy <path> --runtime-report <report.json> --confirm',
      '',
      'Notes:',
      '  - Compatibility is NOT guaranteed; AI suggestions are advisory and never auto-applied.',
      '  - Run "npm start -- --help" to show this message.',
    ].join('\n'),
  );
}

function assertSupportedHostNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(
      `Unsupported Node.js runtime v${process.versions.node}. UpgradeGuard requires Node.js >=22.0.0.`,
    );
  }
}

function readInlineFlagValue(arg, flagName) {
  const value = arg.slice(`${flagName}=`.length);
  if (!value.trim()) {
    throw new Error(`Missing value for ${flagName} flag.`);
  }
  return value;
}

function validateVersionArg(flagName, rawValue, { requireExact = false } = {}) {
  const info = normalizeNodeVersion(rawValue);
  if (info.precision === 'missing' || info.precision === 'unknown') {
    throw new Error(
      `Invalid ${flagName} version "${rawValue}". Use a major version (e.g., 22 or 24) or exact semver (e.g., 22.19.0 or 24.18.0).`,
    );
  }
  if (requireExact && info.precision !== 'exact') {
    throw new Error(
      `${flagName} requires an exact semantic version (e.g., 22.19.0 or 24.18.0); received "${rawValue}".`,
    );
  }
  return rawValue;
}

function parsePositiveIntFlag(flagName, rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${flagName} value "${rawValue}". Provide a positive integer in milliseconds (e.g., 60000).`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(
      `Invalid ${flagName} value "${rawValue}". Value must be greater than 0 milliseconds.`,
    );
  }
  return num;
}

function formatCliError(command, error) {
  const message = error?.message ?? String(error);
  const code = error?.code ?? '';
  let likelyCause = 'An input validation, filesystem, or runtime check failed.';
  let nextStep = 'Review the command syntax with "npm start -- --help" and verify the arguments.';

  if (code === 'ENOENT' || /not found|no such file/i.test(message)) {
    likelyCause = 'The specified project directory, working copy, or report file does not exist.';
    nextStep = 'Check that the path exists and run the command from the UpgradeGuard repository root.';
  } else if (code === 'ENOTDIR') {
    likelyCause = 'A file path was provided where a directory was expected.';
    nextStep = 'Pass the project root directory path instead of a file path.';
  } else if (/unknown flag/i.test(message) || /missing value for/i.test(message)) {
    likelyCause = 'A CLI flag was misspelled or omitted its required value.';
    nextStep = 'Run "npm start -- --help" to check supported flags and required values.';
  } else if (/--source|--target|version/i.test(message)) {
    likelyCause = 'A supplied Node.js version string did not match the required format.';
    nextStep = 'Use values like "22.19.0" and "24.18.0" (exact semver is required for "verify").';
  } else if (/--timeout-ms/i.test(message)) {
    likelyCause = 'The timeout flag must be a positive integer in milliseconds.';
    nextStep = 'Pass a positive value such as --timeout-ms 60000 (0 and negative values are rejected).';
  } else if (/GEMINI_API_KEY|missing.*api key/i.test(message)) {
    likelyCause = 'Gemini credentials are missing or still set to the .env.example placeholder.';
    nextStep = 'Copy .env.example to .env, set GEMINI_API_KEY, or re-run with --no-ai.';
  } else if (/chroma|ECONNREFUSED/i.test(message)) {
    likelyCause = 'The local ChromaDB server is not running or unreachable at CHROMA_HOST:CHROMA_PORT.';
    nextStep = 'Start ChromaDB with "npm run rag:serve" (Windows) or ".venv/bin/chroma run --path ./knowledge/chroma-data --host 127.0.0.1 --port 8000" (POSIX).';
  } else if (/unsupported node\.js runtime/i.test(message)) {
    likelyCause = 'The currently active Node.js version is older than the supported minimum.';
    nextStep = 'Switch to Node.js 22 or 24 (e.g., "nvm use 24.18.0") before running UpgradeGuard.';
  } else if (/proposal/i.test(message)) {
    likelyCause = 'The proposal ID or approval state does not satisfy workflow rules.';
    nextStep = 'Run "npm start -- proposals <target-directory>" to inspect current proposal IDs and statuses.';
  } else if (command === 'verify') {
    likelyCause = 'Runtime verification could not resolve a Node.js executable or execute tests safely.';
    nextStep = 'Ensure both exact Node.js versions are installed under nvm and the target project has a test script and lockfile.';
  }

  return [
    `Error [${command}]: ${message}`,
    `  Why:  ${likelyCause}`,
    `  Next: ${nextStep}`,
  ].join('\n');
}

function parseTargetAndFlags(args) {
  let targetDir = null;
  let sourceNodeVersion = '22';
  let targetNodeVersion = '24';
  let enableAi = false;
  let debug = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '--ai') {
      enableAi = true;
    } else if (arg === '--no-ai') {
      enableAi = false;
    } else if (arg === '--debug' || arg === '--verbose') {
      debug = true;
    } else if (arg === '--source') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --source flag.');
      }
      sourceNodeVersion = value;
      i += 1;
    } else if (arg.startsWith('--source=')) {
      sourceNodeVersion = readInlineFlagValue(arg, '--source');
    } else if (arg === '--target') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --target flag.');
      }
      targetNodeVersion = value;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      targetNodeVersion = readInlineFlagValue(arg, '--target');
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!targetDir) {
      targetDir = arg;
    }
  }

  validateVersionArg('--source', sourceNodeVersion);
  validateVersionArg('--target', targetNodeVersion);

  return {
    targetDir,
    sourceNodeVersion,
    targetNodeVersion,
    enableAi,
    debug,
  };
}

function parseDecisionArgs(args) {
  let proposalId = null;
  let note = null;
  let forceReviewed = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--reviewed') {
      forceReviewed = true;
    } else if (arg === '--note') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --note flag.');
      }
      note = value;
      i += 1;
    } else if (arg.startsWith('--note=')) {
      note = readInlineFlagValue(arg, '--note');
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!proposalId) {
      proposalId = arg;
    }
  }

  return { proposalId, note, forceReviewed };
}

function createProgressLogger(enabled) {
  if (!enabled) {
    return null;
  }
  return ({ message, elapsedMs, isError }) => {
    const suffix = elapsedMs !== null ? ` (${elapsedMs}ms)` : '';
    const prefix = isError ? '[DEBUG][ERROR]' : '[DEBUG]';
    console.error(`${prefix} ${message}${suffix}`);
  };
}

function parseVerifyArgs(args) {
  let originalProjectDir = null;
  let patchedWorkingCopyDir = null;
  let sourceNodeVersion = null;
  let targetNodeVersion = null;
  let testCommand = null;
  let scriptName = null;
  let allowLifecycleScripts = false;
  let allowNonReproducibleInstall = false;
  let timeoutMs = undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const takeValue = (flag) => {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${flag} flag.`);
      }
      i += 1;
      return value;
    };

    if (arg === '--working-copy') {
      patchedWorkingCopyDir = takeValue('--working-copy');
    } else if (arg.startsWith('--working-copy=')) {
      patchedWorkingCopyDir = readInlineFlagValue(arg, '--working-copy');
    } else if (arg === '--source') {
      sourceNodeVersion = takeValue('--source');
    } else if (arg.startsWith('--source=')) {
      sourceNodeVersion = readInlineFlagValue(arg, '--source');
    } else if (arg === '--target') {
      targetNodeVersion = takeValue('--target');
    } else if (arg.startsWith('--target=')) {
      targetNodeVersion = readInlineFlagValue(arg, '--target');
    } else if (arg === '--test-command') {
      testCommand = takeValue('--test-command');
    } else if (arg.startsWith('--test-command=')) {
      testCommand = readInlineFlagValue(arg, '--test-command');
    } else if (arg === '--script') {
      scriptName = takeValue('--script');
    } else if (arg.startsWith('--script=')) {
      scriptName = readInlineFlagValue(arg, '--script');
    } else if (arg === '--allow-scripts') {
      allowLifecycleScripts = true;
    } else if (arg === '--allow-npm-install') {
      allowNonReproducibleInstall = true;
    } else if (arg === '--timeout-ms') {
      timeoutMs = parsePositiveIntFlag('--timeout-ms', takeValue('--timeout-ms'));
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = parsePositiveIntFlag(
        '--timeout-ms',
        readInlineFlagValue(arg, '--timeout-ms'),
      );
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!originalProjectDir) {
      originalProjectDir = arg;
    }
  }

  return {
    originalProjectDir,
    patchedWorkingCopyDir,
    sourceNodeVersion,
    targetNodeVersion,
    testCommand,
    scriptName,
    allowLifecycleScripts,
    allowNonReproducibleInstall,
    timeoutMs,
  };
}

function parseApplyFinalArgs(args) {
  let originalProjectDir = null;
  let patchedWorkingCopyDir = null;
  let runtimeReportPath = null;
  let patchReportPath = null;
  let confirm = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const takeValue = (flag) => {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${flag} flag.`);
      }
      i += 1;
      return value;
    };

    if (arg === '--working-copy') {
      patchedWorkingCopyDir = takeValue('--working-copy');
    } else if (arg.startsWith('--working-copy=')) {
      patchedWorkingCopyDir = readInlineFlagValue(arg, '--working-copy');
    } else if (arg === '--runtime-report') {
      runtimeReportPath = takeValue('--runtime-report');
    } else if (arg.startsWith('--runtime-report=')) {
      runtimeReportPath = readInlineFlagValue(arg, '--runtime-report');
    } else if (arg === '--patch-report') {
      patchReportPath = takeValue('--patch-report');
    } else if (arg.startsWith('--patch-report=')) {
      patchReportPath = readInlineFlagValue(arg, '--patch-report');
    } else if (arg === '--confirm') {
      confirm = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!originalProjectDir) {
      originalProjectDir = arg;
    }
  }

  return {
    originalProjectDir,
    patchedWorkingCopyDir,
    runtimeReportPath,
    patchReportPath,
    confirm,
  };
}

const VALID_COMMANDS = new Set([
  'scan',
  'analyze',
  'proposals',
  'approve',
  'reject',
  'apply-approved',
  'verify',
  'apply-final',
]);

async function main() {
  const args = process.argv.slice(2);
  const [command, ...rest] = args;

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  if (!VALID_COMMANDS.has(command)) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  try {
    assertSupportedHostNode();
    if (command === 'approve' || command === 'reject') {
      const { proposalId, note, forceReviewed } = parseDecisionArgs(rest);
      if (!proposalId) {
        console.error(
          formatCliError(command, new Error(`Missing proposal ID for ${command} command.`)),
        );
        console.error('  Usage: npm start -- ' + command + ' <proposal-id> [--reviewed] [--note "<reason>"]');
        process.exitCode = 1;
        return;
      }

      const existing = await getProposalById(proposalId);
      if (!existing) {
        console.error(
          formatCliError(command, new Error(`Proposal ID "${proposalId}" was not found.`)),
        );
        process.exitCode = 1;
        return;
      }

      console.log('Proposal details:');
      console.log(formatProposalDetails(existing));
      console.log('');

      const targetStatus =
        command === 'approve' ? APPROVAL_STATUS.APPROVED : APPROVAL_STATUS.REJECTED;
      const result = await updateProposalDecision(proposalId, targetStatus, {
        note,
        forceReviewed,
      });

      if (!result.ok) {
        console.error(
          formatCliError(
            command,
            new Error(`Decision rejected [${result.code}]: ${result.message}`),
          ),
        );
        process.exitCode = 1;
        return;
      }

      console.log(
        `Decision recorded: "${proposalId}" is now ${result.proposal.approvalStatus.toUpperCase()} (no files modified).`,
      );
      return;
    }

    if (command === 'apply-final') {
      const parsed = parseApplyFinalArgs(rest);
      if (
        !parsed.originalProjectDir ||
        !parsed.patchedWorkingCopyDir ||
        !parsed.runtimeReportPath
      ) {
        console.error(
          formatCliError(
            'apply-final',
            new Error(
              'apply-final requires <original-project-directory>, --working-copy, and --runtime-report.',
            ),
          ),
        );
        process.exitCode = 1;
        return;
      }

      const report = await applyFinalPatches({
        originalProjectDir: parsed.originalProjectDir,
        patchedWorkingCopyDir: parsed.patchedWorkingCopyDir,
        runtimeReportPath: parsed.runtimeReportPath,
        patchReportPath: parsed.patchReportPath,
        confirm: parsed.confirm,
      });
      console.log(formatFinalReport(report));
      if (
        !report.confirmationRequired &&
        report.applicationStatus !== FINAL_APPLICATION_STATUS.APPLIED
      ) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'verify') {
      const parsed = parseVerifyArgs(rest);
      if (
        !parsed.originalProjectDir ||
        !parsed.patchedWorkingCopyDir ||
        !parsed.sourceNodeVersion ||
        !parsed.targetNodeVersion
      ) {
        console.error(
          formatCliError(
            'verify',
            new Error(
              'verify requires <original-project-directory>, --working-copy, --source, and --target.',
            ),
          ),
        );
        process.exitCode = 1;
        return;
      }

      validateVersionArg('--source', parsed.sourceNodeVersion, { requireExact: true });
      validateVersionArg('--target', parsed.targetNodeVersion, { requireExact: true });

      const report = await verifyRuntime({
        originalProjectDir: parsed.originalProjectDir,
        patchedWorkingCopyDir: parsed.patchedWorkingCopyDir,
        sourceNodeVersion: parsed.sourceNodeVersion,
        targetNodeVersion: parsed.targetNodeVersion,
        testCommand: parsed.testCommand,
        scriptName: parsed.scriptName,
        allowLifecycleScripts: parsed.allowLifecycleScripts,
        allowNonReproducibleInstall: parsed.allowNonReproducibleInstall,
        ...(parsed.timeoutMs ? { timeoutMs: parsed.timeoutMs } : {}),
      });
      console.log(formatRuntimeReport(report));
      if (report.outcome === VERIFICATION_OUTCOME.REGRESSION) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'apply-approved') {
      const unknownFlag = rest.find((arg) => arg.startsWith('--'));
      if (unknownFlag) {
        throw new Error(`Unknown flag: ${unknownFlag}`);
      }
      const targetDir = rest.find((arg) => !arg.startsWith('--'));
      if (!targetDir) {
        console.error(
          formatCliError(
            'apply-approved',
            new Error('Missing target directory for apply-approved command.'),
          ),
        );
        process.exitCode = 1;
        return;
      }

      const report = await applyApprovedPatches({ projectDir: targetDir });
      console.log(formatPatchReport(report));
      if (report.summary.failed > 0) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'proposals') {
      const parsed = parseTargetAndFlags(rest);
      if (!parsed.targetDir) {
        console.error(
          formatCliError('proposals', new Error('Missing target directory for proposals command.')),
        );
        process.exitCode = 1;
        return;
      }

      if (parsed.enableAi) {
        loadEnv();
      }
      const analysis = await analyzeProject({
        targetDir: parsed.targetDir,
        rules: getNode22To24Rules(),
        includeDependencies: false,
        enableAi: parsed.enableAi,
        sourceNodeVersion: parsed.sourceNodeVersion,
        targetNodeVersion: parsed.targetNodeVersion,
        onProgress: createProgressLogger(parsed.enableAi || parsed.debug),
      });

      const generated = await createFixProposalsFromAnalysis(analysis);
      const saved = await upsertProposals(generated);
      console.log(formatProposalsList(saved, DEFAULT_PROPOSALS_STORE_PATH));
      return;
    }

    if (command === 'analyze') {
      const parsed = parseTargetAndFlags(rest);
      if (!parsed.targetDir) {
        console.error(
          formatCliError('analyze', new Error('Missing target directory for analyze command.')),
        );
        process.exitCode = 1;
        return;
      }

      if (parsed.enableAi) {
        loadEnv();
      }
      const result = await analyzeProject({
        targetDir: parsed.targetDir,
        rules: getNode22To24Rules(),
        includeDependencies: true,
        enableAi: parsed.enableAi,
        sourceNodeVersion: parsed.sourceNodeVersion,
        targetNodeVersion: parsed.targetNodeVersion,
        onProgress: createProgressLogger(parsed.enableAi || parsed.debug),
      });
      console.log(formatAnalysisReport(result));
      return;
    }

    const unknownFlag = rest.find((arg) => arg.startsWith('--'));
    if (unknownFlag) {
      throw new Error(`Unknown flag: ${unknownFlag}`);
    }
    const targetDir = rest.find((arg) => !arg.startsWith('--'));
    if (!targetDir) {
      console.error(
        formatCliError('scan', new Error('Missing target directory for scan command.')),
      );
      process.exitCode = 1;
      return;
    }

    const result = await scanProject({
      targetDir,
      rules: getNode22To24Rules(),
    });
    console.log(formatScanReport(result));
  } catch (error) {
    console.error(formatCliError(command, error));
    process.exitCode = 1;
  }
}

main();
