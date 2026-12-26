import {
  analyzeProject,
  formatAnalysisReport,
} from '../core/analyzeProject.js';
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
import { scanProject } from '../scanner/scanProject.js';

function printUsage() {
  console.log(
    [
      'UpgradeGuard – Upgrade Impact Checker',
      '',
      'Usage:',
      '  npm start -- scan <target-directory>',
      '  npm start -- analyze <target-directory> [--ai | --no-ai] [--source <version>] [--target <version>] [--debug]',
      '  npm start -- proposals <target-directory> [--ai | --no-ai] [--source <version>] [--target <version>] [--debug]',
      '  npm start -- approve <proposal-id> [--reviewed] [--note "<reason>"]',
      '  npm start -- reject <proposal-id> [--note "<reason>"]',
      '  npm start -- apply-approved <target-directory>',
      '',
      'Note: approve/reject only record decisions in UpgradeGuard\'s local store.',
      'apply-approved writes ONLY to an isolated working copy, never the original project.',
    ].join('\n'),
  );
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
      sourceNodeVersion = arg.slice('--source='.length);
    } else if (arg === '--target') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --target flag.');
      }
      targetNodeVersion = value;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      targetNodeVersion = arg.slice('--target='.length);
    } else if (!arg.startsWith('--') && !targetDir) {
      targetDir = arg;
    }
  }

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
      note = arg.slice('--note='.length);
    } else if (!arg.startsWith('--') && !proposalId) {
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

const VALID_COMMANDS = new Set([
  'scan',
  'analyze',
  'proposals',
  'approve',
  'reject',
  'apply-approved',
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
    if (command === 'approve' || command === 'reject') {
      const { proposalId, note, forceReviewed } = parseDecisionArgs(rest);
      if (!proposalId) {
        console.error(`Error: Missing proposal ID for ${command} command.`);
        printUsage();
        process.exitCode = 1;
        return;
      }

      const existing = await getProposalById(proposalId);
      if (!existing) {
        console.error(`Error: Proposal ID "${proposalId}" was not found.`);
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
        console.error(`Decision rejected [${result.code}]: ${result.message}`);
        process.exitCode = 1;
        return;
      }

      console.log(
        `Decision recorded: "${proposalId}" is now ${result.proposal.approvalStatus.toUpperCase()} (no files modified).`,
      );
      return;
    }

    if (command === 'apply-approved') {
      const targetDir = rest.find((arg) => !arg.startsWith('--'));
      if (!targetDir) {
        console.error('Error: Missing target directory for apply-approved command.');
        printUsage();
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
        console.error('Error: Missing target directory for proposals command.');
        printUsage();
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
        console.error('Error: Missing target directory for analyze command.');
        printUsage();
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

    const targetDir = rest.find((arg) => !arg.startsWith('--'));
    if (!targetDir) {
      console.error('Error: Missing target directory for scan command.');
      printUsage();
      process.exitCode = 1;
      return;
    }

    const result = await scanProject({
      targetDir,
      rules: getNode22To24Rules(),
    });
    console.log(formatScanReport(result));
  } catch (error) {
    console.error(`Command "${command}" failed: ${error.message}`);
    process.exitCode = 1;
  }
}

main();
