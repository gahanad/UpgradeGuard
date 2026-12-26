/**
 * Convert structured migration records into searchable text chunks.
 *
 * Short records stay in a single self-contained chunk so migration guidance
 * is never separated from version history or deprecation status. Longer
 * records split cleanly on paragraph/section boundaries while repeating the
 * rule ID, title, status, and version header in every chunk.
 */

const DEFAULT_MAX_CHUNK_CHARS = 1600;

function formatStatusLine(record) {
  if (record.removedIn) {
    return `Removed in ${record.removedIn}`;
  }
  return 'Runtime-deprecated (NOT removed in Node.js 24)';
}

function buildHeader(record) {
  const lines = [
    `Rule: ${record.ruleId} — ${record.title}`,
    `Affected API: ${record.affectedApi}`,
    `Status: ${formatStatusLine(record)}`,
    `Deprecation history: ${record.introducedDeprecation}`,
    `Affected from: ${record.affectedFrom}`,
    `Removed in: ${record.removedIn ?? 'Not removed'}`,
    `Severity: ${record.severity}`,
  ];

  if (Array.isArray(record.deprecationHistory) && record.deprecationHistory.length > 0) {
    lines.push('Lifecycle stages:');
    for (const entry of record.deprecationHistory) {
      lines.push(`- ${entry.version} [${entry.stage}]: ${entry.detail}`);
    }
  }

  return lines.join('\n');
}

function buildBodySections(record) {
  const sections = [
    `Summary:\n${record.description}`,
    `Migration guidance:\n${record.migrationGuidance}`,
  ];

  if (record.examples?.before || record.examples?.after) {
    const exampleLines = ['Examples:'];
    if (record.examples.before) {
      exampleLines.push(`Before:\n${record.examples.before}`);
    }
    if (record.examples.after) {
      exampleLines.push(`After:\n${record.examples.after}`);
    }
    sections.push(exampleLines.join('\n'));
  }

  sections.push(
    `Official source: ${record.officialSourceName} (${record.officialSourceUrl})`,
  );

  return sections;
}

function buildMetadata(record, chunkIndex, chunkCount) {
  return {
    ruleId: record.ruleId,
    title: record.title,
    affectedApi: record.affectedApi,
    introducedDeprecation: record.introducedDeprecation,
    affectedFrom: record.affectedFrom,
    removedIn: record.removedIn ?? '',
    isRemoved: record.removedIn !== null,
    severity: record.severity,
    officialSourceUrl: record.officialSourceUrl,
    officialSourceName: record.officialSourceName,
    sourceVersion: record.sourceVersion,
    verifiedAt: record.verifiedAt,
    chunkIndex,
    chunkCount,
  };
}

/**
 * Convert validated migration records into deterministic Chroma-ready chunks.
 *
 * @param {Array<object>} records
 * @param {{ maxChunkChars?: number }} [options]
 * @returns {Array<{ id: string, text: string, metadata: object }>}
 */
export function chunkDocuments(records, options = {}) {
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const chunks = [];

  for (const record of records) {
    const header = buildHeader(record);
    const bodySections = buildBodySections(record);
    const fullText = `${header}\n\n${bodySections.join('\n\n')}`;

    const groupedTexts = [];

    if (fullText.length <= maxChunkChars) {
      groupedTexts.push(fullText);
    } else {
      let current = header;
      for (const section of bodySections) {
        const candidate = `${current}\n\n${section}`;
        if (candidate.length > maxChunkChars && current !== header) {
          groupedTexts.push(current);
          current = `${header}\n\n${section}`;
        } else {
          current = candidate;
        }
      }
      if (current !== header) {
        groupedTexts.push(current);
      }
    }

    const total = groupedTexts.length;
    groupedTexts.forEach((text, index) => {
      chunks.push({
        id: `${record.ruleId}::chunk-${index}`,
        text,
        metadata: buildMetadata(record, index, total),
      });
    });
  }

  return chunks;
}
