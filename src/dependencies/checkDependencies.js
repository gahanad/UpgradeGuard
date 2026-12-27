import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_TARGET_NODE_MAJOR = 24;

async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, data: null, error: null };
    }
    return { exists: true, data: null, error: error.message };
  }
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function parseMajor(versionToken) {
  const match = String(versionToken).trim().match(/^(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * Conservatively evaluate whether a Node.js `engines.node` range allows `targetMajor`.
 * Returns 'compatible', 'incompatible', or 'unknown' (never guesses on complex syntax).
 */
export function evaluateNodeEngineRange(range, targetMajor = DEFAULT_TARGET_NODE_MAJOR) {
  if (typeof range !== 'string' || !range.trim()) {
    return 'unknown';
  }

  const trimmed = range.trim();
  if (trimmed === '*' || trimmed.toLowerCase() === 'x') {
    return 'compatible';
  }

  const orBranches = trimmed.split('||').map((part) => part.trim()).filter(Boolean);
  if (orBranches.length === 0) {
    return 'unknown';
  }

  let sawUnknown = false;

  for (const branch of orBranches) {
    const branchResult = evaluateAndBranch(branch, targetMajor);
    if (branchResult === 'compatible') {
      return 'compatible';
    }
    if (branchResult === 'unknown') {
      sawUnknown = true;
    }
  }

  return sawUnknown ? 'unknown' : 'incompatible';
}

function evaluateAndBranch(branch, targetMajor) {
  // Handle simple hyphen ranges like "18 - 22"
  const hyphenMatch = branch.match(/^v?(\d+(?:\.\d+){0,2})\s+-\s+v?(\d+(?:\.\d+){0,2})$/);
  if (hyphenMatch) {
    const low = parseMajor(hyphenMatch[1]);
    const high = parseMajor(hyphenMatch[2]);
    if (low === null || high === null) {
      return 'unknown';
    }
    return targetMajor >= low && targetMajor <= high ? 'compatible' : 'incompatible';
  }

  // Collapse operator whitespace like ">= 22" -> ">=22"
  const normalized = branch.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return 'unknown';
  }

  let sawUnknown = false;

  for (const token of tokens) {
    const match = token.match(/^(>=|<=|>|<|=|\^|~)?v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:[-+].*)?$/i);
    if (!match) {
      sawUnknown = true;
      continue;
    }

    const op = match[1] || '';
    const majorRaw = match[2];

    if (majorRaw === 'x' || majorRaw === 'X' || majorRaw === '*') {
      continue;
    }

    const major = Number(majorRaw);
    if (!Number.isFinite(major)) {
      sawUnknown = true;
      continue;
    }

    let ok = true;
    if (op === '>=') {
      ok = targetMajor >= major;
    } else if (op === '>') {
      // ">22" means >=23 (or >22.x), conservatively check targetMajor > major
      ok = targetMajor > major;
    } else if (op === '<=') {
      ok = targetMajor <= major;
    } else if (op === '<') {
      ok = targetMajor < major;
    } else if (op === '=' || op === '^' || op === '~' || op === '') {
      ok = targetMajor === major;
    } else {
      sawUnknown = true;
      continue;
    }

    if (!ok) {
      return 'incompatible';
    }
  }

  return sawUnknown ? 'unknown' : 'compatible';
}

function collectDeclaredDependencies(pkg) {
  const sections = [
    ['dependencies', pkg.dependencies],
    ['devDependencies', pkg.devDependencies],
    ['optionalDependencies', pkg.optionalDependencies],
    ['peerDependencies', pkg.peerDependencies],
  ];

  const declared = [];
  for (const [depType, map] of sections) {
    if (!map || typeof map !== 'object') {
      continue;
    }
    for (const [name, declaredVersion] of Object.entries(map)) {
      declared.push({ name, depType, declaredVersion: String(declaredVersion) });
    }
  }

  return declared;
}

function getLockfilePackageInfo(lockData, name) {
  if (!lockData || typeof lockData !== 'object') {
    return null;
  }

  // Lockfile v2 / v3
  if (lockData.packages && typeof lockData.packages === 'object') {
    const entry = lockData.packages[`node_modules/${name}`];
    if (entry && typeof entry === 'object') {
      return {
        version: entry.version ?? null,
        enginesNode: entry.engines?.node ?? null,
      };
    }
  }

  // Lockfile v1 fallback
  if (lockData.dependencies && typeof lockData.dependencies === 'object') {
    const entry = lockData.dependencies[name];
    if (entry && typeof entry === 'object') {
      return {
        version: entry.version ?? null,
        enginesNode: null,
      };
    }
  }

  return null;
}

/**
 * Inspect a target project's package.json, package-lock.json, and installed
 * node_modules metadata for advisory Node.js 24 upgrade compatibility findings.
 *
 * Does NOT install, upgrade, or execute any target project code.
 * Does NOT label a package incompatible merely because it is on an older version.
 */
export async function checkDependencies(
  targetDir,
  { targetNodeMajor = DEFAULT_TARGET_NODE_MAJOR } = {},
) {
  const resolvedRoot = path.resolve(targetDir);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const lockPath = path.join(resolvedRoot, 'package-lock.json');
  const nodeModulesPath = path.join(resolvedRoot, 'node_modules');

  const pkgResult = await readJsonIfExists(pkgPath);
  const lockResult = await readJsonIfExists(lockPath);
  const hasNodeModules = await pathExists(nodeModulesPath);

  const findings = [];
  const dependencies = [];

  if (!pkgResult.exists) {
    findings.push({
      advisory: true,
      type: 'missing-package-json',
      severity: 'info',
      packageName: null,
      enginesNode: null,
      message: 'No package.json found in the target directory; dependency compatibility could not be inspected.',
    });

    return {
      targetDir: resolvedRoot,
      targetNodeMajor,
      hasPackageJson: false,
      hasLockfile: lockResult.exists,
      hasNodeModules,
      projectEnginesNode: null,
      dependenciesChecked: 0,
      dependencies,
      findings,
    };
  }

  if (pkgResult.error) {
    findings.push({
      advisory: true,
      type: 'invalid-package-json',
      severity: 'warning',
      packageName: null,
      enginesNode: null,
      message: `Failed to parse package.json: ${pkgResult.error}`,
    });

    return {
      targetDir: resolvedRoot,
      targetNodeMajor,
      hasPackageJson: true,
      hasLockfile: lockResult.exists,
      hasNodeModules,
      projectEnginesNode: null,
      dependenciesChecked: 0,
      dependencies,
      findings,
    };
  }

  if (lockResult.exists && lockResult.error) {
    findings.push({
      advisory: true,
      type: 'invalid-lockfile',
      severity: 'warning',
      packageName: null,
      enginesNode: null,
      message: `Failed to parse package-lock.json: ${lockResult.error}`,
    });
  }

  const pkg = pkgResult.data;
  const projectEnginesNode = pkg.engines?.node ?? null;

  if (!projectEnginesNode) {
    findings.push({
      advisory: true,
      type: 'missing-project-engines',
      severity: 'info',
      packageName: pkg.name ?? null,
      enginesNode: null,
      message:
        `Target project does not declare engines.node in package.json. Consider documenting compatibility with Node.js ${targetNodeMajor}.`,
    });
  } else {
    const compat = evaluateNodeEngineRange(projectEnginesNode, targetNodeMajor);
    if (compat === 'incompatible') {
      findings.push({
        advisory: true,
        type: 'project-engines-mismatch',
        severity: 'warning',
        packageName: pkg.name ?? null,
        enginesNode: projectEnginesNode,
        message:
          `Target project declares engines.node "${projectEnginesNode}", which appears to exclude Node.js ${targetNodeMajor}.`,
      });
    } else if (compat === 'unknown') {
      findings.push({
        advisory: true,
        type: 'project-engines-unparsed',
        severity: 'info',
        packageName: pkg.name ?? null,
        enginesNode: projectEnginesNode,
        message:
          `Could not conclusively evaluate project engines.node "${projectEnginesNode}" against Node.js ${targetNodeMajor}; review manually.`,
      });
    }
  }

  const declaredDeps = collectDeclaredDependencies(pkg);

  for (const dep of declaredDeps) {
    const lockInfo = lockResult.data
      ? getLockfilePackageInfo(lockResult.data, dep.name)
      : null;

    let installedVersion = null;
    let installedEnginesNode = null;
    let installedExists = false;

    if (hasNodeModules) {
      const depPkgPath = path.resolve(
        nodeModulesPath,
        ...dep.name.split('/'),
        'package.json',
      );
      const relDepPath = path.relative(path.resolve(nodeModulesPath), depPkgPath);
      const isContained =
        relDepPath !== '' && !relDepPath.startsWith('..') && !path.isAbsolute(relDepPath);
      if (isContained) {
        const depPkg = await readJsonIfExists(depPkgPath);
        if (depPkg.exists && depPkg.data) {
          installedExists = true;
          installedVersion = depPkg.data.version ?? null;
          installedEnginesNode = depPkg.data.engines?.node ?? null;
        }
      }
    }

    const effectiveEnginesNode = installedEnginesNode ?? lockInfo?.enginesNode ?? null;
    const enginesCompatibility = effectiveEnginesNode
      ? evaluateNodeEngineRange(effectiveEnginesNode, targetNodeMajor)
      : 'unspecified';

    const record = {
      name: dep.name,
      depType: dep.depType,
      declaredVersion: dep.declaredVersion,
      lockedVersion: lockInfo?.version ?? null,
      installedVersion: installedExists ? installedVersion : null,
      enginesNode: effectiveEnginesNode,
      enginesCompatibility,
    };
    dependencies.push(record);

    if (effectiveEnginesNode && enginesCompatibility === 'incompatible') {
      findings.push({
        advisory: true,
        type: 'dependency-engines-mismatch',
        severity: 'warning',
        packageName: dep.name,
        declaredVersion: dep.declaredVersion,
        lockedVersion: record.lockedVersion,
        installedVersion: record.installedVersion,
        enginesNode: effectiveEnginesNode,
        message:
          `Advisory: "${dep.name}" (${installedVersion ?? lockInfo?.version ?? dep.declaredVersion}) declares engines.node "${effectiveEnginesNode}", which appears to exclude Node.js ${targetNodeMajor}. Verify upstream release notes before upgrading.`,
      });
    } else if (effectiveEnginesNode && enginesCompatibility === 'unknown') {
      findings.push({
        advisory: true,
        type: 'dependency-engines-unparsed',
        severity: 'info',
        packageName: dep.name,
        declaredVersion: dep.declaredVersion,
        lockedVersion: record.lockedVersion,
        installedVersion: record.installedVersion,
        enginesNode: effectiveEnginesNode,
        message:
          `Advisory: Could not conclusively evaluate engines.node "${effectiveEnginesNode}" for "${dep.name}"; review manually.`,
      });
    }

    if (
      installedVersion &&
      lockInfo?.version &&
      installedVersion !== lockInfo.version
    ) {
      findings.push({
        advisory: true,
        type: 'version-drift',
        severity: 'info',
        packageName: dep.name,
        declaredVersion: dep.declaredVersion,
        lockedVersion: lockInfo.version,
        installedVersion,
        enginesNode: effectiveEnginesNode,
        message:
          `Advisory: Installed version of "${dep.name}" (${installedVersion}) differs from package-lock.json (${lockInfo.version}).`,
      });
    }
  }

  return {
    targetDir: resolvedRoot,
    targetNodeMajor,
    hasPackageJson: true,
    hasLockfile: lockResult.exists && !lockResult.error,
    hasNodeModules,
    projectEnginesNode,
    dependenciesChecked: declaredDeps.length,
    dependencies,
    findings,
  };
}

export function formatDependencyReport(result) {
  const lines = [];
  lines.push('Dependency Compatibility Report (Advisory)');
  lines.push('------------------------------------------');
  lines.push(`package.json:   ${result.hasPackageJson ? 'found' : 'missing'}`);
  lines.push(`lockfile:       ${result.hasLockfile ? 'found' : 'missing'}`);
  lines.push(`node_modules:   ${result.hasNodeModules ? 'present' : 'not present'}`);
  lines.push(`engines.node:   ${result.projectEnginesNode ?? 'not declared'}`);
  lines.push(`Deps checked:   ${result.dependenciesChecked}`);
  lines.push(`Advisory items: ${result.findings.length}`);

  if (result.findings.length > 0) {
    lines.push('');
    for (const [idx, item] of result.findings.entries()) {
      lines.push(
        `${idx + 1}. [${item.severity.toUpperCase()}] ${item.type}: ${item.message}`,
      );
    }
  }

  return lines.join('\n');
}
