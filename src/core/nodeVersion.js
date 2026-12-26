/**
 * Exact Node.js semantic version parsing and conservative applicability checks.
 * Preserves major-only inputs without pretending they are exact patch versions,
 * and never invents version numbers or release histories.
 */

const EXACT_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;
const MINOR_ONLY_RE = /^v?(\d+)\.(\d+)$/;
const MAJOR_ONLY_RE = /^v?(\d+)$/;

/**
 * Normalize a Node.js version string or number into a structured descriptor.
 *
 * @param {string|number|null|undefined} value
 * @returns {{
 *   raw: string|null,
 *   major: number|null,
 *   minor: number|null,
 *   patch: number|null,
 *   precision: 'exact'|'minor-only'|'major-only'|'missing'|'unknown',
 *   label: string
 * }}
 */
export function normalizeNodeVersion(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return {
      raw: null,
      major: null,
      minor: null,
      patch: null,
      precision: 'missing',
      label: 'Node.js version unspecified',
    };
  }

  const trimmed = String(value).trim();

  const exactMatch = trimmed.match(EXACT_SEMVER_RE);
  if (exactMatch) {
    const major = Number(exactMatch[1]);
    const minor = Number(exactMatch[2]);
    const patch = Number(exactMatch[3]);
    const normalized = `${major}.${minor}.${patch}`;
    return {
      raw: normalized,
      major,
      minor,
      patch,
      precision: 'exact',
      label: `Node.js ${normalized} (exact)`,
    };
  }

  const minorMatch = trimmed.match(MINOR_ONLY_RE);
  if (minorMatch) {
    const major = Number(minorMatch[1]);
    const minor = Number(minorMatch[2]);
    const normalized = `${major}.${minor}`;
    return {
      raw: normalized,
      major,
      minor,
      patch: null,
      precision: 'minor-only',
      label: `Node.js ${normalized} (minor-only; patch unspecified)`,
    };
  }

  const majorMatch = trimmed.match(MAJOR_ONLY_RE);
  if (majorMatch) {
    const major = Number(majorMatch[1]);
    const normalized = `${major}`;
    return {
      raw: normalized,
      major,
      minor: null,
      patch: null,
      precision: 'major-only',
      label: `Node.js ${normalized} (major-only; minor/patch unspecified)`,
    };
  }

  return {
    raw: trimmed,
    major: null,
    minor: null,
    patch: null,
    precision: 'unknown',
    label: `Node.js ${trimmed} (unrecognized version format)`,
  };
}

/**
 * Compare two exact semantic versions. Returns -1, 0, 1, or null if either
 * version is not exact (major.minor.patch).
 */
export function compareExactVersions(a, b) {
  if (a?.precision !== 'exact' || b?.precision !== 'exact') {
    return null;
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/**
 * Conservatively determine whether a change introduced in `changeVersion`
 * applies to `targetVersion`.
 *
 * Returns one of:
 * - 'effective'
 * - 'not_yet_effective'
 * - 'depends_on_minor_patch'
 * - 'unknown'
 */
export function assessVersionApplicability(targetInput, changeInput) {
  const target =
    targetInput && typeof targetInput === 'object'
      ? targetInput
      : normalizeNodeVersion(targetInput);
  const change =
    changeInput && typeof changeInput === 'object'
      ? changeInput
      : normalizeNodeVersion(changeInput);

  if (
    target.precision === 'missing' ||
    target.precision === 'unknown' ||
    change.precision === 'missing' ||
    change.precision === 'unknown'
  ) {
    return 'unknown';
  }

  if (target.major !== change.major) {
    return target.major > change.major ? 'effective' : 'not_yet_effective';
  }

  // Same major version: compare exact semver whenever available.
  if (target.precision === 'exact' && change.precision === 'exact') {
    return compareExactVersions(target, change) >= 0
      ? 'effective'
      : 'not_yet_effective';
  }

  // If either side omits minor or patch within the same major, do not claim
  // a minor/patch change applies to every release of that major version.
  if (
    change.precision === 'minor-only' &&
    (target.precision === 'exact' || target.precision === 'minor-only')
  ) {
    return target.minor >= change.minor ? 'effective' : 'not_yet_effective';
  }

  return 'depends_on_minor_patch';
}
