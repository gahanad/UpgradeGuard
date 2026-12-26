/**
 * Standardized finding model and shared classification constants.
 * Kept independent from any specific language or runtime plugin.
 */

export const CONFIDENCE = Object.freeze({
  CONFIRMED: 'confirmed',
  POTENTIAL: 'potential',
});

export const STATUS = Object.freeze({
  REMOVED: 'removed',
  RUNTIME_DEPRECATED: 'runtime-deprecated',
  DEPRECATED: 'deprecated',
});

export const SEVERITY = Object.freeze({
  ERROR: 'error',
  WARNING: 'warning',
  INFO: 'info',
});

/**
 * Create a normalized upgrade-impact finding object.
 *
 * @param {object} params
 * @param {string} params.ruleId
 * @param {string} params.title
 * @param {string} params.status
 * @param {string} params.severity
 * @param {string} params.filePath
 * @param {number} params.line - 1-based line number
 * @param {number} params.column - 1-based column number
 * @param {string} params.matchedCode
 * @param {string|null} [params.suggestedReplacement=null]
 * @param {string} params.sourceUrl
 * @param {'confirmed'|'potential'} params.confidence
 * @param {string} [params.version]
 * @param {string} [params.message]
 */
export function createFinding({
  ruleId,
  title,
  status,
  severity,
  filePath,
  line,
  column,
  matchedCode,
  suggestedReplacement = null,
  sourceUrl,
  confidence,
  version,
  message,
}) {
  return {
    ruleId,
    title,
    status,
    severity,
    filePath,
    line,
    column,
    matchedCode,
    suggestedReplacement,
    sourceUrl,
    confidence,
    ...(version ? { version } : {}),
    ...(message ? { message } : {}),
  };
}
