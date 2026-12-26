import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createFixProposal } from '../src/fixes/createFixProposal.js';
import {
  APPROVAL_STATUS,
  applyProposalDecision,
} from '../src/fixes/fixProposal.js';
import {
  formatProposalsList,
  getProposalById,
  loadProposalStore,
  updateProposalDecision,
  upsertProposals,
} from '../src/fixes/proposalStore.js';

const tempDirs = [];

async function createTempDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-fixes-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

function makeMatchedFinding(overrides = {}) {
  return {
    ruleId: 'DEP0176',
    title: 'Direct fs access mode constant access is runtime-deprecated',
    status: 'runtime-deprecated',
    severity: 'warning',
    filePath: 'check.cjs',
    line: 2,
    column: 33,
    matchedCode: 'fileSystem.R_OK',
    suggestedReplacement: 'fileSystem.constants.R_OK',
    sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
    confidence: 'confirmed',
    assessment: {
      detectionConfidence: 'confirmed',
      lifecycleStatus: 'runtime-deprecated',
      targetApplicability: 'effective',
      upgradeImpact: 'warning_only',
      alreadyInSource: false,
    },
    evidence: {
      status: 'matched',
      matches: [
        {
          id: 'DEP0176::chunk-0',
          document: 'Use fs.constants.R_OK instead of fs.R_OK.',
          metadata: {
            ruleId: 'DEP0176',
            officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
          },
        },
      ],
    },
    aiAnalysis: {
      status: 'completed',
      data: {
        title: 'DEP0176',
        severity: 'warning',
        explanation: 'Direct access to fileSystem.R_OK emits a runtime warning in Node.js 24.',
        impact: 'Warning only; still runs in Node.js 24.',
        suggestedFix: 'fileSystem.constants.R_OK',
        codeExample: 'Before:\nfileSystem.accessSync(t, fileSystem.R_OK);\nAfter:\nfileSystem.accessSync(t, fileSystem.constants.R_OK);',
        confidence: 'confirmed',
        evidenceUsed: ['DEP0176::chunk-0'],
        limitations: [],
      },
    },
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('createFixProposal', () => {
  it('creates a valid pending proposal using actual source context without modifying the file', async () => {
    const originalContent = [
      "const fileSystem = require('node:fs');",
      'fileSystem.accessSync(target, fileSystem.R_OK);',
    ].join('\n');
    const dir = await createTempDir({ 'check.cjs': originalContent });

    const proposal = await createFixProposal({
      finding: makeMatchedFinding(),
      rootDir: dir,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });

    assert.ok(proposal);
    assert.match(proposal.proposalId, /^prop-[a-f0-9]{12}$/);
    assert.equal(proposal.ruleId, 'DEP0176');
    assert.equal(proposal.filePath, 'check.cjs');
    assert.equal(proposal.startLine, 2);
    assert.equal(proposal.endLine, 2);
    assert.equal(
      proposal.originalSnippet,
      'fileSystem.accessSync(target, fileSystem.R_OK);',
    );
    assert.equal(proposal.proposedReplacement, 'fileSystem.constants.R_OK');
    assert.equal(proposal.detectionConfidence, 'confirmed');
    assert.equal(proposal.lifecycleStatus, 'runtime-deprecated');
    assert.equal(proposal.versionApplicability, 'effective');
    assert.equal(proposal.upgradeImpact, 'warning_only');
    assert.deepEqual(proposal.evidenceRefs, ['DEP0176::chunk-0']);
    assert.equal(proposal.approvalStatus, APPROVAL_STATUS.PENDING);
    assert.deepEqual(proposal.reviewReasons, []);

    // Verify scanned source file is completely untouched.
    const afterContent = await fs.readFile(path.join(dir, 'check.cjs'), 'utf8');
    assert.equal(afterContent, originalContent);
  });

  it('returns null when suggested fix is missing or evidence is insufficient', async () => {
    const dir = await createTempDir({ 'a.js': 'fs.accessSync(p, fs.F_OK);\n' });

    const noFix = await createFixProposal({
      finding: makeMatchedFinding({
        filePath: 'a.js',
        line: 1,
        suggestedReplacement: null,
        aiAnalysis: { status: 'disabled', data: null },
      }),
      rootDir: dir,
    });
    assert.equal(noFix, null);

    const noEvidence = await createFixProposal({
      finding: makeMatchedFinding({
        filePath: 'a.js',
        line: 1,
        evidence: { status: 'no_match', matches: [] },
      }),
      rootDir: dir,
    });
    assert.equal(noEvidence, null);
  });

  it('marks proposal needs_review when source context or valid location is missing', async () => {
    const dir = await createTempDir({ 'short.cjs': 'only one line\n' });

    const missingContext = await createFixProposal({
      finding: makeMatchedFinding({ filePath: 'nonexistent.cjs', line: 2 }),
      rootDir: dir,
    });
    assert.equal(missingContext.originalSnippet, null);
    assert.equal(missingContext.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);
    assert.ok(missingContext.reviewReasons.length >= 1);

    const badLocation = await createFixProposal({
      finding: makeMatchedFinding({ filePath: 'short.cjs', line: 99 }),
      rootDir: dir,
    });
    assert.equal(badLocation.originalSnippet, null);
    assert.equal(badLocation.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);

    const missingLine = await createFixProposal({
      finding: makeMatchedFinding({ filePath: 'short.cjs', line: null }),
      rootDir: dir,
    });
    assert.equal(missingLine.startLine, null);
    assert.equal(missingLine.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);
  });

  it('marks uncertain, prose-only, or not-yet-effective findings as needs_review', async () => {
    const dir = await createTempDir({
      'app.js': 'process.assert(true);\ndirent.path;\n',
    });

    const proseProposal = await createFixProposal({
      finding: makeMatchedFinding({
        ruleId: 'DEP0100',
        filePath: 'app.js',
        line: 1,
        matchedCode: 'process.assert(true)',
        suggestedReplacement: "Use assert() from 'node:assert' instead.",
        aiAnalysis: null,
      }),
      rootDir: dir,
    });
    assert.equal(proseProposal.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);

    const potentialProposal = await createFixProposal({
      finding: makeMatchedFinding({
        ruleId: 'DEP0178',
        filePath: 'app.js',
        line: 2,
        matchedCode: 'dirent.path',
        suggestedReplacement: 'dirent.parentPath',
        confidence: 'potential',
        assessment: {
          detectionConfidence: 'potential',
          lifecycleStatus: 'removed',
          targetApplicability: 'effective',
          upgradeImpact: 'breaking_change',
          alreadyInSource: false,
        },
        aiAnalysis: null,
      }),
      rootDir: dir,
    });
    assert.equal(potentialProposal.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);

    const futureProposal = await createFixProposal({
      finding: makeMatchedFinding({
        ruleId: 'DEP0194',
        filePath: 'app.js',
        line: 1,
        matchedCode: 'process.assert(true)',
        suggestedReplacement: 'newExpr',
        assessment: {
          detectionConfidence: 'confirmed',
          lifecycleStatus: 'removed',
          targetApplicability: 'not_yet_effective',
          upgradeImpact: 'no_current_breaking_impact',
          alreadyInSource: false,
        },
        aiAnalysis: null,
      }),
      rootDir: dir,
    });
    assert.equal(futureProposal.approvalStatus, APPROVAL_STATUS.NEEDS_REVIEW);
  });
});

describe('proposal approval workflow and persistence', () => {
  it('approves or rejects pending proposals, blocks duplicate decisions, and blocks unreviewed needs_review approval', async () => {
    const dir = await createTempDir({
      'check.cjs': "const fileSystem = require('node:fs');\nfileSystem.accessSync(t, fileSystem.R_OK);\n",
    });

    const pending = await createFixProposal({
      finding: makeMatchedFinding(),
      rootDir: dir,
    });
    assert.equal(pending.approvalStatus, APPROVAL_STATUS.PENDING);

    const approved = applyProposalDecision(pending, APPROVAL_STATUS.APPROVED, {
      note: 'Verified manually',
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.proposal.approvalStatus, APPROVAL_STATUS.APPROVED);
    assert.equal(approved.proposal.decision.note, 'Verified manually');

    // Duplicate/contradictory decision rejected.
    const dup = applyProposalDecision(approved.proposal, APPROVAL_STATUS.REJECTED);
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'ALREADY_DECIDED');

    // Needs-review approval blocked without explicit review flag.
    const needsReview = {
      ...pending,
      approvalStatus: APPROVAL_STATUS.NEEDS_REVIEW,
      reviewReasons: ['Uncertain receiver'],
    };
    const blocked = applyProposalDecision(needsReview, APPROVAL_STATUS.APPROVED);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'NEEDS_REVIEW');

    const explicitOk = applyProposalDecision(needsReview, APPROVAL_STATUS.APPROVED, {
      forceReviewed: true,
    });
    assert.equal(explicitOk.ok, true);
    assert.equal(explicitOk.proposal.decision.explicitlyReviewed, true);

    const rejected = applyProposalDecision(pending, APPROVAL_STATUS.REJECTED);
    assert.equal(rejected.ok, true);
    assert.equal(rejected.proposal.approvalStatus, APPROVAL_STATUS.REJECTED);
  });

  it('persists decisions across separate load/upsert cycles and reports invalid proposal IDs', async () => {
    const projectDir = await createTempDir({
      'check.cjs': "const fileSystem = require('node:fs');\nfileSystem.accessSync(t, fileSystem.R_OK);\n",
    });
    const storeDir = await createTempDir({});
    const storePath = path.join(storeDir, 'proposals.json');

    const proposal = await createFixProposal({
      finding: makeMatchedFinding(),
      rootDir: projectDir,
    });

    await upsertProposals([proposal], storePath);

    const invalid = await updateProposalDecision(
      'prop-doesnotexist',
      APPROVAL_STATUS.APPROVED,
      { storePath },
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'NOT_FOUND');

    const approveRes = await updateProposalDecision(
      proposal.proposalId,
      APPROVAL_STATUS.APPROVED,
      { storePath, note: 'Approved in review' },
    );
    assert.equal(approveRes.ok, true);

    // Simulate a second CLI execution reading and re-upserting the same finding.
    const reloaded = await getProposalById(proposal.proposalId, storePath);
    assert.equal(reloaded.approvalStatus, APPROVAL_STATUS.APPROVED);
    assert.equal(reloaded.decision.note, 'Approved in review');

    const reupserted = await upsertProposals([proposal], storePath);
    assert.equal(reupserted[0].approvalStatus, APPROVAL_STATUS.APPROVED);

    const store = await loadProposalStore(storePath);
    assert.equal(store.proposals.length, 1);

    const listText = formatProposalsList(store.proposals, storePath);
    assert.match(listText, /No Files Modified/);
    assert.match(listText, new RegExp(proposal.proposalId));

    // Confirm nothing was written into the scanned project directory.
    const projectFiles = await fs.readdir(projectDir);
    assert.deepEqual(projectFiles, ['check.cjs']);
  });
});
