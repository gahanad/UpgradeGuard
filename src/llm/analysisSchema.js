/**
 * Structured LLM analysis response schema for UpgradeGuard.
 *
 * Keeps response formatting predictable across LLM providers (Gemini today,
 * optional fallback providers later) without importing any vendor SDK.
 */

export const ALLOWED_SEVERITIES = Object.freeze([
  'error',
  'warning',
  'info',
  'unknown',
]);

export const ALLOWED_CONFIDENCES = Object.freeze([
  'confirmed',
  'potential',
  'insufficient_evidence',
]);

export const ANALYSIS_RESPONSE_FIELDS = Object.freeze([
  'title',
  'severity',
  'explanation',
  'impact',
  'suggestedFix',
  'codeExample',
  'confidence',
  'evidenceUsed',
  'limitations',
]);

export const ANALYSIS_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...ANALYSIS_RESPONSE_FIELDS],
  properties: Object.freeze({
    title: {
      type: 'string',
      description: 'Short, accurate title describing the finding.',
    },
    severity: {
      type: 'string',
      enum: [...ALLOWED_SEVERITIES],
      description:
        'Must match the supplied scanner severity verbatim, or "unknown" if not provided.',
    },
    explanation: {
      type: 'string',
      description:
        'Plain technical explanation grounded only in the supplied finding, code, and evidence.',
    },
    impact: {
      type: ['string', 'null'],
      description:
        'Potential upgrade impact in the target Node.js version, or null if it cannot be established from supplied evidence.',
    },
    suggestedFix: {
      type: ['string', 'null'],
      description:
        'Replacement or workaround supported by supplied evidence, or null when evidence is insufficient.',
    },
    codeExample: {
      type: ['string', 'null'],
      description:
        'Small illustrative code snippet only when supported by context and evidence, otherwise null.',
    },
    confidence: {
      type: 'string',
      enum: [...ALLOWED_CONFIDENCES],
      description:
        'Must reflect supplied finding certainty and evidence quality ("confirmed", "potential", or "insufficient_evidence").',
    },
    evidenceUsed: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Exact IDs of supplied evidence chunks relied upon. Empty array if no evidence was supplied or usable.',
    },
    limitations: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Missing code context, receiver-type uncertainty, assumptions, or missing official documentation.',
    },
  }),
});

/**
 * Normalize a scanner finding's severity without inventing one.
 */
export function normalizeExpectedSeverity(severity) {
  if (typeof severity !== 'string') {
    return 'unknown';
  }
  const normalized = severity.trim().toLowerCase();
  return ALLOWED_SEVERITIES.includes(normalized) ? normalized : 'unknown';
}

/**
 * Render the schema contract cleanly for inclusion in LLM prompts.
 */
export function formatSchemaForPrompt() {
  return JSON.stringify(
    {
      title: 'string (required)',
      severity: ALLOWED_SEVERITIES.join(' | '),
      explanation: 'string (required)',
      impact: 'string | null',
      suggestedFix: 'string | null',
      codeExample: 'string | null',
      confidence: ALLOWED_CONFIDENCES.join(' | '),
      evidenceUsed: ['exact evidence chunk ID from ALLOWED_EVIDENCE_IDS'],
      limitations: ['string describing uncertainty or missing context'],
    },
    null,
    2,
  );
}
