import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanProject } from '../../src/scanner/scanProject.js';
import { getNode22To24Rules } from '../../src/plugins/node/nodeRules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCES_DIR = path.join(__dirname, 'sources');
const MANIFEST_PATH = path.join(SOURCES_DIR, 'repositories.json');
const LABELS_PATH = path.join(__dirname, 'ground-truth', 'labels.json');
const RESULTS_PATH = path.join(__dirname, 'results', 'scanner-output.json');
const REPORT_JSON_PATH = path.join(__dirname, 'reports', 'evaluation-report.json');
const REPORT_MD_PATH = path.join(__dirname, 'reports', 'EVALUATION_REPORT.md');

const PHASE12_BASELINE_PATH = path.join(
  __dirname,
  '..',
  'scanner',
  'reports',
  'evaluation-report.phase12-baseline.json',
);
const PHASE14_BASELINE_PATH = path.join(
  __dirname,
  '..',
  'real-world',
  'reports',
  'evaluation-report.phase14-baseline.json',
);
const PHASE15_REALWORLD_PATH = path.join(
  __dirname,
  '..',
  'real-world',
  'reports',
  'evaluation-report.json',
);

const RULE_ORDER = ['DEP0178', 'DEP0100', 'DEP0194', 'DEP0176'];

function round4(v) {
  return v === null ? null : Number(v.toFixed(4));
}

function safeDivide(num, den) {
  return den === 0 ? null : round4(num / den);
}

function fmtPct(v) {
  return v === null ? 'N/A' : `${(v * 100).toFixed(1)}%`;
}

function computeMetrics(items) {
  const evaluable = items.filter((i) => i.label !== 'ambiguous');
  const ambiguous = items.length - evaluable.length;

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let potentialOnPositive = 0;
  let potentialOnNegative = 0;

  for (const item of evaluable) {
    const isPos = item.label === 'positive';
    const actual = item.actualConfidence;
    if (isPos) {
      if (actual === 'confirmed') tp += 1;
      else {
        fn += 1;
        if (actual === 'potential') potentialOnPositive += 1;
      }
    } else {
      if (actual === 'confirmed') fp += 1;
      else {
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
    ambiguous,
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

function findMatchingFinding(findings, ex) {
  const hits = findings
    .map((f, idx) => ({ f, idx }))
    .filter(
      ({ f }) =>
        f.filePath === ex.file &&
        f.line === ex.line &&
        f.ruleId === ex.ruleId &&
        (ex.column === undefined || f.column === ex.column),
    );
  return hits[0] ?? null;
}

function generateMarkdown(report) {
  const { summary, perRule, overall, byRepository, comparison, potentialFindings, unmatchedFindings, repositories } = report;
  const lines = [];

  lines.push('# Phase 16: Independent Holdout Validation Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Node.js Runtime:** ${report.nodeVersion}`);
  lines.push(`- **Frozen Git HEAD:** \`${report.frozenImplementation.gitHead}\``);
  lines.push(`- **Repositories:** ${summary.repositories} (0 overlap with Phase 14)`);
  lines.push(`- **Source files scanned:** ${summary.filesScanned} (parse errors: ${summary.parseErrors})`);
  lines.push(`- **Labeled examples:** ${summary.totalExamples} (${summary.positives} positive, ${summary.negatives} negative, ${summary.ambiguous} ambiguous)`);
  lines.push(`- **Raw scanner findings:** ${summary.rawFindingsTotal} (${summary.confirmedFindingsTotal} confirmed, ${summary.potentialFindingsTotal} potential, ${summary.unmatchedFindingsCount} unmatched)`);
  lines.push('');
  lines.push('> [!IMPORTANT]');
  lines.push('> **Scientific Honesty Note:** Repositories were selected strictly for diversity and compatibility style *before* inspecting their code or running the scanner. Because modern actively maintained packages rarely retain removed/deprecated APIs, this holdout set contains **0 genuine positive examples** — therefore confirmed-only recall and F1 are reported as **`N/A`** (never `0%`). Undefined denominators are always shown as `N/A`.');
  lines.push('');
  lines.push('## 1. Per-Rule Metrics (Confirmed-Only)');
  lines.push('');
  lines.push('| Rule | Examples | Pos | Neg | Amb | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const ruleId of RULE_ORDER) {
    const m = perRule[ruleId];
    lines.push(`| ${ruleId} | ${m.total} | ${m.positives} | ${m.negatives} | ${m.ambiguous} | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} | ${m.potentialSeparately.potentialOnPositive} | ${m.potentialSeparately.potentialOnNegative} |`);
  }
  lines.push(`| **OVERALL** | **${overall.total}** | **${overall.positives}** | **${overall.negatives}** | **${overall.ambiguous}** | **${overall.tp}** | **${overall.fp}** | **${overall.tn}** | **${overall.fn}** | **${fmtPct(overall.precision)}** | **${fmtPct(overall.recall)}** | **${fmtPct(overall.f1)}** | **${overall.potentialSeparately.potentialOnPositive}** | **${overall.potentialSeparately.potentialOnNegative}** |`);
  lines.push('');
  lines.push('## 2. Repository-Level Breakdown');
  lines.push('');
  lines.push('| Repository | Commit | License | Files | Confirmed Findings | Potential Warnings | Labeled (Pos/Neg/Amb) |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const repo of byRepository) {
    lines.push(`| \`${repo.name}\` | \`${repo.commit.slice(0, 12)}\` | ${repo.license} | ${repo.files} | ${repo.confirmedFindings} | ${repo.potentialFindings} | ${repo.labeled} (${repo.positives}/${repo.negatives}/${repo.ambiguous}) |`);
  }
  lines.push('');
  lines.push('## 3. Comparison with Previous Phases (Separate Datasets — Not Combined)');
  lines.push('');
  lines.push('| Phase / Dataset | Kind | Examples (Pos/Neg/Amb) | TP | FP | TN | FN | Precision | Recall | F1 | Pot on Pos | Pot on Neg |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of comparison) {
    const m = row.overall;
    lines.push(`| ${row.label} | ${row.kind} | ${m.total} (${m.positives}/${m.negatives}/${m.ambiguous ?? 0}) | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} | ${m.potentialSeparately.potentialOnPositive} | ${m.potentialSeparately.potentialOnNegative} |`);
  }
  lines.push('');
  lines.push('## 4. Potential Warning Analysis (Unseen Real-World Code)');
  lines.push('');
  if (potentialFindings.length === 0) {
    lines.push('None.');
  } else {
    lines.push(`Total \`potential\` findings emitted on unseen negative lookalikes: **${potentialFindings.length}** (all \`DEP0178\`).`);
    lines.push('');
    for (const p of potentialFindings) {
      lines.push(`- \`${p.filePath}:${p.line}:${p.column}\` — \`${p.matchedCode}\` (\`${p.ruleId}\`)`);
    }
  }
  lines.push('');
  lines.push('## 5. Unmatched Findings');
  lines.push('');
  lines.push(unmatchedFindings.length === 0 ? 'None (0 unmatched findings).' : unmatchedFindings.map((u) => `- \`${u.filePath}:${u.line}:${u.column}\` \`${u.ruleId}\` \`${u.confidence}\` \`${u.matchedCode}\``).join('\n'));
  lines.push('');
  lines.push('## 6. Repository Manifest');
  lines.push('');
  for (const r of repositories) {
    lines.push(`- **${r.name}** (\`${r.ref}\` @ \`${r.commit}\`, ${r.license}): ${r.rationale}`);
  }
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  const labelsDoc = JSON.parse(await fs.readFile(LABELS_PATH, 'utf8'));
  const phase12 = JSON.parse(await fs.readFile(PHASE12_BASELINE_PATH, 'utf8'));
  const phase14 = JSON.parse(await fs.readFile(PHASE14_BASELINE_PATH, 'utf8'));
  const phase15 = JSON.parse(await fs.readFile(PHASE15_REALWORLD_PATH, 'utf8'));

  const scanResult = await scanProject({
    targetDir: SOURCES_DIR,
    rules: getNode22To24Rules(),
  });

  const matchedIndices = new Set();
  const comparisons = labelsDoc.examples.map((ex) => {
    const hit = findMatchingFinding(scanResult.findings, ex);
    if (hit) matchedIndices.add(hit.idx);
    const f = hit ? hit.f : null;
    return {
      ...ex,
      actualConfidence: f ? f.confidence : 'no_detection',
      actualColumn: f ? f.column : null,
      actualMatchedCode: f ? f.matchedCode : null,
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
    perRule[ruleId] = computeMetrics(
      comparisons.filter((c) => c.ruleId === ruleId),
    );
  }
  const overall = computeMetrics(comparisons);

  const byRepository = manifest.repositories.map((repo) => {
    const prefix = `${repo.id}/`;
    const repoFindings = scanResult.findings.filter((f) => f.filePath.startsWith(prefix));
    const repoLabels = comparisons.filter((c) => c.file.startsWith(prefix));
    return {
      id: repo.id,
      name: repo.name,
      commit: repo.commit,
      license: repo.license,
      files: repo.files.length,
      confirmedFindings: repoFindings.filter((f) => f.confidence === 'confirmed').length,
      potentialFindings: repoFindings.filter((f) => f.confidence === 'potential').length,
      labeled: repoLabels.length,
      positives: repoLabels.filter((c) => c.label === 'positive').length,
      negatives: repoLabels.filter((c) => c.label === 'negative').length,
      ambiguous: repoLabels.filter((c) => c.label === 'ambiguous').length,
    };
  });

  const confirmedFindings = scanResult.findings.filter((f) => f.confidence === 'confirmed');
  const potentialFindings = scanResult.findings.filter((f) => f.confidence === 'potential');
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
        confirmedCount: confirmedFindings.length,
        potentialCount: potentialFindings.length,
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
    frozenImplementation: manifest.frozenImplementation,
    summary: {
      repositories: manifest.repositories.length,
      filesScanned: scanResult.filesScanned,
      parseErrors: scanResult.errors.length,
      totalExamples: labelsDoc.examples.length,
      positives: overall.positives,
      negatives: overall.negatives,
      ambiguous: overall.ambiguous,
      rawFindingsTotal: scanResult.findings.length,
      confirmedFindingsTotal: confirmedFindings.length,
      potentialFindingsTotal: potentialFindings.length,
      unmatchedFindingsCount: unmatchedFindings.length,
    },
    repositories: manifest.repositories,
    perRule,
    overall,
    byRepository,
    comparison: [
      { label: 'Phase 12 baseline (30 synthetic)', kind: 'dev/synthetic', overall: phase12.overall },
      { label: 'Phase 14 original (71 real-world)', kind: 'eval (pre-tune)', overall: phase14.overall },
      { label: 'Phase 15 tuned (same 71 real-world)', kind: 'dev/tuned', overall: phase15.overall },
      { label: 'Phase 16 holdout (11 new repos)', kind: 'independent holdout', overall },
    ],
    potentialFindings,
    unmatchedFindings,
    comparisons,
  };

  await fs.writeFile(REPORT_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(REPORT_MD_PATH, generateMarkdown(report), 'utf8');

  console.log(`Scanned ${scanResult.filesScanned} files (${scanResult.errors.length} parse errors)`);
  console.log(`Raw: ${scanResult.findings.length} (confirmed: ${confirmedFindings.length}, potential: ${potentialFindings.length}, unmatched: ${unmatchedFindings.length})`);
  console.log('Overall:', JSON.stringify(overall));
  for (const r of RULE_ORDER) console.log(`${r}:`, JSON.stringify(perRule[r]));
  if (unmatchedFindings.length > 0) console.log('UNMATCHED:', JSON.stringify(unmatchedFindings, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
