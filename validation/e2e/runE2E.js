import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyzeProject } from '../../src/core/analyzeProject.js';
import { applyApprovedPatches, PATCH_APPLICATION_STATUS, PATCH_VERIFICATION_STATUS } from '../../src/fixes/applyApprovedPatches.js';
import { FINAL_APPLICATION_STATUS, applyFinalPatches } from '../../src/fixes/applyFinalPatches.js';
import { createFixProposalsFromAnalysis } from '../../src/fixes/createFixProposal.js';
import { APPROVAL_STATUS } from '../../src/fixes/fixProposal.js';
import {
  DEFAULT_PROPOSALS_STORE_PATH,
  loadProposalStore,
  updateProposalDecision,
  upsertProposals,
} from '../../src/fixes/proposalStore.js';
import { getNode22To24Rules } from '../../src/plugins/node/nodeRules.js';
import {
  checkChromaHeartbeat,
  createChromaClient,
  createDefaultEmbeddingFunction,
} from '../../src/rag/chromaClient.js';
import { ingestKnowledge } from '../../src/rag/ingestKnowledge.js';
import { VERIFICATION_OUTCOME, verifyRuntime } from '../../src/runner/verifyRuntime.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const CLI_PATH = path.join(PROJECT_ROOT, 'src/cli/index.js');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const REPORTS_DIR = path.join(__dirname, 'reports');
const E2E_COLLECTION = 'upgradeguard_e2e_test_knowledge';

const SOURCE_NODE = '22.19.0';
const TARGET_NODE = '24.18.0';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function hashFile(filePath) {
  return sha256(await fs.readFile(filePath));
}

async function copyDir(src, dest) {
  await fs.cp(src, dest, { recursive: true });
}

async function runCli(args, envOverrides = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: PROJECT_ROOT,
        env: { ...process.env, ...envOverrides },
        timeout: 60_000,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

function createMockLlmProvider() {
  return {
    name: 'mock-gemini-e2e',
    model: 'mock-flash-e2e',
    async generateText(prompt) {
      // Extract real supplied ruleId/severity/evidenceId deterministically so schema validation passes.
      const ruleMatch = prompt.match(/Rule ID:\s*(DEP\d+)/i);
      const ruleId = ruleMatch?.[1] ?? 'DEP0176';
      const sevMatch = prompt.match(/Severity:\s*(error|warning|info)/i);
      const severity = sevMatch?.[1]?.toLowerCase() ?? 'warning';
      const evMatch = prompt.match(/\[([A-Za-z0-9_.:-]+)\]/);
      const evidenceId = evMatch?.[1] ?? `${ruleId}-chunk-0`;

      return JSON.stringify({
        title: `Deterministic mock analysis for ${ruleId}`,
        severity,
        explanation: `Mocked explanation grounded in supplied evidence for ${ruleId}.`,
        impact: 'Advisory or breaking depending on deterministic version assessment.',
        suggestedFix: ruleId === 'DEP0176'
          ? 'Use fs.constants.F_OK instead of fs.F_OK.'
          : 'Follow supplied official migration guidance.',
        codeExample: null,
        confidence: 'high',
        evidenceUsed: [evidenceId],
        limitations: ['Mocked LLM response used for deterministic E2E testing; not live Gemini output.'],
      });
    },
  };
}

async function main() {
  const results = [];
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-e2e-'));
  const workDir = (name) => path.join(tempRoot, name);

  async function record(id, category, title, fn) {
    const start = Date.now();
    try {
      const details = await fn();
      results.push({ id, category, title, status: 'passed', durationMs: Date.now() - start, details: details ?? null });
    } catch (error) {
      if (error && error.__skip) {
        results.push({ id, category, title, status: 'skipped', durationMs: Date.now() - start, reason: error.message });
      } else {
        results.push({ id, category, title, status: 'failed', durationMs: Date.now() - start, error: error.message });
      }
    }
  }

  function skip(reason) {
    const err = new Error(reason);
    err.__skip = true;
    throw err;
  }

  const client = createChromaClient();
  const embeddingFunction = createDefaultEmbeddingFunction();
  let chromaAvailable = false;
  try {
    await checkChromaHeartbeat(client);
    await ingestKnowledge({ client, embeddingFunction, collectionName: E2E_COLLECTION });
    chromaAvailable = true;
  } catch {
    chromaAvailable = false;
  }

  // Backup existing .upgradeguard-data/proposals.json if present before CLI tests.
  let savedProposalsBackup = null;
  try {
    savedProposalsBackup = await fs.readFile(DEFAULT_PROPOSALS_STORE_PATH);
  } catch {
    savedProposalsBackup = null;
  }

  try {
    const rules = getNode22To24Rules();
    const mockLlm = createMockLlmProvider();

    // =========================================================================
    // A. COMPLETE SUCCESSFUL WORKFLOW (01-single-dep0176)
    // =========================================================================
    const singleOrig = workDir('01-orig');
    const singleStore = workDir('01-store/proposals.json');
    const singleWsParent = workDir('01-workspaces');
    const singlePatchReports = workDir('01-patch-reports');
    const singleVerifyParent = workDir('01-verify');
    const singleRuntimeReports = workDir('01-runtime-reports');
    const singleBackups = workDir('01-backups');
    const singleFinalReports = workDir('01-final-reports');

    await copyDir(path.join(FIXTURES_DIR, '01-single-dep0176'), singleOrig);
    const singleOrigIndex = path.join(singleOrig, 'index.js');
    const singleOrigHashBefore = await hashFile(singleOrigIndex);

    let singleAnalysis;
    let singleProposal;
    let singleWorkingCopy;
    let singlePatchReport;
    let singleRuntimeReport;
    let singleFinalReport;

    await record('E2E-01', 'full-workflow', 'Analyze single-finding fixture with RAG (isolated collection) + deps + mocked LLM', async () => {
      if (!chromaAvailable) skip('Local ChromaDB server is not reachable.');
      singleAnalysis = await analyzeProject({
        targetDir: singleOrig,
        rules,
        includeDependencies: true,
        enableAi: true,
        llmProvider: mockLlm,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
        ragOptions: { client, embeddingFunction, collectionName: E2E_COLLECTION },
      });
      assert.equal(singleAnalysis.findings.length, 1);
      assert.equal(singleAnalysis.findings[0].ruleId, 'DEP0176');
      assert.equal(singleAnalysis.findings[0].filePath, 'index.js');
      assert.equal(singleAnalysis.findings[0].line, 5);
      assert.equal(singleAnalysis.ragStatus, 'ok');
      assert.ok(singleAnalysis.findings[0].evidence?.status === 'matched');
      assert.ok(singleAnalysis.dependencies);
      return {
        findings: singleAnalysis.findings.length,
        ragStatus: singleAnalysis.ragStatus,
        aiStatus: singleAnalysis.findings[0].aiAnalysis?.status,
        dependencyFindings: singleAnalysis.dependencies.findings?.length ?? 0,
      };
    });

    await record('E2E-02', 'full-workflow', 'Generate fix proposal, approve, and verify decision preserved on re-run', async () => {
      assert.ok(singleAnalysis, 'Prerequisite E2E-01 failed');
      const generated = await createFixProposalsFromAnalysis(singleAnalysis);
      assert.equal(generated.length, 1);
      assert.equal(generated[0].approvalStatus, APPROVAL_STATUS.PENDING);
      await upsertProposals(generated, singleStore);
      const approveRes = await updateProposalDecision(generated[0].proposalId, APPROVAL_STATUS.APPROVED, {
        storePath: singleStore,
        note: 'Approved in Phase 19 E2E',
      });
      assert.equal(approveRes.ok, true);
      singleProposal = approveRes.proposal;

      // Re-run upsert and confirm APPROVED decision is preserved.
      await upsertProposals(generated, singleStore);
      const reloaded = await loadProposalStore(singleStore);
      assert.equal(reloaded.proposals[0].approvalStatus, APPROVAL_STATUS.APPROVED);
      return { proposalId: singleProposal.proposalId };
    });

    await record('E2E-03', 'full-workflow', 'Apply approved patch to isolated working copy while original remains unchanged', async () => {
      singlePatchReport = await applyApprovedPatches({
        projectDir: singleOrig,
        storePath: singleStore,
        workspaceParentDir: singleWsParent,
        reportsDir: singlePatchReports,
      });
      assert.equal(singlePatchReport.summary.applied, 1);
      assert.equal(singlePatchReport.summary.verified, 1);
      singleWorkingCopy = singlePatchReport.workingCopyPath;

      const origHashNow = await hashFile(singleOrigIndex);
      assert.equal(origHashNow, singleOrigHashBefore, 'Original file was modified during apply-approved!');
      const patchedText = await fs.readFile(path.join(singleWorkingCopy, 'index.js'), 'utf8');
      assert.ok(patchedText.includes('fs.constants.F_OK'));
      assert.ok(!patchedText.includes('fs.F_OK'));
      return { workingCopyPath: singleWorkingCopy };
    });

    await record('E2E-04', 'full-workflow', `Runtime verification on real Node.js ${SOURCE_NODE} (baseline) vs ${TARGET_NODE} (candidate)`, async () => {
      singleRuntimeReport = await verifyRuntime({
        originalProjectDir: singleOrig,
        patchedWorkingCopyDir: singleWorkingCopy,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
        verificationParentDir: singleVerifyParent,
        reportsDir: singleRuntimeReports,
      });
      assert.equal(singleRuntimeReport.outcome, VERIFICATION_OUTCOME.PASS);
      assert.equal(singleRuntimeReport.baseline.nodeVersion, SOURCE_NODE);
      assert.equal(singleRuntimeReport.candidate.nodeVersion, TARGET_NODE);
      assert.equal(await hashFile(singleOrigIndex), singleOrigHashBefore);
      return {
        outcome: singleRuntimeReport.outcome,
        baselineNode: singleRuntimeReport.baseline.nodeVersion,
        candidateNode: singleRuntimeReport.candidate.nodeVersion,
      };
    });

    await record('E2E-05', 'full-workflow', 'apply-final without --confirm returns plan-only and leaves original unchanged', async () => {
      const plan = await applyFinalPatches({
        originalProjectDir: singleOrig,
        patchedWorkingCopyDir: singleWorkingCopy,
        runtimeReportPath: singleRuntimeReport.reportPath,
        storePath: singleStore,
        backupParentDir: singleBackups,
        reportsDir: singleFinalReports,
        confirm: false,
      });
      assert.equal(plan.confirmationRequired, true);
      assert.equal(plan.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      assert.equal(await hashFile(singleOrigIndex), singleOrigHashBefore);
      return { confirmationRequired: true };
    });

    await record('E2E-06', 'full-workflow', 'apply-final with --confirm backs up, verifies, patches original, and verifies hashes', async () => {
      singleFinalReport = await applyFinalPatches({
        originalProjectDir: singleOrig,
        patchedWorkingCopyDir: singleWorkingCopy,
        runtimeReportPath: singleRuntimeReport.reportPath,
        storePath: singleStore,
        backupParentDir: singleBackups,
        reportsDir: singleFinalReports,
        confirm: true,
      });
      assert.equal(singleFinalReport.applicationStatus, FINAL_APPLICATION_STATUS.APPLIED);
      assert.equal(singleFinalReport.backupVerificationStatus, 'verified');
      assert.equal(singleFinalReport.postVerificationStatus, 'verified');

      const finalText = await fs.readFile(singleOrigIndex, 'utf8');
      assert.ok(finalText.includes('fs.constants.F_OK'));
      assert.ok(!finalText.includes('fs.F_OK'));

      const manifest = JSON.parse(await fs.readFile(path.join(singleFinalReport.backupDir, 'manifest.json'), 'utf8'));
      const backupBuf = await fs.readFile(path.join(singleFinalReport.backupDir, manifest.files[0].backupRelativePath));
      assert.equal(sha256(backupBuf), singleOrigHashBefore);
      return {
        backupDir: singleFinalReport.backupDir,
        finalHash: singleFinalReport.finalFileHashes['index.js'],
      };
    });

    // =========================================================================
    // B. MULTIPLE FINDINGS & CLEAN PROJECT
    // =========================================================================
    await record('E2E-07', 'scenarios', 'Clean project yields 0 scanner findings and 0 proposals', async () => {
      const cleanDir = workDir('03-clean');
      await copyDir(path.join(FIXTURES_DIR, '03-clean-project'), cleanDir);
      const analysis = await analyzeProject({
        targetDir: cleanDir,
        rules,
        includeDependencies: true,
        enableAi: false,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
      });
      assert.equal(analysis.findings.length, 0);
      const proposals = await createFixProposalsFromAnalysis(analysis);
      assert.equal(proposals.length, 0);
      return { findings: 0, proposals: 0 };
    });

    await record('E2E-08', 'approval-workflow', 'Multi-finding selective approve/reject/pending + needs_review gating', async () => {
      const multiDir = workDir('02-multi');
      const multiStore = workDir('02-store/proposals.json');
      await copyDir(path.join(FIXTURES_DIR, '02-multiple-findings'), multiDir);
      const analysis = await analyzeProject({
        targetDir: multiDir,
        rules,
        includeDependencies: false,
        enableAi: false,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
        ragOptions: chromaAvailable ? { client, embeddingFunction, collectionName: E2E_COLLECTION } : undefined,
      });
      assert.equal(analysis.findings.length, 3);
      const proposals = await createFixProposalsFromAnalysis(analysis);
      assert.ok(proposals.length >= 2);
      await upsertProposals(proposals, multiStore);

      const dep176 = proposals.find((p) => p.ruleId === 'DEP0176');
      const dep178 = proposals.find((p) => p.ruleId === 'DEP0178');
      assert.ok(dep176 && dep178);

      // Approve DEP0176, reject DEP0178, leave any other pending/needs_review.
      assert.equal((await updateProposalDecision(dep176.proposalId, APPROVAL_STATUS.APPROVED, { storePath: multiStore })).ok, true);
      assert.equal((await updateProposalDecision(dep178.proposalId, APPROVAL_STATUS.REJECTED, { storePath: multiStore })).ok, true);
      // Duplicate decision rejected.
      assert.equal((await updateProposalDecision(dep176.proposalId, APPROVAL_STATUS.REJECTED, { storePath: multiStore })).ok, false);
      // Invalid ID rejected.
      assert.equal((await updateProposalDecision('NONEXISTENT-ID', APPROVAL_STATUS.APPROVED, { storePath: multiStore })).ok, false);

      // Add a synthetic needs_review proposal and verify it requires forceReviewed.
      await upsertProposals([
        {
          ...dep176,
          proposalId: 'NEEDS-REVIEW-TEST-1',
          approvalStatus: APPROVAL_STATUS.NEEDS_REVIEW,
          decision: null,
        },
      ], multiStore);
      assert.equal((await updateProposalDecision('NEEDS-REVIEW-TEST-1', APPROVAL_STATUS.APPROVED, { storePath: multiStore })).ok, false);
      assert.equal((await updateProposalDecision('NEEDS-REVIEW-TEST-1', APPROVAL_STATUS.APPROVED, { storePath: multiStore, forceReviewed: true })).ok, true);
      // Leave NEEDS-REVIEW-TEST-1 unapplied check by rejecting it in a separate fresh store test below.

      const patchRes = await applyApprovedPatches({
        projectDir: multiDir,
        storePath: multiStore,
        workspaceParentDir: workDir('02-ws'),
        reportsDir: workDir('02-patch-reports'),
      });
      const patchedContent = await fs.readFile(path.join(patchRes.workingCopyPath, 'index.js'), 'utf8');
      assert.ok(patchedContent.includes('fs.constants.R_OK'));
      assert.ok(patchedContent.includes('entry.path'), 'Rejected DEP0178 proposal must NOT be patched!');
      assert.ok(patchedContent.includes('process.assert'), 'Unapproved DEP0100 proposal must NOT be patched!');
      return { applied: patchRes.summary.applied, skippedNonApproved: true };
    });

    // =========================================================================
    // C. RUNTIME VERIFICATION GATES (04-failing-baseline, 05-failing-candidate)
    // =========================================================================
    await record('E2E-09', 'runtime-gates', 'Failing baseline produces EXISTING_FAILURE and blocks apply-final', async () => {
      const dir = workDir('04-fail-base');
      await copyDir(path.join(FIXTURES_DIR, '04-failing-baseline'), dir);
      const rt = await verifyRuntime({
        originalProjectDir: dir,
        patchedWorkingCopyDir: dir,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
        verificationParentDir: workDir('04-verify'),
        reportsDir: workDir('04-rt-reports'),
      });
      assert.equal(rt.outcome, VERIFICATION_OUTCOME.EXISTING_FAILURE);
      const final = await applyFinalPatches({
        originalProjectDir: dir,
        patchedWorkingCopyDir: dir,
        runtimeReportPath: rt.reportPath,
        backupParentDir: workDir('04-backups'),
        reportsDir: workDir('04-final'),
        confirm: true,
      });
      assert.equal(final.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      return { outcome: rt.outcome, finalStatus: final.applicationStatus };
    });

    await record('E2E-10', 'runtime-gates', 'Failing candidate on Node 24 produces REGRESSION and blocks apply-final', async () => {
      const dir = workDir('05-fail-cand');
      await copyDir(path.join(FIXTURES_DIR, '05-failing-candidate'), dir);
      const rt = await verifyRuntime({
        originalProjectDir: dir,
        patchedWorkingCopyDir: dir,
        sourceNodeVersion: SOURCE_NODE,
        targetNodeVersion: TARGET_NODE,
        verificationParentDir: workDir('05-verify'),
        reportsDir: workDir('05-rt-reports'),
      });
      assert.equal(rt.outcome, VERIFICATION_OUTCOME.REGRESSION);
      const final = await applyFinalPatches({
        originalProjectDir: dir,
        patchedWorkingCopyDir: dir,
        runtimeReportPath: rt.reportPath,
        backupParentDir: workDir('05-backups'),
        reportsDir: workDir('05-final'),
        confirm: true,
      });
      assert.equal(final.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      return { outcome: rt.outcome, finalStatus: final.applicationStatus };
    });

    await record('E2E-11', 'runtime-gates', 'Tampered, malformed, wrong-project, wrong-copy, and non-exact-version reports are blocked', async () => {
      assert.ok(singleRuntimeReport, 'Prerequisite E2E-04 failed');
      const good = JSON.parse(await fs.readFile(singleRuntimeReport.reportPath, 'utf8'));

      const malformedPath = workDir('rt-malformed.json');
      await fs.writeFile(malformedPath, '{ not valid json', 'utf8');
      const r1 = await applyFinalPatches({ originalProjectDir: singleOrig, patchedWorkingCopyDir: singleWorkingCopy, runtimeReportPath: malformedPath, storePath: singleStore, confirm: true, saveReport: false });
      assert.equal(r1.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);

      const wrongProjPath = workDir('rt-wrong-proj.json');
      await fs.writeFile(wrongProjPath, JSON.stringify({ ...good, originalProjectPath: workDir('other-proj') }), 'utf8');
      const r2 = await applyFinalPatches({ originalProjectDir: singleOrig, patchedWorkingCopyDir: singleWorkingCopy, runtimeReportPath: wrongProjPath, storePath: singleStore, confirm: true, saveReport: false });
      assert.equal(r2.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);

      const wrongCopyPath = workDir('rt-wrong-copy.json');
      await fs.writeFile(wrongCopyPath, JSON.stringify({ ...good, patchedWorkingCopyPath: workDir('other-copy') }), 'utf8');
      const r3 = await applyFinalPatches({ originalProjectDir: singleOrig, patchedWorkingCopyDir: singleWorkingCopy, runtimeReportPath: wrongCopyPath, storePath: singleStore, confirm: true, saveReport: false });
      assert.equal(r3.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);

      const badVerPath = workDir('rt-bad-ver.json');
      await fs.writeFile(badVerPath, JSON.stringify({ ...good, sourceNodeVersion: '22' }), 'utf8');
      const r4 = await applyFinalPatches({ originalProjectDir: singleOrig, patchedWorkingCopyDir: singleWorkingCopy, runtimeReportPath: badVerPath, storePath: singleStore, confirm: true, saveReport: false });
      assert.equal(r4.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);

      const inconclusivePath = workDir('rt-inconclusive.json');
      await fs.writeFile(inconclusivePath, JSON.stringify({ ...good, outcome: 'INCONCLUSIVE' }), 'utf8');
      const r5 = await applyFinalPatches({ originalProjectDir: singleOrig, patchedWorkingCopyDir: singleWorkingCopy, runtimeReportPath: inconclusivePath, storePath: singleStore, confirm: true, saveReport: false });
      assert.equal(r5.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);

      return { blockedAll: 5 };
    });

    // =========================================================================
    // D. STALE SOURCE, BACKUP FAILURES, ROLLBACK (06-stale-source)
    // =========================================================================
    await record('E2E-12', 'rollback-and-safety', 'Stale source edited after verification blocks apply-final and preserves edit', async () => {
      const staleDir = workDir('06-stale');
      const staleStore = workDir('06-store/proposals.json');
      await copyDir(path.join(FIXTURES_DIR, '06-stale-source'), staleDir);
      const analysis = await analyzeProject({ targetDir: staleDir, rules, includeDependencies: false, enableAi: false, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE });
      const props = await createFixProposalsFromAnalysis(analysis);
      await upsertProposals(props, staleStore);
      await updateProposalDecision(props[0].proposalId, APPROVAL_STATUS.APPROVED, { storePath: staleStore });
      const pr = await applyApprovedPatches({ projectDir: staleDir, storePath: staleStore, workspaceParentDir: workDir('06-ws'), reportsDir: workDir('06-pr') });
      const rt = await verifyRuntime({ originalProjectDir: staleDir, patchedWorkingCopyDir: pr.workingCopyPath, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE, verificationParentDir: workDir('06-ver'), reportsDir: workDir('06-rt') });
      assert.equal(rt.outcome, VERIFICATION_OUTCOME.PASS);

      // Simulate developer edit after verification!
      const staleFile = path.join(staleDir, 'index.js');
      const editedText = `${await fs.readFile(staleFile, 'utf8')}\n// developer edit\n`;
      await fs.writeFile(staleFile, editedText, 'utf8');

      const final = await applyFinalPatches({ originalProjectDir: staleDir, patchedWorkingCopyDir: pr.workingCopyPath, runtimeReportPath: rt.reportPath, storePath: staleStore, backupParentDir: workDir('06-bak'), reportsDir: workDir('06-fin'), confirm: true });
      assert.equal(final.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      assert.equal(await fs.readFile(staleFile, 'utf8'), editedText);
      return { blockedStale: true, editPreserved: true };
    });

    await record('E2E-13', 'rollback-and-safety', 'Backup write failure & verification mismatch prevent any original modification', async () => {
      const dir = workDir('07-bak-fail');
      const store = workDir('07-store/proposals.json');
      await copyDir(path.join(FIXTURES_DIR, '01-single-dep0176'), dir);
      const origHash = await hashFile(path.join(dir, 'index.js'));
      const analysis = await analyzeProject({ targetDir: dir, rules, includeDependencies: false, enableAi: false, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE });
      const props = await createFixProposalsFromAnalysis(analysis);
      await upsertProposals(props, store);
      await updateProposalDecision(props[0].proposalId, APPROVAL_STATUS.APPROVED, { storePath: store });
      const pr = await applyApprovedPatches({ projectDir: dir, storePath: store, workspaceParentDir: workDir('07-ws'), reportsDir: workDir('07-pr') });
      const rt = await verifyRuntime({ originalProjectDir: dir, patchedWorkingCopyDir: pr.workingCopyPath, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE, verificationParentDir: workDir('07-ver'), reportsDir: workDir('07-rt') });

      const rWriteFail = await applyFinalPatches({
        originalProjectDir: dir,
        patchedWorkingCopyDir: pr.workingCopyPath,
        runtimeReportPath: rt.reportPath,
        storePath: store,
        backupParentDir: workDir('07-bak-1'),
        reportsDir: workDir('07-fin-1'),
        confirm: true,
        backupWriteFileFn: async () => { throw new Error('Simulated disk full'); },
      });
      assert.equal(rWriteFail.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      assert.equal(rWriteFail.backupVerificationStatus, 'failed');
      assert.equal(await hashFile(path.join(dir, 'index.js')), origHash);

      const rVerifyFail = await applyFinalPatches({
        originalProjectDir: dir,
        patchedWorkingCopyDir: pr.workingCopyPath,
        runtimeReportPath: rt.reportPath,
        storePath: store,
        backupParentDir: workDir('07-bak-2'),
        reportsDir: workDir('07-fin-2'),
        confirm: true,
        backupReadFileFn: async () => Buffer.from('corrupted backup bytes'),
      });
      assert.equal(rVerifyFail.applicationStatus, FINAL_APPLICATION_STATUS.BLOCKED);
      assert.equal(rVerifyFail.backupVerificationStatus, 'failed');
      assert.equal(await hashFile(path.join(dir, 'index.js')), origHash);
      return { writeFailBlocked: true, verifyMismatchBlocked: true };
    });

    await record('E2E-14', 'rollback-and-safety', 'Post-application verification failure triggers rollback and restores exact SHA-256', async () => {
      const dir = workDir('08-rollback');
      const store = workDir('08-store/proposals.json');
      await copyDir(path.join(FIXTURES_DIR, '01-single-dep0176'), dir);
      const origHash = await hashFile(path.join(dir, 'index.js'));
      const analysis = await analyzeProject({ targetDir: dir, rules, includeDependencies: false, enableAi: false, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE });
      const props = await createFixProposalsFromAnalysis(analysis);
      await upsertProposals(props, store);
      await updateProposalDecision(props[0].proposalId, APPROVAL_STATUS.APPROVED, { storePath: store });
      const pr = await applyApprovedPatches({ projectDir: dir, storePath: store, workspaceParentDir: workDir('08-ws'), reportsDir: workDir('08-pr') });
      const rt = await verifyRuntime({ originalProjectDir: dir, patchedWorkingCopyDir: pr.workingCopyPath, sourceNodeVersion: SOURCE_NODE, targetNodeVersion: TARGET_NODE, verificationParentDir: workDir('08-ver'), reportsDir: workDir('08-rt') });

      const rolled = await applyFinalPatches({
        originalProjectDir: dir,
        patchedWorkingCopyDir: pr.workingCopyPath,
        runtimeReportPath: rt.reportPath,
        storePath: store,
        backupParentDir: workDir('08-bak'),
        reportsDir: workDir('08-fin'),
        confirm: true,
        postVerifyReadFileFn: async () => Buffer.from('corrupted post-apply read'),
      });
      assert.equal(rolled.applicationStatus, FINAL_APPLICATION_STATUS.ROLLED_BACK);
      assert.equal(rolled.rollbackStatus, 'verified_restored');
      assert.equal(await hashFile(path.join(dir, 'index.js')), origHash);
      return { rollbackStatus: rolled.rollbackStatus, restoredHashMatches: true };
    });

    // =========================================================================
    // E. SECURITY & SAFETY CHECKS
    // =========================================================================
    await record('E2E-15', 'security', 'Path traversal and absolute paths rejected in apply-approved', async () => {
      const dir = workDir('09-sec');
      const store = workDir('09-store/proposals.json');
      await copyDir(path.join(FIXTURES_DIR, '01-single-dep0176'), dir);
      await upsertProposals([
        {
          proposalId: 'SEC-TRAV-1',
          ruleId: 'DEP0176',
          title: 'Traversal test',
          filePath: '../outside.js',
          startLine: 1,
          endLine: 1,
          originalSnippet: 'fs.accessSync(x, fs.F_OK);',
          proposedReplacement: 'fs.accessSync(x, fs.constants.F_OK);',
          approvalStatus: APPROVAL_STATUS.APPROVED,
          decision: { status: 'approved', decidedAt: new Date().toISOString() },
        },
        {
          proposalId: 'SEC-ABS-1',
          ruleId: 'DEP0176',
          title: 'Absolute test',
          filePath: path.resolve(dir, 'index.js'),
          startLine: 5,
          endLine: 5,
          originalSnippet: 'fs.accessSync(filePath, fs.F_OK);',
          proposedReplacement: 'fs.accessSync(filePath, fs.constants.F_OK);',
          approvalStatus: APPROVAL_STATUS.APPROVED,
          decision: { status: 'approved', decidedAt: new Date().toISOString() },
        },
      ], store);
      const pr = await applyApprovedPatches({ projectDir: dir, storePath: store, workspaceParentDir: workDir('09-ws'), reportsDir: workDir('09-pr') });
      assert.equal(pr.summary.applied, 0);
      assert.equal(pr.summary.blocked, 2);
      return { traversalBlocked: true, absoluteBlocked: true };
    });

    await record('E2E-16', 'security', 'Symlink escape check inside temp dir', async () => {
      const dir = workDir('10-sym');
      const outside = workDir('10-outside.js');
      await copyDir(path.join(FIXTURES_DIR, '01-single-dep0176'), dir);
      await fs.writeFile(outside, 'fs.accessSync(x, fs.F_OK);\n', 'utf8');
      const linkPath = path.join(dir, 'link.js');
      try {
        await fs.symlink(outside, linkPath, 'file');
      } catch (err) {
        skip(`OS refused symlink creation without elevated privilege: ${err.code || err.message}`);
      }
      const { resolveSafeFilePath } = await import('../../src/fixes/applyApprovedPatches.js');
      const check = await resolveSafeFilePath(dir, 'link.js');
      assert.equal(check.ok, false);
      return { symlinkRejected: true, reason: check.reason };
    });

    // =========================================================================
    // F. REAL CLI END-TO-END CHECKS
    // =========================================================================
    await record('E2E-17', 'cli', 'CLI scan, unknown command, missing args, invalid proposal ID, and invalid Node version', async () => {
      const scanRes = await runCli(['scan', path.join(FIXTURES_DIR, '01-single-dep0176')]);
      assert.equal(scanRes.exitCode, 0);
      assert.match(scanRes.stdout, /DEP0176/);

      const unknownRes = await runCli(['nonexistent-cmd']);
      assert.equal(unknownRes.exitCode, 1);
      assert.match(unknownRes.stderr, /Unknown command/);

      const missingScanArg = await runCli(['scan']);
      assert.equal(missingScanArg.exitCode, 1);

      const badApprove = await runCli(['approve', 'DOES-NOT-EXIST-999']);
      assert.equal(badApprove.exitCode, 1);
      assert.match(badApprove.stderr, /not found/i);

      const badVerify = await runCli(['verify', path.join(FIXTURES_DIR, '01-single-dep0176'), '--working-copy', path.join(FIXTURES_DIR, '01-single-dep0176'), '--source', '22', '--target', '24']);
      assert.equal(badVerify.exitCode, 0); // INCONCLUSIVE exits 0; REGRESSION exits 1
      assert.match(badVerify.stdout, /INCONCLUSIVE/);

      const missingConfirmArgs = await runCli(['apply-final', path.join(FIXTURES_DIR, '01-single-dep0176')]);
      assert.equal(missingConfirmArgs.exitCode, 1);
      assert.match(missingConfirmArgs.stderr, /requires/);

      return {
        scanExit: scanRes.exitCode,
        unknownExit: unknownRes.exitCode,
        badApproveExit: badApprove.exitCode,
        nonExactVerifyOutcome: 'INCONCLUSIVE',
      };
    });

    await record('E2E-18', 'cli', 'CLI analyze --no-ai works without API key or ChromaDB failure crashing process', async () => {
      const analyzeRes = await runCli(['analyze', path.join(FIXTURES_DIR, '01-single-dep0176'), '--no-ai', '--source', SOURCE_NODE, '--target', TARGET_NODE]);
      assert.equal(analyzeRes.exitCode, 0);
      assert.match(analyzeRes.stdout, /DEP0176/);
      return { exitCode: analyzeRes.exitCode };
    });

    // Record architectural gap honestly (NOT a failure — unsupported single-command feature).
    results.push({
      id: 'E2E-ARCH-01',
      category: 'architecture',
      title: 'Single-command end-to-end upgrade orchestrator CLI',
      status: 'unsupported',
      durationMs: 0,
      reason: 'Current CLI design requires sequential manual commands: scan/analyze -> proposals -> approve/reject -> apply-approved -> verify -> apply-final --confirm. No single orchestrator subcommand exists.',
    });
  } finally {
    // Cleanup isolated Chroma test collection.
    if (chromaAvailable) {
      await client.deleteCollection({ name: E2E_COLLECTION }).catch(() => {});
    }
    // Restore original proposals.json if it existed before CLI tests.
    if (savedProposalsBackup !== null) {
      await fs.writeFile(DEFAULT_PROPOSALS_STORE_PATH, savedProposalsBackup).catch(() => {});
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    unsupported: results.filter((r) => r.status === 'unsupported').length,
  };

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      os: `${os.platform()} ${os.release()}`,
      activeNodeVersion: process.version,
      sourceNodeVersion: SOURCE_NODE,
      targetNodeVersion: TARGET_NODE,
      chromaAvailable,
      isolatedChromaCollection: E2E_COLLECTION,
      llmMode: 'deterministic-mock-provider',
    },
    fixtures: [
      '01-single-dep0176',
      '02-multiple-findings',
      '03-clean-project',
      '04-failing-baseline',
      '05-failing-candidate',
      '06-stale-source',
    ],
    summary,
    results,
    limitations: [
      'Full upgrade workflow requires multiple manual CLI commands (no single orchestrator command exists).',
      'Runtime verification executes child processes with child_process.spawn without OS-level container/VM sandboxing.',
      'Gemini LLM analysis used a deterministic mock provider so tests do not require live API keys or incur rate limits.',
      'Live network npm ci dependency installation inside external projects was not tested (fixtures have zero npm dependencies).',
    ],
  };

  await fs.mkdir(REPORTS_DIR, { recursive: true });
  await fs.writeFile(path.join(REPORTS_DIR, 'e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const md = [
    '# Phase 19: End-to-End Upgrade Workflow Validation Report',
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **OS:** ${report.environment.os}`,
    `- **Active Node.js:** ${report.environment.activeNodeVersion}`,
    `- **Verified Runtimes:** baseline \`${SOURCE_NODE}\` → candidate \`${TARGET_NODE}\``,
    `- **Isolated ChromaDB collection:** \`${E2E_COLLECTION}\` (reachable: ${chromaAvailable})`,
    `- **LLM mode:** Deterministic mock provider (no live Gemini call required)`,
    '',
    '## Summary',
    '',
    `- **Total checks:** ${summary.total}`,
    `- **Passed:** ${summary.passed}`,
    `- **Failed:** ${summary.failed}`,
    `- **Skipped:** ${summary.skipped}`,
    `- **Unsupported by current architecture:** ${summary.unsupported}`,
    '',
    '## Scenario-by-Scenario Results',
    '',
    '| ID | Category | Check | Status | Duration (ms) | Notes |',
    '| --- | --- | --- | --- | ---: | --- |',
    ...results.map((r) => {
      const note = r.status === 'passed' ? '' : (r.reason || r.error || '');
      return `| ${r.id} | ${r.category} | ${r.title} | **${r.status.toUpperCase()}** | ${r.durationMs} | ${note.replaceAll('|', '\\|')} |`;
    }),
    '',
    '## Limitations & Honest Scope Notes',
    '',
    ...report.limitations.map((l) => `- ${l}`),
    '',
  ].join('\n');

  await fs.writeFile(path.join(REPORTS_DIR, 'E2E_REPORT.md'), md, 'utf8');

  console.log('E2E SUMMARY:', JSON.stringify(summary));
  for (const r of results) {
    console.log(`  [${r.status.toUpperCase()}] ${r.id} — ${r.title}${r.error ? ` :: ${r.error}` : r.reason ? ` :: ${r.reason}` : ''}`);
  }
  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
