/**
 * Format a runtime verification comparison report for readable console output.
 */
function formatExecutionBlock(label, run) {
  if (!run) {
    return [`${label}: (not executed)`];
  }
  const lines = [
    `${label}:`,
    `  Node version: ${run.nodeVersion ?? 'unknown'}`,
    `  Command:      ${run.commandDisplay ?? 'unknown'}`,
    `  Status:       ${run.status}`,
    `  Exit code:    ${run.exitCode !== null && run.exitCode !== undefined ? run.exitCode : 'n/a'}`,
    `  Duration:     ${run.durationMs ?? 0}ms`,
    `  Started:      ${run.startedAt ?? 'n/a'}`,
    `  Ended:        ${run.endedAt ?? 'n/a'}`,
  ];
  if (run.timedOut) {
    lines.push('  Timed out:    yes');
  }
  if (run.error) {
    lines.push(`  Error:        ${run.error}`);
  }
  return lines;
}

function formatInstallBlock(label, install) {
  if (!install) {
    return [`  ${label}: (not run)`];
  }
  const lines = [
    `  ${label}: ${install.status}${install.commandDisplay ? ` (${install.commandDisplay})` : ''}`,
  ];
  if (install.exitCode !== null && install.exitCode !== undefined) {
    lines.push(`    Exit code: ${install.exitCode}, Duration: ${install.durationMs ?? 0}ms`);
  }
  if (install.reason) {
    lines.push(`    Note:      ${install.reason}`);
  }
  return lines;
}

export function formatRuntimeReport(report) {
  const lines = [
    'UpgradeGuard Runtime Verification Report',
    '========================================',
    `Timestamp:         ${report.timestamp}`,
    `Outcome:           ${report.outcome}`,
    `Original project:  ${report.originalProjectPath}`,
    `Patched copy:      ${report.patchedWorkingCopyPath}`,
    `Baseline copy:     ${report.baselineCopyPath ?? '(not created)'}`,
    `Candidate copy:    ${report.candidateCopyPath ?? '(not created)'}`,
    `Source Node.js:    ${report.sourceNodeVersion}`,
    `Target Node.js:    ${report.targetNodeVersion}`,
    `Selected command:  ${report.selectedCommand ?? '(none)'}`,
    `Lifecycle scripts: ${report.dependencyInstall?.lifecycleScriptsAllowed ? 'ENABLED (explicit opt-in)' : 'DISABLED (--ignore-scripts)'}`,
  ];

  if (report.reportPath) {
    lines.push(`Report JSON:       ${report.reportPath}`);
  }

  if (report.reasons?.length > 0) {
    lines.push('');
    lines.push('Reasons:');
    for (const reason of report.reasons) {
      lines.push(`  - ${reason}`);
    }
  }

  lines.push('');
  lines.push('Dependency Installation:');
  lines.push(...formatInstallBlock('Baseline ', report.dependencyInstall?.baseline));
  lines.push(...formatInstallBlock('Candidate', report.dependencyInstall?.candidate));

  lines.push('');
  lines.push(...formatExecutionBlock('Baseline Execution (source)', report.baseline));
  lines.push('');
  lines.push(...formatExecutionBlock('Candidate Execution (target)', report.candidate));

  if (report.limitations?.length > 0) {
    lines.push('');
    lines.push('Limitations:');
    for (const item of report.limitations) {
      lines.push(`  - ${item}`);
    }
  }

  lines.push('');
  lines.push('Original project and Step 9 patched working copy were NOT modified.');

  return lines.join('\n');
}
