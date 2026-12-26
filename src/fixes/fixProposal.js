import crypto from 'node:crypto';

export const APPROVAL_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  NEEDS_REVIEW: 'needs_review',
});

const VALID_APPROVAL_STATUSES = new Set(Object.values(APPROVAL_STATUS));

/**
 * Derive a deterministic short proposal ID from the finding's identity so
 * re-running proposal generation preserves prior approval/rejection decisions.
 */
export function buildProposalId({ ruleId, filePath, startLine, endLine, matchedCode }) {
  const key = [
    ruleId ?? 'unknown-rule',
    filePath ?? 'unknown-file',
    startLine ?? 'no-start',
    endLine ?? 'no-end',
    matchedCode ?? '',
  ].join('|');
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `prop-${hash}`;
}

/**
 * Build a normalized, read-only Fix Proposal object.
 * Does NOT invent missing locations or source snippets.
 */
export function createFixProposalModel({
  proposalId,
  findingId,
  ruleId,
  title,
  filePath = null,
  startLine = null,
  endLine = null,
  column = null,
  originalSnippet = null,
  matchedCode = null,
  proposedReplacement = null,
  codeExample = null,
  replacementSource = 'none',
  explanation = null,
  evidenceRefs = [],
  sourceUrl = null,
  detectionConfidence = 'unknown',
  lifecycleStatus = 'unknown',
  versionApplicability = 'unknown',
  upgradeImpact = 'unknown',
  sourceNodeVersion = null,
  targetNodeVersion = null,
  approvalStatus = APPROVAL_STATUS.PENDING,
  reviewReasons = [],
  decision = null,
  createdAt = new Date().toISOString(),
}) {
  if (!VALID_APPROVAL_STATUSES.has(approvalStatus)) {
    throw new TypeError(`Invalid approvalStatus "${approvalStatus}".`);
  }

  return {
    proposalId:
      proposalId ??
      buildProposalId({ ruleId, filePath, startLine, endLine, matchedCode }),
    findingId:
      findingId ??
      `${ruleId ?? 'UNKNOWN'}:${filePath ?? 'unknown'}:${startLine ?? 'unknown'}:${column ?? 'unknown'}`,
    ruleId: ruleId ?? 'UNKNOWN',
    title: title ?? ruleId ?? 'Untitled finding',
    filePath,
    startLine,
    endLine,
    column,
    originalSnippet,
    matchedCode,
    proposedReplacement,
    codeExample,
    replacementSource,
    explanation,
    evidenceRefs: Array.isArray(evidenceRefs) ? [...evidenceRefs] : [],
    sourceUrl,
    detectionConfidence,
    lifecycleStatus,
    versionApplicability,
    upgradeImpact,
    sourceNodeVersion,
    targetNodeVersion,
    approvalStatus,
    reviewReasons: Array.isArray(reviewReasons) ? [...reviewReasons] : [],
    decision,
    createdAt,
  };
}

/**
 * Apply an approval or rejection transition to a proposal without mutating it.
 *
 * Enforces:
 * - No duplicate or contradictory decisions once approved or rejected.
 * - Proposals marked `needs_review` cannot be approved without explicit review.
 */
export function applyProposalDecision(
  proposal,
  nextStatus,
  { note = null, forceReviewed = false, decidedAt = new Date().toISOString() } = {},
) {
  if (!proposal || typeof proposal !== 'object') {
    return {
      ok: false,
      code: 'INVALID_PROPOSAL',
      message: 'Proposal object is required.',
      proposal: null,
    };
  }

  if (
    nextStatus !== APPROVAL_STATUS.APPROVED &&
    nextStatus !== APPROVAL_STATUS.REJECTED
  ) {
    return {
      ok: false,
      code: 'INVALID_DECISION',
      message: `Decision must be "${APPROVAL_STATUS.APPROVED}" or "${APPROVAL_STATUS.REJECTED}".`,
      proposal: null,
    };
  }

  if (
    proposal.approvalStatus === APPROVAL_STATUS.APPROVED ||
    proposal.approvalStatus === APPROVAL_STATUS.REJECTED
  ) {
    return {
      ok: false,
      code: 'ALREADY_DECIDED',
      message: `Proposal "${proposal.proposalId}" is already ${proposal.approvalStatus} and cannot be changed to ${nextStatus}.`,
      proposal: null,
    };
  }

  if (
    nextStatus === APPROVAL_STATUS.APPROVED &&
    proposal.approvalStatus === APPROVAL_STATUS.NEEDS_REVIEW &&
    !forceReviewed
  ) {
    const reasons =
      proposal.reviewReasons?.length > 0
        ? ` Reasons: ${proposal.reviewReasons.join('; ')}`
        : '';
    return {
      ok: false,
      code: 'NEEDS_REVIEW',
      message: `Proposal "${proposal.proposalId}" is marked needs_review and cannot be approved without explicit review (--reviewed).${reasons}`,
      proposal: null,
    };
  }

  const updated = {
    ...proposal,
    approvalStatus: nextStatus,
    decision: {
      status: nextStatus,
      decidedAt,
      note: typeof note === 'string' && note.trim() ? note.trim() : null,
      explicitlyReviewed:
        proposal.approvalStatus === APPROVAL_STATUS.NEEDS_REVIEW &&
        nextStatus === APPROVAL_STATUS.APPROVED
          ? Boolean(forceReviewed)
          : false,
    },
  };

  return {
    ok: true,
    code: null,
    message: null,
    proposal: updated,
  };
}
