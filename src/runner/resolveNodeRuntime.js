import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeNodeVersion } from '../core/nodeVersion.js';
import { runProcess } from './processRunner.js';

export class RuntimeResolutionError extends Error {
  constructor(message, { code = 'RUNTIME_ERROR' } = {}) {
    super(message);
    this.name = 'RuntimeResolutionError';
    this.code = code;
  }
}

function getDefaultNvmHome() {
  if (process.env.NVM_HOME && process.env.NVM_HOME.trim()) {
    return process.env.NVM_HOME.trim();
  }
  return process.platform === 'win32'
    ? 'C:\\nvm'
    : path.join(process.env.HOME || '', '.nvm');
}

function buildCandidatePaths(nvmHome, exactVersion, platform) {
  const versionDirName = `v${exactVersion}`;
  if (platform === 'win32') {
    const nodeDir = path.join(nvmHome, versionDirName);
    return {
      nodeDir,
      nodePath: path.join(nodeDir, 'node.exe'),
      npmCliPath: path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    };
  }

  const nodeDir = path.join(nvmHome, 'versions', 'node', versionDirName, 'bin');
  return {
    nodeDir,
    nodePath: path.join(nodeDir, 'node'),
    npmCliPath: path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  };
}

/**
 * Resolve an exact Node.js runtime installed under nvm-windows (or POSIX nvm)
 * without changing the user's global active Node version and without silently
 * falling back to the currently active `node` executable.
 *
 * Verifies both that the executable exists and that `node -v` matches the
 * exact requested semantic version.
 */
export async function resolveNodeRuntime(
  requestedVersion,
  {
    nvmHome = getDefaultNvmHome(),
    platform = process.platform,
    runProcessFn = runProcess,
    accessFn = fs.access,
    timeoutMs = 10_000,
  } = {},
) {
  const normalized = normalizeNodeVersion(requestedVersion);
  if (normalized.precision !== 'exact') {
    throw new RuntimeResolutionError(
      `An exact semantic Node.js version (e.g., 22.19.0 or 24.18.0) is required; received "${requestedVersion ?? ''}".`,
      { code: 'INVALID_VERSION' },
    );
  }

  const candidate = buildCandidatePaths(nvmHome, normalized.raw, platform);

  try {
    await accessFn(candidate.nodePath);
  } catch {
    throw new RuntimeResolutionError(
      `Node.js ${normalized.raw} executable was not found at "${candidate.nodePath}". Install it with nvm (e.g., "nvm install ${normalized.raw}").`,
      { code: 'NODE_NOT_FOUND' },
    );
  }

  let hasNpmCli = false;
  try {
    await accessFn(candidate.npmCliPath);
    hasNpmCli = true;
  } catch {
    hasNpmCli = false;
  }

  const versionCheck = await runProcessFn({
    command: candidate.nodePath,
    args: ['-v'],
    cwd: candidate.nodeDir,
    timeoutMs,
  });

  if (versionCheck.error || versionCheck.timedOut || versionCheck.exitCode !== 0) {
    const detail = versionCheck.error?.message || versionCheck.stderr?.trim() || `exit code ${versionCheck.exitCode}`;
    throw new RuntimeResolutionError(
      `Failed to verify Node.js executable "${candidate.nodePath}": ${detail}`,
      { code: 'VERSION_CHECK_FAILED' },
    );
  }

  const reported = normalizeNodeVersion(versionCheck.stdout.trim());
  if (reported.precision !== 'exact' || reported.raw !== normalized.raw) {
    throw new RuntimeResolutionError(
      `Node.js version mismatch at "${candidate.nodePath}": requested ${normalized.raw}, but executable reported "${versionCheck.stdout.trim()}".`,
      { code: 'VERSION_MISMATCH' },
    );
  }

  return {
    version: normalized.raw,
    nodeDir: candidate.nodeDir,
    nodePath: candidate.nodePath,
    npmCliPath: hasNpmCli ? candidate.npmCliPath : null,
  };
}
