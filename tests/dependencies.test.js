import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  checkDependencies,
  evaluateNodeEngineRange,
  formatDependencyReport,
} from '../src/dependencies/checkDependencies.js';

const tempDirs = [];

async function createTempDir(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-deps-'));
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

describe('evaluateNodeEngineRange', () => {
  it('evaluates common Node.js engines constraints conservatively for Node.js 24', () => {
    assert.equal(evaluateNodeEngineRange('>=22.0.0', 24), 'compatible');
    assert.equal(evaluateNodeEngineRange('>=18 <25', 24), 'compatible');
    assert.equal(evaluateNodeEngineRange('22.x || 24.x', 24), 'compatible');
    assert.equal(evaluateNodeEngineRange('>=18.0.0 <=22.x', 24), 'incompatible');
    assert.equal(evaluateNodeEngineRange('<24', 24), 'incompatible');
    assert.equal(evaluateNodeEngineRange('^20.0.0', 24), 'incompatible');
    assert.equal(evaluateNodeEngineRange('18 - 22', 24), 'incompatible');
    assert.equal(evaluateNodeEngineRange('custom-range-syntax', 24), 'unknown');
  });
});

describe('checkDependencies', () => {
  it('reports missing package.json gracefully as an info advisory', async () => {
    const dir = await createTempDir({});
    const result = await checkDependencies(dir);
    assert.equal(result.hasPackageJson, false);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].type, 'missing-package-json');
    assert.equal(result.findings[0].advisory, true);
  });

  it('does NOT flag old package versions as incompatible without engine evidence', async () => {
    const dir = await createTempDir({
      'package.json': JSON.stringify({
        name: 'old-version-app',
        engines: { node: '>=22.0.0' },
        dependencies: { 'legacy-util': '0.1.0' },
      }),
      'package-lock.json': JSON.stringify({
        name: 'old-version-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'old-version-app' },
          'node_modules/legacy-util': { version: '0.1.0' },
        },
      }),
      'node_modules/legacy-util/package.json': JSON.stringify({
        name: 'legacy-util',
        version: '0.1.0',
      }),
    });

    const result = await checkDependencies(dir);
    assert.equal(result.hasPackageJson, true);
    assert.equal(result.hasLockfile, true);
    assert.equal(result.hasNodeModules, true);
    assert.equal(result.dependenciesChecked, 1);
    assert.equal(result.dependencies[0].enginesCompatibility, 'unspecified');
    assert.equal(result.findings.length, 0);
  });

  it('reports advisory findings for incompatible engines.node and lockfile/installed drift', async () => {
    const dir = await createTempDir({
      'package.json': JSON.stringify({
        name: 'demo-app',
        engines: { node: '>=18 <23' },
        dependencies: {
          'restricted-pkg': '^1.0.0',
          'drifted-pkg': '^2.0.0',
        },
      }),
      'package-lock.json': JSON.stringify({
        name: 'demo-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'demo-app' },
          'node_modules/restricted-pkg': {
            version: '1.2.0',
            engines: { node: '<24' },
          },
          'node_modules/drifted-pkg': {
            version: '2.1.0',
          },
        },
      }),
      'node_modules/restricted-pkg/package.json': JSON.stringify({
        name: 'restricted-pkg',
        version: '1.2.0',
        engines: { node: '<24' },
      }),
      'node_modules/drifted-pkg/package.json': JSON.stringify({
        name: 'drifted-pkg',
        version: '2.0.5',
      }),
    });

    const result = await checkDependencies(dir);
    assert.equal(result.findings.length, 3);
    assert.ok(result.findings.every((f) => f.advisory === true));

    const types = result.findings.map((f) => f.type).sort();
    assert.deepEqual(types, [
      'dependency-engines-mismatch',
      'project-engines-mismatch',
      'version-drift',
    ]);

    const formatted = formatDependencyReport(result);
    assert.match(formatted, /Advisory/);
    assert.match(formatted, /restricted-pkg/);
    assert.match(formatted, /drifted-pkg/);
  });
});
