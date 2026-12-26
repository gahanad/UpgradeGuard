import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  analyzeProject,
  formatAnalysisReport,
} from '../src/core/analyzeProject.js';
import {
  LIFECYCLE_STATUS,
  TARGET_APPLICABILITY,
  UPGRADE_IMPACT,
  assessFindingImpact,
} from '../src/core/assessFinding.js';
import { buildAnalysisPrompt } from '../src/llm/buildAnalysisPrompt.js';
import { createLlmProviderContract } from '../src/llm/llmProvider.js';

function makeEvidence(ruleId, { isRemoved, removedIn, introducedDeprecation, affectedFrom }) {
  return {
    status: 'matched',
    matches: [
      {
        id: `${ruleId}::chunk-0`,
        document: `Rule: ${ruleId} — Official metadata fixture.`,
        metadata: {
          ruleId,
          title: `Rule ${ruleId}`,
          isRemoved,
          removedIn: removedIn ?? '',
          introducedDeprecation,
          affectedFrom,
          officialSourceUrl: `https://nodejs.org/api/deprecations.html#${ruleId}`,
        },
      },
    ],
  };
}

const evDep0194 = makeEvidence('DEP0194', {
  isRemoved: true,
  removedIn: 'v24.2.0',
  introducedDeprecation: 'v22.17.0 (documentation-only deprecation; backported to v20.19.6)',
  affectedFrom: 'v22.17.0 (documentation-only deprecation); v24.2.0 (end-of-life/removed)',
});

const evDep0178 = makeEvidence('DEP0178', {
  isRemoved: true,
  removedIn: 'v24.0.0',
  introducedDeprecation: 'v18.20.0, v20.12.0, v21.5.0 (documentation-only); v23.0.0 (runtime deprecation)',
  affectedFrom: 'v23.0.0 (runtime deprecation); v24.0.0 (removed)',
});

const evDep0176 = makeEvidence('DEP0176', {
  isRemoved: false,
  removedIn: '',
  introducedDeprecation: 'v20.8.0 (documentation-only); v24.0.0 (runtime deprecation)',
  affectedFrom: 'v24.0.0',
});

const evDep0100 = makeEvidence('DEP0100', {
  isRemoved: true,
  removedIn: 'v23.0.0',
  introducedDeprecation: 'v0.3.7 (documentation-only); v10.0.0 (runtime deprecation)',
  affectedFrom: 'v23.0.0',
});

const tempDirs = [];

async function createTempDir(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-model-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('independent four-concept assessment model', () => {
  it('DEP0194 (removed 24.2.0): source 22.19.0 -> target 24.1.0 keeps CONFIRMED detection while NOT YET EFFECTIVE', () => {
    const assessment = assessFindingImpact({
      finding: { ruleId: 'DEP0194', confidence: 'confirmed' },
      evidence: evDep0194,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.1.0',
    });

    assert.equal(assessment.detectionConfidence, 'confirmed');
    assert.equal(assessment.lifecycleStatus, LIFECYCLE_STATUS.REMOVED);
    assert.equal(assessment.effectiveVersion, '24.2.0');
    assert.equal(assessment.targetApplicability, TARGET_APPLICABILITY.NOT_YET_EFFECTIVE);
    assert.equal(assessment.upgradeImpact, UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT);
    assert.equal(assessment.alreadyInSource, false);
    assert.equal(assessment.labels.detectionConfidence, 'CONFIRMED');
    assert.equal(assessment.labels.lifecycleStatus, 'Removed in Node.js 24.2.0');
    assert.equal(assessment.labels.targetApplicability, 'NOT YET EFFECTIVE');
    assert.equal(assessment.labels.upgradeImpact, 'No current breaking impact');
  });

  it('DEP0194 (removed 24.2.0): source 22.19.0 -> target 24.18.0 is EFFECTIVE breaking change', () => {
    const assessment = assessFindingImpact({
      finding: { ruleId: 'DEP0194', confidence: 'confirmed' },
      evidence: evDep0194,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });

    assert.equal(assessment.detectionConfidence, 'confirmed');
    assert.equal(assessment.lifecycleStatus, LIFECYCLE_STATUS.REMOVED);
    assert.equal(assessment.targetApplicability, TARGET_APPLICABILITY.EFFECTIVE);
    assert.equal(assessment.upgradeImpact, UPGRADE_IMPACT.BREAKING_CHANGE);
    assert.equal(assessment.labels.targetApplicability, 'EFFECTIVE');
    assert.equal(assessment.labels.upgradeImpact, 'Breaking change');
  });

  it('DEP0178 (removed 24.0.0): target 24.1.0 is EFFECTIVE while POTENTIAL scanner confidence stays POTENTIAL', () => {
    const assessment = assessFindingImpact({
      finding: { ruleId: 'DEP0178', confidence: 'potential' },
      evidence: evDep0178,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.1.0',
    });

    assert.equal(assessment.detectionConfidence, 'potential');
    assert.equal(assessment.lifecycleStatus, LIFECYCLE_STATUS.REMOVED);
    assert.equal(assessment.effectiveVersion, '24.0.0');
    assert.equal(assessment.targetApplicability, TARGET_APPLICABILITY.EFFECTIVE);
    assert.equal(assessment.upgradeImpact, UPGRADE_IMPACT.BREAKING_CHANGE);
  });

  it('DEP0176 (runtime-deprecated 24.0.0, not removed): warning only for both 24.1.0 and 24.18.0', () => {
    for (const target of ['24.1.0', '24.18.0']) {
      const assessment = assessFindingImpact({
        finding: { ruleId: 'DEP0176', confidence: 'confirmed' },
        evidence: evDep0176,
        sourceNodeVersion: '22.19.0',
        targetNodeVersion: target,
      });

      assert.equal(assessment.detectionConfidence, 'confirmed');
      assert.equal(assessment.lifecycleStatus, LIFECYCLE_STATUS.RUNTIME_DEPRECATED);
      assert.equal(assessment.effectiveVersion, '24.0.0');
      assert.equal(assessment.targetApplicability, TARGET_APPLICABILITY.EFFECTIVE);
      assert.equal(assessment.upgradeImpact, UPGRADE_IMPACT.WARNING_ONLY);
      assert.equal(
        assessment.labels.lifecycleStatus,
        'Runtime-deprecated in Node.js 24.0.0',
      );
      assert.equal(assessment.labels.upgradeImpact, 'Warning only (not removed)');
    }
  });

  it('DEP0100 (removed 23.0.0): effective breaking change from 22.19.0 -> 24.1.0, but alreadyInSource from 24.0.0 -> 24.18.0', () => {
    const upgradeCase = assessFindingImpact({
      finding: { ruleId: 'DEP0100', confidence: 'confirmed' },
      evidence: evDep0100,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.1.0',
    });
    assert.equal(upgradeCase.targetApplicability, TARGET_APPLICABILITY.EFFECTIVE);
    assert.equal(upgradeCase.upgradeImpact, UPGRADE_IMPACT.BREAKING_CHANGE);
    assert.equal(upgradeCase.alreadyInSource, false);

    const alreadyActiveCase = assessFindingImpact({
      finding: { ruleId: 'DEP0100', confidence: 'confirmed' },
      evidence: evDep0100,
      sourceNodeVersion: '24.0.0',
      targetNodeVersion: '24.18.0',
    });
    assert.equal(alreadyActiveCase.sourceApplicability, TARGET_APPLICABILITY.EFFECTIVE);
    assert.equal(alreadyActiveCase.targetApplicability, TARGET_APPLICABILITY.EFFECTIVE);
    assert.equal(alreadyActiveCase.alreadyInSource, true);
    assert.equal(
      alreadyActiveCase.upgradeImpact,
      UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT,
    );
    assert.match(alreadyActiveCase.labels.upgradeImpact, /already effective in Node\.js 24\.0\.0/i);
  });

  it('returns unknown impact for missing or imprecise target versions and missing evidence', () => {
    const majorOnly = assessFindingImpact({
      finding: { ruleId: 'DEP0194', confidence: 'confirmed' },
      evidence: evDep0194,
      sourceNodeVersion: '22',
      targetNodeVersion: '24',
    });
    assert.equal(
      majorOnly.targetApplicability,
      TARGET_APPLICABILITY.DEPENDS_ON_MINOR_PATCH,
    );
    assert.equal(majorOnly.upgradeImpact, UPGRADE_IMPACT.UNKNOWN);

    const missingTarget = assessFindingImpact({
      finding: { ruleId: 'DEP0194', confidence: 'confirmed' },
      evidence: evDep0194,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: null,
    });
    assert.equal(missingTarget.targetApplicability, TARGET_APPLICABILITY.UNKNOWN);
    assert.equal(missingTarget.upgradeImpact, UPGRADE_IMPACT.UNKNOWN);

    const missingEvidence = assessFindingImpact({
      finding: { ruleId: 'DEP0194', confidence: 'confirmed' },
      evidence: { status: 'no_match', matches: [] },
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });
    assert.equal(missingEvidence.lifecycleStatus, LIFECYCLE_STATUS.UNKNOWN);
    assert.equal(missingEvidence.upgradeImpact, UPGRADE_IMPACT.UNKNOWN);
  });

  it('passes deterministic assessment into prompt and preserves scanner confidence in pipeline + report even if LLM downgrades AI confidence', async () => {
    const dir = await createTempDir({
      'h2.mjs': [
        "import http2 from 'node:http2';",
        "const client = http2.connect('https://example.com', { priority: { weight: 16 } });",
      ].join('\n'),
    });

    let capturedPrompt = '';
    const mockLlm = createLlmProviderContract({
      name: 'mock-gemini',
      model: 'mock-model',
      async generateText(prompt) {
        capturedPrompt = prompt;
        return JSON.stringify({
          title: 'HTTP/2 priority option removed in 24.2.0',
          severity: 'error',
          explanation: 'The priority option is not yet removed in Node.js 24.1.0.',
          impact: 'No current breaking impact at 24.1.0; becomes breaking at 24.2.0+.',
          suggestedFix: 'Remove the priority option before upgrading to 24.2.0 or later.',
          codeExample: "Before:\nhttp2.connect('https://example.com', { priority: { weight: 16 } });\nAfter:\nhttp2.connect('https://example.com');",
          confidence: 'potential',
          evidenceUsed: ['DEP0194::chunk-0'],
          limitations: ['AI explanation confidence reflects future applicability timing.'],
        });
      },
    });

    const result = await analyzeProject({
      targetDir: dir,
      retrieveFn: async () => evDep0194,
      enableAi: true,
      llmProvider: mockLlm,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.1.0',
    });

    const finding = result.findings[0];
    // Original scanner confidence MUST remain confirmed!
    assert.equal(finding.confidence, 'confirmed');
    assert.equal(finding.assessment.detectionConfidence, 'confirmed');
    assert.equal(finding.assessment.targetApplicability, 'not_yet_effective');
    assert.equal(finding.assessment.upgradeImpact, 'no_current_breaking_impact');
    // AI explanation confidence remains separate!
    assert.equal(finding.aiAnalysis.data.confidence, 'potential');

    assert.match(capturedPrompt, /DETERMINISTIC ASSESSMENT/);
    assert.match(capturedPrompt, /Detection confidence \(scanner\): CONFIRMED/);
    assert.match(capturedPrompt, /Target applicability: NOT YET EFFECTIVE/);
    assert.match(capturedPrompt, /Upgrade impact: No current breaking impact/);

    const report = formatAnalysisReport(result);
    assert.match(report, /Detection confidence: CONFIRMED/);
    assert.match(report, /Lifecycle status:\s+Removed in Node\.js 24\.2\.0/);
    assert.match(report, /Target applicability: NOT YET EFFECTIVE/);
    assert.match(report, /Upgrade impact:\s+No current breaking impact/);
    assert.match(report, /AI Explanation Confidence: potential/);
    assert.match(report, /https:\/\/nodejs\.org\/api\/deprecations\.html#DEP0194/);
  });

  it('includes authoritative deterministic assessment in buildAnalysisPrompt standalone', () => {
    const built = buildAnalysisPrompt({
      finding: { ruleId: 'DEP0176', severity: 'warning', confidence: 'confirmed' },
      evidence: evDep0176,
      sourceNodeVersion: '22.19.0',
      targetNodeVersion: '24.18.0',
    });
    assert.equal(built.assessment.upgradeImpact, UPGRADE_IMPACT.WARNING_ONLY);
    assert.match(built.prompt, /Runtime-deprecated in Node\.js 24\.0\.0/);
    assert.match(built.prompt, /Warning only \(not removed\)/);
  });
});
