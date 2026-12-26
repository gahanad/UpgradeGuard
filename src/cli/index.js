import {
  analyzeProject,
  formatAnalysisReport,
} from '../core/analyzeProject.js';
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
      '  npm start -- analyze <target-directory> [--ai | --no-ai]',
    ].join('\n'),
  );
}

async function main() {
  const args = process.argv.slice(2);
  const [command, ...rest] = args;

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  if (command !== 'scan' && command !== 'analyze') {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  const targetDir = rest.find((arg) => !arg.startsWith('--'));
  const flags = new Set(rest.filter((arg) => arg.startsWith('--')));
  const enableAi = flags.has('--ai') && !flags.has('--no-ai');

  if (!targetDir) {
    console.error(`Error: Missing target directory for ${command} command.`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  try {
    if (command === 'analyze') {
      if (enableAi) {
        loadEnv();
      }
      const result = await analyzeProject({
        targetDir,
        rules: getNode22To24Rules(),
        includeDependencies: true,
        enableAi,
      });
      console.log(formatAnalysisReport(result));
      return;
    }

    const result = await scanProject({
      targetDir,
      rules: getNode22To24Rules(),
    });
    console.log(formatScanReport(result));
  } catch (error) {
    console.error(`${command === 'analyze' ? 'Analysis' : 'Scan'} failed: ${error.message}`);
    process.exitCode = 1;
  }
}

main();
