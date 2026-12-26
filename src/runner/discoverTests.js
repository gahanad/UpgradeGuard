import fs from 'node:fs/promises';
import path from 'node:path';

export const RECOGNIZED_SCRIPTS = Object.freeze([
  'test',
  'test:unit',
  'test:integration',
  'lint',
  'build',
]);

const NPM_DEFAULT_TEST_PLACEHOLDER = 'echo "Error: no test specified" && exit 1';
const FORBIDDEN_SHELL_META_RE = /[;&|`$<>]/;

/**
 * Tokenize a simple user-provided command string into argv tokens without
 * invoking a shell. Rejects shell chaining/redirection metacharacters.
 */
export function parseSafeCommand(rawCommand) {
  if (typeof rawCommand !== 'string' || !rawCommand.trim()) {
    return { ok: false, reason: 'Test command must be a non-empty string.' };
  }

  const trimmed = rawCommand.trim();
  if (FORBIDDEN_SHELL_META_RE.test(trimmed)) {
    return {
      ok: false,
      reason: 'Shell chaining, piping, or redirection operators are not allowed in --test-command.',
    };
  }

  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    return { ok: false, reason: 'Unclosed quote in --test-command.' };
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: 'No executable found in --test-command.' };
  }

  return {
    ok: true,
    executable: tokens[0],
    args: tokens.slice(1),
    display: trimmed,
  };
}

/**
 * Inspect `package.json` and discover recognized scripts without executing any.
 * Selects the `test` script by default only when present and non-placeholder.
 */
export async function discoverTestCommand({
  projectDir,
  scriptName = null,
  explicitCommand = null,
} = {}) {
  const pkgPath = path.join(path.resolve(projectDir), 'package.json');
  let pkg = null;
  let pkgError = null;

  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    pkg = JSON.parse(raw);
  } catch (error) {
    pkgError = error.code === 'ENOENT' ? 'No package.json found.' : `Invalid package.json: ${error.message}`;
  }

  const scripts =
    pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null
      ? pkg.scripts
      : {};
  const availableScripts = RECOGNIZED_SCRIPTS.filter(
    (name) => typeof scripts[name] === 'string' && scripts[name].trim().length > 0,
  );

  const hasDeclaredDependencies = Boolean(
    pkg &&
      ((pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
        (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) ||
        (pkg.optionalDependencies &&
          Object.keys(pkg.optionalDependencies).length > 0)),
  );

  if (explicitCommand) {
    const parsed = parseSafeCommand(explicitCommand);
    if (!parsed.ok) {
      return {
        selected: false,
        reason: parsed.reason,
        availableScripts,
        hasDeclaredDependencies,
      };
    }
    return {
      selected: true,
      mode: 'explicit-command',
      scriptName: null,
      executable: parsed.executable,
      args: parsed.args,
      display: parsed.display,
      availableScripts,
      hasDeclaredDependencies,
    };
  }

  if (scriptName) {
    if (!scripts[scriptName] || !String(scripts[scriptName]).trim()) {
      return {
        selected: false,
        reason: `Requested script "${scriptName}" does not exist in package.json.`,
        availableScripts,
        hasDeclaredDependencies,
      };
    }
    return {
      selected: true,
      mode: 'npm-script',
      scriptName,
      executable: 'npm',
      args: scriptName === 'test' ? ['test'] : ['run', scriptName],
      display: scriptName === 'test' ? 'npm test' : `npm run ${scriptName}`,
      availableScripts,
      hasDeclaredDependencies,
    };
  }

  if (pkgError) {
    return {
      selected: false,
      reason: pkgError,
      availableScripts,
      hasDeclaredDependencies: false,
    };
  }

  const rawTestScript =
    typeof scripts.test === 'string' ? scripts.test.trim() : '';

  if (!rawTestScript || rawTestScript === NPM_DEFAULT_TEST_PLACEHOLDER) {
    return {
      selected: false,
      reason: 'No usable "test" script found in package.json. Runtime verification cannot run automatically without an explicit command.',
      availableScripts,
      hasDeclaredDependencies,
    };
  }

  return {
    selected: true,
    mode: 'npm-script',
    scriptName: 'test',
    executable: 'npm',
    args: ['test'],
    display: 'npm test',
    availableScripts,
    hasDeclaredDependencies,
  };
}
