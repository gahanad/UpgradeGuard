import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSafeFilePath } from './applyApprovedPatches.js';
import {
  APPROVAL_STATUS,
  createFixProposalModel,
} from './fixProposal.js';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidLineNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isProseInstruction(text) {
  const trimmed = text.trim();
  return /^(use |remove |replace |import |consider |switch |update |avoid |verify )/i.test(
    trimmed,
  );
}

/**
 * Read the actual source line(s) for a finding without modifying the file.
 * Returns null if filePath or line is invalid or the file cannot be read.
 */
async function readSourceLineSnippet(rootDir, filePath, startLine, endLine) {
  if (!rootDir || !isNonEmptyString(filePath) || !isValidLineNumber(startLine)) {
    return null;
  }

  let baseDir = rootDir;
  try {
    const stat = await fs.stat(rootDir);
    if (stat.isFile()) {
      baseDir = path.dirname(rootDir);
    }
  } catch {
    return null;
  }

  const safeCheck = await resolveSafeFilePath(baseDir, filePath);
  if (!safeCheck.ok) {
    return null;
  }

  try {
    const content = await fs.readFile(safeCheck.fullPath, 'utf8');
    const lines = content.split(/\r?\n/);
    if (startLine > lines.length) {
      return null;
    }
    const clampedEnd = isValidLineNumber(endLine)
      ? Math.min(lines.length, Math.max(startLine, endLine))
      : startLine;
    return lines.slice(startLine - 1, clampedEnd).join('\n');
  } catch {
    return null;
  }
}

/**
 * Create a structured Fix Proposal from a single analyzed finding.
 *
 * Returns `null` when:
 * - No meaningful suggested fix is present.
 * - Evidence status is explicitly insufficient (`no_match` or `unavailable`).
 *
 * Marks the proposal `needs_review` (never silently `pending`) when:
 * - Source context or valid line/file location is unavailable.
 * - Detection confidence is not `confirmed`.
 * - Target applicability is not `effective`, or change is already effective in source.
 * - Proposed replacement cannot be reliably mapped onto the original snippet
 *   (for example, prose advice or an unmapped illustrative AI example).
 *
 * Never modifies target project files and never executes code.
 */
export async function createFixProposal({
  finding,
  rootDir = null,
  sourceContext = null,
  sourceNodeVersion = null,
  targetNodeVersion = null,
} = {}) {
  if (!finding || typeof finding !== 'object') {
    return null;
  }

  // Do not generate proposals when evidence lookup explicitly returned no match or failed.
  if (
    finding.evidence &&
    (finding.evidence.status !== 'matched' ||
      !Array.isArray(finding.evidence.matches) ||
      finding.evidence.matches.length === 0)
  ) {
    return null;
  }

  const scannerFix = isNonEmptyString(finding.suggestedReplacement)
    ? finding.suggestedReplacement.trim()
    : null;
  const aiData =
    finding.aiAnalysis?.status === 'completed' ? finding.aiAnalysis.data : null;
  const aiSuggestedFix = isNonEmptyString(aiData?.suggestedFix)
    ? aiData.suggestedFix.trim()
    : null;
  const aiCodeExample = isNonEmptyString(aiData?.codeExample)
    ? aiData.codeExample.trim()
    : null;

  if (!scannerFix && !aiSuggestedFix) {
    return null;
  }

  const filePath = isNonEmptyString(finding.filePath) ? finding.filePath : null;
  const startLine = isValidLineNumber(finding.line) ? finding.line : null;
  const endLine = isValidLineNumber(finding.endLine)
    ? Math.max(startLine ?? finding.endLine, finding.endLine)
    : startLine;
  const column = isValidLineNumber(finding.column) ? finding.column : null;

  let originalSnippet = null;
  if (isNonEmptyString(sourceContext)) {
    originalSnippet = sourceContext;
  } else {
    originalSnippet = await readSourceLineSnippet(rootDir, filePath, startLine, endLine);
  }

  const proposedReplacement = scannerFix ?? aiSuggestedFix;
  const replacementSource =
    scannerFix && aiSuggestedFix
      ? 'combined'
      : scannerFix
        ? 'scanner'
        : 'ai';

  const explanation = isNonEmptyString(aiData?.explanation)
    ? aiData.explanation.trim()
    : isNonEmptyString(finding.message)
      ? finding.message.trim()
      : isNonEmptyString(finding.title)
        ? finding.title.trim()
        : null;

  const evidenceRefs = Array.isArray(aiData?.evidenceUsed) && aiData.evidenceUsed.length > 0
    ? [...aiData.evidenceUsed]
    : Array.isArray(finding.evidence?.matches)
      ? finding.evidence.matches.map((m) => m.id).filter(isNonEmptyString)
      : [];

  const detectionConfidence =
    finding.assessment?.detectionConfidence ??
    (finding.confidence === 'confirmed' || finding.confidence === 'potential'
      ? finding.confidence
      : 'unknown');
  const lifecycleStatus = finding.assessment?.lifecycleStatus ?? 'unknown';
  const versionApplicability = finding.assessment?.targetApplicability ?? 'unknown';
  const upgradeImpact = finding.assessment?.upgradeImpact ?? 'unknown';
  const alreadyInSource = Boolean(finding.assessment?.alreadyInSource);

  const reviewReasons = [];

  if (!filePath || startLine === null) {
    reviewReasons.push('Source file path or valid line location is unavailable.');
  }

  if (!originalSnippet) {
    reviewReasons.push('Original source snippet could not be read from the scanned file.');
  }

  if (detectionConfidence !== 'confirmed') {
    reviewReasons.push(`Detection confidence is "${detectionConfidence}" (receiver type or match is uncertain).`);
  }

  if (finding.assessment) {
    if (alreadyInSource) {
      reviewReasons.push('Change is already effective in the source Node.js version.');
    } else if (versionApplicability !== 'effective') {
      reviewReasons.push(`Target applicability is "${versionApplicability}" (not confirmed effective in target version).`);
    }
    if (upgradeImpact === 'unknown') {
      reviewReasons.push('Upgrade impact could not be determined.');
    }
  }

  // Check whether proposed replacement can be reliably mapped to original source.
  if (isProseInstruction(proposedReplacement)) {
    reviewReasons.push(
      'Proposed fix is descriptive guidance rather than a direct code replacement.',
    );
  } else if (
    !originalSnippet ||
    !isNonEmptyString(finding.matchedCode) ||
    !originalSnippet.includes(finding.matchedCode)
  ) {
    reviewReasons.push(
      'Proposed replacement could not be reliably mapped onto the original source snippet.',
    );
  } else if (aiCodeExample && replacementSource === 'ai') {
    reviewReasons.push(
      'AI-generated illustrative code examples are not treated as guaranteed safe patches.',
    );
  }

  const approvalStatus =
    reviewReasons.length > 0
      ? APPROVAL_STATUS.NEEDS_REVIEW
      : APPROVAL_STATUS.PENDING;

  return createFixProposalModel({
    ruleId: finding.ruleId,
    title: finding.title,
    filePath,
    startLine,
    endLine,
    column,
    originalSnippet,
    matchedCode: isNonEmptyString(finding.matchedCode) ? finding.matchedCode : null,
    proposedReplacement,
    codeExample: aiCodeExample,
    replacementSource,
    explanation,
    evidenceRefs,
    sourceUrl: finding.sourceUrl ?? finding.evidence?.officialSourceUrl ?? null,
    detectionConfidence,
    lifecycleStatus,
    versionApplicability,
    upgradeImpact,
    sourceNodeVersion: sourceNodeVersion ?? null,
    targetNodeVersion: targetNodeVersion ?? null,
    approvalStatus,
    reviewReasons,
  });
}

/**
 * Generate structured proposals for all eligible findings returned by analyzeProject().
 */
export async function createFixProposalsFromAnalysis(analysisResult, options = {}) {
  const proposals = [];
  const findings = Array.isArray(analysisResult?.findings)
    ? analysisResult.findings
    : [];
  const rootDir = options.rootDir ?? analysisResult?.targetDir ?? null;
  const sourceNodeVersion =
    options.sourceNodeVersion ?? analysisResult?.sourceNodeVersion ?? null;
  const targetNodeVersion =
    options.targetNodeVersion ?? analysisResult?.targetNodeVersion ?? null;

  for (const finding of findings) {
    const proposal = await createFixProposal({
      finding,
      rootDir,
      sourceNodeVersion,
      targetNodeVersion,
    });
    if (proposal) {
      proposals.push(proposal);
    }
  }

  return proposals;
}
