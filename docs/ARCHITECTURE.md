# UpgradeGuard Architecture

This document describes the **implemented** architecture of UpgradeGuard as of Phase 20. Only existing modules and behavior are documented.

## 1. High-Level Component Architecture

```mermaid
flowchart TB
  User["Developer (CLI)"] --> CLI["src/cli/index.js"]

  subgraph Deterministic["Deterministic Components (No LLM)"]
    Scanner["src/scanner/\nscanProject · parseFile · traverseAst"]
    Rules["src/plugins/node/nodeRules.js\nDEP0100 · DEP0176 · DEP0178 · DEP0194"]
    Deps["src/dependencies/checkDependencies.js"]
    Semver["src/core/nodeVersion.js"]
    Assess["src/core/assessFinding.js"]
    Proposals["src/fixes/\nfixProposal · createFixProposal · proposalStore"]
    Patch["src/fixes/\nworkingCopy · applyApprovedPatches"]
    Runner["src/runner/\nresolveNodeRuntime · discoverTests · processRunner · verifyRuntime"]
    Final["src/fixes/\nbackupManager · applyFinalPatches"]
  end

  subgraph Retrieval["Local RAG Knowledge Layer"]
    KB["knowledge/node-22-to-24/records/*.json"]
    Ingest["src/rag/ingestKnowledge.js"]
    Chroma["Local ChromaDB Server\n+ @chroma-core/default-embed (MiniLM)"]
    Retrieve["src/rag/retrieveKnowledge.js"]
  end

  subgraph AdvisoryLLM["Optional Advisory LLM Layer (--ai)"]
    Env["src/llm/env.js"]
    Prompt["src/llm/buildAnalysisPrompt.js"]
    Provider["src/llm/geminiProvider.js\n(@google/genai Interactions API)"]
    Schema["src/llm/analysisSchema.js\n+ parseAnalysisResponse.js"]
  end

  CLI --> Scanner
  Scanner --> Rules
  CLI --> Deps
  CLI --> Retrieve
  KB --> Ingest --> Chroma
  Chroma --> Retrieve
  Scanner --> Assess
  Retrieve --> Assess
  Semver --> Assess
  Assess --> Prompt
  Env --> Provider
  Prompt --> Provider --> Schema
  Schema --> Proposals
  Assess --> Proposals
  CLI --> Patch --> Runner --> Final
```

## 2. Deterministic vs LLM Responsibilities

| Responsibility | Authority | Module(s) |
| --- | --- | --- |
| Pattern detection & AST provenance | **Deterministic** | `src/scanner/`, `src/plugins/node/nodeRules.js` |
| Detection confidence (`confirmed` / `potential`) | **Deterministic** | `src/plugins/node/nodeRules.js` (never overwritten by LLM) |
| Dependency `engines.node` & drift checks | **Deterministic** | `src/dependencies/checkDependencies.js` |
| Official documentation retrieval | **Deterministic filter + vector search** | `src/rag/retrieveKnowledge.js` (`where: { ruleId }` when present) |
| Exact semver comparison & applicability | **Deterministic** | `src/core/nodeVersion.js`, `src/core/assessFinding.js` |
| Lifecycle status & upgrade impact | **Deterministic** | `src/core/assessFinding.js` |
| Plain-language explanation & illustrative example | **LLM (optional, advisory)** | `src/llm/geminiProvider.js`, `buildAnalysisPrompt.js`, `parseAnalysisResponse.js` |
| Approval decisions & state transitions | **Deterministic + Human** | `src/fixes/fixProposal.js`, `proposalStore.js` |
| Working-copy & final patching, backup, rollback | **Deterministic** | `src/fixes/applyApprovedPatches.js`, `backupManager.js`, `applyFinalPatches.js` |
| Dual-runtime test comparison | **Deterministic** | `src/runner/verifyRuntime.js` |

## 3. Analysis, RAG, and Optional LLM Flow

```mermaid
sequenceDiagram
  participant CLI as src/cli/index.js
  participant Orch as analyzeProject.js
  participant Scan as scanProject.js (Acorn)
  participant RAG as retrieveKnowledge.js (ChromaDB)
  participant Assess as assessFinding.js
  participant Prompt as buildAnalysisPrompt.js
  participant LLM as geminiProvider.js
  participant Val as parseAnalysisResponse.js
  participant Deps as checkDependencies.js

  CLI->>Orch: targetDir, sourceVersion, targetVersion, enableAi
  Orch->>Scan: Static AST scan (.js, .mjs, .cjs)
  Scan-->>Orch: findings[] + syntax errors[]
  loop Each finding (cached by ruleId)
    Orch->>RAG: retrieveKnowledge(finding)
    RAG-->>Orch: matched chunks or no_match / unavailable
    Orch->>Assess: compute 4 independent concepts
    Assess-->>Orch: detectionConfidence, lifecycleStatus, targetApplicability, upgradeImpact
    opt enableAi == true AND evidence matched
      Orch->>Prompt: finding + bounded sourceContext + evidence + assessment
      Prompt-->>Orch: XML-delimited prompt + allowedEvidenceIds
      Orch->>LLM: generateText(prompt) (timeout + bounded retry)
      LLM-->>Orch: raw JSON text
      Orch->>Val: parseAnalysisResponse(raw, strict context)
      Val-->>Orch: validated data OR structured errors
    end
  end
  Orch->>Deps: checkDependencies(targetDir) (if includeDependencies)
  Deps-->>Orch: advisory findings[]
  Orch-->>CLI: analysis report (scanner fields preserved untouched)
```

### Role of ChromaDB and Local Embeddings

- Official Node.js deprecation records live as tracked JSON files under `knowledge/node-22-to-24/records/`.
- `src/rag/ingestKnowledge.js` converts records into chunks with preserved metadata (`ruleId`, `removedIn`, `isRemoved`, `introducedDeprecation`, `affectedFrom`, `officialSourceUrl`) and upserts them into ChromaDB collection `node_upgrade_knowledge`.
- Embeddings are generated locally via `@chroma-core/default-embed` (384-dim MiniLM); no external embedding API key is required.
- When `finding.ruleId` is supplied, `retrieveKnowledge()` enforces `where: { ruleId }` so semantically close but unrelated rules are never returned as evidence. For unfiltered text queries, a vector distance threshold (`DEFAULT_MAX_DISTANCE = 0.65`) rejects unrelated matches.

### Role of Gemini and Separation of Examples vs Patches

- Gemini is invoked through the provider-independent contract (`src/llm/llmProvider.js`: `{ name, model, generateText(input) }`).
- `src/llm/buildAnalysisPrompt.js` isolates untrusted code and documentation in `<source_code_data>` and `<evidence_data>` blocks and passes the authoritative deterministic assessment.
- `src/llm/parseAnalysisResponse.js` rejects malformed JSON, extra fields, mismatched `severity`, unsupported `evidenceUsed` IDs, and escalated `confidence`.
- **Critical separation:** Gemini's `codeExample` is strictly **illustrative**. `src/fixes/applyApprovedPatches.js` and `src/fixes/applyFinalPatches.js` **never** execute or apply `codeExample`. Only an explicitly mapped literal `matchedCode -> proposedReplacement` inside a `confirmed`, `effective`, developer-`approved` proposal can be patched.

## 4. Proposal, Patching, Verification, and Final Application Flow

```mermaid
flowchart TD
  A["proposals command\ncreateFixProposal.js"] --> B{"Safe literal mapping &\nconfirmed & effective?"}
  B -- Yes --> C["status: pending\n(.upgradeguard-data/proposals.json)"]
  B -- No --> D["status: needs_review\n(explicit reviewReasons)"]
  C --> E["approve / reject"]
  D --> F["approve --reviewed / reject"]
  E --> G["apply-approved\ncreateIsolatedWorkingCopy()"]
  F --> G
  G --> H["Exact-once literal patch\n+ re-read verification\n+ .upgradeguard-patch-report.json"]
  H --> I["verify\n2 separate verification copies"]
  I --> J["Baseline copy (unpatched)\nexact --source Node.js"]
  I --> K["Candidate copy (Step 9 patched)\nexact --target Node.js"]
  J --> L{"compareRuntimeOutcomes()"}
  K --> L
  L -- "PASS only" --> M["apply-final --confirm\nre-verify manifest, store, SHA-256"]
  L -- "REGRESSION / EXISTING_FAILURE /\nIMPROVED / INCONCLUSIVE" --> N["Blocked (original untouched)"]
  M --> O["Verified SHA-256 backup\n(.upgradeguard-data/backups/)"]
  O --> P["Atomic temp-file + fs.rename\n+ post-apply SHA-256 verify"]
  P -- Error / mismatch --> Q["rollbackFromBackup()\n+ hash-verified restore"]
```

## 5. Data Storage Boundaries

All UpgradeGuard state is stored strictly inside UpgradeGuard's own gitignored `.upgradeguard-data/` directory—never inside scanned target projects:

- `.upgradeguard-data/proposals.json` — persisted proposals and developer decisions.
- `.upgradeguard-data/workspaces/` — Step 9 isolated patched working copies (plus `.upgradeguard-patch-report.json`).
- `.upgradeguard-data/patch-reports/` — Step 9 JSON patch reports.
- `.upgradeguard-data/verification/` — Step 10 isolated baseline and candidate verification copies.
- `.upgradeguard-data/runtime-reports/` — Step 10 JSON runtime verification reports.
- `.upgradeguard-data/backups/` — Step 11 pre-modification backups and `manifest.json`.
- `.upgradeguard-data/final-reports/` — Step 11 JSON final application reports.
