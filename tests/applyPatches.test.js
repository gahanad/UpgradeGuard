import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  PATCH_APPLICATION_STATUS,
  PATCH_VERIFICATION_STATUS,
  applyApprovedPatches,
  formatPatchReport,
} from '../src/fixes/applyApprovedPatches.js';
import {
  APPROVAL_STATUS,
  createFixProposalModel,
} from '../src/fixes/fixProposal.js';
import {
  loadProposalStore,
  saveProposalStore,
} from '../src/fixes/proposalStore.js';

const tempDirs = [];

async function createTempDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-patch-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

function makeProposal(overrides = {}) {
  return createFixProposalModel({
    ruleId: 'DEP0176',
    title: 'Direct fs access mode constant access is runtime-deprecated',
    filePath: 'src/check.cjs',
    startLine: 2,
    endLine: 2,
    column: 33,
    originalSnippet: 'fileSystem.accessSync(target, fileSystem.R_OK);',
    matchedCode: 'fileSystem.R_OK',
    proposedReplacement: 'fileSystem.constants.R_OK',
    codeExample: 'THIS_EXAMPLE_MUST_NEVER_BE_APPLIED();',
    replacementSource: 'scanner',
    detectionConfidence: 'confirmed',
    lifecycleStatus: 'runtime-deprecated',
    versionApplicability: 'effective',
    upgradeImpact: 'warning_only',
    approvalStatus: APPROVAL_STATUS.APPROVED,
    decision: {
      status: 'approved',
      decidedAt: '2026-12-26T12:00:00.000Z',
      note: 'Approved for isolated patch test',
      explicitlyReviewed: false,
    },
    ...overrides,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('safe patch application', () => {
  it('applies an approved proposal to an isolated working copy, verifies it, skips excluded dirs, and leaves original project untouched', async () => {
    const originalCode = [
      "const fileSystem = require('node:fs');",
      'fileSystem.accessSync(target, fileSystem.R_OK);',
    ].join('\n');
    const projectDir = await createTempDir({
      'src/check.cjs': originalCode,
      'node_modules/dep/index.js': 'module.exports = 1;\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');
    const workspaceParentDir = path.join(outDir, 'workspaces');

    const proposal = makeProposal();
    await saveProposalStore({ version: 1, proposals: [proposal] }, storePath);

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir,
    });

    assert.equal(report.summary.approvedFound, 1);
    assert.equal(report.summary.applied, 1);
    assert.equal(report.summary.verified, 1);
    assert.equal(report.summary.blocked, 0);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.results[0].applicationStatus, PATCH_APPLICATION_STATUS.APPLIED);
    assert.equal(report.results[0].verificationStatus, PATCH_VERIFICATION_STATUS.VERIFIED);

    // Working copy modified correctly, without applying illustrative codeExample.
    const patched = await fs.readFile(
      path.join(report.workingCopyPath, 'src/check.cjs'),
      'utf8',
    );
    assert.equal(
      patched,
      [
        "const fileSystem = require('node:fs');",
        'fileSystem.accessSync(target, fileSystem.constants.R_OK);',
      ].join('\n'),
    );
    assert.equal(patched.includes('THIS_EXAMPLE_MUST_NEVER_BE_APPLIED'), false);

    // Original project untouched.
    const untouched = await fs.readFile(
      path.join(projectDir, 'src/check.cjs'),
      'utf8',
    );
    assert.equal(untouched, originalCode);

    // Excluded directories were not copied into the working copy.
    await assert.rejects(() =>
      fs.access(path.join(report.workingCopyPath, 'node_modules')),
    );
    await assert.rejects(() =>
      fs.access(path.join(report.workingCopyPath, '.git')),
    );
    assert.ok(report.skippedDirs.includes('node_modules'));
    assert.ok(report.skippedDirs.includes('.git'));

    // Approval decision remains intact in store.
    const storeAfter = await loadProposalStore(storePath);
    assert.equal(storeAfter.proposals[0].approvalStatus, APPROVAL_STATUS.APPROVED);
    assert.equal(
      storeAfter.proposals[0].decision.note,
      'Approved for isolated patch test',
    );

    const formatted = formatPatchReport(report);
    assert.match(formatted, /VERIFIED/);
    assert.match(formatted, /Original project files were NOT modified/);
  });

  it('never applies pending, rejected, or needs_review proposals', async () => {
    const projectDir = await createTempDir({
      'src/check.cjs': [
        "const fileSystem = require('node:fs');",
        'fileSystem.accessSync(target, fileSystem.R_OK);',
      ].join('\n'),
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');

    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal({ proposalId: 'prop-pending', approvalStatus: APPROVAL_STATUS.PENDING, decision: null }),
          makeProposal({ proposalId: 'prop-rejected', approvalStatus: APPROVAL_STATUS.REJECTED, decision: { status: 'rejected', decidedAt: '2026-12-26T12:00:00Z', note: null } }),
          makeProposal({ proposalId: 'prop-review', approvalStatus: APPROVAL_STATUS.NEEDS_REVIEW, decision: null }),
        ],
      },
      storePath,
    );

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir: path.join(outDir, 'workspaces'),
    });

    assert.equal(report.summary.approvedFound, 0);
    assert.equal(report.summary.skippedNonApproved, 3);
    assert.equal(report.summary.applied, 0);

    const workingContent = await fs.readFile(
      path.join(report.workingCopyPath, 'src/check.cjs'),
      'utf8',
    );
    assert.match(workingContent, /fileSystem\.R_OK/);
  });

  it('blocks stale source snippets, missing source files, and duplicate original snippets', async () => {
    const projectDir = await createTempDir({
      'src/stale.cjs': "const fileSystem = require('node:fs');\n// line changed since approval\n",
      'src/dup.cjs': [
        'fileSystem.accessSync(target, fileSystem.R_OK);',
        'fileSystem.accessSync(target, fileSystem.R_OK);',
      ].join('\n'),
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');

    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal({ proposalId: 'prop-stale', filePath: 'src/stale.cjs', startLine: 2, endLine: 2 }),
          makeProposal({ proposalId: 'prop-missing', filePath: 'src/missing.cjs', startLine: 1, endLine: 1 }),
          makeProposal({ proposalId: 'prop-dup', filePath: 'src/dup.cjs', startLine: 1, endLine: 1 }),
        ],
      },
      storePath,
    );

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir: path.join(outDir, 'workspaces'),
    });

    assert.equal(report.summary.applied, 0);
    assert.equal(report.summary.blocked, 3);
    const byId = Object.fromEntries(report.results.map((r) => [r.proposalId, r]));
    assert.match(byId['prop-stale'].reason, /stale source/i);
    assert.match(byId['prop-missing'].reason, /not found/i);
    assert.match(byId['prop-dup'].reason, /duplicate/i);
  });

  it('blocks invalid paths, absolute paths, path traversal, and prose replacements', async () => {
    const projectDir = await createTempDir({
      'src/check.cjs': 'process.assert(true);\n',
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');

    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal({ proposalId: 'prop-empty', filePath: '' }),
          makeProposal({ proposalId: 'prop-abs', filePath: path.join(projectDir, 'src/check.cjs') }),
          makeProposal({ proposalId: 'prop-trav', filePath: '../../etc/passwd' }),
          makeProposal({
            proposalId: 'prop-prose',
            filePath: 'src/check.cjs',
            startLine: 1,
            endLine: 1,
            originalSnippet: 'process.assert(true);',
            matchedCode: 'process.assert(true)',
            proposedReplacement: "Use assert() from 'node:assert' instead.",
          }),
        ],
      },
      storePath,
    );

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir: path.join(outDir, 'workspaces'),
    });

    assert.equal(report.summary.applied, 0);
    assert.equal(report.summary.blocked, 4);
    const byId = Object.fromEntries(report.results.map((r) => [r.proposalId, r]));
    assert.match(byId['prop-empty'].reason, /invalid/i);
    assert.match(byId['prop-abs'].reason, /absolute/i);
    assert.match(byId['prop-trav'].reason, /traversal/i);
    assert.match(byId['prop-prose'].reason, /prose/i);
  });

  it('reports failed verification clearly when post-patch re-read does not match expected content', async () => {
    const projectDir = await createTempDir({
      'src/check.cjs': "const fileSystem = require('node:fs');\nfileSystem.accessSync(target, fileSystem.R_OK);\n",
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');

    await saveProposalStore(
      { version: 1, proposals: [makeProposal()] },
      storePath,
    );

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir: path.join(outDir, 'workspaces'),
      verifyReadFileFn: async () => Buffer.from('corrupted output\n', 'utf8'),
    });

    assert.equal(report.summary.applied, 0);
    assert.equal(report.summary.verified, 0);
    assert.equal(report.summary.failed, 1);
    assert.equal(report.results[0].applicationStatus, PATCH_APPLICATION_STATUS.FAILED);
    assert.equal(report.results[0].verificationStatus, PATCH_VERIFICATION_STATUS.FAILED);
    assert.match(report.results[0].reason, /verification failed/i);
  });

  it('safely applies multiple approved proposals across files and within the same file', async () => {
    const projectDir = await createTempDir({
      'src/multi.cjs': [
        "const fileSystem = require('node:fs');",
        'fileSystem.accessSync(a, fileSystem.R_OK);',
        'fileSystem.accessSync(b, fileSystem.W_OK);',
      ].join('\n'),
      'src/other.cjs': [
        "const fs = require('node:fs');",
        'fs.accessSync(c, fs.F_OK);',
      ].join('\n'),
    });
    const outDir = await createTempDir({});
    const storePath = path.join(outDir, 'proposals.json');

    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal({
            proposalId: 'prop-1',
            filePath: 'src/multi.cjs',
            startLine: 2,
            endLine: 2,
            originalSnippet: 'fileSystem.accessSync(a, fileSystem.R_OK);',
            matchedCode: 'fileSystem.R_OK',
            proposedReplacement: 'fileSystem.constants.R_OK',
          }),
          makeProposal({
            proposalId: 'prop-2',
            filePath: 'src/multi.cjs',
            startLine: 3,
            endLine: 3,
            originalSnippet: 'fileSystem.accessSync(b, fileSystem.W_OK);',
            matchedCode: 'fileSystem.W_OK',
            proposedReplacement: 'fileSystem.constants.W_OK',
          }),
          makeProposal({
            proposalId: 'prop-3',
            filePath: 'src/other.cjs',
            startLine: 2,
            endLine: 2,
            originalSnippet: 'fs.accessSync(c, fs.F_OK);',
            matchedCode: 'fs.F_OK',
            proposedReplacement: 'fs.constants.F_OK',
          }),
        ],
      },
      storePath,
    );

    const report = await applyApprovedPatches({
      projectDir,
      storePath,
      workspaceParentDir: path.join(outDir, 'workspaces'),
    });

    assert.equal(report.summary.applied, 3);
    assert.equal(report.summary.verified, 3);
    assert.equal(report.summary.blocked, 0);
    assert.equal(report.summary.failed, 0);

    const multiPatched = await fs.readFile(
      path.join(report.workingCopyPath, 'src/multi.cjs'),
      'utf8',
    );
    assert.match(multiPatched, /fileSystem\.constants\.R_OK/);
    assert.match(multiPatched, /fileSystem\.constants\.W_OK/);

    const otherPatched = await fs.readFile(
      path.join(report.workingCopyPath, 'src/other.cjs'),
      'utf8',
    );
    assert.match(otherPatched, /fs\.constants\.F_OK/);

    // Originals remain untouched.
    const multiOrig = await fs.readFile(path.join(projectDir, 'src/multi.cjs'), 'utf8');
    assert.match(multiOrig, /fileSystem\.R_OK/);
    assert.match(multiOrig, /fileSystem\.W_OK/);
  });
});
