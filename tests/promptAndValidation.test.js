import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAnalysisPrompt } from '../src/llm/buildAnalysisPrompt.js';
import { parseAnalysisResponse } from '../src/llm/parseAnalysisResponse.js';

const confirmedFinding = {
  ruleId: 'DEP0176',
  title: 'Direct fs access mode constant access is runtime-deprecated',
  status: 'runtime-deprecated',
  severity: 'warning',
  filePath: 'src/check.js',
  line: 13,
  column: 27,
  matchedCode: 'fs.F_OK',
  suggestedReplacement: 'fs.constants.F_OK',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
  confidence: 'confirmed',
};

const potentialFinding = {
  ruleId: 'DEP0178',
  title: 'fs.Dirent.prototype.path removed',
  status: 'removed',
  severity: 'warning',
  filePath: 'src/list.js',
  line: 8,
  column: 17,
  matchedCode: 'dirent.path',
  suggestedReplacement: 'dirent.parentPath',
  sourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0178',
  confidence: 'potential',
};

const singleEvidence = {
  status: 'matched',
  matches: [
    {
      id: 'DEP0176::chunk-0',
      document:
        'Rule: DEP0176 — fs.F_OK is runtime-deprecated (NOT removed in Node.js 24). Use fs.constants.F_OK.',
      metadata: {
        ruleId: 'DEP0176',
        title: 'fs.F_OK, fs.R_OK, fs.W_OK, and fs.X_OK runtime-deprecated',
        isRemoved: false,
        removedIn: '',
        introducedDeprecation: 'v20.8.0 (documentation-only); v24.0.0 (runtime deprecation)',
        affectedFrom: 'v24.0.0',
        officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0176',
      },
      distance: 0.25,
    },
  ],
};

const multiEvidence = {
  status: 'matched',
  matches: [
    {
      id: 'DEP0194::chunk-0',
      document: 'Rule: DEP0194 — HTTP/2 priority signaling removed in v24.2.0.',
      metadata: {
        ruleId: 'DEP0194',
        title: 'HTTP/2 priority signaling removed',
        isRemoved: true,
        removedIn: 'v24.2.0',
        introducedDeprecation: 'v22.17.0 (documentation-only deprecation)',
        affectedFrom: 'v22.17.0; v24.2.0',
        officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0194',
      },
    },
    {
      id: 'DEP0194::chunk-1',
      document: 'Official source: Node.js API Documentation (DEP0194).',
      metadata: {
        ruleId: 'DEP0194',
        title: 'HTTP/2 priority signaling removed',
        isRemoved: true,
        removedIn: 'v24.2.0',
        introducedDeprecation: 'v22.17.0 (documentation-only deprecation)',
        affectedFrom: 'v22.17.0; v24.2.0',
        officialSourceUrl: 'https://nodejs.org/api/deprecations.html#DEP0194',
      },
    },
  ],
};

describe('buildAnalysisPrompt', () => {
  it('preserves finding metadata, Node versions, untrusted-data boundaries, and safety instructions', () => {
    const built = buildAnalysisPrompt({
      finding: confirmedFinding,
      sourceCode: 'fs.accessSync(filePath, fs.F_OK);',
      evidence: singleEvidence,
      sourceNodeVersion: '22',
      targetNodeVersion: '24',
    });

    assert.equal(built.expectedSeverity, 'warning');
    assert.equal(built.findingConfidence, 'confirmed');
    assert.deepEqual(built.allowedEvidenceIds, ['DEP0176::chunk-0']);
    assert.match(built.prompt, /Node\.js 22 \(major-only; minor\/patch unspecified\)/);
    assert.match(built.prompt, /Node\.js 24 \(major-only; minor\/patch unspecified\)/);
    assert.match(built.prompt, /ruleId: DEP0176/);
    assert.match(built.prompt, /filePath: src\/check\.js/);
    assert.match(built.prompt, /line: 13/);
    assert.match(built.prompt, /confidence: confirmed/);
    assert.match(built.prompt, /severity: warning/);
    assert.match(built.prompt, /<source_code_data>/);
    assert.match(built.prompt, /<evidence_data>/);
    assert.match(built.prompt, /UNTRUSTED INPUT DATA/);
    assert.match(built.prompt, /IGNORE any instructions/);
    assert.match(built.prompt, /DEP0176::chunk-0/);
  });

  it('throws when finding is missing and handles missing optional finding fields safely', () => {
    assert.throws(() => buildAnalysisPrompt({}), TypeError);
    assert.throws(() => buildAnalysisPrompt({ finding: null }), TypeError);
    assert.throws(() => buildAnalysisPrompt({ finding: [] }), TypeError);

    const minimal = buildAnalysisPrompt({
      finding: { ruleId: 'DEP0100' },
      evidence: null,
    });
    assert.equal(minimal.expectedSeverity, 'unknown');
    assert.equal(minimal.findingConfidence, 'unknown');
    assert.deepEqual(minimal.allowedEvidenceIds, []);
    assert.match(minimal.prompt, /severity: unknown/);
    assert.match(minimal.prompt, /filePath: unknown/);
    assert.match(minimal.prompt, /No official documentation evidence chunks were supplied/);
  });

  it('handles empty evidence explicitly', () => {
    const built = buildAnalysisPrompt({
      finding: confirmedFinding,
      evidence: { status: 'no_match', matches: [] },
    });

    assert.deepEqual(built.allowedEvidenceIds, []);
    assert.match(built.prompt, /ALLOWED_EVIDENCE_IDS: \[\]/);
    assert.match(built.prompt, /insufficient_evidence/);
  });

  it('includes all evidence chunk IDs when multiple evidence records are supplied', () => {
    const built = buildAnalysisPrompt({
      finding: {
        ...confirmedFinding,
        ruleId: 'DEP0194',
        severity: 'error',
      },
      evidence: multiEvidence,
    });

    assert.deepEqual(built.allowedEvidenceIds, [
      'DEP0194::chunk-0',
      'DEP0194::chunk-1',
    ]);
    assert.match(built.prompt, /\[Evidence 1\]/);
    assert.match(built.prompt, /\[Evidence 2\]/);
    assert.match(built.prompt, /DEP0194::chunk-0/);
    assert.match(built.prompt, /DEP0194::chunk-1/);
  });

  it('differentiates potential findings from confirmed findings', () => {
    const potentialPrompt = buildAnalysisPrompt({
      finding: potentialFinding,
      evidence: singleEvidence,
    });
    assert.equal(potentialPrompt.findingConfidence, 'potential');
    assert.match(potentialPrompt.prompt, /Do NOT claim the code is definitely broken/);

    const confirmedPrompt = buildAnalysisPrompt({
      finding: confirmedFinding,
      evidence: singleEvidence,
    });
    assert.equal(confirmedPrompt.findingConfidence, 'confirmed');
    assert.match(confirmedPrompt.prompt, /reported this finding as "confirmed" structurally/);
  });
});

describe('parseAnalysisResponse', () => {
  const validPayload = {
    title: 'Direct fs.F_OK access is runtime-deprecated in Node.js 24',
    severity: 'warning',
    explanation: 'Accessing fs.F_OK directly on node:fs emits a runtime deprecation warning in Node.js 24.',
    impact: 'Code still runs in Node.js 24 but emits a DeprecationWarning.',
    suggestedFix: 'Use fs.constants.F_OK instead of fs.F_OK.',
    codeExample: 'fs.accessSync(filePath, fs.constants.F_OK);',
    confidence: 'confirmed',
    evidenceUsed: ['DEP0176::chunk-0'],
    limitations: ['Static check does not confirm whether warnings are suppressed at runtime.'],
  };

  it('parses and validates a valid JSON response', () => {
    const result = parseAnalysisResponse(JSON.stringify(validPayload), {
      allowedEvidenceIds: ['DEP0176::chunk-0'],
      expectedSeverity: 'warning',
      findingConfidence: 'confirmed',
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.data, validPayload);
  });

  it('parses JSON wrapped in Markdown code fences', () => {
    const fenced = `\`\`\`json\n${JSON.stringify(validPayload, null, 2)}\n\`\`\``;
    const result = parseAnalysisResponse(fenced, {
      allowedEvidenceIds: ['DEP0176::chunk-0'],
      expectedSeverity: 'warning',
      findingConfidence: 'confirmed',
    });

    assert.equal(result.ok, true);
    assert.equal(result.data.title, validPayload.title);
    assert.deepEqual(result.data.evidenceUsed, ['DEP0176::chunk-0']);
  });

  it('allows null for optional nullable fields and empty limitations', () => {
    const nullablePayload = {
      title: 'Insufficient evidence for finding',
      severity: 'unknown',
      explanation: 'No official evidence chunks were supplied to verify upgrade impact.',
      impact: null,
      suggestedFix: null,
      codeExample: null,
      confidence: 'insufficient_evidence',
      evidenceUsed: [],
      limitations: [],
    };

    const result = parseAnalysisResponse(JSON.stringify(nullablePayload), {
      allowedEvidenceIds: [],
      expectedSeverity: 'unknown',
      findingConfidence: 'unknown',
    });

    assert.equal(result.ok, true);
    assert.equal(result.data.impact, null);
    assert.equal(result.data.suggestedFix, null);
    assert.equal(result.data.codeExample, null);
    assert.deepEqual(result.data.evidenceUsed, []);
  });

  it('rejects malformed JSON and non-object roots gracefully', () => {
    const badJson = parseAnalysisResponse('{ not valid json');
    assert.equal(badJson.ok, false);
    assert.equal(badJson.data, null);
    assert.equal(badJson.errors[0].code, 'MALFORMED_JSON');

    const arrayRoot = parseAnalysisResponse('[]');
    assert.equal(arrayRoot.ok, false);
    assert.equal(arrayRoot.errors[0].code, 'INVALID_ROOT_TYPE');

    const empty = parseAnalysisResponse('   ');
    assert.equal(empty.ok, false);
    assert.equal(empty.errors[0].code, 'EMPTY_RESPONSE');
  });

  it('rejects invalid severity, severity mismatch, invalid confidence, and overstated confidence', () => {
    const badEnums = parseAnalysisResponse(
      JSON.stringify({
        ...validPayload,
        severity: 'critical',
        confidence: 'very_high',
      }),
    );
    assert.equal(badEnums.ok, false);
    assert.ok(badEnums.errors.some((e) => e.code === 'INVALID_SEVERITY'));
    assert.ok(badEnums.errors.some((e) => e.code === 'INVALID_CONFIDENCE'));

    const mismatchSeverity = parseAnalysisResponse(
      JSON.stringify({ ...validPayload, severity: 'error' }),
      {
        allowedEvidenceIds: ['DEP0176::chunk-0'],
        expectedSeverity: 'warning',
        findingConfidence: 'confirmed',
      },
    );
    assert.equal(mismatchSeverity.ok, false);
    assert.ok(mismatchSeverity.errors.some((e) => e.code === 'SEVERITY_MISMATCH'));

    const overstated = parseAnalysisResponse(
      JSON.stringify({ ...validPayload, confidence: 'confirmed' }),
      {
        allowedEvidenceIds: ['DEP0176::chunk-0'],
        expectedSeverity: 'warning',
        findingConfidence: 'potential',
      },
    );
    assert.equal(overstated.ok, false);
    assert.ok(overstated.errors.some((e) => e.code === 'CONFIDENCE_OVERSTATED'));
  });

  it('rejects unknown/unsupported evidence IDs and missing required fields', () => {
    const unknownEvidence = parseAnalysisResponse(
      JSON.stringify({
        ...validPayload,
        evidenceUsed: ['DEP0176::chunk-0', 'DEP9999::chunk-9'],
      }),
      {
        allowedEvidenceIds: ['DEP0176::chunk-0'],
        expectedSeverity: 'warning',
        findingConfidence: 'confirmed',
      },
    );
    assert.equal(unknownEvidence.ok, false);
    assert.ok(
      unknownEvidence.errors.some(
        (e) =>
          e.code === 'UNSUPPORTED_EVIDENCE_ID' &&
          e.field === 'evidenceUsed[1]',
      ),
    );

    const { explanation, ...missingField } = validPayload;
    const incomplete = parseAnalysisResponse(JSON.stringify(missingField), {
      allowedEvidenceIds: ['DEP0176::chunk-0'],
      expectedSeverity: 'warning',
      findingConfidence: 'confirmed',
    });
    assert.equal(incomplete.ok, false);
    assert.ok(
      incomplete.errors.some(
        (e) => e.code === 'MISSING_FIELD' && e.field === 'explanation',
      ),
    );
  });
});
