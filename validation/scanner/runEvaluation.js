import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanProject } from '../../src/scanner/scanProject.js';
import { getNode22To24Rules } from '../../src/plugins/node/nodeRules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASET_DIR = path.join(__dirname, 'dataset');
const LABELS_PATH = path.join(__dirname, 'ground-truth', 'labels.json');
const RESULTS_PATH = path.join(__dirname, 'results', 'scanner-output.json');
const REPORT_JSON_PATH = path.join(__dirname, 'reports', 'evaluation-report.json');
const REPORT_MD_PATH = path.join(__dirname, 'reports', 'EVALUATION_REPORT.md');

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
    const actual = item.actualConfidence; // 'confirmed' | 'potential' | 'no_detection'

    if (isPositive) {
      if (actual === 'confirmed') {
        tp += 1;
      } else {
        fn += 1;
        if (actual === 'potential') {
          potentialOnPositive += 1;
        }
      }
    } else {
      if (actual === 'confirmed') {
        fp += 1;
      } else {
        tn += 1;
        if (actual === 'potential') {
          potentialOnNegative += 1;
        }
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

function classifyOutcome(item) {
  const isPositive = item.expected === 'confirmed';
  const actual = item.actualConfidence;

  if (isPositive && actual === 'confirmed') return 'TP';
  if (isPositive && actual === 'potential') return 'FN (emitted as potential only)';
  if (isPositive && actual === 'no_detection') return 'FN (missed completely)';
  if (!isPositive && actual === 'confirmed') return 'FP (confirmed)';
  if (!isPositive && actual === 'potential') return 'TN (confirmed-only) / potential warning';
  return 'TN';
}

function formatMetric(value) {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

function buildFailureAnalysis(comparisons, unmatchedFindings) {
  const falsePositives = [];
  const falseNegatives = [];
  const potentialWarningsOnNegatives = [];

  const fpReasons = {
    'DEP0100-N3': {
      heuristic: 'analyzeNodeBindings() only records shadowing from imports/requires (recordModuleBinding / ImportDeclaration) and ignores local function parameter shadowing.',
      why: 'process.assert(true) inside function shadowedProcessParam(process) is resolved via isProcessObject(), which checks node.name === "process" && !bindings.shadowedProcess.has("process"). Because shadowedProcess never tracks function parameters, it reports a confirmed DEP0100 finding.',
    },
    'DEP0176-N4': {
      heuristic: 'analyzeNodeBindings() only tracks fs shadowing from non-fs module imports/requires and ignores local function parameter shadowing.',
      why: 'fs.F_OK inside function shadowedFsParam(fs) is resolved via isFsObject(), which checks node.name === "fs" && !bindings.shadowedFs.has("fs"). Because parameter names are not added to shadowedFs, it reports a confirmed DEP0176 finding.',
    },
  };

  const fnReasons = {
    'DEP0178-P3': {
      missingPattern: 'Inter-procedural callback provenance (passing a named function reference into entries.map(formatDirent)).',
      why: 'Pass 2 of analyzeNodeBindings() only tracks inline ArrowFunctionExpression or FunctionExpression handlers passed to array methods like .map()/.forEach(). Passing the named identifier formatDirent leaves parameter d untracked, so the scanner downgrades d.path to potential instead of confirmed.',
    },
    'DEP0100-P3': {
      missingPattern: 'Local variable aliasing of the process.assert method (const assertFn = process.assert; assertFn(ok)).',
      why: 'DEP0100 only checks CallExpression callees that are either process.assert(...) MemberExpressions or destructured/named imports in bindings.processAssertAliases. It does not track assignments of process.assert to a local identifier.',
    },
    'DEP0194-P3': {
      missingPattern: 'Variable-indirection tracking for options objects passed to session.request(headers, optionsVar).',
      why: 'isObjectOptionWithPriority(node.arguments[1]) only inspects inline ObjectExpression literals. Because reqOpts is an Identifier referencing an object declared on line 16, the scanner misses the priority option completely.',
    },
    'DEP0176-P4': {
      missingPattern: 'Inter-procedural alias propagation when a node:fs module reference is passed as a function argument.',
      why: 'analyzeNodeBindings() only performs file-local import/require tracking. When fileApi (require("node:fs")) is passed into checkViaParam(fsApi, target), fsApi is not added to fsNamespaces, so fsApi.X_OK is missed completely.',
    },
  };

  const potentialNegReasons = {
    'DEP0178-N1': {
      heuristic: 'DEP0178 MemberExpression visitor reports every .path property access regardless of receiver type.',
      why: 'req.path is flagged as potential because the rule has no negative type filter or allowlist excluding web request objects and emits potential for every non-Dirent .path access.',
    },
    'DEP0178-N2': {
      heuristic: 'DEP0178 MemberExpression visitor reports every .path property access regardless of receiver type.',
      why: 'config.path is flagged as potential solely because its property name is path.',
    },
    'DEP0194-N3': {
      heuristic: 'STREAM_NAME_PATTERN = /^(h2|http2|client|server|req)?stream$/i fallback in DEP0194.',
      why: 'Even though task-scheduler.js does not import node:http2, stream.priority({ qos: "high" }) triggers a potential warning solely because the variable name matches STREAM_NAME_PATTERN.',
    },
  };

  for (const item of comparisons) {
    if (item.expected !== 'confirmed' && item.actualConfidence === 'confirmed') {
      falsePositives.push({
        id: item.id,
        ruleId: item.ruleId,
        file: item.file,
        line: item.line,
        matchedCode: item.matchedCode,
        ...(fpReasons[item.id] ?? {
          heuristic: 'Unclassified rule heuristic.',
          why: item.explanation,
        }),
      });
    } else if (item.expected === 'confirmed' && item.actualConfidence !== 'confirmed') {
      falseNegatives.push({
        id: item.id,
        ruleId: item.ruleId,
        file: item.file,
        line: item.line,
        actualConfidence: item.actualConfidence,
        matchedCode: item.matchedCode,
        ...(fnReasons[item.id] ?? {
          missingPattern: 'Unclassified missing detection pattern.',
          why: item.explanation,
        }),
      });
    } else if (item.expected !== 'confirmed' && item.actualConfidence === 'potential') {
      potentialWarningsOnNegatives.push({
        id: item.id,
        ruleId: item.ruleId,
        file: item.file,
        line: item.line,
        matchedCode: item.matchedCode,
        ...(potentialNegReasons[item.id] ?? {
          heuristic: 'Broad fallback heuristic.',
          why: item.explanation,
        }),
      });
    }
  }

  return {
    falsePositives,
    falseNegatives,
    potentialWarningsOnNegatives,
    unmatchedFindings,
  };
}

function generateMarkdownReport(report) {
  const { summary, perRule, overall, failureAnalysis, comparisons } = report;
  const lines = [];

  lines.push('# Phase 12: Scanner Validation Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Node.js Runtime:** ${report.nodeVersion}`);
  lines.push(`- **Dataset:** \`validation/scanner/dataset/\` (${summary.filesScanned} files, ${summary.totalExamples} labeled examples)`);
  lines.push(`- **Ground Truth:** \`validation/scanner/ground-truth/labels.json\``);
  lines.push(`- **Scope:** Node.js 22.19.0 → 24.18.0 rules (\`${RULE_ORDER.join('`, `')}\`). Results apply **only** to this dataset.`);
  lines.push('');
  lines.push('> [!IMPORTANT]');
  lines.push('> Primary precision, recall, and F1 metrics evaluate **confirmed detections only**. `potential` detections are **never** counted as `confirmed` true positives or false positives; they are tracked separately in the last two columns.');
  lines.push('');
  lines.push('## 1. Dataset Summary');
  lines.push('');
  lines.push(`- **Files scanned:** ${summary.filesScanned} (parse errors: ${summary.parseErrors})`);
  lines.push(`- **Total labeled examples:** ${summary.totalExamples}`);
  lines.push(`- **Genuine positive examples:** ${summary.positives}`);
  lines.push(`- **Negative examples (lookalikes, modern code, comments/strings):** ${summary.negatives}`);
  lines.push(`- **Raw scanner findings emitted:** ${summary.rawFindingsTotal} (unmatched extra findings: ${summary.unmatchedFindingsCount})`);
  lines.push('');
  lines.push('## 2. Metrics (Confirmed-Only Primary + Potential Tracked Separately)');
  lines.push('');
  lines.push('| Rule | Examples | Pos | Neg | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

  for (const ruleId of RULE_ORDER) {
    const m = perRule[ruleId];
    lines.push(
      `| ${ruleId} | ${m.total} | ${m.positives} | ${m.negatives} | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${formatMetric(m.precision)} | ${formatMetric(m.recall)} | ${formatMetric(m.f1)} | ${m.potentialSeparately.potentialOnPositive} | ${m.potentialSeparately.potentialOnNegative} |`,
    );
  }
  lines.push(
    `| **OVERALL** | **${overall.total}** | **${overall.positives}** | **${overall.negatives}** | **${overall.tp}** | **${overall.fp}** | **${overall.tn}** | **${overall.fn}** | **${formatMetric(overall.precision)}** | **${formatMetric(overall.recall)}** | **${formatMetric(overall.f1)}** | **${overall.potentialSeparately.potentialOnPositive}** | **${overall.potentialSeparately.potentialOnNegative}** |`,
  );
  lines.push('');
  lines.push('## 3. Confirmed False Positives');
  lines.push('');
  if (failureAnalysis.falsePositives.length === 0) {
    lines.push('None.');
  } else {
    for (const fp of failureAnalysis.falsePositives) {
      lines.push(`### ${fp.id} — \`${fp.file}:${fp.line}\` (\`${fp.ruleId}\`)`);
      lines.push(`- **Matched code:** \`${fp.matchedCode}\``);
      lines.push(`- **Heuristic:** ${fp.heuristic}`);
      lines.push(`- **Root cause:** ${fp.why}`);
      lines.push('');
    }
  }
  lines.push('## 4. False Negatives (Missed Confirmed Detections)');
  lines.push('');
  if (failureAnalysis.falseNegatives.length === 0) {
    lines.push('None.');
  } else {
    for (const fn of failureAnalysis.falseNegatives) {
      lines.push(`### ${fn.id} — \`${fn.file}:${fn.line}\` (\`${fn.ruleId}\`, actual: \`${fn.actualConfidence}\`)`);
      if (fn.matchedCode) {
        lines.push(`- **Matched code:** \`${fn.matchedCode}\``);
      }
      lines.push(`- **Missing pattern:** ${fn.missingPattern}`);
      lines.push(`- **Root cause:** ${fn.why}`);
      lines.push('');
    }
  }
  lines.push('## 5. Potential Warnings on Negative Lookalikes (Tracked Separately)');
  lines.push('');
  if (failureAnalysis.potentialWarningsOnNegatives.length === 0) {
    lines.push('None.');
  } else {
    for (const item of failureAnalysis.potentialWarningsOnNegatives) {
      lines.push(`- **${item.id}** (\`${item.file}:${item.line}\`, \`${item.ruleId}\`, \`${item.matchedCode}\`): ${item.why} *(Heuristic: ${item.heuristic})*`);
    }
  }
  lines.push('');
  lines.push('## 6. Per-Example Comparison');
  lines.push('');
  lines.push('| ID | File:Line | Rule | Expected | Actual | Outcome | Matched Code |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const c of comparisons) {
    const code = c.matchedCode ? `\`${c.matchedCode.replaceAll('|', '\\|')}\`` : '—';
    lines.push(`| ${c.id} | \`${c.file}:${c.line}\` | ${c.ruleId} | ${c.expected} | ${c.actualConfidence} | ${c.outcome} | ${code} |`);
  }
  lines.push('');
  lines.push('## 7. Known Limitations & Recommended Improvements');
  lines.push('');
  lines.push('### Limitations Observed');
  lines.push('1. **No lexical scope tracking for shadowed parameters:** Local function parameters named `process` or `fs` are treated as Node.js built-ins because `analyzeNodeBindings()` only tracks import/require shadowing.');
  lines.push('2. **No inter-procedural dataflow:** Passing `node:fs` as a function argument (`checkViaParam(fileApi, target)`) or passing a named Dirent helper into `.map(formatDirent)` loses provenance.');
  lines.push('3. **No local variable indirection for options or method aliases:** `const reqOpts = { priority: ... }; client.request(..., reqOpts)` and `const assertFn = process.assert; assertFn(ok)` are missed.');
  lines.push('4. **High potential-warning noise on generic property/variable names:** `DEP0178` reports every `.path` property access as `potential`, and `DEP0194` flags any identifier matching `STREAM_NAME_PATTERN` even when `node:http2` is not imported.');
  lines.push('');
  lines.push('### Recommended Future Improvements (Not Applied in Phase 12)');
  lines.push('1. Add lexical scope awareness (parameter/local `const`/`let`/`var` shadowing) to `analyzeNodeBindings()` for `process`, `fs`, and `http2`.');
  lines.push('2. Track simple single-file `const alias = process.assert` and `const opts = { priority: ... }` bindings in Pass 2.');
  lines.push('3. Gate `DEP0194`\'s `STREAM_NAME_PATTERN` fallback on `bindings.hasHttp2Import` (or downgrade messaging clearly when `http2` is absent).');
  lines.push('4. Track named function references passed directly to `direntArray.map(fn)` within the same file.');
  lines.push('5. Expand the validation dataset with real open-source package snippets (including TypeScript-compiled JS, destructured `require("node:fs")`, and `http2.createSecureServer`) before claiming broader accuracy.');
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const labelsRaw = await fs.readFile(LABELS_PATH, 'utf8');
  const labelsDoc = JSON.parse(labelsRaw);
  const examples = labelsDoc.examples;

  const rules = getNode22To24Rules();
  const scanResult = await scanProject({ targetDir: DATASET_DIR, rules });

  const matchedFindingIndices = new Set();
  const comparisons = examples.map((ex) => {
    const matchingIndices = [];
    for (let i = 0; i < scanResult.findings.length; i += 1) {
      const f = scanResult.findings[i];
      if (f.filePath === ex.file && f.line === ex.line && f.ruleId === ex.ruleId) {
        matchingIndices.push(i);
      }
    }

    for (const idx of matchingIndices) {
      matchedFindingIndices.add(idx);
    }

    // If multiple findings occur on the same line for the same rule, pick confirmed over potential.
    const matchedFindings = matchingIndices.map((idx) => scanResult.findings[idx]);
    const confirmedMatch = matchedFindings.find((f) => f.confidence === 'confirmed');
    const chosen = confirmedMatch ?? matchedFindings[0] ?? null;

    const actualConfidence = chosen ? chosen.confidence : 'no_detection';
    const item = {
      ...ex,
      actualConfidence,
      matchCountOnLine: matchedFindings.length,
      matchedCode: chosen ? chosen.matchedCode : null,
      actualSeverity: chosen ? chosen.severity : null,
      actualColumn: chosen ? chosen.column : null,
      actualMessage: chosen ? chosen.message ?? null : null,
    };
    return {
      ...item,
      outcome: classifyOutcome(item),
    };
  });

  const unmatchedFindings = scanResult.findings
    .filter((_, idx) => !matchedFindingIndices.has(idx))
    .map((f) => ({
      ruleId: f.ruleId,
      filePath: f.filePath,
      line: f.line,
      column: f.column,
      confidence: f.confidence,
      matchedCode: f.matchedCode,
      message: f.message ?? null,
    }));

  const perRule = {};
  for (const ruleId of RULE_ORDER) {
    perRule[ruleId] = computeConfirmedMetrics(
      comparisons.filter((c) => c.ruleId === ruleId),
    );
  }
  const overall = computeConfirmedMetrics(comparisons);
  const failureAnalysis = buildFailureAnalysis(comparisons, unmatchedFindings);

  const generatedAt = new Date().toISOString();

  await fs.mkdir(path.dirname(RESULTS_PATH), { recursive: true });
  await fs.mkdir(path.dirname(REPORT_JSON_PATH), { recursive: true });

  await fs.writeFile(
    RESULTS_PATH,
    `${JSON.stringify(
      {
        generatedAt,
        nodeVersion: process.version,
        targetDir: scanResult.targetDir,
        filesScanned: scanResult.filesScanned,
        rulesApplied: scanResult.rulesApplied,
        errors: scanResult.errors,
        findings: scanResult.findings,
        unmatchedFindings,
        comparisons,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const evaluationReport = {
    generatedAt,
    nodeVersion: process.version,
    summary: {
      filesScanned: scanResult.filesScanned,
      parseErrors: scanResult.errors.length,
      totalExamples: examples.length,
      positives: overall.positives,
      negatives: overall.negatives,
      rawFindingsTotal: scanResult.findings.length,
      unmatchedFindingsCount: unmatchedFindings.length,
    },
    metricPolicy:
      'Confirmed-only primary metrics. Potential detections are never treated as confirmed TP/FP; they are tracked separately under potentialSeparately.',
    perRule,
    overall,
    failureAnalysis,
    comparisons,
  };

  await fs.writeFile(REPORT_JSON_PATH, `${JSON.stringify(evaluationReport, null, 2)}\n`, 'utf8');
  await fs.writeFile(REPORT_MD_PATH, generateMarkdownReport(evaluationReport), 'utf8');

  console.log(`Scanned ${scanResult.filesScanned} files (${scanResult.errors.length} parse errors)`);
  console.log(`Raw findings: ${scanResult.findings.length} | Unmatched: ${unmatchedFindings.length}`);
  console.log('Overall (confirmed-only):', JSON.stringify(overall));
  for (const ruleId of RULE_ORDER) {
    console.log(`${ruleId}:`, JSON.stringify(perRule[ruleId]));
  }
  if (unmatchedFindings.length > 0) {
    console.log('UNMATCHED FINDINGS:', JSON.stringify(unmatchedFindings, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
