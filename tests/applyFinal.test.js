import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  PATCH_MANIFEST_FILENAME,
  applyApprovedPatches,
} from '../src/fixes/applyApprovedPatches.js';
import {
  FINAL_APPLICATION_STATUS,
  applyFinalPatches,
  formatFinalReport,
} from '../src/fixes/applyFinalPatches.js';
import { sha256Buffer } from '../src/fixes/backupManager.js';
import {
  APPROVAL_STATUS,
  createFixProposalModel,
} from '../src/fixes/fixProposal.js';
import { saveProposalStore } from '../src/fixes/proposalStore.js';

const tempDirs = [];

async function createTempDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-final-'));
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
    proposalId: 'prop-final-1',
    ruleId: 'DEP0176',
    title: 'Direct fs access mode constant access is runtime-deprecated',
    filePath: 'src/check.cjs',
    startLine: 2,
    endLine: 2,
    column: 25,
    originalSnippet: "fs.accessSync('x', fs.F_OK);",
    matchedCode: 'fs.F_OK',
    proposedReplacement: 'fs.constants.F_OK',
    codeExample: 'NEVER_APPLY_THIS_CODE();',
    replacementSource: 'scanner',
    detectionConfidence: 'confirmed',
    lifecycleStatus: 'runtime-deprecated',
    versionApplicability: 'effective',
    upgradeImpact: 'warning_only',
    approvalStatus: APPROVAL_STATUS.APPROVED,
    decision: {
      status: 'approved',
      decidedAt: '2026-12-26T14:00:00.000Z',
      note: 'Approved',
      explicitlyReviewed: false,
    },
    ...overrides,
  });
}

async function setupVerifiedScenario({
  files = null,
  proposals = null,
  runtimeOverrides = {},
} = {}) {
  const defaultFiles = {
    'src/check.cjs': "const fs = require('node:fs');\nfs.accessSync('x', fs.F_OK);\n",
    'src/untouched.cjs': 'module.exports = 42;\n',
  };
  const projectDir = await createTempDir(files ?? defaultFiles);
  const outDir = await createTempDir({});
  const storePath = path.join(outDir, 'proposals.json');
  const workspaceParentDir = path.join(outDir, 'workspaces');
  const backupParentDir = path.join(outDir, 'backups');
  const reportsDir = path.join(outDir, 'final-reports');

  const proposalList = proposals ?? [makeProposal()];
  await saveProposalStore({ version: 1, proposals: proposalList }, storePath);

  const patchReport = await applyApprovedPatches({
    projectDir,
    storePath,
    workspaceParentDir,
  });

  const runtimeReport = {
    timestamp: '2026-12-26T14:30:00.000Z',
    originalProjectPath: projectDir,
    patchedWorkingCopyPath: patchReport.workingCopyPath,
    sourceNodeVersion: '22.19.0',
    targetNodeVersion: '24.18.0',
    selectedCommand: 'npm test',
    baseline: {
      nodeVersion: '22.19.0',
      commandDisplay: 'npm test',
      status: 'passed',
      exitCode: 0,
      timedOut: false,
    },
    candidate: {
      nodeVersion: '24.18.0',
      commandDisplay: 'npm test',
      status: 'passed',
      exitCode: 0,
      timedOut: false,
    },
    outcome: 'PASS',
    ...runtimeOverrides,
  };

  const runtimeReportPath = path.join(outDir, 'runtime-report.json');
  await fs.writeFile(runtimeReportPath, JSON.stringify(runtimeReport, null, 2), 'utf8');

  return {
    projectDir,
    outDir,
    storePath,
    backupParentDir,
    reportsDir,
    patchReport,
    runtimeReportPath,
    workingCopyPath: patchReport.workingCopyPath,
    proposalList,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('applyFinalPatches (Step 11)', () => {
  it('applies verified approved patches after PASS, verifies backup & post-apply hashes, leaves unrelated files untouched, and blocks re-runs', async () => {
    const ctx = await setupVerifiedScenario();
    const untouchedBefore = await fs.readFile(path.join(ctx.projectDir, 'src/untouched.cjs'), 'utf8');
    const origCheckBuf = await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'));
    const origHash = sha256Buffer(origCheckBuf);

    // Without confirm: plan only, no original modification.
    const plan = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: false,
    });
    assert.equal(plan.confirmationRequired, true);
    assert.equal(plan.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.equal(
      sha256Buffer(await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'))),
      origHash,
    );
    assert.match(formatFinalReport(plan), /PLAN ONLY/);

    // With confirm: creates verified backup, applies patch, verifies post-apply.
    const applied = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });

    assert.equal(applied.applicationStatus, FINAL_APPLICATION_STATUS.APPLIED);
    assert.equal(applied.backupVerificationStatus, 'verified');
    assert.equal(applied.postVerificationStatus, 'verified');
    assert.equal(applied.rollbackStatus, 'not_needed');
    assert.deepEqual(applied.appliedProposalIds, ['prop-final-1']);
    assert.deepEqual(applied.modifiedFiles, ['src/check.cjs']);
    assert.equal(applied.originalFileHashes['src/check.cjs'], origHash);

    const newContent = await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'), 'utf8');
    assert.match(newContent, /fs\.constants\.F_OK/);
    assert.equal(newContent.includes('NEVER_APPLY_THIS_CODE'), false);
    assert.equal(
      await fs.readFile(path.join(ctx.projectDir, 'src/untouched.cjs'), 'utf8'),
      untouchedBefore,
    );

    // Backup preserved with exact original hash.
    const backupBuf = await fs.readFile(path.join(applied.backupDir, 'files/src/check.cjs'));
    assert.equal(sha256Buffer(backupBuf), origHash);
    // Final JSON report exists.
    assert.equal(JSON.parse(await fs.readFile(applied.reportPath, 'utf8')).applicationStatus, 'applied');

    // Re-running does not duplicate patches or overwrite backups.
    const rerun = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });
    assert.equal(rerun.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    const backupDirs = await fs.readdir(ctx.backupParentDir);
    assert.equal(backupDirs.length, 1);
  });

  it('blocks REGRESSION, EXISTING_FAILURE, INCONCLUSIVE, and missing runtime reports', async () => {
    for (const outcome of ['REGRESSION', 'EXISTING_FAILURE', 'INCONCLUSIVE']) {
      const ctx = await setupVerifiedScenario({ runtimeOverrides: { outcome } });
      const res = await applyFinalPatches({
        originalProjectDir: ctx.projectDir,
        patchedWorkingCopyDir: ctx.workingCopyPath,
        runtimeReportPath: ctx.runtimeReportPath,
        storePath: ctx.storePath,
        backupParentDir: ctx.backupParentDir,
        reportsDir: ctx.reportsDir,
        confirm: true,
      });
      assert.equal(res.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      assert.match(res.reasons[0], new RegExp(outcome));
    }

    const ctx = await setupVerifiedScenario();
    const missing = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: path.join(ctx.outDir, 'does-not-exist.json'),
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });
    assert.equal(missing.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(missing.reasons[0], /not found/i);
  });

  it('rejects runtime reports from another project or another working copy', async () => {
    const ctx = await setupVerifiedScenario({
      runtimeOverrides: { originalProjectPath: path.resolve('some-other-project') },
    });
    const wrongProject = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });
    assert.equal(wrongProject.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(wrongProject.reasons[0], /originalProjectPath/i);

    const ctx2 = await setupVerifiedScenario({
      runtimeOverrides: { patchedWorkingCopyPath: path.resolve('some-other-copy') },
    });
    const wrongCopy = await applyFinalPatches({
      originalProjectDir: ctx2.projectDir,
      patchedWorkingCopyDir: ctx2.workingCopyPath,
      runtimeReportPath: ctx2.runtimeReportPath,
      storePath: ctx2.storePath,
      backupParentDir: ctx2.backupParentDir,
      reportsDir: ctx2.reportsDir,
      confirm: true,
    });
    assert.equal(wrongCopy.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(wrongCopy.reasons[0], /patchedWorkingCopyPath/i);
  });

  it('rejects unapproved proposals and unverified patches', async () => {
    const ctx = await setupVerifiedScenario();
    // Demote proposal from approved -> rejected after Step 9/10.
    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal({
            approvalStatus: APPROVAL_STATUS.REJECTED,
            decision: { status: 'rejected', decidedAt: '2026-12-26T15:00:00Z', note: null },
          }),
        ],
      },
      ctx.storePath,
    );
    const unapproved = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });
    assert.equal(unapproved.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(unapproved.reasons[0], /no longer approved/i);

    // Tamper Step 9 manifest to mark patch as not verified.
    const ctx2 = await setupVerifiedScenario();
    const manifestPath = path.join(ctx2.workingCopyPath, PATCH_MANIFEST_FILENAME);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.results[0].verificationStatus = 'failed';
    await fs.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
    const unverified = await applyFinalPatches({
      originalProjectDir: ctx2.projectDir,
      patchedWorkingCopyDir: ctx2.workingCopyPath,
      runtimeReportPath: ctx2.runtimeReportPath,
      storePath: ctx2.storePath,
      backupParentDir: ctx2.backupParentDir,
      reportsDir: ctx2.reportsDir,
      confirm: true,
    });
    assert.equal(unverified.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(unverified.reasons[0], /no patches were applied and verified/i);
  });

  it('blocks stale source and preserves developer edits made after verification', async () => {
    const ctx = await setupVerifiedScenario();
    const edited = "const fs = require('node:fs');\nfs.accessSync('x', fs.F_OK);\n// dev edit after verify\n";
    await fs.writeFile(path.join(ctx.projectDir, 'src/check.cjs'), edited, 'utf8');

    const res = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });
    assert.equal(res.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(res.reasons[0], /developer edit/i);
    assert.equal(
      await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'), 'utf8'),
      edited,
    );
  });

  it('prevents modifications when backup creation or verification fails', async () => {
    const ctx = await setupVerifiedScenario();
    const origContent = await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'), 'utf8');

    const res = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
      backupReadFileFn: async () => Buffer.from('corrupted backup bytes'),
    });

    assert.equal(res.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.equal(res.backupVerificationStatus, 'failed');
    assert.equal(
      await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'), 'utf8'),
      origContent,
    );
  });

  it('rolls back modified files and verifies restored hashes on application or post-verify failure', async () => {
    const ctx = await setupVerifiedScenario();
    const origBuf = await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'));
    const origHash = sha256Buffer(origBuf);

    // Simulate post-application verification failure after writing modified file.
    const rolledBack = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
      postVerifyReadFileFn: async () => Buffer.from('tampered readback'),
    });

    assert.equal(rolledBack.applicationStatus, FINAL_APPLICATION_STATUS.ROLLED_BACK);
    assert.equal(rolledBack.postVerificationStatus, 'failed');
    assert.equal(rolledBack.rollbackStatus, 'verified_restored');
    assert.equal(
      sha256Buffer(await fs.readFile(path.join(ctx.projectDir, 'src/check.cjs'))),
      origHash,
    );

    // Simulate rollback failure: MUST report rollback_failed and preserve backup.
    const ctx2 = await setupVerifiedScenario();
    const rollbackFailed = await applyFinalPatches({
      originalProjectDir: ctx2.projectDir,
      patchedWorkingCopyDir: ctx2.workingCopyPath,
      runtimeReportPath: ctx2.runtimeReportPath,
      storePath: ctx2.storePath,
      backupParentDir: ctx2.backupParentDir,
      reportsDir: ctx2.reportsDir,
      confirm: true,
      postVerifyReadFileFn: async () => Buffer.from('tampered readback'),
      rollbackWriteFileFn: async () => {
        throw new Error('Disk full during rollback');
      },
    });

    assert.equal(rollbackFailed.applicationStatus, FINAL_APPLICATION_STATUS.ROLLBACK_FAILED);
    assert.equal(rollbackFailed.rollbackStatus, 'failed');
    assert.match(rollbackFailed.recoveryInfo, /ROLLBACK FAILED/);
    // Backup preserved for manual recovery.
    await fs.access(path.join(rollbackFailed.backupDir, 'manifest.json'));
  });

  it('blocks path traversal attempts in manifest/proposals', async () => {
    const ctx = await setupVerifiedScenario();
    const manifestPath = path.join(ctx.workingCopyPath, PATCH_MANIFEST_FILENAME);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.results.push({
      proposalId: 'prop-evil',
      ruleId: 'DEP0176',
      filePath: '../../etc/passwd',
      applicationStatus: 'applied',
      verificationStatus: 'verified',
    });
    await fs.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');

    await saveProposalStore(
      {
        version: 1,
        proposals: [
          makeProposal(),
          makeProposal({ proposalId: 'prop-evil', filePath: '../../etc/passwd' }),
        ],
      },
      ctx.storePath,
    );

    const res = await applyFinalPatches({
      originalProjectDir: ctx.projectDir,
      patchedWorkingCopyDir: ctx.workingCopyPath,
      runtimeReportPath: ctx.runtimeReportPath,
      storePath: ctx.storePath,
      backupParentDir: ctx.backupParentDir,
      reportsDir: ctx.reportsDir,
      confirm: true,
    });

    assert.equal(res.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
    assert.match(res.reasons[0], /traversal/i);
  });
});
