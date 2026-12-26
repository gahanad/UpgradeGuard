import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeNodeVersion } from '../core/nodeVersion.js';
import {
  PATCH_APPLICATION_STATUS,
  PATCH_MANIFEST_FILENAME,
  PATCH_VERIFICATION_STATUS,
  buildExactReplacement,
  checkOriginalLineMatch,
  countOccurrences,
  readUtf8FileStrict,
  resolveSafeFilePath,
} from './applyApprovedPatches.js';
import {
  DEFAULT_BACKUP_PARENT_DIR,
  createVerifiedBackup,
  rollbackFromBackup,
  sha256Buffer,
} from './backupManager.js';
import { APPROVAL_STATUS } from './fixProposal.js';
import {
  DEFAULT_PROPOSALS_STORE_PATH,
  loadProposalStore,
} from './proposalStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_FINAL_REPORTS_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/final-reports',
);

export const FINAL_APPLICATION_STATUS = Object.freeze({
  APPLIED: 'applied',
  ROLLED_BACK: 'rolled_back',
  ROLLBACK_FAILED: 'rollback_failed',
  BLOCKED: 'blocked',
  FAILED: 'failed',
});

function normalizeComparePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function readJsonFile(filePath, label) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return { ok: true, data: JSON.parse(raw), error: null };
  } catch (error) {
    return {
      ok: false,
      data: null,
      error:
        error?.code === 'ENOENT'
          ? `${label} not found: "${filePath}".`
          : `Invalid ${label} at "${filePath}": ${error.message}`,
    };
  }
}

async function saveFinalReport(report, reportsDir) {
  await fs.mkdir(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const reportPath = path.join(reportsDir, `final-${stamp}-${suffix}.json`);
  report.reportPath = reportPath;
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  return reportPath;
}

function validateRuntimeReport(runtimeReport, originalProjectDir, patchedWorkingCopyDir) {
  const errors = [];

  if (!runtimeReport || typeof runtimeReport !== 'object') {
    return ['Runtime verification report is not a valid object.'];
  }

  if (runtimeReport.outcome !== 'PASS') {
    errors.push(
      `Runtime verification outcome must be exactly "PASS"; found "${runtimeReport.outcome ?? 'missing'}".`,
    );
  }

  if (
    !runtimeReport.originalProjectPath ||
    normalizeComparePath(runtimeReport.originalProjectPath) !==
      normalizeComparePath(originalProjectDir)
  ) {
    errors.push(
      `Runtime report originalProjectPath ("${runtimeReport.originalProjectPath ?? 'missing'}") does not match "${path.resolve(originalProjectDir)}".`,
    );
  }

  if (
    !runtimeReport.patchedWorkingCopyPath ||
    normalizeComparePath(runtimeReport.patchedWorkingCopyPath) !==
      normalizeComparePath(patchedWorkingCopyDir)
  ) {
    errors.push(
      `Runtime report patchedWorkingCopyPath ("${runtimeReport.patchedWorkingCopyPath ?? 'missing'}") does not match "${path.resolve(patchedWorkingCopyDir)}".`,
    );
  }

  const srcVer = normalizeNodeVersion(runtimeReport.sourceNodeVersion);
  const tgtVer = normalizeNodeVersion(runtimeReport.targetNodeVersion);
  if (srcVer.precision !== 'exact') {
    errors.push(
      `Runtime report sourceNodeVersion must be an exact semver; found "${runtimeReport.sourceNodeVersion ?? ''}".`,
    );
  }
  if (tgtVer.precision !== 'exact') {
    errors.push(
      `Runtime report targetNodeVersion must be an exact semver; found "${runtimeReport.targetNodeVersion ?? ''}".`,
    );
  }

  if (!runtimeReport.selectedCommand || typeof runtimeReport.selectedCommand !== 'string') {
    errors.push('Runtime report does not record an executed test command.');
  }

  const base = runtimeReport.baseline;
  const cand = runtimeReport.candidate;
  if (!base || base.status !== 'passed' || base.exitCode !== 0 || base.timedOut) {
    errors.push('Runtime report does not contain a successful baseline execution.');
  }
  if (!cand || cand.status !== 'passed' || cand.exitCode !== 0 || cand.timedOut) {
    errors.push('Runtime report does not contain a successful candidate execution.');
  }
  if (base?.commandDisplay && cand?.commandDisplay && base.commandDisplay !== cand.commandDisplay) {
    errors.push('Baseline and candidate executions did not run the same test command.');
  }

  return errors;
}

/**
 * Step 11: Final Application and Rollback.
 *
 * The ONLY step in UpgradeGuard allowed to modify the original project.
 * Fails closed on any missing proof, staleness, developer edit, backup failure,
 * or missing explicit confirmation.
 */
export async function applyFinalPatches({
  originalProjectDir,
  patchedWorkingCopyDir,
  runtimeReportPath,
  patchReportPath = null,
  storePath = DEFAULT_PROPOSALS_STORE_PATH,
  backupParentDir = DEFAULT_BACKUP_PARENT_DIR,
  reportsDir = DEFAULT_FINAL_REPORTS_DIR,
  confirm = false,
  saveReport = true,
  // Injectable hooks for failure & rollback testing only:
  backupWriteFileFn = fs.writeFile,
  backupReadFileFn = fs.readFile,
  applyWriteFileFn = fs.writeFile,
  applyRenameFn = fs.rename,
  postVerifyReadFileFn = fs.readFile,
  rollbackWriteFileFn = fs.writeFile,
  rollbackRenameFn = fs.rename,
  rollbackReadFileFn = fs.readFile,
} = {}) {
  const timestamp = new Date().toISOString();
  const resolvedOriginal = path.resolve(originalProjectDir);
  const resolvedWorkingCopy = path.resolve(patchedWorkingCopyDir);
  const resolvedRuntimeReport = path.resolve(runtimeReportPath);

  const report = {
    timestamp,
    originalProjectPath: resolvedOriginal,
    patchedWorkingCopyPath: resolvedWorkingCopy,
    runtimeReportPath: resolvedRuntimeReport,
    sourceNodeVersion: null,
    targetNodeVersion: null,
    runtimeOutcome: null,
    confirmationRequired: false,
    appliedProposalIds: [],
    modifiedFiles: [],
    originalFileHashes: {},
    finalFileHashes: {},
    backupDir: null,
    backupVerificationStatus: 'not_run',
    applicationStatus: FINAL_APPLICATION_STATUS.BLOCKED,
    postVerificationStatus: 'not_run',
    rollbackStatus: 'not_needed',
    recoveryInfo: null,
    patchResults: [],
    reasons: [],
    reportPath: null,
  };

  async function finalize() {
    if (saveReport && reportsDir) {
      await saveFinalReport(report, reportsDir);
    }
    return report;
  }

  // 1. Load and validate runtime verification report.
  const runtimeRead = await readJsonFile(
    resolvedRuntimeReport,
    'runtime verification report',
  );
  if (!runtimeRead.ok) {
    report.reasons.push(runtimeRead.error);
    return finalize();
  }

  const runtimeReport = runtimeRead.data;
  report.sourceNodeVersion = runtimeReport.sourceNodeVersion ?? null;
  report.targetNodeVersion = runtimeReport.targetNodeVersion ?? null;
  report.runtimeOutcome = runtimeReport.outcome ?? null;

  const runtimeErrors = validateRuntimeReport(
    runtimeReport,
    resolvedOriginal,
    resolvedWorkingCopy,
  );
  if (runtimeErrors.length > 0) {
    report.reasons.push(...runtimeErrors);
    return finalize();
  }

  // 2. Load and validate Step 9 patch manifest linking working copy -> applied/verified proposals.
  const resolvedPatchReportPath = patchReportPath
    ? path.resolve(patchReportPath)
    : path.join(resolvedWorkingCopy, PATCH_MANIFEST_FILENAME);
  const patchManifestRead = await readJsonFile(
    resolvedPatchReportPath,
    'Step 9 patch verification manifest',
  );
  if (!patchManifestRead.ok) {
    report.reasons.push(
      `${patchManifestRead.error} Cannot prove which verified patches belong to this working copy.`,
    );
    return finalize();
  }

  const patchManifest = patchManifestRead.data;
  const manifestOriginal = patchManifest.originalProjectDir ?? patchManifest.originalProjectPath;
  if (
    !manifestOriginal ||
    normalizeComparePath(manifestOriginal) !== normalizeComparePath(resolvedOriginal)
  ) {
    report.reasons.push(
      'Step 9 patch manifest does not correspond to the specified original project directory.',
    );
    return finalize();
  }
  if (
    !patchManifest.workingCopyPath ||
    normalizeComparePath(patchManifest.workingCopyPath) !==
      normalizeComparePath(resolvedWorkingCopy)
  ) {
    report.reasons.push(
      'Step 9 patch manifest does not correspond to the specified patched working copy.',
    );
    return finalize();
  }

  const verifiedPatchIds = new Set(
    (patchManifest.results ?? [])
      .filter(
        (r) =>
          r.applicationStatus === PATCH_APPLICATION_STATUS.APPLIED &&
          r.verificationStatus === PATCH_VERIFICATION_STATUS.VERIFIED &&
          r.proposalId,
      )
      .map((r) => r.proposalId),
  );

  if (verifiedPatchIds.size === 0) {
    report.reasons.push(
      'No patches were applied and verified in the Step 9 patch manifest.',
    );
    return finalize();
  }

  // 3. Re-check proposal store: every proposal must still exist and remain APPROVED.
  let store;
  try {
    store = await loadProposalStore(storePath);
  } catch (error) {
    report.reasons.push(`Failed to load proposal store: ${error.message}`);
    return finalize();
  }

  const proposalsById = new Map(store.proposals.map((p) => [p.proposalId, p]));
  const eligibleProposals = [];

  for (const proposalId of verifiedPatchIds) {
    const proposal = proposalsById.get(proposalId);
    if (!proposal) {
      report.reasons.push(
        `Verified proposal "${proposalId}" no longer exists in the proposal store.`,
      );
      return finalize();
    }
    if (proposal.approvalStatus !== APPROVAL_STATUS.APPROVED) {
      report.reasons.push(
        `Verified proposal "${proposalId}" is no longer approved (current status: "${proposal.approvalStatus}").`,
      );
      return finalize();
    }
    eligibleProposals.push(proposal);
  }

  // 4. Pre-flight ALL paths, mappings, staleness, and post-verification edit checks BEFORE modifying anything.
  const plannedFiles = new Map();
  const recordedHashes = patchManifest.originalFileHashes ?? {};

  for (const proposal of eligibleProposals) {
    const mapping = buildExactReplacement(proposal);
    if (!mapping.ok) {
      report.reasons.push(`Proposal "${proposal.proposalId}" blocked: ${mapping.reason}`);
      return finalize();
    }

    const pathCheck = await resolveSafeFilePath(resolvedOriginal, proposal.filePath);
    if (!pathCheck.ok) {
      report.reasons.push(`Proposal "${proposal.proposalId}" blocked: ${pathCheck.reason}`);
      return finalize();
    }

    let plan = plannedFiles.get(pathCheck.normalizedRelPath);
    if (!plan) {
      const origBuf = await fs.readFile(pathCheck.fullPath);
      const stat = await fs.lstat(pathCheck.fullPath);
      const decoded = await readUtf8FileStrict(
        pathCheck.fullPath,
        async () => origBuf,
      );
      if (!decoded.ok) {
        report.reasons.push(`Proposal "${proposal.proposalId}" blocked: ${decoded.reason}`);
        return finalize();
      }

      const currentHash = sha256Buffer(origBuf);
      const expectedHash = recordedHashes[pathCheck.normalizedRelPath];
      if (expectedHash && currentHash !== expectedHash) {
        report.reasons.push(
          `Stale source / developer edit detected in "${pathCheck.normalizedRelPath}": current SHA-256 differs from the file verified in Step 9. Refusing to overwrite changes.`,
        );
        return finalize();
      }

      plan = {
        normalizedRelPath: pathCheck.normalizedRelPath,
        fullPath: pathCheck.fullPath,
        originalBuffer: origBuf,
        originalContent: decoded.content,
        currentContent: decoded.content,
        originalHash: currentHash,
        mode: stat.mode,
        patches: [],
      };
      plannedFiles.set(pathCheck.normalizedRelPath, plan);
    }

    // Check against original unpatched content for staleness / already-applied state.
    const lineCheck = checkOriginalLineMatch(plan.originalContent, proposal);
    if (!lineCheck.ok) {
      report.reasons.push(
        `Proposal "${proposal.proposalId}" blocked: ${lineCheck.reason}`,
      );
      return finalize();
    }

    const origCount = countOccurrences(plan.originalContent, proposal.originalSnippet);
    if (origCount === 0) {
      const alreadyApplied =
        countOccurrences(plan.originalContent, mapping.replacementSnippet) > 0;
      report.reasons.push(
        alreadyApplied
          ? `Proposal "${proposal.proposalId}" blocked: patch appears already applied in "${pathCheck.normalizedRelPath}".`
          : `Proposal "${proposal.proposalId}" blocked: stale source — snippet not found in "${pathCheck.normalizedRelPath}".`,
      );
      return finalize();
    }
    if (origCount > 1) {
      report.reasons.push(
        `Proposal "${proposal.proposalId}" blocked: duplicate original snippet (${origCount} occurrences) in "${pathCheck.normalizedRelPath}".`,
      );
      return finalize();
    }

    const currentCount = countOccurrences(plan.currentContent, proposal.originalSnippet);
    if (currentCount !== 1) {
      report.reasons.push(
        `Proposal "${proposal.proposalId}" blocked: overlapping or ambiguous patch inside "${pathCheck.normalizedRelPath}".`,
      );
      return finalize();
    }

    const replaceIndex = plan.currentContent.indexOf(proposal.originalSnippet);
    plan.currentContent =
      plan.currentContent.slice(0, replaceIndex) +
      mapping.replacementSnippet +
      plan.currentContent.slice(replaceIndex + proposal.originalSnippet.length);

    plan.patches.push({
      proposalId: proposal.proposalId,
      ruleId: proposal.ruleId,
      originalSnippet: proposal.originalSnippet,
      replacementSnippet: mapping.replacementSnippet,
      replaceIndex,
    });
  }

  const fileList = [...plannedFiles.values()];
  for (const plan of fileList) {
    plan.finalBuffer = Buffer.from(plan.currentContent, 'utf8');
    plan.finalHash = sha256Buffer(plan.finalBuffer);
    report.originalFileHashes[plan.normalizedRelPath] = plan.originalHash;
  }

  report.appliedProposalIds = eligibleProposals.map((p) => p.proposalId);
  report.modifiedFiles = fileList.map((f) => f.normalizedRelPath);

  // 5. Developer confirmation gate — validate & show plan without modifying original.
  if (!confirm) {
    report.confirmationRequired = true;
    report.applicationStatus = FINAL_APPLICATION_STATUS.BLOCKED;
    report.reasons.push(
      'Explicit developer confirmation (--confirm) is required before modifying the original project.',
    );
    return finalize();
  }

  // 6. Create and verify backup of ONLY the files to be modified.
  const backupResult = await createVerifiedBackup({
    originalProjectDir: resolvedOriginal,
    files: fileList,
    backupParentDir,
    writeFileFn: backupWriteFileFn,
    readFileFn: backupReadFileFn,
  });

  report.backupDir = backupResult.backupDir;
  if (!backupResult.ok) {
    report.backupVerificationStatus = 'failed';
    report.applicationStatus = FINAL_APPLICATION_STATUS.BLOCKED;
    report.reasons.push(
      `Backup creation or verification failed; original project was NOT modified. Details: ${backupResult.error}`,
    );
    return finalize();
  }
  report.backupVerificationStatus = 'verified';

  // 7. Apply prepared changes atomically (temp file + rename) inside a transaction.
  const actuallyModified = [];
  let transactionError = null;

  for (const plan of fileList) {
    const tempPath = path.join(
      path.dirname(plan.fullPath),
      `.upgradeguard-final-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    try {
      await applyWriteFileFn(tempPath, plan.finalBuffer, { mode: plan.mode });
      await applyRenameFn(tempPath, plan.fullPath);
      actuallyModified.push(plan.normalizedRelPath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      transactionError = `Failed to apply "${plan.normalizedRelPath}": ${error.message}`;
      break;
    }
  }

  // 8. Post-application verification (re-read every modified original file).
  if (!transactionError) {
    for (const plan of fileList) {
      try {
        const readBack = await postVerifyReadFileFn(plan.fullPath);
        const readBuf = Buffer.isBuffer(readBack)
          ? readBack
          : Buffer.from(String(readBack), 'utf8');
        const readHash = sha256Buffer(readBuf);
        report.finalFileHashes[plan.normalizedRelPath] = readHash;

        if (readHash !== plan.finalHash) {
          transactionError = `Post-application hash mismatch for "${plan.normalizedRelPath}".`;
          break;
        }

        const text = readBuf.toString('utf8');
        for (const patch of plan.patches) {
          const present =
            text.slice(
              patch.replaceIndex,
              patch.replaceIndex + patch.replacementSnippet.length,
            ) === patch.replacementSnippet;
          const oldStillAtLoc =
            text.slice(
              patch.replaceIndex,
              patch.replaceIndex + patch.originalSnippet.length,
            ) === patch.originalSnippet;

          if (!present || oldStillAtLoc) {
            transactionError = `Post-application content verification failed for proposal "${patch.proposalId}" in "${plan.normalizedRelPath}".`;
            break;
          }

          report.patchResults.push({
            proposalId: patch.proposalId,
            ruleId: patch.ruleId,
            filePath: plan.normalizedRelPath,
            verificationStatus: 'verified',
          });
        }

        if (transactionError) {
          break;
        }
      } catch (error) {
        transactionError = `Post-application verification read failed for "${plan.normalizedRelPath}": ${error.message}`;
        break;
      }
    }
  }

  if (!transactionError) {
    report.applicationStatus = FINAL_APPLICATION_STATUS.APPLIED;
    report.postVerificationStatus = 'verified';
    report.rollbackStatus = 'not_needed';
    return finalize();
  }

  // 9. Rollback all modified files from verified backup if anything failed.
  report.postVerificationStatus = 'failed';
  report.reasons.push(transactionError);

  const rollbackResult = await rollbackFromBackup({
    originalProjectDir: resolvedOriginal,
    backupDir: backupResult.backupDir,
    modifiedRelPaths: actuallyModified,
    manifest: backupResult.manifest,
    writeFileFn: rollbackWriteFileFn,
    renameFn: rollbackRenameFn,
    readFileFn: rollbackReadFileFn,
  });

  if (rollbackResult.ok) {
    report.applicationStatus = FINAL_APPLICATION_STATUS.ROLLED_BACK;
    report.rollbackStatus = 'verified_restored';
    report.recoveryInfo = `All ${rollbackResult.restored.length} modified file(s) were restored and hash-verified from backup "${backupResult.backupDir}".`;
  } else {
    report.applicationStatus = FINAL_APPLICATION_STATUS.ROLLBACK_FAILED;
    report.rollbackStatus = 'failed';
    const affected = rollbackResult.failed.map((f) => `${f.filePath} (${f.reason})`).join('; ');
    report.recoveryInfo = `ROLLBACK FAILED for: ${affected}. Backup is preserved at "${backupResult.backupDir}". Manually restore files listed in manifest.json.`;
    report.reasons.push(`Rollback failed for ${rollbackResult.failed.length} file(s).`);
  }

  return finalize();
}

export function formatFinalReport(report) {
  const lines = [
    'UpgradeGuard Final Application Report',
    '=====================================',
    `Timestamp:              ${report.timestamp}`,
    `Application status:     ${report.applicationStatus.toUpperCase()}`,
    `Original project:       ${report.originalProjectPath}`,
    `Patched working copy:   ${report.patchedWorkingCopyPath}`,
    `Runtime report:         ${report.runtimeReportPath}`,
    `Node.js upgrade:        ${report.sourceNodeVersion ?? 'unknown'} -> ${report.targetNodeVersion ?? 'unknown'}`,
    `Runtime outcome:        ${report.runtimeOutcome ?? 'unknown'}`,
    `Approved verified IDs:  ${report.appliedProposalIds.length > 0 ? report.appliedProposalIds.join(', ') : '(none)'}`,
    `Files to modify/mod.:   ${report.modifiedFiles.length > 0 ? report.modifiedFiles.join(', ') : '(none)'}`,
    `Backup directory:       ${report.backupDir ?? DEFAULT_BACKUP_PARENT_DIR}`,
    `Backup verification:    ${report.backupVerificationStatus}`,
    `Post-apply verify:      ${report.postVerificationStatus}`,
    `Rollback status:        ${report.rollbackStatus}`,
  ];

  if (report.reportPath) {
    lines.push(`Report JSON:            ${report.reportPath}`);
  }

  if (report.confirmationRequired) {
    lines.push('');
    lines.push('PLAN ONLY — No files were modified.');
    lines.push('Re-run with --confirm to create a verified backup and apply these patches to the original project.');
  }

  if (report.reasons?.length > 0) {
    lines.push('');
    lines.push('Details / Reasons:');
    for (const reason of report.reasons) {
      lines.push(`  - ${reason}`);
    }
  }

  if (report.recoveryInfo) {
    lines.push('');
    lines.push(`Recovery info: ${report.recoveryInfo}`);
  }

  return lines.join('\n');
}
