import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_STATUS } from './fixProposal.js';
import {
  DEFAULT_PROPOSALS_STORE_PATH,
  loadProposalStore,
} from './proposalStore.js';
import {
  DEFAULT_COPY_EXCLUDE_DIRS,
  DEFAULT_WORKSPACE_PARENT_DIR,
  createIsolatedWorkingCopy,
} from './workingCopy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_PATCH_REPORTS_DIR = path.resolve(
  __dirname,
  '../../.upgradeguard-data/patch-reports',
);
export const PATCH_MANIFEST_FILENAME = '.upgradeguard-patch-report.json';

export const PATCH_APPLICATION_STATUS = Object.freeze({
  APPLIED: 'applied',
  BLOCKED: 'blocked',
  FAILED: 'failed',
});

export const PATCH_VERIFICATION_STATUS = Object.freeze({
  VERIFIED: 'verified',
  FAILED: 'failed',
  NOT_RUN: 'not_run',
});

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isProseInstruction(text) {
  const trimmed = String(text ?? '').trim();
  return /^(use |remove |replace |import |consider |switch |update |avoid |verify )/i.test(
    trimmed,
  );
}

export function countOccurrences(haystack, needle) {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) {
      break;
    }
    count += 1;
    index = found + needle.length;
  }
  return count;
}

/**
 * Safely validate a proposal-supplied relative path against a root directory.
 * Rejects absolute paths, Windows drive/UNC paths, null bytes, traversal segments,
 * and symbolic links along the path.
 */
export async function resolveSafeFilePath(rootDir, relativeFilePath) {
  if (!isNonEmptyString(relativeFilePath)) {
    return { ok: false, reason: 'Invalid or missing file path.' };
  }

  if (relativeFilePath.includes('\0')) {
    return { ok: false, reason: 'File path contains a null byte.' };
  }

  if (
    path.isAbsolute(relativeFilePath) ||
    /^[A-Za-z]:/.test(relativeFilePath) ||
    relativeFilePath.startsWith('\\') ||
    relativeFilePath.startsWith('/')
  ) {
    return { ok: false, reason: `Absolute file path rejected: "${relativeFilePath}".` };
  }

  const normalized = relativeFilePath.replaceAll('\\', '/');
  const rawSegments = normalized.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return { ok: false, reason: `Path traversal rejected: "${relativeFilePath}".` };
  }

  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, normalized);
  const relFromRoot = path.relative(resolvedRoot, fullPath);

  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return {
      ok: false,
      reason: `Resolved file path escapes target directory: "${relativeFilePath}".`,
    };
  }

  // Reject symlinks on any path segment inside rootDir to prevent escape writes.
  let current = resolvedRoot;
  const cleanSegments = relFromRoot.split(path.sep);
  for (const segment of cleanSegments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ok: false, reason: `Target file not found: "${relativeFilePath}".` };
      }
      return {
        ok: false,
        reason: `Unable to inspect path "${relativeFilePath}": ${error.message}`,
      };
    }

    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Refusing to follow symbolic link at "${relativeFilePath}".`,
      };
    }
  }

  const finalStat = await fs.lstat(fullPath);
  if (!finalStat.isFile()) {
    return { ok: false, reason: `Target path is not a regular file: "${relativeFilePath}".` };
  }

  const realRoot = await fs.realpath(resolvedRoot);
  const realFull = await fs.realpath(fullPath);
  const realRel = path.relative(realRoot, realFull);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return {
      ok: false,
      reason: `Real file path escapes target directory: "${relativeFilePath}".`,
    };
  }

  return { ok: true, fullPath, normalizedRelPath: normalized };
}

/**
 * Read a file strictly as valid UTF-8 text (rejecting binary/null bytes and
 * invalid UTF-8 byte sequences).
 */
export async function readUtf8FileStrict(filePath, readFileFn = fs.readFile) {
  let buffer;
  try {
    buffer = await readFileFn(filePath);
  } catch (error) {
    return { ok: false, reason: `Unable to read file: ${error.message}` };
  }

  if (Buffer.isBuffer(buffer)) {
    if (buffer.includes(0)) {
      return { ok: false, reason: 'Unsupported binary file (contains null bytes).' };
    }
    try {
      return { ok: true, content: utf8Decoder.decode(buffer) };
    } catch {
      return { ok: false, reason: 'Unsupported file encoding (invalid UTF-8).' };
    }
  }

  if (typeof buffer === 'string') {
    return { ok: true, content: buffer };
  }

  return { ok: false, reason: 'Unexpected file read result.' };
}

/**
 * Compute an exact literal replacement for `originalSnippet` using
 * `matchedCode -> proposedReplacement`. Never uses Gemini's `codeExample`
 * and never performs fuzzy matching.
 */
export function buildExactReplacement(proposal) {
  const originalSnippet = proposal.originalSnippet;
  const matchedCode = proposal.matchedCode;
  const proposedReplacement = proposal.proposedReplacement;

  if (!isNonEmptyString(originalSnippet)) {
    return { ok: false, reason: 'Proposal is missing originalSnippet.' };
  }
  if (!isNonEmptyString(matchedCode)) {
    return { ok: false, reason: 'Proposal is missing matchedCode for exact mapping.' };
  }
  if (!isNonEmptyString(proposedReplacement)) {
    return { ok: false, reason: 'Proposal is missing proposedReplacement.' };
  }
  if (isProseInstruction(proposedReplacement)) {
    return {
      ok: false,
      reason: 'Proposed replacement is prose guidance rather than an executable code patch.',
    };
  }

  const countInSnippet = countOccurrences(originalSnippet, matchedCode);
  if (countInSnippet === 0) {
    return {
      ok: false,
      reason: 'matchedCode was not found inside the recorded originalSnippet.',
    };
  }
  if (countInSnippet > 1) {
    return {
      ok: false,
      reason: 'matchedCode occurs multiple times inside originalSnippet (ambiguous mapping).',
    };
  }

  const idx = originalSnippet.indexOf(matchedCode);
  const replacementSnippet =
    originalSnippet.slice(0, idx) +
    proposedReplacement +
    originalSnippet.slice(idx + matchedCode.length);

  if (replacementSnippet === originalSnippet) {
    return {
      ok: false,
      reason: 'Proposed replacement is identical to the original snippet (no-op).',
    };
  }

  return { ok: true, replacementSnippet };
}

function makeResult(proposal, applicationStatus, verificationStatus, reason = null) {
  return {
    proposalId: proposal.proposalId ?? null,
    ruleId: proposal.ruleId ?? null,
    filePath: proposal.filePath ?? null,
    approvalStatus: proposal.approvalStatus ?? null,
    applicationStatus,
    verificationStatus,
    reason,
    timestamp: new Date().toISOString(),
  };
}

export function checkOriginalLineMatch(content, proposal) {
  if (typeof proposal.startLine !== 'number' || !Number.isInteger(proposal.startLine) || proposal.startLine < 1) {
    return { ok: true };
  }
  const lines = content.split(/\r?\n/);
  const endLine =
    typeof proposal.endLine === 'number' && proposal.endLine >= proposal.startLine
      ? proposal.endLine
      : proposal.startLine;

  if (endLine > lines.length) {
    return {
      ok: false,
      reason: `Stale source: recorded line range ${proposal.startLine}-${endLine} exceeds current file length (${lines.length} lines).`,
    };
  }

  const currentLineSlice = lines.slice(proposal.startLine - 1, endLine).join('\n');
  if (currentLineSlice !== proposal.originalSnippet) {
    return {
      ok: false,
      reason: `Stale source: content at line ${proposal.startLine} no longer matches the approved proposal snippet.`,
    };
  }

  return { ok: true };
}

/**
 * Safely apply ONLY approved proposals to an isolated working copy of `projectDir`.
 *
 * - Never modifies the original project.
 * - Never modifies approval decisions stored in `.upgradeguard-data/proposals.json`.
 * - Blocks stale source, duplicate snippets, invalid/traversal paths, symlinks,
 *   unmappable/prose replacements, and unreadable/non-UTF-8 files.
 * - Verifies every applied patch by re-reading the modified working copy file.
 */
export async function applyApprovedPatches({
  projectDir,
  storePath = DEFAULT_PROPOSALS_STORE_PATH,
  workspaceParentDir = DEFAULT_WORKSPACE_PARENT_DIR,
  excludeDirs = DEFAULT_COPY_EXCLUDE_DIRS,
  verifyReadFileFn = fs.readFile,
} = {}) {
  const runTimestamp = new Date().toISOString();
  const store = await loadProposalStore(storePath);

  const approvedProposals = store.proposals.filter(
    (p) => p.approvalStatus === APPROVAL_STATUS.APPROVED,
  );
  const skippedNonApproved = store.proposals.length - approvedProposals.length;

  const workingCopy = await createIsolatedWorkingCopy({
    targetPath: projectDir,
    workspaceParentDir,
    excludeDirs,
  });

  const results = [];
  const originalFileHashes = {};

  for (const proposal of approvedProposals) {
    // 1. Validate explicit replacement mapping (never uses codeExample).
    const mapping = buildExactReplacement(proposal);
    if (!mapping.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          mapping.reason,
        ),
      );
      continue;
    }

    // 2. Validate file paths inside both original project and working copy.
    const origPathCheck = await resolveSafeFilePath(
      workingCopy.originalProjectDir,
      proposal.filePath,
    );
    if (!origPathCheck.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          origPathCheck.reason,
        ),
      );
      continue;
    }

    const workPathCheck = await resolveSafeFilePath(
      workingCopy.workingCopyPath,
      proposal.filePath,
    );
    if (!workPathCheck.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          workPathCheck.reason,
        ),
      );
      continue;
    }

    // 3. Stale source protection: verify original project matches approved snippet.
    const originalRead = await readUtf8FileStrict(origPathCheck.fullPath);
    if (!originalRead.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          `Original file read failed: ${originalRead.reason}`,
        ),
      );
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(originalFileHashes, origPathCheck.normalizedRelPath)) {
      originalFileHashes[origPathCheck.normalizedRelPath] = crypto
        .createHash('sha256')
        .update(Buffer.from(originalRead.content, 'utf8'))
        .digest('hex');
    }

    const lineMatch = checkOriginalLineMatch(originalRead.content, proposal);
    if (!lineMatch.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          lineMatch.reason,
        ),
      );
      continue;
    }

    const originalCount = countOccurrences(
      originalRead.content,
      proposal.originalSnippet,
    );
    if (originalCount === 0) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          'Stale source: original snippet was not found in the original file.',
        ),
      );
      continue;
    }
    if (originalCount > 1) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          `Duplicate original snippet: found ${originalCount} exact matches in file; refusing ambiguous replacement.`,
        ),
      );
      continue;
    }

    // 4. Verify exact-once match in the isolated working copy before replacing.
    const workRead = await readUtf8FileStrict(workPathCheck.fullPath);
    if (!workRead.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          `Working copy read failed: ${workRead.reason}`,
        ),
      );
      continue;
    }

    const workCount = countOccurrences(workRead.content, proposal.originalSnippet);
    if (workCount === 0) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          'Original snippet was not found in the working copy (may have been modified by an earlier patch).',
        ),
      );
      continue;
    }
    if (workCount > 1) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.BLOCKED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          `Duplicate original snippet in working copy (${workCount} occurrences); refusing ambiguous replacement.`,
        ),
      );
      continue;
    }

    const replaceIndex = workRead.content.indexOf(proposal.originalSnippet);
    const updatedContent =
      workRead.content.slice(0, replaceIndex) +
      mapping.replacementSnippet +
      workRead.content.slice(replaceIndex + proposal.originalSnippet.length);

    // 5. Write ONLY inside the isolated working copy.
    try {
      await fs.writeFile(workPathCheck.fullPath, updatedContent, 'utf8');
    } catch (error) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.FAILED,
          PATCH_VERIFICATION_STATUS.NOT_RUN,
          `Failed to write patched file in working copy: ${error.message}`,
        ),
      );
      continue;
    }

    // 6. Re-read and verify the patched working copy file.
    const verifyRead = await readUtf8FileStrict(
      workPathCheck.fullPath,
      verifyReadFileFn,
    );
    if (!verifyRead.ok) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.FAILED,
          PATCH_VERIFICATION_STATUS.FAILED,
          `Patch verification read failed: ${verifyRead.reason}`,
        ),
      );
      continue;
    }

    const replacedSlice = verifyRead.content.slice(
      replaceIndex,
      replaceIndex + mapping.replacementSnippet.length,
    );
    const replacementPresent = replacedSlice === mapping.replacementSnippet;
    const originalRemovedAtLocation =
      verifyRead.content.slice(
        replaceIndex,
        replaceIndex + proposal.originalSnippet.length,
      ) !== proposal.originalSnippet;
    const exactMatch = verifyRead.content === updatedContent;

    if (!replacementPresent || !originalRemovedAtLocation || !exactMatch) {
      results.push(
        makeResult(
          proposal,
          PATCH_APPLICATION_STATUS.FAILED,
          PATCH_VERIFICATION_STATUS.FAILED,
          'Post-patch verification failed: re-read content did not match the expected patched output.',
        ),
      );
      continue;
    }

    results.push(
      makeResult(
        proposal,
        PATCH_APPLICATION_STATUS.APPLIED,
        PATCH_VERIFICATION_STATUS.VERIFIED,
        null,
      ),
    );
  }

  const applied = results.filter(
    (r) => r.applicationStatus === PATCH_APPLICATION_STATUS.APPLIED,
  ).length;
  const blocked = results.filter(
    (r) => r.applicationStatus === PATCH_APPLICATION_STATUS.BLOCKED,
  ).length;
  const failed = results.filter(
    (r) => r.applicationStatus === PATCH_APPLICATION_STATUS.FAILED,
  ).length;
  const verified = results.filter(
    (r) => r.verificationStatus === PATCH_VERIFICATION_STATUS.VERIFIED,
  ).length;

  const report = {
    originalProjectPath: workingCopy.originalProjectPath,
    originalProjectDir: workingCopy.originalProjectDir,
    workingCopyPath: workingCopy.workingCopyPath,
    filesCopied: workingCopy.filesCopied,
    excludePolicy: workingCopy.excludePolicy,
    skippedDirs: workingCopy.skippedDirs,
    skippedSymlinks: workingCopy.skippedSymlinks,
    originalFileHashes,
    timestamp: runTimestamp,
    summary: {
      approvedFound: approvedProposals.length,
      skippedNonApproved,
      applied,
      blocked,
      failed,
      verified,
    },
    results,
    reportPath: null,
  };

  // Persist a provenance manifest inside the isolated working copy (NOT the
  // original project) so Step 11 can cryptographically tie Step 9 -> Step 10.
  try {
    const manifestPath = path.join(workingCopy.workingCopyPath, PATCH_MANIFEST_FILENAME);
    await fs.writeFile(manifestPath, JSON.stringify(report, null, 2), 'utf8');
    await fs.mkdir(DEFAULT_PATCH_REPORTS_DIR, { recursive: true });
    const stamp = runTimestamp.replaceAll(/[:.]/g, '-');
    const suffix = crypto.randomBytes(4).toString('hex');
    const savedPath = path.join(DEFAULT_PATCH_REPORTS_DIR, `patch-${stamp}-${suffix}.json`);
    report.reportPath = savedPath;
    await fs.writeFile(savedPath, JSON.stringify(report, null, 2), 'utf8');
    await fs.writeFile(manifestPath, JSON.stringify(report, null, 2), 'utf8');
  } catch {
    // Do not fail callers that use custom isolated temp directories if report dir write fails.
  }

  return report;
}

export function formatPatchReport(report) {
  const lines = [
    'UpgradeGuard Safe Patch Application Report',
    '==========================================',
    `Timestamp:           ${report.timestamp}`,
    `Original project:    ${report.originalProjectPath}`,
    `Working copy:        ${report.workingCopyPath}`,
    `Files copied:        ${report.filesCopied}`,
    `Excluded dir policy: ${report.excludePolicy.join(', ')}`,
    `Approved found:      ${report.summary.approvedFound} (${report.summary.skippedNonApproved} non-approved skipped)`,
    `Applied:             ${report.summary.applied}`,
    `Verified:            ${report.summary.verified}`,
    `Blocked:             ${report.summary.blocked}`,
    `Failed:              ${report.summary.failed}`,
  ];

  if (report.skippedSymlinks?.length > 0) {
    lines.push(`Skipped symlinks:    ${report.skippedSymlinks.join(', ')}`);
  }

  lines.push('');
  lines.push('Original project files were NOT modified.');
  lines.push('Proposal approval decisions were NOT modified.');

  if (report.results.length > 0) {
    lines.push('');
    lines.push('Patch Results:');
    lines.push('--------------');
    for (const [index, entry] of report.results.entries()) {
      lines.push(
        `${index + 1}. [${entry.proposalId}] ${entry.ruleId} — ${entry.filePath ?? '(no file)'}`,
      );
      lines.push(`   Approval:     ${entry.approvalStatus}`);
      lines.push(`   Application:  ${entry.applicationStatus.toUpperCase()}`);
      lines.push(`   Verification: ${entry.verificationStatus.toUpperCase()}`);
      if (entry.reason) {
        lines.push(`   Reason:       ${entry.reason}`);
      }
      lines.push(`   Timestamp:    ${entry.timestamp}`);
      lines.push('');
    }
  } else {
    lines.push('');
    lines.push('No approved proposals found to apply.');
  }

  return lines.join('\n');
}
