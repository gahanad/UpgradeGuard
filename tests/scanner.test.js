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

describe('Phase 13 - lexical scope tracking', () => {
  it('ignores shadowed process/fs/http2 parameters without poisoning outer or sibling scopes', async () => {
    const code = [
      "import fs from 'node:fs';",
      "import http2 from 'node:http2';",
      'function outer(target) {',
      '  function innerShadow(process, fs, http2) {',
      '    process.assert(true);',
      "    http2.connect('https://example.com', { priority: true });",
      '    return fs.F_OK;',
      '  }',
      '  const arrowShadow = (process = { assert() {} }) => process.assert(true);',
      '  {',
      '    const process = { assert() {} };',
      '    const fs = { F_OK: 0 };',
      '    process.assert(true);',
      '    const v = fs.F_OK;',
      '    void v;',
      '  }',
      '  process.assert(true);',
      '  fs.accessSync(target, fs.F_OK);',
      "  http2.connect('https://example.com', { priority: true });",
      '  return [innerShadow, arrowShadow];',
      '}',
      'export { outer };',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'scopes.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '17:DEP0100:confirmed',
        '18:DEP0176:confirmed',
        '19:DEP0194:confirmed',
      ],
    );
  });

  it('handles destructured and rest parameter shadowing', async () => {
    const code = [
      "import fs from 'node:fs';",
      'function f({ process, fs: fsLocal }) {',
      '  process.assert(true);',
      '  return fsLocal.F_OK;',
      '}',
      'function g(...fs) {',
      '  return fs.F_OK;',
      '}',
      'export { f, g, fs };',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'destruct-shadow.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 0);
  });
});

describe('Phase 13 - DEP0194 contextual detection and indirect options', () => {
  it('suppresses locally created non-HTTP/2 stream objects', async () => {
    const code = [
      'function makeEncoder() {',
      '  return { priority() {} };',
      '}',
      'export function run() {',
      '  const stream = makeEncoder();',
      "  stream.priority({ qos: 'high' });",
      '  const h2stream = { priority() {} };',
      '  h2stream.priority({ level: 2 });',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'non-h2-stream.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 0);
  });

  it('detects indirect priority options with HTTP/2 context and ignores reassigned or unrelated options', async () => {
    const code = [
      "import http2 from 'node:http2';",
      'export function sendWithOpts(client) {',
      '  const reqOpts = { priority: { weight: 16 } };',
      "  return client.request({ ':path': '/' }, reqOpts);",
      '}',
      'export function connectWithOpts(url) {',
      '  const connOpts = { priority: true };',
      '  return http2.connect(url, connOpts);',
      '}',
      'export function reassignedOpts(url) {',
      '  let opts = { priority: true };',
      '  opts = { rejectUnauthorized: true };',
      '  return http2.connect(url, opts);',
      '}',
      'export function nonHttp2Request(api) {',
      '  const reqOpts = { priority: 1 };',
      "  return api.request({ url: '/items' }, reqOpts);",
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'h2-indirect.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '4:DEP0194:confirmed',
        '8:DEP0194:confirmed',
        '17:DEP0194:potential',
      ],
    );
  });

  it('ignores indirect options named reqOpts when http2 is not imported', async () => {
    const code = [
      'export function callApi(client) {',
      '  const reqOpts = { priority: 1 };',
      "  return client.request({ url: '/foo' }, reqOpts);",
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'rest-opts.mjs');
    assert.equal(error, null);
    assert.equal(findings.length, 0);
  });
});

describe('Phase 13 - local process.assert alias tracking', () => {
  it('detects reliable local aliases and destructuring from process.assert', async () => {
    const code = [
      'export function aliased(ok) {',
      '  const assertFn = process.assert;',
      '  assertFn(ok);',
      '}',
      'export function destructured(ok) {',
      '  const { assert: pAssert } = process;',
      '  pAssert(ok);',
      '}',
      'export function shadowedBase(process, ok) {',
      '  const assertFn = process.assert;',
      '  assertFn(ok);',
      '}',
      'export function shadowedAlias(ok) {',
      '  const assertFn = process.assert;',
      '  const run = (assertFn) => assertFn(ok);',
      '  return run;',
      '}',
      'export function reassigned(ok) {',
      '  let assertFn = process.assert;',
      '  assertFn = console.assert;',
      '  assertFn(ok);',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'process-alias.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '3:DEP0100:confirmed',
        '7:DEP0100:confirmed',
      ],
    );
  });
});

describe('Phase 13 - named callback resolution (DEP0178)', () => {
  it('promotes a non-escaping named Dirent callback to confirmed without cross-function pollution', async () => {
    const code = [
      "import fs from 'node:fs';",
      'function formatDirent(entry) {',
      '  return entry.path;',
      '}',
      'export function walk(dir) {',
      '  const entries = fs.readdirSync(dir, { withFileTypes: true });',
      '  return entries.map(formatDirent);',
      '}',
      'export function unrelated(entry) {',
      '  return entry.path;',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'named-dirent.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '3:DEP0178:confirmed',
        '10:DEP0178:potential',
      ],
    );
  });

  it('keeps callback as potential when exported or reused with non-Dirent arrays', async () => {
    const code = [
      "import fs from 'node:fs';",
      'export function exportedFmt(d) {',
      '  return d.path;',
      '}',
      'function sharedFmt(d) {',
      '  return d.path;',
      '}',
      'export function run(dir, requests) {',
      '  const entries = fs.readdirSync(dir, { withFileTypes: true });',
      '  return [entries.map(exportedFmt), entries.map(sharedFmt), requests.map(sharedFmt)];',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'ambiguous-dirent.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '3:DEP0178:potential',
        '6:DEP0178:potential',
      ],
    );
  });
});

describe('Phase 13 - function argument provenance (DEP0176)', () => {
  it('promotes parameter to confirmed fs namespace when every call passes proven node:fs', async () => {
    const code = [
      "const fileApi = require('node:fs');",
      'function checkViaParam(fsParam, target) {',
      '  return fsParam.X_OK;',
      '}',
      'function callIt(target) {',
      '  return checkViaParam(fileApi, target);',
      '}',
      'module.exports = { callIt };',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'fs-param.cjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      ['3:DEP0176:confirmed'],
    );
  });

  it('does not promote parameter when helper is exported or called with non-fs arguments', async () => {
    const code = [
      "const fileApi = require('node:fs');",
      'function exportedHelper(fsParam) {',
      '  return fsParam.X_OK;',
      '}',
      'function mixedHelper(fsParam) {',
      '  return fsParam.X_OK;',
      '}',
      'function run(otherObj) {',
      '  mixedHelper(fileApi);',
      '  mixedHelper(otherObj);',
      '  exportedHelper(fileApi);',
      '}',
      'module.exports = { exportedHelper, run };',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'fs-param-neg.cjs');
    assert.equal(error, null);
    assert.equal(findings.length, 0);
  });
});

describe('Phase 15 - opendir/Dir provenance, multi-hop Dirent chains, wrapped HTTP/2 listeners, and DEP0178 noise reduction', () => {
  it('detects confirmed DEP0178 from opendirSync/readSync, async opendir/read, for-await, and callbacks, while ignoring generic read() and dir.path', async () => {
    const code = [
      "import fs from 'node:fs';",
      "import fsp from 'node:fs/promises';",
      'export function syncWalk(target) {',
      '  const dir = fs.opendirSync(target);',
      '  const entry = dir.readSync();',
      '  const dirPath = dir.path;',
      '  return [entry.path, dirPath];',
      '}',
      'export async function asyncWalk(target) {',
      '  const dir = await fsp.opendir(target);',
      '  const first = await dir.read();',
      '  for await (const item of dir) {',
      '    console.log(item.path);',
      '  }',
      '  return first.path;',
      '}',
      'export function callbackWalk(target) {',
      '  fs.opendir(target, (err, dir) => {',
      '    if (err) return err.path;',
      '    dir.read((readErr, dirent) => {',
      '      if (readErr) return readErr.path;',
      '      return dirent.path;',
      '    });',
      '  });',
      '}',
      'export function genericRead(reader) {',
      '  const item = reader.readSync();',
      '  return item.path;',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'opendir-cases.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '7:DEP0178:confirmed',
        '13:DEP0178:confirmed',
        '15:DEP0178:confirmed',
        '22:DEP0178:confirmed',
        '28:DEP0178:potential',
      ],
    );
  });

  it('tracks bounded multi-hop Dirent helper chains and keeps exported or mixed helpers potential', async () => {
    const code = [
      "import fs from 'node:fs';",
      'function getDirents(directory) {',
      '  return fs.readdirSync(directory, { withFileTypes: true });',
      '}',
      'function passThrough(entries) {',
      '  return entries;',
      '}',
      'function getDirentPath(dirent) {',
      '  return dirent.path;',
      '}',
      'export function exportedHelper(dirent) {',
      '  return dirent.path;',
      '}',
      'function mixedHelper(item) {',
      '  return item.path;',
      '}',
      'export function run(directory, other) {',
      '  const entries = passThrough(getDirents(directory));',
      '  return [',
      '    entries.map(getDirentPath),',
      '    entries.map(exportedHelper),',
      '    entries.map(mixedHelper),',
      '    other.map(mixedHelper),',
      '  ];',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'multihop-dirent.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '9:DEP0178:confirmed',
        '12:DEP0178:potential',
        '15:DEP0178:potential',
      ],
    );
  });

  it('promotes wrapped HTTP/2 stream listeners only for proven HTTP/2 servers and known wrappers', async () => {
    const code = [
      "import http2 from 'node:http2';",
      'const server = http2.createServer();',
      'function onStream(stream) {',
      '  stream.priority({ weight: 8 });',
      '}',
      'function onUnknownWrapped(stream) {',
      '  stream.priority({ weight: 4 });',
      '}',
      'function onOtherEmitter(stream) {',
      '  stream.priority({ weight: 2 });',
      '}',
      "server.on('stream', common.mustCall(onStream));",
      "server.on('stream', customWrapper(onUnknownWrapped));",
      "otherEmitter.on('stream', common.mustCall(onOtherEmitter));",
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'wrapped-h2.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '4:DEP0194:confirmed',
        '7:DEP0194:potential',
        '10:DEP0194:potential',
      ],
    );
  });

  it('suppresses demonstrably non-Dirent .path accesses without suppressing unknown receivers', async () => {
    const code = [
      "const helper = require('./helper');",
      "const fs = require('node:fs');",
      'class View {',
      '  render() {',
      '    this.path = "/home";',
      '    return this.path;',
      '  }',
      '}',
      'function testErrors(url, unknownReq) {',
      '  url.path = null;',
      '  try {',
      '    throw new Error("x");',
      '  } catch (err) {',
      '    console.log(err.path);',
      '  }',
      '  fs.access("/x", (err) => {',
      '    if (err) console.log(err.path);',
      '  });',
      '  console.log(helper.path, View.prototype.path, unknownReq.path);',
      '}',
      'module.exports = { View, testErrors };',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'non-dirent-paths.cjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}:${f.matchedCode}`),
      ['19:DEP0178:potential:unknownReq.path'],
    );
  });
});

describe('Phase 18 - chained array filter, destructured Dirent, 1st-arg HTTP/2 priority, and dynamic import', () => {
  it('preserves Dirent provenance across filter/slice chains but not across map or unknown arrays', async () => {
    const code = [
      "import fs from 'node:fs/promises';",
      'export async function run(dir, unknownArray) {',
      '  const dirents = await fs.readdir(dir, { withFileTypes: true });',
      '  const a = dirents.filter((e) => e.isFile()).map((file) => file.path?.split("/"));',
      '  const b = dirents.slice(0, 5).filter(Boolean).map((item) => item.path);',
      '  const c = dirents.map((e) => ({ path: e.name })).filter(Boolean).map((x) => x.path);',
      '  const d = unknownArray.filter((e) => e.isFile()).map((e) => e.path);',
      '  return [a, b, c, d];',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'chained-dirent.mjs');
    assert.equal(error, null);
    // Line 6: `.map(() => ({ ... })).filter(Boolean)` is a proven plain object array,
    // so `x.path` is suppressed cleanly (never confirmed, not even potential noise).
    // Line 7: `unknownArray` has no provenance, so it remains potential.
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '4:DEP0178:confirmed',
        '5:DEP0178:confirmed',
        '7:DEP0178:potential',
      ],
    );
  });

  it('detects destructured path on proven Dirent bindings and ignores arbitrary or exported destructuring', async () => {
    const code = [
      "import fs from 'node:fs';",
      'function localFmt({ name, path }) { return `${path}/${name}`; }',
      'export function exportedFmt({ path }) { return path; }',
      'function mixedFmt({ path }) { return path; }',
      'export function run(dir, unknownArr) {',
      '  const dirents = fs.readdirSync(dir, { withFileTypes: true });',
      '  dirents.forEach(({ name, path }) => console.log(name, path));',
      '  for (const { path: p } of dirents) console.log(p);',
      '  const d = fs.opendirSync(dir).readSync();',
      '  const { path: dp } = d;',
      '  const config = { path: "/tmp" };',
      '  const { path: cfgPath } = config;',
      '  unknownArr.forEach(({ path }) => console.log(path));',
      '  return [dirents.map(localFmt), dirents.map(exportedFmt), dirents.map(mixedFmt), unknownArr.map(mixedFmt), dp, cfgPath];',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'destructured-dirent.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '2:DEP0178:confirmed',
        '7:DEP0178:confirmed',
        '8:DEP0178:confirmed',
        '10:DEP0178:confirmed',
      ],
    );
  });

  it('detects DEP0194 non-string priority option in first arg of session.request() while ignoring RFC 9218 string headers and non-HTTP/2 calls', async () => {
    const code = [
      "import http2 from 'node:http2';",
      'export function send(url, otherApi) {',
      '  const session = http2.connect(url);',
      "  session.request({ ':path': '/api/data', priority: { weight: 32 } });",
      "  session.request({ ':path': '/rfc9218', priority: 'u=3, i' });",
      '  const hdrs = { ":path": "/indirect", priority: { weight: 8 } };',
      '  session.request(hdrs);',
      '  otherApi.request({ priority: { weight: 32 } });',
      '}',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'h2-first-arg.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '4:DEP0194:confirmed',
        '7:DEP0194:confirmed',
        '8:DEP0194:potential',
      ],
    );
  });

  it('tracks dynamic import("node:http2") via .then() and await without treating unrelated dynamic imports as HTTP/2', async () => {
    const code = [
      "import('node:http2').then((http2) => {",
      "  const session = http2.connect('https://example.com');",
      '  session.settings({ enablePush: true, priority: { weight: 16 } });',
      '});',
      'export async function viaAwait() {',
      "  const h2 = await import('node:http2');",
      "  const client = h2.connect('https://example.com');",
      '  client.settings({ priority: true });',
      '}',
      "import('node:http2').then(({ connect }) => {",
      "  const s = connect('https://example.com');",
      '  s.settings({ priority: { weight: 8 } });',
      '});',
    ].join('\n');

    const { findings, error } = await scanSnippet(code, 'dynamic-h2.mjs');
    assert.equal(error, null);
    assert.deepEqual(
      findings.map((f) => `${f.line}:${f.ruleId}:${f.confidence}`),
      [
        '3:DEP0194:confirmed',
        '8:DEP0194:confirmed',
        '12:DEP0194:confirmed',
      ],
    );

    const unrelated = [
      "import('./not-http2.js').then((http2) => {",
      "  const s = http2.connect('https://example.com');",
      '  s.settings({ priority: { weight: 8 } });',
      '});',
    ].join('\n');
    const unrelatedRes = await scanSnippet(unrelated, 'dynamic-other.mjs');
    assert.equal(unrelatedRes.error, null);
    assert.equal(unrelatedRes.findings.length, 0);
  });
});
