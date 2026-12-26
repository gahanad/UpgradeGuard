import { formatDependencyReport } from '../dependencies/checkDependencies.js';

/**
 * Formats scan-only results into a readable console report.
 * Preserved unchanged in behavior from Day 1.
 */
export function formatScanReport(result) {
  const lines = [];
  const confirmedCount = result.findings.filter(
    (f) => f.confidence === 'confirmed',
  ).length;
  const potentialCount = result.findings.length - confirmedCount;

  lines.push('UpgradeGuard Scan Report (Node.js 22 -> 24)');
  lines.push('==========================================');
  lines.push(`Target:        ${result.targetDir}`);
  lines.push(`Files scanned: ${result.filesScanned}`);
  lines.push(`Rules applied: ${result.rulesApplied.join(', ')}`);
  lines.push(
    `Findings:      ${result.findings.length} (${confirmedCount} confirmed, ${potentialCount} potential)`,
  );
  lines.push(`Syntax errors: ${result.errors.length}`);

  if (result.findings.length > 0) {
    lines.push('');
    lines.push('Findings:');
    lines.push('---------');

    for (const [index, finding] of result.findings.entries()) {
      const confidenceLabel = finding.confidence.toUpperCase();
      lines.push(
        `${index + 1}. [${finding.ruleId}] ${finding.title} (${finding.status}, ${confidenceLabel})`,
      );
      lines.push(`   Location: ${finding.filePath}:${finding.line}:${finding.column}`);
      lines.push(`   Matched:  ${finding.matchedCode}`);
      if (finding.suggestedReplacement) {
        lines.push(`   Replace:  ${finding.suggestedReplacement}`);
      }
      lines.push(`   Source:   ${finding.sourceUrl}`);
      lines.push('');
    }
  } else {
    lines.push('');
    lines.push('No upgrade-impact patterns found.');
  }

  if (result.errors.length > 0) {
    lines.push('Syntax Errors (skipped):');
    lines.push('------------------------');
    for (const err of result.errors) {
      const loc = err.line !== null ? `:${err.line}:${err.column}` : '';
      lines.push(`- ${err.filePath}${loc} -> ${err.message}`);
    }
  }

  return lines.join('\n');
}

function formatAiAnalysisBlock(aiAnalysis) {
  if (!aiAnalysis || aiAnalysis.status === 'disabled') {
    return ['   AI Analysis: DISABLED'];
  }

  if (aiAnalysis.status === 'unavailable') {
    const reason = aiAnalysis.reason ? ` [${aiAnalysis.reason}]` : '';
    return [`   AI Analysis: UNAVAILABLE${reason} — ${aiAnalysis.message}`];
  }

  if (aiAnalysis.status === 'error') {
    const code = aiAnalysis.code ? ` [${aiAnalysis.code}]` : '';
    return [`   AI Analysis: ERROR${code} — ${aiAnalysis.message}`];
  }

  if (aiAnalysis.status === 'invalid') {
    const lines = [`   AI Analysis: INVALID RESPONSE — ${aiAnalysis.message}`];
    for (const err of aiAnalysis.errors ?? []) {
      lines.push(`     - ${err.field} [${err.code}]: ${err.message}`);
    }
    return lines;
  }

  if (aiAnalysis.status === 'completed' && aiAnalysis.data) {
    const ai = aiAnalysis.data;
    const providerLabel = aiAnalysis.provider
      ? `${aiAnalysis.provider}/${aiAnalysis.model}`
      : 'configured provider';
    const lines = [
      `   AI Analysis (${providerLabel} — advisory, NOT automatically verified):`,
      `     Explanation:   ${ai.explanation}`,
      `     Upgrade Impact:${ai.impact ? ` ${ai.impact}` : ' (not established)'}`,
      `     Suggested Fix: ${ai.suggestedFix ? `${ai.suggestedFix} (unverified suggestion)` : ' (none — insufficient evidence)'}`,
    ];

    if (ai.codeExample) {
      lines.push('     Code Example:  (illustrative, not executed or verified)');
      for (const codeLine of ai.codeExample.split('\n')) {
        lines.push(`       ${codeLine}`);
      }
    }

    lines.push(
      `     Evidence Refs: ${ai.evidenceUsed.length > 0 ? ai.evidenceUsed.join(', ') : '(none)'}`,
    );
    lines.push(`     AI Explanation Confidence: ${ai.confidence}`);
    if (ai.limitations.length > 0) {
      lines.push('     Limitations:');
      for (const item of ai.limitations) {
        lines.push(`       - ${item}`);
      }
    } else {
      lines.push('     Limitations:   (none reported)');
    }
    return lines;
  }

  return ['   AI Analysis: UNAVAILABLE'];
}

/**
 * Formats full analysis results (static scanner + RAG evidence + optional AI
 * analysis + advisory dependency report), clearly distinguishing each source.
 */
export function formatAnalysisReport(result) {
  const lines = [];
  const confirmedCount = result.findings.filter(
    (f) => f.confidence === 'confirmed',
  ).length;
  const potentialCount = result.findings.length - confirmedCount;
  const hasAiSection = Boolean(result.aiStatus);

  lines.push(
    hasAiSection && result.aiStatus !== 'disabled'
      ? 'UpgradeGuard Analysis Report (Scanner + RAG Evidence + AI Analysis)'
      : 'UpgradeGuard Analysis Report (Scanner + RAG Evidence)',
  );
  lines.push('===================================================================');
  lines.push(`Target:        ${result.targetDir}`);
  if (result.sourceNodeVersionInfo || result.targetNodeVersionInfo) {
    const srcLabel = result.sourceNodeVersionInfo?.label ?? 'Node.js version unspecified';
    const tgtLabel = result.targetNodeVersionInfo?.label ?? 'Node.js version unspecified';
    lines.push(`Node upgrade:  ${srcLabel} -> ${tgtLabel}`);
  }
  lines.push(`Files scanned: ${result.filesScanned}`);
  lines.push(`Rules applied: ${result.rulesApplied.join(', ')}`);
  lines.push(
    `Findings:      ${result.findings.length} (${confirmedCount} confirmed, ${potentialCount} potential)`,
  );
  lines.push(`RAG status:    ${result.ragStatus}`);
  if (result.ragError) {
    lines.push(`RAG error:     ${result.ragError}`);
  }
  if (hasAiSection) {
    const providerInfo = result.aiProvider
      ? ` (${result.aiProvider}/${result.aiModel})`
      : '';
    lines.push(`AI status:     ${result.aiStatus}${providerInfo}`);
    if (result.aiError) {
      lines.push(`AI error:      ${result.aiError}`);
    }
  }
  lines.push(`Syntax errors: ${result.errors.length}`);

  if (result.findings.length > 0) {
    lines.push('');
    lines.push('Findings with Evidence:');
    lines.push('-----------------------');

    for (const [index, finding] of result.findings.entries()) {
      lines.push(
        `${index + 1}. [STATIC] [${finding.ruleId}] ${finding.title} (${finding.status}, severity=${finding.severity}, ${finding.confidence.toUpperCase()})`,
      );
      lines.push(`   Location: ${finding.filePath}:${finding.line}:${finding.column}`);
      lines.push(`   Matched:  ${finding.matchedCode}`);
      if (finding.suggestedReplacement) {
        lines.push(`   Replace:  ${finding.suggestedReplacement}`);
      }
      lines.push(`   Source:   ${finding.sourceUrl}`);

      if (finding.assessment?.labels) {
        lines.push(`   Detection confidence: ${finding.assessment.labels.detectionConfidence}`);
        lines.push(`   Lifecycle status:     ${finding.assessment.labels.lifecycleStatus}`);
        lines.push(`   Target applicability: ${finding.assessment.labels.targetApplicability}`);
        lines.push(`   Upgrade impact:       ${finding.assessment.labels.upgradeImpact}`);
      }

      const ev = finding.evidence;
      if (ev?.status === 'matched' && ev.matches?.length > 0) {
        const meta = ev.matches[0].metadata ?? {};
        const removalText = meta.isRemoved
          ? `Removed in ${meta.removedIn}`
          : 'Runtime-deprecated (NOT removed in Node.js 24)';
        lines.push(`   Evidence: MATCHED (${ev.matches[0].id}) — ${removalText}`);
        if (meta.introducedDeprecation) {
          lines.push(`   History:  ${meta.introducedDeprecation}`);
        }
        if (meta.officialSourceUrl) {
          lines.push(`   Verified: ${meta.officialSourceUrl}`);
        }
      } else if (ev?.status === 'unavailable') {
        lines.push(`   Evidence: UNAVAILABLE (${ev.message})`);
      } else {
        lines.push(`   Evidence: NO MATCH (${ev?.message ?? 'No evidence retrieved.'})`);
      }

      if (finding.aiAnalysis) {
        lines.push(...formatAiAnalysisBlock(finding.aiAnalysis));
      }

      lines.push('');
    }
  } else {
    lines.push('');
    lines.push('No upgrade-impact patterns found.');
  }

  if (result.errors.length > 0) {
    lines.push('Syntax Errors (skipped):');
    lines.push('------------------------');
    for (const err of result.errors) {
      const loc = err.line !== null ? `:${err.line}:${err.column}` : '';
      lines.push(`- ${err.filePath}${loc} -> ${err.message}`);
    }
    lines.push('');
  }

  if (result.dependencies) {
    lines.push(formatDependencyReport(result.dependencies));
  }

  return lines.join('\n');
}
