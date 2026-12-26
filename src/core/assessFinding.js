import {
  assessVersionApplicability,
  normalizeNodeVersion,
} from './nodeVersion.js';

export const LIFECYCLE_STATUS = Object.freeze({
  REMOVED: 'removed',
  RUNTIME_DEPRECATED: 'runtime-deprecated',
  DOCUMENTATION_ONLY: 'documentation-only',
  UNKNOWN: 'unknown',
});

export const TARGET_APPLICABILITY = Object.freeze({
  EFFECTIVE: 'effective',
  NOT_YET_EFFECTIVE: 'not_yet_effective',
  DEPENDS_ON_MINOR_PATCH: 'depends_on_minor_patch',
  UNKNOWN: 'unknown',
});

export const UPGRADE_IMPACT = Object.freeze({
  BREAKING_CHANGE: 'breaking_change',
  WARNING_ONLY: 'warning_only',
  NO_CURRENT_BREAKING_IMPACT: 'no_current_breaking_impact',
  UNKNOWN: 'unknown',
});

const SEMVER_IN_TEXT_RE = /v?\d+\.\d+\.\d+/;

function extractEffectiveVersion(meta, lifecycleStatus) {
  if (lifecycleStatus === LIFECYCLE_STATUS.REMOVED) {
    return normalizeNodeVersion(meta?.removedIn);
  }

  if (
    lifecycleStatus === LIFECYCLE_STATUS.RUNTIME_DEPRECATED ||
    lifecycleStatus === LIFECYCLE_STATUS.DOCUMENTATION_ONLY
  ) {
    const affectedMatch = String(meta?.affectedFrom ?? '').match(SEMVER_IN_TEXT_RE);
    if (affectedMatch) {
      return normalizeNodeVersion(affectedMatch[0]);
    }
    return normalizeNodeVersion(null);
  }

  return normalizeNodeVersion(null);
}

function extractLifecycle(evidence) {
  const topMatch =
    evidence?.status === 'matched' && Array.isArray(evidence.matches)
      ? evidence.matches[0] ?? null
      : null;

  if (!topMatch) {
    return {
      lifecycleStatus: LIFECYCLE_STATUS.UNKNOWN,
      effectiveVersion: normalizeNodeVersion(null),
    };
  }

  const meta = topMatch.metadata ?? {};

  if (meta.isRemoved === true) {
    return {
      lifecycleStatus: LIFECYCLE_STATUS.REMOVED,
      effectiveVersion: extractEffectiveVersion(meta, LIFECYCLE_STATUS.REMOVED),
    };
  }

  if (meta.isRemoved === false) {
    const historyText = `${meta.introducedDeprecation ?? ''} ${meta.affectedFrom ?? ''} ${topMatch.document ?? ''}`.toLowerCase();
    if (historyText.includes('runtime deprecation') || historyText.includes('runtime-deprecated')) {
      return {
        lifecycleStatus: LIFECYCLE_STATUS.RUNTIME_DEPRECATED,
        effectiveVersion: extractEffectiveVersion(meta, LIFECYCLE_STATUS.RUNTIME_DEPRECATED),
      };
    }
    if (historyText.includes('documentation-only')) {
      return {
        lifecycleStatus: LIFECYCLE_STATUS.DOCUMENTATION_ONLY,
        effectiveVersion: extractEffectiveVersion(meta, LIFECYCLE_STATUS.DOCUMENTATION_ONLY),
      };
    }
  }

  return {
    lifecycleStatus: LIFECYCLE_STATUS.UNKNOWN,
    effectiveVersion: normalizeNodeVersion(null),
  };
}

function formatLifecycleLabel(lifecycleStatus, effectiveVersion) {
  const verText =
    effectiveVersion?.raw && effectiveVersion.precision !== 'missing'
      ? ` in Node.js ${effectiveVersion.raw}`
      : '';

  switch (lifecycleStatus) {
    case LIFECYCLE_STATUS.REMOVED:
      return `Removed${verText}`;
    case LIFECYCLE_STATUS.RUNTIME_DEPRECATED:
      return `Runtime-deprecated${verText}`;
    case LIFECYCLE_STATUS.DOCUMENTATION_ONLY:
      return `Documentation-only deprecated${verText}`;
    default:
      return 'Unknown';
  }
}

function formatApplicabilityLabel(applicability) {
  switch (applicability) {
    case TARGET_APPLICABILITY.EFFECTIVE:
      return 'EFFECTIVE';
    case TARGET_APPLICABILITY.NOT_YET_EFFECTIVE:
      return 'NOT YET EFFECTIVE';
    case TARGET_APPLICABILITY.DEPENDS_ON_MINOR_PATCH:
      return 'DEPENDS ON MINOR/PATCH';
    default:
      return 'UNKNOWN';
  }
}

function formatImpactLabel(impact, lifecycleStatus, alreadyInSource, sourceVersion) {
  if (alreadyInSource) {
    const srcText = sourceVersion?.raw ? `Node.js ${sourceVersion.raw}` : 'source version';
    return `No newly introduced upgrade impact (already effective in ${srcText})`;
  }

  switch (impact) {
    case UPGRADE_IMPACT.BREAKING_CHANGE:
      return 'Breaking change';
    case UPGRADE_IMPACT.WARNING_ONLY:
      return lifecycleStatus === LIFECYCLE_STATUS.RUNTIME_DEPRECATED
        ? 'Warning only (not removed)'
        : 'Warning only';
    case UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT:
      return 'No current breaking impact';
    default:
      return 'Unknown';
  }
}

/**
 * Deterministically separate the four independent analysis concepts:
 * 1. detectionConfidence  — preserved verbatim from the static scanner finding.
 * 2. lifecycleStatus      — derived strictly from verified RAG evidence metadata.
 * 3. targetApplicability  — exact comparison of targetNodeVersion vs effectiveVersion.
 * 4. upgradeImpact        — derived from lifecycleStatus, sourceApplicability, and targetApplicability.
 *
 * Changes already effective in sourceNodeVersion are marked `alreadyInSource: true`
 * and are NOT reported as newly introduced upgrade breaking changes.
 */
export function assessFindingImpact({
  finding,
  evidence = null,
  sourceNodeVersion = null,
  targetNodeVersion = null,
} = {}) {
  const detectionConfidence =
    finding?.confidence === 'confirmed' || finding?.confidence === 'potential'
      ? finding.confidence
      : 'unknown';

  const sourceVersion =
    sourceNodeVersion && typeof sourceNodeVersion === 'object'
      ? sourceNodeVersion
      : normalizeNodeVersion(sourceNodeVersion);
  const targetVersion =
    targetNodeVersion && typeof targetNodeVersion === 'object'
      ? targetNodeVersion
      : normalizeNodeVersion(targetNodeVersion);

  const { lifecycleStatus, effectiveVersion } = extractLifecycle(evidence);
  const sourceApplicability = assessVersionApplicability(sourceVersion, effectiveVersion);
  const targetApplicability = assessVersionApplicability(targetVersion, effectiveVersion);

  let upgradeImpact = UPGRADE_IMPACT.UNKNOWN;
  let alreadyInSource = false;

  if (
    lifecycleStatus === LIFECYCLE_STATUS.UNKNOWN ||
    targetApplicability === TARGET_APPLICABILITY.UNKNOWN ||
    targetApplicability === TARGET_APPLICABILITY.DEPENDS_ON_MINOR_PATCH
  ) {
    upgradeImpact = UPGRADE_IMPACT.UNKNOWN;
  } else if (
    sourceApplicability === TARGET_APPLICABILITY.EFFECTIVE &&
    targetApplicability === TARGET_APPLICABILITY.EFFECTIVE
  ) {
    // Already effective in the source runtime — do not present as newly introduced.
    alreadyInSource = true;
    upgradeImpact = UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT;
  } else if (targetApplicability === TARGET_APPLICABILITY.NOT_YET_EFFECTIVE) {
    upgradeImpact = UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT;
  } else if (lifecycleStatus === LIFECYCLE_STATUS.REMOVED) {
    upgradeImpact = UPGRADE_IMPACT.BREAKING_CHANGE;
  } else if (lifecycleStatus === LIFECYCLE_STATUS.RUNTIME_DEPRECATED) {
    upgradeImpact = UPGRADE_IMPACT.WARNING_ONLY;
  } else if (lifecycleStatus === LIFECYCLE_STATUS.DOCUMENTATION_ONLY) {
    upgradeImpact = UPGRADE_IMPACT.NO_CURRENT_BREAKING_IMPACT;
  }

  return {
    detectionConfidence,
    lifecycleStatus,
    effectiveVersion: effectiveVersion.raw,
    effectiveVersionInfo: effectiveVersion,
    sourceApplicability,
    targetApplicability,
    upgradeImpact,
    alreadyInSource,
    labels: {
      detectionConfidence: detectionConfidence.toUpperCase(),
      lifecycleStatus: formatLifecycleLabel(lifecycleStatus, effectiveVersion),
      targetApplicability: formatApplicabilityLabel(targetApplicability),
      upgradeImpact: formatImpactLabel(
        upgradeImpact,
        lifecycleStatus,
        alreadyInSource,
        sourceVersion,
      ),
    },
  };
}
