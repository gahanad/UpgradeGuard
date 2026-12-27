import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSafeFilePath } from '../fixes/applyApprovedPatches.js';
import { checkDependencies } from '../dependencies/checkDependencies.js';
import { assessFindingImpact } from './assessFinding.js';
import { normalizeNodeVersion } from './nodeVersion.js';
import { buildAnalysisPrompt } from '../llm/buildAnalysisPrompt.js';
import { createGeminiProvider } from '../llm/geminiProvider.js';
import { assertLlmProvider } from '../llm/llmProvider.js';
import { parseAnalysisResponse } from '../llm/parseAnalysisResponse.js';
import { getNode22To24Rules } from '../plugins/node/nodeRules.js';
import { retrieveKnowledge } from '../rag/retrieveKnowledge.js';
import { formatAnalysisReport } from '../reports/formatReport.js';
import { scanProject } from '../scanner/scanProject.js';

export { formatAnalysisReport };

/**
 * Read a small snippet around a finding line without modifying the target file.
 * Files are cached per analysis run to avoid redundant disk reads.
 */
async function getSourceContext(rootDir, finding, fileLinesCache, radius = 3) {
  if (!finding.filePath || typeof finding.line !== 'number') {
    return finding.matchedCode ?? null;
  }

  const safeCheck = await resolveSafeFilePath(rootDir, finding.filePath);
  if (!safeCheck.ok) {
    return finding.matchedCode ?? null;
  }

  const fullPath = safeCheck.fullPath;
  let lines = fileLinesCache.get(fullPath);

  if (lines === undefined) {
    try {
      const content = await fs.readFile(fullPath, 'utf8');
      lines = content.split(/\r?\n/);
    } catch {
      lines = null;
    }
    fileLinesCache.set(fullPath, lines);
  }

  if (!lines) {
    return finding.matchedCode ?? null;
  }

  const startIndex = Math.max(0, finding.line - 1 - radius);
  const endIndex = Math.min(lines.length, finding.line + radius);
  return lines
    .slice(startIndex, endIndex)
    .map((text, offset) => `${startIndex + offset + 1}: ${text}`)
    .join('\n');
}

function resolveAiProvider({ enableAi, llmProvider, llmProviderFactory }) {
  if (!enableAi) {
    return {
      status: 'disabled',
      provider: null,
      error: null,
    };
  }

  if (llmProvider) {
    try {
      const validated = assertLlmProvider(llmProvider);
      return {
        status: 'ok',
        provider: validated,
        error: null,
      };
    } catch (error) {
      return {
        status: 'unavailable',
        provider: null,
        error: error.message,
      };
    }
  }

  const factory = llmProviderFactory ?? createGeminiProvider;
  try {
    const created = assertLlmProvider(factory());
    return {
      status: 'ok',
      provider: created,
      error: null,
    };
  } catch (error) {
    return {
      status: 'unavailable',
      provider: null,
      error: error.message,
    };
  }
}

/**
 * Orchestrate UpgradeGuard analysis:
 * 1. Run the existing Acorn AST scanner (never modifies target files).
 * 2. Pass each finding's ruleId to the existing RAG retrieval module.
 * 3. When `enableAi` is true and RAG returned verified evidence, build a
 *    grounded prompt, invoke the LLM provider through the common contract,
 *    and strictly validate the response via `parseAnalysisResponse`.
 * 4. Optionally run advisory dependency compatibility checks.
 *
 * Original scanner metadata (ruleId, filePath, line, column, severity,
 * confidence, sourceUrl) is always preserved untouched.
 */
export async function analyzeProject({
  targetDir,
  rules = getNode22To24Rules(),
  retrieveFn = retrieveKnowledge,
  includeDependencies = false,
  ragOptions = {},
  enableAi = false,
  llmProvider = null,
  llmProviderFactory = null,
  sourceNodeVersion = '22',
  targetNodeVersion = '24',
  contextLines = 3,
  onProgress = null,
} = {}) {
  const emit = (stage, message, startedAt = null, isError = false) => {
    if (typeof onProgress !== 'function') {
      return;
    }
    onProgress({
      stage,
      message,
      elapsedMs: startedAt !== null ? Date.now() - startedAt : null,
      isError,
    });
  };

  const sourceVersion = normalizeNodeVersion(sourceNodeVersion);
  const targetVersion = normalizeNodeVersion(targetNodeVersion);

  const pipelineStart = Date.now();
  emit(
    'start',
    `Starting project analysis (${sourceVersion.label} -> ${targetVersion.label})`,
  );

  const resolvedTarget = path.resolve(targetDir);
  const scanStart = Date.now();
  emit('scan:start', 'Starting scanner');
  const scanResult = await scanProject({
    targetDir: resolvedTarget,
    rules,
  });
  emit(
    'scan:done',
    `Scanner completed: ${scanResult.findings.length} finding(s) across ${scanResult.filesScanned} file(s)`,
    scanStart,
  );

  const aiSetup = resolveAiProvider({
    enableAi,
    llmProvider,
    llmProviderFactory,
  });
  if (enableAi) {
    if (aiSetup.provider) {
      emit(
        'ai:ready',
        `LLM provider ready: ${aiSetup.provider.name}/${aiSetup.provider.model}`,
      );
    } else {
      emit('ai:unavailable', `LLM provider unavailable: ${aiSetup.error}`, null, true);
    }
  }

  const evidenceCache = new Map();
  const fileLinesCache = new Map();
  let ragStatus = 'ok';
  let ragError = null;
  let aiStatus = aiSetup.status;
  let aiError = aiSetup.error;
  const findings = [];
  const totalFindings = scanResult.findings.length;

  for (const [index, finding] of scanResult.findings.entries()) {
    const label = `(${index + 1}/${totalFindings}) ${finding.ruleId} at ${finding.filePath}:${finding.line}`;

    // Step 1: Retrieve verified RAG evidence.
    let evidence = null;

    if (ragStatus === 'unavailable') {
      evidence = {
        status: 'unavailable',
        matches: [],
        message: `Evidence retrieval could not be completed because ChromaDB is unavailable: ${ragError}`,
      };
    } else if (evidenceCache.has(finding.ruleId)) {
      evidence = evidenceCache.get(finding.ruleId);
      emit('rag:cache', `RAG evidence reused from cache for ${finding.ruleId}`);
    } else {
      const ragStart = Date.now();
      emit('rag:start', `Starting RAG retrieval for ${finding.ruleId}`);
      try {
        const retrieved = await retrieveFn(
          {
            ruleId: finding.ruleId,
            matchedCode: finding.matchedCode,
            title: finding.title,
            filePath: finding.filePath,
            line: finding.line,
          },
          ragOptions,
        );
        const topMatch = retrieved.matches?.[0] ?? null;
        evidence = {
          status: retrieved.status,
          message: retrieved.message ?? null,
          officialSourceUrl: topMatch?.metadata?.officialSourceUrl ?? finding.sourceUrl,
          removedIn: topMatch?.metadata?.isRemoved ? topMatch.metadata.removedIn : null,
          introducedDeprecation: topMatch?.metadata?.introducedDeprecation ?? null,
          matches: retrieved.matches ?? [],
        };
        evidenceCache.set(finding.ruleId, evidence);
        emit(
          'rag:done',
          `RAG retrieval completed for ${finding.ruleId}: ${evidence.status} (${evidence.matches.length} match(es))`,
          ragStart,
        );
      } catch (error) {
        ragStatus = 'unavailable';
        ragError = error.message;
        evidence = {
          status: 'unavailable',
          matches: [],
          message: `Evidence retrieval could not be completed because ChromaDB is unavailable: ${error.message}`,
        };
        emit('rag:error', `RAG retrieval failed: ${error.message}`, ragStart, true);
      }
    }

    // Step 2: Deterministically separate detection confidence, lifecycle,
    // target applicability, and upgrade impact (independent of the LLM).
    const assessment = assessFindingImpact({
      finding,
      evidence,
      sourceNodeVersion: sourceVersion,
      targetNodeVersion: targetVersion,
    });

    // Step 3: Optional grounded AI analysis via provider-independent contract.
    let aiAnalysis;

    if (!enableAi) {
      aiAnalysis = {
        status: 'disabled',
        data: null,
        errors: [],
        message: 'AI analysis was disabled for this run.',
      };
    } else if (!aiSetup.provider) {
      aiAnalysis = {
        status: 'unavailable',
        reason: 'provider_unavailable',
        data: null,
        errors: [],
        message: aiSetup.error ?? 'LLM provider is unavailable.',
      };
    } else if (evidence.status !== 'matched' || evidence.matches.length === 0) {
      aiAnalysis = {
        status: 'unavailable',
        reason: 'insufficient_evidence',
        data: null,
        errors: [],
        message:
          'AI analysis skipped because no verified official evidence was retrieved.',
      };
      emit('ai:skip', `Skipping AI analysis for ${label}: insufficient evidence`);
    } else {
      const sourceCode = await getSourceContext(
        resolvedTarget,
        finding,
        fileLinesCache,
        contextLines,
      );

      emit('prompt:build', `Building prompt for ${label}`);
      const built = buildAnalysisPrompt({
        finding,
        sourceCode,
        evidence,
        assessment,
        sourceNodeVersion,
        targetNodeVersion,
      });

      const llmStart = Date.now();
      emit(
        'ai:start',
        `Sending request to ${aiSetup.provider.name}/${aiSetup.provider.model} for ${label}`,
      );
      try {
        const rawResponse = await aiSetup.provider.generateText(built.prompt);
        emit('ai:received', `Response received for ${label}`, llmStart);

        const validateStart = Date.now();
        emit('ai:validate', `Validating response for ${label}`);
        const parsed = parseAnalysisResponse(rawResponse, {
          allowedEvidenceIds: built.allowedEvidenceIds,
          expectedSeverity: built.expectedSeverity,
          findingConfidence: built.findingConfidence,
        });

        if (parsed.ok) {
          emit('ai:valid', `Response valid for ${label}`, validateStart);
          aiAnalysis = {
            status: 'completed',
            provider: aiSetup.provider.name,
            model: aiSetup.provider.model,
            data: parsed.data,
            errors: [],
            message: null,
          };
        } else {
          aiStatus = aiStatus === 'ok' ? 'partial' : aiStatus;
          emit(
            'ai:invalid',
            `Response validation failed for ${label} (${parsed.errors.length} error(s))`,
            validateStart,
            true,
          );
          aiAnalysis = {
            status: 'invalid',
            provider: aiSetup.provider.name,
            model: aiSetup.provider.model,
            data: null,
            errors: parsed.errors,
            message: `AI response failed validation (${parsed.errors.length} error(s)).`,
          };
        }
      } catch (error) {
        aiStatus = aiStatus === 'ok' ? 'partial' : aiStatus;
        emit(
          'ai:error',
          `LLM request failed for ${label} [${error.code ?? 'API_ERROR'}]: ${error.message}`,
          llmStart,
          true,
        );
        aiAnalysis = {
          status: 'error',
          provider: aiSetup.provider.name,
          model: aiSetup.provider.model,
          code: error.code ?? 'API_ERROR',
          data: null,
          errors: [],
          message: error.message,
        };
      }
    }

    // Preserve all original scanner finding fields unchanged (including confidence).
    findings.push({
      ...finding,
      assessment,
      evidence,
      aiAnalysis,
    });
  }

  let dependencyReport = null;
  if (includeDependencies) {
    const depStart = Date.now();
    dependencyReport = await checkDependencies(resolvedTarget, {
      targetNodeMajor: targetVersion.major ?? 24,
    });
    emit(
      'deps:done',
      `Dependency check completed (${dependencyReport.dependenciesChecked} checked, ${dependencyReport.findings.length} advisory item(s))`,
      depStart,
    );
  }

  emit('done', 'Analysis complete; formatting report', pipelineStart);

  return {
    targetDir: resolvedTarget,
    sourceNodeVersion: sourceVersion.raw,
    targetNodeVersion: targetVersion.raw,
    sourceNodeVersionInfo: sourceVersion,
    targetNodeVersionInfo: targetVersion,
    filesScanned: scanResult.filesScanned,
    rulesApplied: scanResult.rulesApplied,
    errors: scanResult.errors,
    ragStatus,
    ragError,
    aiStatus,
    aiProvider: aiSetup.provider?.name ?? null,
    aiModel: aiSetup.provider?.model ?? null,
    aiError,
    findings,
    dependencies: dependencyReport,
  };
}
