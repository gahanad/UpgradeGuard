import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanProject } from '../../src/scanner/scanProject.js';
import { getNode22To24Rules } from '../../src/plugins/node/nodeRules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALIDATION_DIR = path.join(__dirname, '..');
const RULE_ORDER = ['DEP0178', 'DEP0100', 'DEP0194', 'DEP0176'];

const round4 = (v) => (v === null ? null : Number(v.toFixed(4)));
const safeDiv = (a, b) => (b === 0 ? null : round4(a / b));

function computeMetrics(items, posLabel) {
  const evaluable = items.filter((i) => i.label !== 'ambiguous');
  const ambiguous = items.length - evaluable.length;
  let tp = 0, fp = 0, tn = 0, fn = 0, potPos = 0, potNeg = 0;

  for (const item of evaluable) {
    const isPos = item.isPos;
    const actual = item.actualConfidence;
    if (isPos) {
      if (actual === 'confirmed') tp += 1;
      else {
        fn += 1;
        if (actual === 'potential') potPos += 1;
      }
    } else {
      if (actual === 'confirmed') fp += 1;
      else {
        tn += 1;
        if (actual === 'potential') potNeg += 1;
      }
    }
  }
  const precision = safeDiv(tp, tp + fp);
  const recall = safeDiv(tp, tp + fn);
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? round4((2 * precision * recall) / (precision + recall))
    : null;

  return {
    total: items.length,
    positives: tp + fn,
    negatives: tn + fp,
    ambiguous,
    tp, fp, tn, fn,
    precision, recall, f1,
    potentialSeparately: { potentialOnPositive: potPos, potentialOnNegative: potNeg, totalPotential: potPos + potNeg },
  };
}

async function evaluateDataset({ name, targetDir, labelsPath, baselineReportPath, mode }) {
  const labelsDoc = JSON.parse(await fs.readFile(labelsPath, 'utf8'));
  const baseline = JSON.parse(await fs.readFile(baselineReportPath, 'utf8'));
  const scanResult = await scanProject({ targetDir, rules: getNode22To24Rules() });

  const usedIndices = new Set();
  const comparisons = labelsDoc.examples.map((ex) => {
    const candidates = scanResult.findings
      .map((f, idx) => ({ f, idx }))
      .filter(({ f, idx }) => {
        if (usedIndices.has(idx)) return false;
        if (f.filePath !== ex.file || f.line !== ex.line || f.ruleId !== ex.ruleId) return false;
        if (ex.column !== undefined && f.column !== ex.column) return false;
        if (mode === 'phase14' || mode === 'phase17') {
          if (
            ex.matchCode !== undefined &&
            !f.matchedCode.includes(ex.matchCode) &&
            !ex.matchCode.includes(f.matchedCode)
          ) {
            return false;
          }
        }
        return true;
      });
    const hit = candidates.find(({ f }) => f.confidence === 'confirmed') ?? candidates[0] ?? null;
    if (hit) usedIndices.add(hit.idx);
    const isPos = mode === 'phase12' || mode === 'phase14'
      ? ex.expected === 'confirmed'
      : ex.label === 'positive';
    const label = mode === 'phase12' || mode === 'phase14'
      ? (isPos ? 'positive' : 'negative')
      : ex.label;

    return {
      id: ex.id,
      file: ex.file,
      line: ex.line,
      ruleId: ex.ruleId,
      label,
      isPos,
      actualConfidence: hit ? hit.f.confidence : 'no_detection',
      matchedCode: hit ? hit.f.matchedCode : null,
    };
  });

  const unmatchedFindings = scanResult.findings
    .filter((_, idx) => !usedIndices.has(idx))
    .map((f) => ({ ruleId: f.ruleId, filePath: f.filePath, line: f.line, column: f.column, confidence: f.confidence, matchedCode: f.matchedCode }));

  const perRule = {};
  for (const r of RULE_ORDER) {
    perRule[r] = computeMetrics(comparisons.filter((c) => c.ruleId === r));
  }
  const overall = computeMetrics(comparisons);

  const baseMap = new Map(baseline.comparisons.map((c) => [c.id, c.actualConfidence]));
  const changed = comparisons
    .filter((c) => baseMap.get(c.id) !== c.actualConfidence)
    .map((c) => ({ id: c.id, file: c.file, line: c.line, ruleId: c.ruleId, before: baseMap.get(c.id), after: c.actualConfidence }));

  return {
    name,
    filesScanned: scanResult.filesScanned,
    parseErrors: scanResult.errors.length,
    rawFindings: scanResult.findings.length,
    unmatchedFindings,
    baselineOverall: baseline.overall,
    baselinePerRule: baseline.perRule,
    afterOverall: overall,
    afterPerRule: perRule,
    changed,
  };
}

async function main() {
  const datasets = [
    {
      name: 'Phase 12 synthetic (30 examples)',
      targetDir: path.join(VALIDATION_DIR, 'scanner', 'dataset'),
      labelsPath: path.join(VALIDATION_DIR, 'scanner', 'ground-truth', 'labels.json'),
      baselineReportPath: path.join(VALIDATION_DIR, 'scanner', 'reports', 'evaluation-report.json'),
      mode: 'phase12',
    },
    {
      name: 'Phase 14 real-world (71 examples)',
      targetDir: path.join(VALIDATION_DIR, 'real-world', 'dataset'),
      labelsPath: path.join(VALIDATION_DIR, 'real-world', 'ground-truth', 'labels.json'),
      baselineReportPath: path.join(VALIDATION_DIR, 'real-world', 'reports', 'evaluation-report.json'),
      mode: 'phase14',
    },
    {
      name: 'Phase 16 negative holdout (25 examples)',
      targetDir: path.join(VALIDATION_DIR, 'holdout', 'sources'),
      labelsPath: path.join(VALIDATION_DIR, 'holdout', 'ground-truth', 'labels.json'),
      baselineReportPath: path.join(VALIDATION_DIR, 'holdout', 'reports', 'evaluation-report.json'),
      mode: 'phase16',
    },
    {
      name: 'Phase 17 positive holdout (64 examples — NO LONGER INDEPENDENT)',
      targetDir: path.join(VALIDATION_DIR, 'positive-holdout', 'sources'),
      labelsPath: path.join(VALIDATION_DIR, 'positive-holdout', 'ground-truth', 'labels.json'),
      baselineReportPath: path.join(VALIDATION_DIR, 'positive-holdout', 'reports', 'evaluation-report.json'),
      mode: 'phase17',
    },
  ];

  const results = [];
  for (const ds of datasets) {
    const res = await evaluateDataset(ds);
    results.push(res);
    console.log(`\n=== ${res.name} ===`);
    console.log(`Files: ${res.filesScanned} | ParseErrors: ${res.parseErrors} | Raw: ${res.rawFindings} | Unmatched: ${res.unmatchedFindings.length}`);
    console.log('BEFORE overall:', JSON.stringify(res.baselineOverall));
    console.log('AFTER  overall:', JSON.stringify(res.afterOverall));
    for (const r of RULE_ORDER) {
      console.log(`  ${r}: ${JSON.stringify(res.afterPerRule[r])}`);
    }
    if (res.changed.length > 0) console.log('CHANGED:', JSON.stringify(res.changed, null, 2));
    if (res.unmatchedFindings.length > 0) console.log('UNMATCHED:', JSON.stringify(res.unmatchedFindings, null, 2));
  }

  const outPath = path.join(__dirname, 'evaluation-results.json');
  await fs.writeFile(outPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), nodeVersion: process.version, results }, null, 2)}\n`, 'utf8');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
