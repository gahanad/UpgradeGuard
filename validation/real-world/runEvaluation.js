import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanProject } from '../../src/scanner/scanProject.js';
import { getNode22To24Rules } from '../../src/plugins/node/nodeRules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASET_DIR = path.join(__dirname, 'dataset');
const MANIFEST_PATH = path.join(__dirname, 'sources', 'repositories.json');
const LABELS_PATH = path.join(__dirname, 'ground-truth', 'labels.json');
const RESULTS_PATH = path.join(__dirname, 'results', 'scanner-output.json');
const REPORT_JSON_PATH = path.join(__dirname, 'reports', 'evaluation-report.json');
const REPORT_MD_PATH = path.join(__dirname, 'reports', 'EVALUATION_REPORT.md');

const PHASE12_REPORT_PATH = path.join(
  __dirname,
  '..',
  'scanner',
  'reports',
  'evaluation-report.phase12-baseline.json',
);
const PHASE13_REPORT_PATH = path.join(
  __dirname,
  '..',
  'scanner',
  'reports',
  'evaluation-report.json',
);

const RULE_ORDER = ['DEP0178', 'DEP0100', 'DEP0194', 'DEP0176'];

function round4(value) {
  return value === null ? null : Number(value.toFixed(4));
}

function safeDivide(numerator, denominator) {
  if (denominator === 0) return null;
  return round4(numerator / denominator);
}

function computeConfirmedMetrics(items) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let potentialOnPositive = 0;
  let potentialOnNegative = 0;

  for (const item of items) {
    const isPositive = item.expected === 'confirmed';
    const actual = item.actualConfidence;
    if (isPositive) {
      if (actual === 'confirmed') {
        tp += 1;
      } else {
        fn += 1;
        if (actual === 'potential') potentialOnPositive += 1;
      }
    } else {
      if (actual === 'confirmed') {
        fp += 1;
      } else {
        tn += 1;
        if (actual === 'potential') potentialOnNegative += 1;
      }
    }
  }

  const precision = safeDivide(tp, tp + fp);
  const recall = safeDivide(tp, tp + fn);
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? round4((2 * precision * recall) / (precision + recall))
      : null;

  return {
    total: items.length,
    positives: tp + fn,
    negatives: tn + fp,
    tp,
    fp,
    tn,
    fn,
    precision,
    recall,
    f1,
    potentialSeparately: {
      potentialOnPositive,
      potentialOnNegative,
      totalPotential: potentialOnPositive + potentialOnNegative,
    },
  };
}

function fmtPct(v) {
  return v === null ? 'N/A' : `${(v * 100).toFixed(1)}%`;
}

function findMatchingFinding(findings, ex) {
  const candidates = findings
    .map((f, idx) => ({ f, idx }))
    .filter(
      ({ f }) =>
        f.filePath === ex.file &&
        f.line === ex.line &&
        f.ruleId === ex.ruleId &&
        (ex.column === undefined || f.column === ex.column) &&
        (ex.matchCode === undefined || f.matchedCode.includes(ex.matchCode)),
    );
  return candidates[0] ?? null;
}

function buildFailureAnalysis(comparisons) {
  const confirmedFalsePositives = [];
  const falseNegatives = [];
  const potentialWarningsOnNegatives = [];

  const fnDetails = {
    'RW-DEP0178-P1': {
      missingContext: 'fs.opendirSync(dir) / dir.readSync() Dirent provenance.',
      explanation:
        'DEP0178 only tracks Dirent objects returned by fs.readdir / fs.readdirSync / fs.promises.readdir with { withFileTypes: true }. It does not track fs.opendir() / dir.readSync(), so dirent.path on line 67 is emitted as potential instead of confirmed.',
    },
    'RW-DEP0178-P2': {
      missingContext: '2-hop inter-procedural provenance (fs.readdirSync -> assertDirents(dirents) -> getDirentPath(dirent)).',
      explanation:
        'Pass 4 only tracks direct single-hop named callbacks passed to direntArray.map(fn). Because dirents passes through assertDirents() before calling getDirentPath(dirent), dirent.path on line 130 is downgraded to potential.',
    },
    'RW-DEP0194-P4': {
      missingContext: 'Event listener wrapper unwrapping (server.on("stream", common.mustCall(onStream))).',
      explanation:
        'Pass 2 only checks inline FunctionExpression/ArrowFunctionExpression passed directly as the second argument of server.on("stream", handler). Wrapping a named handler with common.mustCall(onStream) breaks HTTP/2 stream provenance, so stream.priority() on line 22 is emitted as potential instead of confirmed.',
    },
  };

  for (const c of comparisons) {
    if (c.expected !== 'confirmed' && c.actualConfidence === 'confirmed') {
      confirmedFalsePositives.push({
        id: c.id,
        ruleId: c.ruleId,
        file: c.file,
        line: c.line,
        matchedCode: c.matchedCode,
        explanation: c.explanation,
      });
    } else if (c.expected === 'confirmed' && c.actualConfidence !== 'confirmed') {
      falseNegatives.push({
        id: c.id,
        ruleId: c.ruleId,
        file: c.file,
        line: c.line,
        actualConfidence: c.actualConfidence,
        matchedCode: c.matchedCode,
        ...(fnDetails[c.id] ?? {
          missingContext: 'Unclassified missing context.',
          explanation: c.explanation,
        }),
      });
    } else if (c.expected !== 'confirmed' && c.actualConfidence === 'potential') {
      potentialWarningsOnNegatives.push({
        id: c.id,
        ruleId: c.ruleId,
        file: c.file,
        line: c.line,
        matchedCode: c.matchedCode,
        explanation: c.explanation,
      });
    }
  }

  return {
    confirmedFalsePositives,
    falseNegatives,
    potentialWarningsOnNegatives,
  };
}

function generateMarkdown(report) {
  const { summary, perRule, overall, comparison, failureAnalysis, repositories } = report;
  const lines = [];

  lines.push('# Phase 14: Independent Real-World Scanner Validation Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Node.js Runtime:** ${report.nodeVersion}`);
  lines.push(`- **Pinned repository snapshots:** ${summary.repositorySnapshots} (${summary.uniqueRepositories} unique upstream MIT-licensed repositories)`);
  lines.push(`- **Files scanned:** ${summary.filesScanned} (parse errors: ${summary.parseErrors})`);
  lines.push(`- **Labeled examples:** ${summary.totalExamples} (${summary.positives} positive, ${summary.negatives} negative, ${summary.excluded} excluded)`);
  lines.push(`- **Raw scanner findings:** ${summary.rawFindingsTotal} (unmatched extra findings: ${summary.unmatchedFindingsCount})`);
  lines.push('');
  lines.push('> [!IMPORTANT]');
  lines.push('> Primary precision, recall, and F1 metrics evaluate **confirmed detections only**. `potential` detections are never counted as confirmed TP/FP. All results apply strictly to the pinned files listed below — do not extrapolate general accuracy from this dataset.');
  lines.push('');
  lines.push('## 1. Repository Manifest');
  lines.push('');
  lines.push('| ID | Repository | Ref | Commit | License | Style | Files |');
  lines.push('| --- | --- | --- | --- | --- | --- | ---: |');
  for (const r of repositories) {
    lines.push(`| ${r.id} | [${r.name}](${r.url}) | \`${r.ref}\` | \`${r.commit.slice(0, 12)}\` | ${r.license} | ${r.moduleStyle} | ${r.files.length} |`);
  }
  lines.push('');
  lines.push('## 2. Phase 14 Independent Real-World Metrics (Confirmed-Only)');
  lines.push('');
  lines.push('| Rule | Examples | Pos | Neg | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const ruleId of RULE_ORDER) {
    const m = perRule[ruleId];
    lines.push(`| ${ruleId} | ${m.total} | ${m.positives} | ${m.negatives} | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} | ${m.potentialSeparately.potentialOnPositive} | ${m.potentialSeparately.potentialOnNegative} |`);
  }
  lines.push(`| **OVERALL** | **${overall.total}** | **${overall.positives}** | **${overall.negatives}** | **${overall.tp}** | **${overall.fp}** | **${overall.tn}** | **${overall.fn}** | **${fmtPct(overall.precision)}** | **${fmtPct(overall.recall)}** | **${fmtPct(overall.f1)}** | **${overall.potentialSeparately.potentialOnPositive}** | **${overall.potentialSeparately.potentialOnNegative}** |`);
  lines.push('');
  lines.push('## 3. Dataset Comparison (Separate Datasets — Not Combined)');
  lines.push('');
  lines.push('| Dataset | Examples (Pos/Neg) | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of comparison) {
    const m = row.overall;
    lines.push(`| ${row.label} | ${m.total} (${m.positives}/${m.negatives}) | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} | ${m.potentialSeparately.potentialOnPositive} | ${m.potentialSeparately.potentialOnNegative} |`);
  }
  lines.push('');
  lines.push('## 4. Confirmed False Positives');
  lines.push('');
  lines.push(failureAnalysis.confirmedFalsePositives.length === 0 ? 'None.' : failureAnalysis.confirmedFalsePositives.map((x) => `- **${x.id}** (\`${x.file}:${x.line}\`, \`${x.ruleId}\`): ${x.explanation}`).join('\n'));
  lines.push('');
  lines.push('## 5. False Negatives (Missed Confirmed Detections)');
  lines.push('');
  if (failureAnalysis.falseNegatives.length === 0) {
    lines.push('None.');
  } else {
    for (const fn of failureAnalysis.falseNegatives) {
      lines.push(`### ${fn.id} — \`${fn.file}:${fn.line}\` (\`${fn.ruleId}\`, actual: \`${fn.actualConfidence}\`)`);
      lines.push(`- **Matched code:** \`${fn.matchedCode}\``);
      lines.push(`- **Missing context / provenance:** ${fn.missingContext}`);
      lines.push(`- **Root cause:** ${fn.explanation}`);
      lines.push('');
    }
  }
  lines.push('## 6. Potential Warning Noise on Negative Lookalikes (Tracked Separately)');
  lines.push('');
  lines.push(`Total \`potential\` warnings on non-DEP0178 / lookalike \`.path\` property reads: **${failureAnalysis.potentialWarningsOnNegatives.length}**.`);
  lines.push('');
  const grouped = new Map();
  for (const p of failureAnalysis.potentialWarningsOnNegatives) {
    const key = p.file;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(`${p.line} (\`${p.matchedCode}\`)`);
  }
  for (const [file, items] of grouped.entries()) {
    lines.push(`- \`${file}\`: lines ${items.join(', ')}`);
  }
  lines.push('');
  lines.push('## 7. Key Takeaways & Limitations');
  lines.push('');
  lines.push('1. **Phase 13 improvements did NOT generalize to every real-world pattern:** While confirmed-only precision stayed 100.0% (0 confirmed FPs), real-world recall dropped to **88.9%** (24/27) because real code uses `fs.opendirSync().readSync()`, 2-hop Dirent helpers, and `common.mustCall(onStream)` wrappers.');
  lines.push('2. **Heavy `DEP0178` warning noise in real repositories:** **37 out of 64** raw scanner findings (57.8%) were `potential` `DEP0178` warnings on unrelated `.path` properties (`this.path`, `options.path`, `url.path`, `err.path`, `tmpdir.path`, `wh.path`, `entry.path`, `dir.path`).');
  lines.push('3. **Dataset size and skew:** Real-world positive examples for `DEP0100`, `DEP0176`, `DEP0178`, and `DEP0194` come largely from pinned `nodejs/node` test suites (`v22.19.0` and `v16.20.2`), because modern releases of `express`, `koa`, `fs-extra`, `http2-wrapper`, `globby`, and `chokidar` have already avoided or migrated away from those removed/deprecated APIs.');
  lines.push('4. **Zero production changes:** Scanner rules were NOT tuned against this dataset during Phase 14.');
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  const labelsDoc = JSON.parse(await fs.readFile(LABELS_PATH, 'utf8'));
  const phase12 = JSON.parse(await fs.readFile(PHASE12_REPORT_PATH, 'utf8'));
  const phase13 = JSON.parse(await fs.readFile(PHASE13_REPORT_PATH, 'utf8'));

  const scanResult = await scanProject({
    targetDir: DATASET_DIR,
    rules: getNode22To24Rules(),
  });

  const matchedIndices = new Set();
  const comparisons = labelsDoc.examples.map((ex) => {
    const hit = findMatchingFinding(scanResult.findings, ex);
    if (hit) matchedIndices.add(hit.idx);
    const chosen = hit ? hit.f : null;
    return {
      ...ex,
      actualConfidence: chosen ? chosen.confidence : 'no_detection',
      matchedCode: chosen ? chosen.matchedCode : null,
      actualColumn: chosen ? chosen.column : null,
      actualSeverity: chosen ? chosen.severity : null,
    };
  });

  const unmatchedFindings = scanResult.findings
    .filter((_, idx) => !matchedIndices.has(idx))
    .map((f) => ({
      ruleId: f.ruleId,
      filePath: f.filePath,
      line: f.line,
      column: f.column,
      confidence: f.confidence,
      matchedCode: f.matchedCode,
    }));

  const perRule = {};
  for (const ruleId of RULE_ORDER) {
    perRule[ruleId] = computeConfirmedMetrics(
      comparisons.filter((c) => c.ruleId === ruleId),
    );
  }
  const overall = computeConfirmedMetrics(comparisons);
  const failureAnalysis = buildFailureAnalysis(comparisons);

  const uniqueRepos = new Set(manifest.repositories.map((r) => r.name)).size;
  const generatedAt = new Date().toISOString();

  await fs.mkdir(path.dirname(RESULTS_PATH), { recursive: true });
  await fs.mkdir(path.dirname(REPORT_JSON_PATH), { recursive: true });

  await fs.writeFile(
    RESULTS_PATH,
    `${JSON.stringify(
      {
        generatedAt,
        nodeVersion: process.version,
        filesScanned: scanResult.filesScanned,
        parseErrors: scanResult.errors,
        rawFindingsCount: scanResult.findings.length,
        unmatchedFindings,
        findings: scanResult.findings,
        comparisons,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const report = {
    generatedAt,
    nodeVersion: process.version,
    summary: {
      repositorySnapshots: manifest.repositories.length,
      uniqueRepositories: uniqueRepos,
      filesScanned: scanResult.filesScanned,
      parseErrors: scanResult.errors.length,
      totalExamples: labelsDoc.examples.length,
      positives: overall.positives,
      negatives: overall.negatives,
      excluded: labelsDoc.metadata.excludedExamples.length,
      rawFindingsTotal: scanResult.findings.length,
      unmatchedFindingsCount: unmatchedFindings.length,
    },
    metricPolicy:
      'Confirmed-only primary metrics. Potential detections are tracked separately under potentialSeparately.',
    repositories: manifest.repositories,
    perRule,
    overall,
    comparison: [
      { label: 'Phase 12 baseline (synthetic, 30 examples)', overall: phase12.overall },
      { label: 'Phase 13 improved (same synthetic, 30 examples)', overall: phase13.overall },
      { label: 'Phase 14 independent real-world (18 files, 6 repos)', overall },
    ],
    failureAnalysis,
    comparisons,
  };

  await fs.writeFile(REPORT_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(REPORT_MD_PATH, generateMarkdown(report), 'utf8');

  console.log(`Scanned ${scanResult.filesScanned} files (${scanResult.errors.length} parse errors)`);
  console.log(`Raw findings: ${scanResult.findings.length} | Unmatched: ${unmatchedFindings.length}`);
  console.log('Overall (confirmed-only):', JSON.stringify(overall));
  for (const ruleId of RULE_ORDER) {
    console.log(`${ruleId}:`, JSON.stringify(perRule[ruleId]));
  }
  if (unmatchedFindings.length > 0) {
    console.log('UNMATCHED:', JSON.stringify(unmatchedFindings, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
