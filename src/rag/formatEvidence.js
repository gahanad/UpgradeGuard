/**
 * Format retrieved RAG evidence into a readable console report.
 */
export function formatEvidence(result) {
  const lines = [];
  lines.push('UpgradeGuard RAG Evidence Lookup');
  lines.push('================================');

  if (result.query?.ruleId) {
    lines.push(`Filter ruleId: ${result.query.ruleId}`);
  }
  lines.push(`Query text:    ${result.query?.queryText ?? ''}`);
  lines.push(`Match status:  ${result.status}`);

  if (result.message) {
    lines.push(`Note:          ${result.message}`);
  }

  if (!result.matches || result.matches.length === 0) {
    lines.push('');
    lines.push('No verified migration evidence matched this query.');
    return lines.join('\n');
  }

  lines.push(`Matches:       ${result.matches.length}`);
  lines.push('');

  for (const [index, match] of result.matches.entries()) {
    const meta = match.metadata ?? {};
    const statusLabel = meta.isRemoved
      ? `removed in ${meta.removedIn}`
      : 'runtime-deprecated (NOT removed)';
    const distanceLabel =
      typeof match.distance === 'number'
        ? match.distance.toFixed(4)
        : 'n/a';

    lines.push(
      `${index + 1}. [${meta.ruleId ?? 'UNKNOWN'}] ${meta.title ?? ''} (distance: ${distanceLabel})`,
    );
    lines.push(`   Status:      ${statusLabel}`);
    lines.push(`   History:     ${meta.introducedDeprecation ?? 'unknown'}`);
    lines.push(`   Affected:    ${meta.affectedFrom ?? 'unknown'}`);
    lines.push(`   Severity:    ${meta.severity ?? 'unknown'}`);
    lines.push(`   Source:      ${meta.officialSourceUrl ?? 'none'}`);
    lines.push(`   Chunk ID:    ${match.id}`);
    lines.push('');
    lines.push(
      match.document
        .split('\n')
        .map((line) => `   ${line}`)
        .join('\n'),
    );
    lines.push('');
  }

  return lines.join('\n');
}
