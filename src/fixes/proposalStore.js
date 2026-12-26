import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyProposalDecision } from './fixProposal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Local JSON store kept strictly inside UpgradeGuard's own data directory
 * (never written into the developer's scanned target project).
 */
export const DEFAULT_PROPOSALS_STORE_PATH = path.resolve(
  __dirname,
  '../../.upgradeguard-data/proposals.json',
);

export async function loadProposalStore(storePath = DEFAULT_PROPOSALS_STORE_PATH) {
  try {
    const raw = await fs.readFile(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.proposals)) {
      throw new Error(`Invalid proposal store format in ${storePath}`);
    }
    return parsed;
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { version: 1, proposals: [] };
    }
    throw error;
  }
}

export async function saveProposalStore(
  store,
  storePath = DEFAULT_PROPOSALS_STORE_PATH,
) {
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, JSON.stringify(store, null, 2), 'utf8');
}

/**
 * Insert new proposals while preserving prior approval/rejection decisions
 * for any matching proposalId already stored on disk.
 */
export async function upsertProposals(
  proposals,
  storePath = DEFAULT_PROPOSALS_STORE_PATH,
) {
  const store = await loadProposalStore(storePath);
  const byId = new Map(store.proposals.map((p) => [p.proposalId, p]));
  const merged = [];

  for (const proposal of proposals) {
    const existing = byId.get(proposal.proposalId);
    if (existing) {
      const preserved =
        existing.decision &&
        (existing.approvalStatus === 'approved' ||
          existing.approvalStatus === 'rejected')
          ? {
              ...proposal,
              approvalStatus: existing.approvalStatus,
              decision: existing.decision,
            }
          : proposal;
      byId.set(proposal.proposalId, preserved);
      merged.push(preserved);
    } else {
      byId.set(proposal.proposalId, proposal);
      merged.push(proposal);
    }
  }

  store.proposals = [...byId.values()];
  await saveProposalStore(store, storePath);
  return merged;
}

export async function getProposalById(
  proposalId,
  storePath = DEFAULT_PROPOSALS_STORE_PATH,
) {
  const store = await loadProposalStore(storePath);
  return store.proposals.find((p) => p.proposalId === proposalId) ?? null;
}

/**
 * Record a developer approve/reject decision for a persisted proposal ID.
 */
export async function updateProposalDecision(
  proposalId,
  nextStatus,
  {
    storePath = DEFAULT_PROPOSALS_STORE_PATH,
    note = null,
    forceReviewed = false,
  } = {},
) {
  const store = await loadProposalStore(storePath);
  const index = store.proposals.findIndex((p) => p.proposalId === proposalId);

  if (index === -1) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `Proposal ID "${proposalId}" was not found in the local proposal store.`,
      proposal: null,
    };
  }

  const transition = applyProposalDecision(store.proposals[index], nextStatus, {
    note,
    forceReviewed,
  });

  if (!transition.ok) {
    return transition;
  }

  store.proposals[index] = transition.proposal;
  await saveProposalStore(store, storePath);
  return transition;
}

export function formatProposalDetails(proposal, index = null) {
  const prefix = index !== null ? `${index + 1}. ` : '';
  const location = proposal.filePath
    ? `${proposal.filePath}${proposal.startLine !== null ? `:${proposal.startLine}` : ''}${proposal.endLine !== null && proposal.endLine !== proposal.startLine ? `-${proposal.endLine}` : ''}`
    : '(location unavailable)';

  const lines = [
    `${prefix}[${proposal.proposalId}] ${proposal.ruleId} — ${proposal.title} (${proposal.approvalStatus.toUpperCase()})`,
    `   Location:             ${location}`,
    `   Detection confidence: ${proposal.detectionConfidence.toUpperCase()}`,
    `   Lifecycle status:     ${proposal.lifecycleStatus}`,
    `   Target applicability: ${proposal.versionApplicability}`,
    `   Upgrade impact:       ${proposal.upgradeImpact}`,
    `   Original snippet:     ${proposal.originalSnippet ?? '(unavailable)'}`,
  ];

  if (proposal.matchedCode) {
    lines.push(`   Matched expression:   ${proposal.matchedCode}`);
  }
  lines.push(`   Proposed replacement: ${proposal.proposedReplacement ?? '(none)'} (source: ${proposal.replacementSource}, NOT applied)`);

  if (proposal.codeExample) {
    lines.push('   Illustrative example: (advisory only — not guaranteed safe)');
    for (const line of proposal.codeExample.split('\n')) {
      lines.push(`     ${line}`);
    }
  }

  if (proposal.explanation) {
    lines.push(`   Reason/Explanation:   ${proposal.explanation}`);
  }
  lines.push(
    `   Evidence refs:        ${proposal.evidenceRefs.length > 0 ? proposal.evidenceRefs.join(', ') : '(none)'}`,
  );
  if (proposal.sourceUrl) {
    lines.push(`   Official source:      ${proposal.sourceUrl}`);
  }
  if (proposal.reviewReasons?.length > 0) {
    lines.push('   Needs review because:');
    for (const reason of proposal.reviewReasons) {
      lines.push(`     - ${reason}`);
    }
  }
  if (proposal.decision) {
    lines.push(
      `   Decision:             ${proposal.decision.status.toUpperCase()} at ${proposal.decision.decidedAt}${proposal.decision.note ? ` — "${proposal.decision.note}"` : ''}`,
    );
  }

  return lines.join('\n');
}

export function formatProposalsList(proposals, storePath = DEFAULT_PROPOSALS_STORE_PATH) {
  const lines = [
    'UpgradeGuard Fix Proposals (Review Only — No Files Modified)',
    '============================================================',
    `Store:     ${storePath}`,
    `Proposals: ${proposals.length}`,
  ];

  if (proposals.length === 0) {
    lines.push('');
    lines.push('No fix proposals generated (no findings had sufficient evidence and a suggested fix).');
    return lines.join('\n');
  }

  lines.push('');
  for (const [index, proposal] of proposals.entries()) {
    lines.push(formatProposalDetails(proposal, index));
    lines.push('');
  }

  lines.push('Next steps (approval only records a decision; no files are modified):');
  lines.push('  node src/cli/index.js approve <proposal-id> [--reviewed] [--note "<reason>"]');
  lines.push('  node src/cli/index.js reject <proposal-id> [--note "<reason>"]');

  return lines.join('\n');
}
