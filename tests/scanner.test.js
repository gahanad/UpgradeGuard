import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CONFIDENCE, STATUS } from '../src/core/finding.js';
import { getNode22To24Rules } from '../src/plugins/node/nodeRules.js';
import { formatScanReport } from '../src/reports/formatReport.js';
import { parseFile } from '../src/scanner/parseFile.js';
import { scanFile, scanProject } from '../src/scanner/scanProject.js';

const tempDirs = [];

async function createTempProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upgradeguard-test-'));
  tempDirs.push(dir);

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relativePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
  }

  return dir;
}

async function scanSnippet(code, filename = 'snippet.js') {
  const dir = await createTempProject({ [filename]: code });
  const filePath = path.join(dir, filename);
  return scanFile(filePath, getNode22To24Rules(), dir);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('parseFile', () => {
  it('parses ESM, CommonJS, and handles invalid syntax gracefully', () => {
    const mjsResult = parseFile('export const x = 1;\n', 'a.mjs');
    assert.equal(mjsResult.error, null);
    assert.equal(mjsResult.sourceType, 'module');

    const cjsResult = parseFile('const x = require("fs"); return x;\n', 'b.cjs');
    assert.equal(cjsResult.error, null);
    assert.equal(cjsResult.sourceType, 'script');

    const badResult = parseFile('const a = (;\n', 'bad.js');
    assert.equal(badResult.ast, null);
    assert.ok(badResult.error);
    assert.equal(badResult.error.line, 1);
  });
});

describe('DEP0178 - dirent.path', () => {
  it('detects member expressions accessing .path as potential matches with accurate line/column', async () => {
    const code = [
      'function list(entries) {',
      '  for (const dirent of entries) {',
      '    console.log(dirent.path);',
      '  }',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code);
    assert.equal(error, null);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, 'DEP0178');
    assert.equal(findings[0].status, STATUS.REMOVED);
    assert.equal(findings[0].confidence, CONFIDENCE.POTENTIAL);
    assert.equal(findings[0].line, 3);
    assert.equal(findings[0].column, 17);
    assert.equal(findings[0].matchedCode, 'dirent.path');
    assert.equal(findings[0].suggestedReplacement, 'dirent.parentPath');
    assert.equal(
      findings[0].sourceUrl,
      'https://nodejs.org/api/deprecations.html#DEP0178',
    );
  });

  it('does not flag object property definitions named path', async () => {
    const code = 'const cfg = { path: "/tmp", nested: { path: "abc" } };\n';
    const { findings } = await scanSnippet(code);
    assert.equal(findings.length, 0);
  });
});

describe('DEP0100 - process.assert', () => {
  it('detects process.assert() and aliased node:process assert calls', async () => {
    const code = [
      "import proc, { assert as pAssert } from 'node:process';",
      'process.assert(1 === 1);',
      'proc.assert(true);',
      'pAssert(true);',
      'console.assert(true);',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'assert.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 3);
    assert.deepEqual(
      findings.map((f) => f.line),
      [2, 3, 4],
    );
    for (const finding of findings) {
      assert.equal(finding.ruleId, 'DEP0100');
      assert.equal(finding.status, STATUS.REMOVED);
      assert.equal(finding.confidence, CONFIDENCE.CONFIRMED);
      assert.equal(
        finding.sourceUrl,
        'https://nodejs.org/api/deprecations.html#DEP0100',
      );
    }
  });

  it('does not flag node:assert usage', async () => {
    const code = [
      "import assert from 'node:assert/strict';",
      'assert(true);',
      'assert.ok(true);',
    ].join('\n');

    const { findings } = await scanSnippet(code, 'safe-assert.mjs');
    assert.equal(findings.length, 0);
  });
});

describe('DEP0194 - HTTP/2 priority signaling', () => {
  it('detects confirmed http2 connect, request, settings, and stream priority calls', async () => {
    const code = [
      "import http2 from 'node:http2';",
      "const client = http2.connect('https://example.com', { priority: true });",
      'client.settings({ priority: { weight: 16 } });',
      "const req = client.request({ ':path': '/' }, { priority: true });",
      'req.priority({ weight: 8 });',
      'const server = http2.createServer();',
      "server.on('stream', (stream) => {",
      '  stream.priority({ exclusive: true });',
      '});',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'h2.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 5);
    assert.deepEqual(
      findings.map((f) => f.line),
      [2, 3, 4, 5, 8],
    );
    for (const finding of findings) {
      assert.equal(finding.ruleId, 'DEP0194');
      assert.equal(finding.status, STATUS.REMOVED);
      assert.equal(finding.confidence, CONFIDENCE.CONFIRMED);
      assert.equal(
        finding.sourceUrl,
        'https://nodejs.org/api/deprecations.html#DEP0194',
      );
    }
  });

  it('flags ambiguous stream.priority() as potential and ignores unrelated priority properties/methods', async () => {
    const code = [
      'const task = { priority: 1 };',
      'const p = task.priority;',
      'const job = { priority() {} };',
      'job.priority();',
      'stream.priority({ weight: 16 });',
    ].join('\n');

    const { findings } = await scanSnippet(code);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, 'DEP0194');
    assert.equal(findings[0].confidence, CONFIDENCE.POTENTIAL);
    assert.equal(findings[0].line, 5);
    assert.equal(findings[0].matchedCode, 'stream.priority({ weight: 16 })');
  });
});

describe('DEP0176 - fs access mode constants', () => {
  it('detects direct fs constants and aliases, marks as runtime-deprecated, and ignores fs.constants.*', async () => {
    const code = [
      "import myFs, { R_OK } from 'node:fs';",
      'const a = myFs.F_OK;',
      'const b = myFs.W_OK;',
      'const c = myFs.X_OK;',
      'const safe = myFs.constants.F_OK;',
      'const unrelated = other.F_OK;',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'fs-const.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 4);
    assert.deepEqual(
      findings.map((f) => f.line),
      [1, 2, 3, 4],
    );
    for (const finding of findings) {
      assert.equal(finding.ruleId, 'DEP0176');
      assert.equal(finding.status, STATUS.RUNTIME_DEPRECATED);
      assert.equal(finding.confidence, CONFIDENCE.CONFIRMED);
      assert.equal(
        finding.sourceUrl,
        'https://nodejs.org/api/deprecations.html#DEP0176',
      );
    }
    assert.equal(findings[1].suggestedReplacement, 'myFs.constants.F_OK');
  });

  it('detects CommonJS require aliases and destructured constants', async () => {
    const code = [
      "const fileSys = require('fs');",
      "const { W_OK, X_OK: EXEC_OK } = require('node:fs');",
      'const mode = fileSys.F_OK | W_OK | EXEC_OK;',
      'const safe = fileSys.constants.R_OK;',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'fs-const.cjs');
    assert.equal(error, null);
    assert.equal(findings.length, 3);
    assert.deepEqual(
      findings.map((f) => f.line),
      [2, 2, 3],
    );
  });

  it('does not flag fs.F_OK when fs is shadowed by node:fs/promises', async () => {
    const code = [
      "import fs from 'node:fs/promises';",
      'const x = fs.F_OK;',
    ].join('\n');

    const { findings } = await scanSnippet(code, 'promises.mjs');
    assert.equal(findings.length, 0);
  });
});

describe('comments, strings, and unrelated properties', () => {
  it('ignores matching text inside comments, template literals, and strings', async () => {
    const code = [
      '// dirent.path process.assert(1) fs.F_OK stream.priority()',
      '/* http2.connect("x", { priority: true }) fs.R_OK */',
      'const s1 = "dirent.path process.assert() fs.F_OK stream.priority()";',
      'const s2 = `fs.W_OK fs.X_OK dirent.path`;',
      'const obj = { pathName: "x", assertion: true, priorityLevel: 5, okFlag: 0 };',
      'console.log(s1, s2, obj.pathName, obj.assertion, obj.priorityLevel, obj.okFlag);',
    ].join('\n');

    const { findings, error } = await scanSnippet(code);
    assert.equal(error, null);
    assert.equal(findings.length, 0);
  });
});

describe('scanProject - multiple files, syntax errors, and skipped directories', () => {
  it('scans .js, .mjs, .cjs recursively, survives syntax errors, and skips ignored dirs', async () => {
    const projectDir = await createTempProject({
      'a.js': 'console.log(dirent.path);\n',
      'nested/b.mjs': "import fs from 'node:fs';\nconst x = fs.F_OK;\n",
      'nested/c.cjs': 'process.assert(true);\n',
      'broken.js': 'export const broken = {;\n',
      'ignored.txt': 'process.assert(true); dirent.path; fs.F_OK;\n',
      'node_modules/pkg/index.js': 'process.assert(true);\n',
      '.git/hook.js': 'process.assert(true);\n',
      '.tmp/scratch.js': 'process.assert(true);\n',
    });

    const result = await scanProject({
      targetDir: projectDir,
      rules: getNode22To24Rules(),
    });

    assert.equal(result.filesScanned, 4);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].filePath, 'broken.js');
    assert.equal(result.findings.length, 3);
    assert.deepEqual(
      result.findings.map((f) => `${f.filePath}:${f.ruleId}`),
      ['a.js:DEP0178', 'nested/b.mjs:DEP0176', 'nested/c.cjs:DEP0100'],
    );

    const report = formatScanReport(result);
    assert.match(report, /Files scanned: 4/);
    assert.match(report, /Syntax errors: 1/);
    assert.match(report, /DEP0178/);
    assert.match(report, /DEP0176/);
    assert.match(report, /DEP0100/);
  });
});
