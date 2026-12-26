import {
  ALLOWED_CONFIDENCES,
  ALLOWED_SEVERITIES,
  ANALYSIS_RESPONSE_FIELDS,
} from './analysisSchema.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Remove a single wrapping Markdown code fence (```json ... ``` or ``` ... ```)
 * if the model returned fenced JSON.
 */
function stripMarkdownCodeFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1].trim() : trimmed;
}

function addError(errors, field, code, message) {
  errors.push({ field, code, message });
}

/**
 * Parse and strictly validate a raw LLM JSON analysis response.
 *
 * Returns `{ ok: true, data, errors: [] }` only when every required field,
 * enum, evidence reference, and certainty constraint passes. Never silently
 * repairs invalid output or invents missing technical fields.
 *
 * @param {string} rawResponse
 * @param {object} [context]
 * @param {string[]} [context.allowedEvidenceIds=[]]
 * @param {string|null} [context.expectedSeverity=null]
 * @param {string|null} [context.findingConfidence=null]
 * @returns {{ ok: boolean, data: object|null, errors: Array<{ field: string, code: string, message: string }> }}
 */
export function parseAnalysisResponse(rawResponse, context = {}) {
  const errors = [];
  const allowedIds = new Set(
    Array.isArray(context.allowedEvidenceIds)
      ? context.allowedEvidenceIds
      : [],
  );
  const expectedSeverity = context.expectedSeverity ?? null;
  const findingConfidence = context.findingConfidence ?? null;

  if (typeof rawResponse !== 'string' || !rawResponse.trim()) {
    addError(errors, '$', 'EMPTY_RESPONSE', 'Model response must be a non-empty string.');
    return { ok: false, data: null, errors };
  }

  const candidate = stripMarkdownCodeFence(rawResponse);
  let parsed;

  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    addError(
      errors,
      '$',
      'MALFORMED_JSON',
      `Model response is not valid JSON: ${error.message}`,
    );
    return { ok: false, data: null, errors };
  }

  if (!isPlainObject(parsed)) {
    addError(errors, '$', 'INVALID_ROOT_TYPE', 'Model response root must be a JSON object.');
    return { ok: false, data: null, errors };
  }

  // Require all schema fields without inventing defaults.
  for (const field of ANALYSIS_RESPONSE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, field)) {
      addError(errors, field, 'MISSING_FIELD', `Missing required field "${field}".`);
    }
  }

  // Reject unexpected extra properties to prevent silent schema drift.
  const knownFields = new Set(ANALYSIS_RESPONSE_FIELDS);
  for (const key of Object.keys(parsed)) {
    if (!knownFields.has(key)) {
      addError(errors, key, 'UNEXPECTED_FIELD', `Unexpected field "${key}" is not part of the analysis schema.`);
    }
  }

  // Required non-empty strings
  for (const field of ['title', 'explanation']) {
    if (Object.prototype.hasOwnProperty.call(parsed, field) && !isNonEmptyString(parsed[field])) {
      addError(errors, field, 'INVALID_TYPE', `"${field}" must be a non-empty string.`);
    }
  }

  // Nullable strings
  for (const field of ['impact', 'suggestedFix', 'codeExample']) {
    if (
      Object.prototype.hasOwnProperty.call(parsed, field) &&
      parsed[field] !== null &&
      !isNonEmptyString(parsed[field])
    ) {
      addError(
        errors,
        field,
        'INVALID_TYPE',
        `"${field}" must be a non-empty string or null.`,
      );
    }
  }

  // Severity validation + preserve scanner severity
  if (Object.prototype.hasOwnProperty.call(parsed, 'severity')) {
    if (!ALLOWED_SEVERITIES.includes(parsed.severity)) {
      addError(
        errors,
        'severity',
        'INVALID_SEVERITY',
        `"severity" must be one of: ${ALLOWED_SEVERITIES.join(', ')}.`,
      );
    } else if (expectedSeverity !== null && parsed.severity !== expectedSeverity) {
      addError(
        errors,
        'severity',
        'SEVERITY_MISMATCH',
        `"severity" ("${parsed.severity}") must match supplied scanner severity ("${expectedSeverity}").`,
      );
    }
  }

  // Confidence validation + prevent overclaiming
  if (Object.prototype.hasOwnProperty.call(parsed, 'confidence')) {
    if (!ALLOWED_CONFIDENCES.includes(parsed.confidence)) {
      addError(
        errors,
        'confidence',
        'INVALID_CONFIDENCE',
        `"confidence" must be one of: ${ALLOWED_CONFIDENCES.join(', ')}.`,
      );
    } else if (
      findingConfidence === 'potential' &&
      parsed.confidence === 'confirmed'
    ) {
      addError(
        errors,
        'confidence',
        'CONFIDENCE_OVERSTATED',
        'Cannot return confidence "confirmed" for a scanner finding marked "potential".',
      );
    } else if (
      allowedIds.size === 0 &&
      parsed.confidence === 'confirmed'
    ) {
      addError(
        errors,
        'confidence',
        'CONFIDENCE_WITHOUT_EVIDENCE',
        'Cannot return confidence "confirmed" when no evidence chunks were supplied.',
      );
    }
  }

  // evidenceUsed validation against supplied evidence IDs
  if (Object.prototype.hasOwnProperty.call(parsed, 'evidenceUsed')) {
    if (!Array.isArray(parsed.evidenceUsed)) {
      addError(errors, 'evidenceUsed', 'INVALID_TYPE', '"evidenceUsed" must be an array of evidence ID strings.');
    } else {
      for (const [index, ref] of parsed.evidenceUsed.entries()) {
        if (!isNonEmptyString(ref)) {
          addError(
            errors,
            `evidenceUsed[${index}]`,
            'INVALID_TYPE',
            'Each entry in "evidenceUsed" must be a non-empty string.',
          );
        } else if (!allowedIds.has(ref)) {
          addError(
            errors,
            `evidenceUsed[${index}]`,
            'UNSUPPORTED_EVIDENCE_ID',
            `Evidence ID "${ref}" was not supplied in the prompt context.`,
          );
        }
      }
    }
  }

  // limitations validation
  if (Object.prototype.hasOwnProperty.call(parsed, 'limitations')) {
    if (!Array.isArray(parsed.limitations)) {
      addError(errors, 'limitations', 'INVALID_TYPE', '"limitations" must be an array of strings.');
    } else {
      for (const [index, entry] of parsed.limitations.entries()) {
        if (!isNonEmptyString(entry)) {
          addError(
            errors,
            `limitations[${index}]`,
            'INVALID_TYPE',
            'Each entry in "limitations" must be a non-empty string.',
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, data: null, errors };
  }

  return {
    ok: true,
    data: {
      title: parsed.title.trim(),
      severity: parsed.severity,
      explanation: parsed.explanation.trim(),
      impact: parsed.impact === null ? null : parsed.impact.trim(),
      suggestedFix:
        parsed.suggestedFix === null ? null : parsed.suggestedFix.trim(),
      codeExample:
        parsed.codeExample === null ? null : parsed.codeExample.trim(),
      confidence: parsed.confidence,
      evidenceUsed: [...parsed.evidenceUsed],
      limitations: parsed.limitations.map((item) => item.trim()),
    },
    errors: [],
  };
}
