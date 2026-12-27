# UpgradeGuard — Phase 20 Pre-Change Audit Report

**Audit Date:** 2026-12-27  
**Audited Commit:** `8f71372` (`main`)  
**Scope:** Read-only repository inspection prior to Phase 20 polish, documentation, and minimal hardening edits.

## 1. Repository & Module Inventory

- **Runtime requirement:** `package.json` specifies `"type": "module"`, `"engines": { "node": ">=22.0.0" }`, `"private": true`.
- **Dependencies (all actively used; none redundant):**
  - `acorn` (`^8.19.2`) — AST parsing in `src/scanner/parseFile.js`
  - `chromadb` (`^3.5.0`) — local vector DB client in `src/rag/chromaClient.js`
  - `@chroma-core/default-embed` (`^0.1.9`) — local MiniLM embeddings
  - `@google/genai` (`^3.12.0`) — Gemini Interactions API in `src/llm/geminiProvider.js`
  - `dotenv` (`^18.0.10`) — lazy `.env` loading in `src/llm/env.js`
- **CLI Commands (`src/cli/index.js`):** 8 implemented commands (`scan`, `analyze`, `proposals`, `approve`, `reject`, `apply-approved`, `verify`, `apply-final`). No single-command orchestrator exists.
- **Knowledge Base (`knowledge/node-22-to-24/records/`):** 4 verified JSON records (`DEP0100`, `DEP0176`, `DEP0178`, `DEP0194`).
- **Tests (`tests/*.test.js`):** 13 test files scoped explicitly in `package.json` (`"test": "node --test tests/*.test.js"`) so `validation/` fixtures are not executed.
- **Historical Validation Artifacts (preserved untouched):** `validation/scanner/`, `validation/real-world/`, `validation/holdout/`, `validation/positive-holdout/`, `validation/phase18-reevaluation/`, `validation/e2e/`.
- **License:** No `LICENSE` file exists (not created without explicit owner choice).

## 2. Findings Identified

### A. Documentation Gaps
| ID | Severity | Finding |
| --- | --- | --- |
| D1 | High | Root `README.md` is severely outdated (still states *"Day 1 – Step 1 (Project Initialization)"* and claims core modules are unimplemented). |
| D2 | High | `docs/ARCHITECTURE.md` does not exist. |
| D3 | High | `docs/SECURITY_REVIEW.md` does not exist. |
| D4 | Medium | `package.json` `rag:serve` uses Windows path `.venv\Scripts\chroma.exe`; POSIX startup command is undocumented. |
| D5 | Low | `formatProposalsList()` prints `node src/cli/index.js approve ...`, while CLI help prints `npm start -- approve ...`. |

### B. CLI & Configuration Validation Gaps
| ID | Severity | Finding |
| --- | --- | --- |
| C1 | Medium | `parseVerifyArgs()` silently ignores invalid `--timeout-ms` (`NaN`) and passes negative/zero values to `runProcess()`, which disables execution timeouts when `timeoutMs <= 0`. |
| C2 | Medium | CLI flag parsers (`parseTargetAndFlags`, `parseDecisionArgs`, `parseVerifyArgs`, `parseApplyFinalArgs`) silently ignore unknown `--*` flags and empty `--flag=` values. |
| C3 | Medium | CLI `analyze` and `proposals` do not reject unrecognized `--source` / `--target` version strings before starting analysis. |
| C4 | Medium | CLI does not perform a friendly Node.js `>=22.0.0` startup check. |
| C5 | Medium | Top-level CLI error output (`Command "<cmd>" failed: <msg>`) does not consistently guide the user on what failed, why, and what to do next (missing path, ChromaDB offline, missing API key, invalid proposal ID/state, Node runtime missing). |
| C6 | Low | `src/rag/ingestKnowledge.js` and `src/rag/retrieveKnowledge.js` print raw errors without actionable ChromaDB startup hints. |
| C7 | Low | `src/llm/geminiProvider.js` does not reject the unmodified `.env.example` placeholder (`your_gemini_api_key_here`) prior to sending a network request. |

### C. Security Weaknesses & Defense-in-Depth Findings
| ID | Severity | Location | Finding |
| --- | --- | --- | --- |
| S1 | Medium | `src/fixes/createFixProposal.js:42` | `readSourceLineSnippet()` uses `path.resolve(baseDir, filePath)` without containment or symlink validation before reading a file. |
| S2 | Medium | `src/core/analyzeProject.js:26` | `getSourceContext()` uses `path.resolve(rootDir, finding.filePath)` without containment verification before reading lines for LLM context. |
| S3 | Medium | `src/fixes/backupManager.js:128-129` | `rollbackFromBackup()` joins `entry.backupRelativePath` and resolves `relPath` without containment checks against `backupDir` and `originalProjectDir`. |
| S4 | Medium | `src/runner/verifyRuntime.js:43` | `buildRuntimeEnv()` forwards all of `process.env`, including UpgradeGuard credential variables (`GEMINI_API_KEY`, `LLM_API_KEY`, `EMBEDDING_API_KEY`) if present in the parent shell environment. |
| S5 | Low | `src/dependencies/checkDependencies.js:313` | `path.join(nodeModulesPath, ...dep.name.split('/'), 'package.json')` does not verify containment within `node_modules` if a crafted `package.json` contains `..` in a dependency name. |
| S6 | Info | `src/runner/verifyRuntime.js` / `processRunner.js` | **No OS-level sandboxing.** Verification commands and opted-in lifecycle scripts execute with the invoking user's privileges. On POSIX, `SIGTERM` targets only the child PID rather than a process group. |
| S7 | Info | `src/fixes/proposalStore.js` | Local JSON store has no file locking for concurrent CLI executions. |
| S8 | Info | `src/fixes/applyApprovedPatches.js:576` | Silent `catch {}` when persisting `.upgradeguard-patch-report.json` could cause `apply-final` to fail later with a missing-manifest error. |
| S9 | Info | `src/fixes/applyFinalPatches.js:343` | SHA-256 stale-source check runs when `originalFileHashes[file]` is present; an incomplete manifest without that key falls back to line/snippet checks. |
| S10 | Info | `src/scanner/scanProject.js` | No max file size or max file count cap (potential resource exhaustion on huge repositories). |
| S11 | Info | Windows symlink testing | `fs.symlink()` creation requires Developer Mode or elevated privileges on Windows (`EPERM` observed in Phase 19 `E2E-16`). |

### D. Confirmed Strengths
- `.gitignore` excludes `node_modules/`, `.env`, `.env.*` (except `.env.example`), `knowledge/chroma-data/`, `.upgradeguard-data/`, `.venv/`, logs, and temp directories.
- `.env.example` contains placeholder values only.
- `src/llm/env.js` loads `.env` only when `--ai` is enabled, uses `override: false`, `quiet: true`, and never logs values.
- `src/llm/geminiProvider.js` redacts API keys via `redactSecret()` and enforces timeouts and bounded retries.
- `src/llm/buildAnalysisPrompt.js` isolates untrusted source code and documentation inside XML tags with explicit prompt-injection resistance instructions.
- `src/llm/parseAnalysisResponse.js` enforces strict JSON schema validation, rejects extra fields, locks `severity` to the scanner, prevents `confidence` escalation without evidence, and rejects fabricated `evidenceUsed` IDs.
- `src/fixes/applyApprovedPatches.js` and `src/fixes/applyFinalPatches.js` enforce exact-once literal replacement, never execute Gemini `codeExample`, reject traversal/absolute/null-byte/symlink paths via `lstat` + `realpath`, verify UTF-8, verify backups by SHA-256 before atomic temp-file/rename writes, and roll back on post-apply verification failure.
- `src/runner/processRunner.js` uses `spawn` with `shell: false`, caps captured stdout/stderr (2 MB), validates `cwd` against `workspaceRoot`, and runs `npm ci --ignore-scripts` by default.
