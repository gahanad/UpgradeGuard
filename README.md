# UpgradeGuard – Upgrade Impact Checker

UpgradeGuard helps developers assess, review, test, and cautiously apply code changes when upgrading JavaScript/Node.js projects from **Node.js 22** to **Node.js 24**.

> **Important:** UpgradeGuard does **not** guarantee full Node.js compatibility. AI-generated explanations and examples are advisory only and are **never** automatically trusted or applied. Modifying the original project requires explicit developer approval, an isolated `PASS` runtime verification report, a verified SHA-256 backup, and `--confirm`.

---

## 1. Problem Statement

Upgrading a production Node.js codebase across major versions (such as Node.js 22.19.0 → 24.18.0) introduces subtle risks:

- APIs removed in specific minor/patch releases (e.g., `DEP0194` removed in Node.js `24.2.0`, not `24.0.0`).
- Runtime deprecations that emit warnings without breaking execution (e.g., `DEP0176` in Node.js `24.0.0`).
- Generic property names (like `.path` or `.priority`) that cause false positives in naive regex searches.
- Unverified automated code edits that silently break working applications or overwrite uncommitted developer changes.

## 2. Why UpgradeGuard Is Useful

UpgradeGuard separates static evidence, documentation grounding, AI explanation, human approval, and runtime execution into explicit, auditable stages:

- **Static first:** Scans `.js`, `.mjs`, and `.cjs` files with Acorn AST parsing—never executing target code during inspection.
- **Evidence-grounded:** Retrieves verified official Node.js deprecation records from a local ChromaDB vector database.
- **Deterministic compatibility assessment:** Uses exact semver comparison rather than letting an LLM decide whether a removal applies.
- **Human-in-the-loop:** Only developer-approved literal replacements are applied—first to an isolated working copy, then tested under exact Node.js versions, and only then applied to the original project with backups and rollback.

## 3. Key Features

- **AST-based JavaScript scanner** (`src/scanner/`, `src/plugins/node/nodeRules.js`) with lexical scope tracking, alias/callback/dynamic-import provenance, and 4 verified rules:
  - `DEP0178` — `fs.Dirent.prototype.path` (removed in `24.0.0`)
  - `DEP0100` — `process.assert()` (removed in `23.0.0`)
  - `DEP0194` — HTTP/2 priority signaling APIs/options (removed in `24.2.0`)
  - `DEP0176` — Direct `fs.F_OK` / `fs.R_OK` / `fs.W_OK` / `fs.X_OK` (runtime-deprecated in `24.0.0`, **not removed** in Node.js 24)
- **Advisory dependency checker** (`src/dependencies/checkDependencies.js`) inspecting `package.json`, `package-lock.json`, and `node_modules` metadata without installing or executing packages.
- **Local RAG knowledge base** (`src/rag/`, `knowledge/node-22-to-24/`) backed by ChromaDB and local `@chroma-core/default-embed` MiniLM embeddings.
- **Provider-independent LLM layer** (`src/llm/`) currently implementing Gemini via `@google/genai` with strict JSON schema validation, prompt-injection delimiters, and key redaction.
- **Four-concept assessment model** (`src/core/assessFinding.js`) keeping **detection confidence**, **lifecycle status**, **target applicability**, and **upgrade impact** strictly independent.
- **Fix proposal & approval store** (`src/fixes/proposalStore.js`) persisted under `.upgradeguard-data/proposals.json` (never inside scanned projects).
- **Safe isolated working-copy patching** (`src/fixes/workingCopy.js`, `src/fixes/applyApprovedPatches.js`) with path-traversal, symlink, binary/UTF-8, exact-once, and stale-source guards.
- **Isolated dual-runtime verification** (`src/runner/`) comparing baseline (source Node.js) vs candidate (target Node.js) using explicit nvm executables with `--ignore-scripts` by default.
- **Final application with verified backup & rollback** (`src/fixes/backupManager.js`, `src/fixes/applyFinalPatches.js`).

### Understanding Output Categories

UpgradeGuard intentionally distinguishes five concepts so outputs are never overstated:

| Category | Meaning | Trust / Safety Level |
| --- | --- | --- |
| **Confirmed finding** | Static AST scanner established API provenance (e.g., `fs.F_OK` from `node:fs`). | High structural certainty; still check runtime applicability. |
| **Potential finding** | Pattern matched, but receiver type could not be statically proven (e.g., unknown `obj.path`). | Needs human review; never auto-approved. |
| **AI explanation** | Optional Gemini output grounded in retrieved official docs and validated against a strict JSON schema. | **Advisory only.** Illustrative `codeExample` is never executed or applied. |
| **Developer-approved fix** | A proposal explicitly transitioned to `approved` via `approve <proposal-id>`. | Eligible for isolated working-copy patching only. |
| **Runtime-verified patch** | An approved working-copy patch whose tests achieved `PASS` on both exact source and target Node.js runtimes. | Eligible for `apply-final --confirm` after stale-source and backup checks. |

## 4. Architecture Overview

```mermaid
flowchart LR
  CLI["CLI (src/cli/index.js)"] --> Core["Core Orchestrator (analyzeProject.js)"]
  Core --> Scanner["Acorn AST Scanner"]
  Scanner --> Rules["Node.js Rules (DEP0100, DEP0176, DEP0178, DEP0194)"]
  Core --> Deps["Dependency Checker (Advisory)"]
  Core --> RAG["ChromaDB RAG (Local MiniLM Embeddings)"]
  Core --> Assess["Deterministic 4-Concept Assessment"]
  Core --> LLM["Gemini Provider (Optional --ai)"]
  LLM --> Validate["Strict JSON Schema Validator"]
  Core --> Proposals["Proposal Store (.upgradeguard-data/)"]
  Proposals --> WorkCopy["Isolated Working-Copy Patcher"]
  WorkCopy --> Runner["Dual-Runtime Verifier (nvm)"]
  Runner --> Final["Final Apply + SHA-256 Backup & Rollback"]
```

For full component and sequence diagrams, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).  
For security boundaries and limitations, see [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md).

## 5. Complete Workflow

UpgradeGuard runs as explicit step-by-step CLI commands (there is no single-command auto-apply orchestrator):

1. `scan` — Fast static AST inspection only.
2. `analyze` — Scanner + advisory dependency check + ChromaDB RAG (+ optional `--ai` Gemini explanations).
3. `proposals` — Generate reviewable fix proposals into `.upgradeguard-data/proposals.json`.
4. `approve` / `reject` — Record developer decisions (no project files touched).
5. `apply-approved` — Copy the project to an isolated workspace and apply **only** approved literal patches.
6. `verify` — Copy original (baseline) and patched working copy (candidate) into separate verification folders and execute tests under exact source and target Node.js versions.
7. `apply-final` — Verify the `PASS` runtime report, Step 9 patch manifest, current approvals, and SHA-256 hashes; preview changes without `--confirm`; with `--confirm`, create a verified backup, apply atomically, verify post-write hashes, and roll back on failure.

## 6. Technology Stack

- **Runtime:** Node.js `>=22.0.0` (ES Modules)
- **AST Parsing:** `acorn` (`^8.19.2`)
- **Vector Store:** Local ChromaDB server (Python CLI in `.venv/`) + `chromadb` JS client (`^3.5.0`)
- **Embeddings:** `@chroma-core/default-embed` (`^0.1.9`, local 384-dim MiniLM)
- **LLM SDK:** `@google/genai` (`^3.12.0`, Interactions API)
- **Config Loading:** `dotenv` (`^18.0.10`)
- **Testing:** Node.js built-in test runner (`node --test tests/*.test.js`)

## 7. Prerequisites

- **Node.js `>=22.0.0`** to run UpgradeGuard.
- **Exact Node.js runtimes** for `verify` (e.g., `22.19.0` and `24.18.0`) managed via `nvm-windows` (Windows) or `nvm` (macOS/Linux). UpgradeGuard never changes your globally active Node.js version.
- **Python 3.10+** (for running the local ChromaDB CLI server).
  - *Windows x64 note:* The npm `chromadb` package's bundled CLI binary targets ARM64 only (`Unsupported Windows architecture: x64`). Use a Python virtual environment (`.venv`) instead.
- **Gemini API key** (optional; required only when passing `--ai` or running `npm run llm:test`).

## 8. Installation

```bash
git clone https://github.com/gahanad/UpgradeGuard.git
cd UpgradeGuard
npm ci
```

Install exact Node.js runtimes if you plan to run `verify`:

```bash
nvm install 22.19.0
nvm install 24.18.0
```

## 9. Environment Configuration

Copy the placeholder template to `.env` (`.env` is gitignored):

```powershell
# Windows PowerShell
Copy-Item .env.example .env
```

```bash
# macOS / Linux
cp .env.example .env
```

Supported variables (see [.env.example](.env.example)):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Only for `--ai` / `llm:test` | *(none)* | Google Gemini API key (placeholder rejected). |
| `GEMINI_MODEL` | No | `gemini-3.8-flash` | Gemini model override. |
| `GEMINI_TIMEOUT_MS` | No | `25000` | Per-request timeout for Gemini API calls. |
| `GEMINI_MAX_RETRIES` | No | `1` | Bounded retry count for Gemini API calls. |
| `CHROMA_HOST` | No | `127.0.0.1` | Local ChromaDB server host. |
| `CHROMA_PORT` | No | `8000` | Local ChromaDB server port. |
| `CHROMA_SSL` | No | `false` | Use HTTPS for ChromaDB connection. |
| `CHROMA_TIMEOUT_MS` | No | `15000` | Timeout for local ChromaDB operations. |
| `NVM_HOME` | No | `C:\nvm` (win32) / `~/.nvm` (POSIX) | Override nvm directory for `verify`. |

UpgradeGuard never prints API keys in logs and strips `GEMINI_API_KEY`, `LLM_API_KEY`, and `EMBEDDING_API_KEY` from `verify` child process environments.

## 10. ChromaDB Setup

Create a project-local Python virtual environment and install `chromadb`:

```powershell
# Windows PowerShell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install chromadb
```

```bash
# macOS / Linux
python3 -m venv .venv
.venv/bin/python -m pip install chromadb
```

Start the local ChromaDB server (keep this terminal open):

```powershell
# Windows (uses package.json script)
npm run rag:serve
```

```bash
# macOS / Linux
.venv/bin/chroma run --path ./knowledge/chroma-data --host 127.0.0.1 --port 8000
```

Verify readiness (in a second terminal) and ingest the 4 curated knowledge records:

```bash
curl http://127.0.0.1:8000/api/v2/heartbeat
npm run rag:ingest
```

Optional test query:

```bash
npm run rag:query -- DEP0178
```

## 11. Gemini Setup (Optional)

Gemini is **optional**—`scan`, `analyze --no-ai`, `proposals --no-ai`, `apply-approved`, `verify`, and `apply-final` work without an API key.

To enable `--ai`:
1. Set `GEMINI_API_KEY` in your local `.env` file (replace `your_gemini_api_key_here`).
2. Optionally override `GEMINI_MODEL` (defaults to `gemini-3.8-flash`).
3. Verify connectivity:

```bash
npm run llm:test
```

## 12. CLI Commands

Run `npm start -- --help` at any time to display full command help.

| Command | Purpose | Modifies Original Project? |
| --- | --- | --- |
| `npm start -- scan <dir>` | Static AST scan only (no ChromaDB, no LLM). | No |
| `npm start -- analyze <dir> [--ai \| --no-ai] [--source <v>] [--target <v>] [--debug]` | Scan + dependencies + RAG (+ optional AI). | No |
| `npm start -- proposals <dir> [--ai \| --no-ai] [--source <v>] [--target <v>] [--debug]` | Generate proposals in `.upgradeguard-data/proposals.json`. | No |
| `npm start -- approve <proposal-id> [--reviewed] [--note "<reason>"]` | Record approval (`--reviewed` required for `needs_review`). | No |
| `npm start -- reject <proposal-id> [--note "<reason>"]` | Record rejection. | No |
| `npm start -- apply-approved <dir>` | Apply approved literal patches to an isolated working copy. | No |
| `npm start -- verify <dir> --working-copy <copy> --source <x.y.z> --target <x.y.z> [opts]` | Run baseline vs candidate tests in separate copies. | No |
| `npm start -- apply-final <dir> --working-copy <copy> --runtime-report <json> [--patch-report <json>] [--confirm]` | Plan (without `--confirm`) or apply verified patches with backup & rollback. | **Yes, only with `--confirm`** |

Additional flags for `verify`:
- `--test-command "<cmd>"` — Explicit command (shell operators `; & | \` $ < >` rejected).
- `--script <name>` — Run a specific `package.json` script (e.g., `test:unit`).
- `--allow-scripts` — Opt in to npm lifecycle scripts during `npm ci` (disabled by default via `--ignore-scripts`).
- `--allow-npm-install` — Permit non-reproducible `npm install` when `package-lock.json` is missing.
- `--timeout-ms <ms>` — Positive integer command timeout (default `60000`; `0` and negative values are rejected).

## 13. Example Upgrade Workflow

```bash
# 1. Quick static scan (no external services required)
npm start -- scan ./fixtures/sample-project

# 2. Full analysis with RAG evidence (and optional --ai for Gemini explanations)
npm start -- analyze ./fixtures/sample-project --source 22.19.0 --target 24.18.0 --no-ai

# 3. Generate reviewable fix proposals
npm start -- proposals ./fixtures/sample-project --source 22.19.0 --target 24.18.0 --no-ai

# 4. Approve a specific proposal ID (adds --reviewed only after inspecting needs_review reasons)
npm start -- approve prop-0123456789ab --note "Reviewed replacement"

# 5. Apply approved patches to an isolated working copy under .upgradeguard-data/workspaces/
npm start -- apply-approved ./fixtures/sample-project

# 6. Verify runtime behavior across exact Node.js versions (requires nvm runtimes + test script)
npm start -- verify ./fixtures/sample-project \
  --working-copy .upgradeguard-data/workspaces/<copy-folder> \
  --source 22.19.0 \
  --target 24.18.0

# 7. Preview final application (no files modified)
npm start -- apply-final ./fixtures/sample-project \
  --working-copy .upgradeguard-data/workspaces/<copy-folder> \
  --runtime-report .upgradeguard-data/runtime-reports/<runtime-report>.json

# 8. Apply verified patches to the original project with SHA-256 backup
npm start -- apply-final ./fixtures/sample-project \
  --working-copy .upgradeguard-data/workspaces/<copy-folder> \
  --runtime-report .upgradeguard-data/runtime-reports/<runtime-report>.json \
  --confirm
```

Example `scan` output format:

```text
UpgradeGuard Scan Report (Node.js 22 -> 24)
==========================================
Target:        ...\fixtures\sample-project
Files scanned: 4
Rules applied: DEP0178, DEP0100, DEP0194, DEP0176
Findings:      ...
```

## 14. Runtime Verification Explanation

`verify` creates **two separate verification copies** inside `.upgradeguard-data/verification/`:
- **Baseline copy** (copied from the original unpatched project) executed on the exact `--source` Node.js binary.
- **Candidate copy** (copied from the Step 9 patched working copy) executed on the exact `--target` Node.js binary.

Possible outcomes:
- `PASS` — Both baseline and candidate exited with code `0` (required for `apply-final`).
- `REGRESSION` — Baseline passed (`0`), candidate failed (non-zero).
- `EXISTING_FAILURE` — Both baseline and candidate failed.
- `IMPROVED` — Baseline failed, candidate passed.
- `INCONCLUSIVE` — Missing runtime, missing test script, missing lockfile without opt-in, install failure, crash, or timeout.

## 15. Backup and Rollback Behaviour

Before `apply-final --confirm` modifies any file:
1. All target files are checked for exact-once matching and SHA-256 agreement with the Step 9 manifest (blocks stale sources or post-verification developer edits).
2. Original file contents and hashes are written to a unique directory under `.upgradeguard-data/backups/backup-<timestamp>-<id>/` and re-read to verify SHA-256 equality before any write occurs.
3. Modified files are written via temporary files and renamed into place (`fs.rename`), then re-read and hash-verified.
4. If any write or post-application verification fails, all modified files are restored from backup and hash-verified.

## 16. Limitations

- **Four rules only:** Currently detects `DEP0100`, `DEP0176`, `DEP0178`, and `DEP0194` (not the full Node.js 22 → 24 changelog).
- **Static analysis scope:** Uses conservative AST provenance—dynamic property access, complex cross-file type flow, and runtime-generated code can produce false negatives or `potential` warnings.
- **No OS-level sandboxing:** `verify` executes target test scripts (and opted-in lifecycle scripts) under the invoking user's permissions.
- **Manual multi-step CLI:** There is no single-command end-to-end orchestrator.
- **No compatibility guarantee:** Passing a test suite does not guarantee absence of production bugs.
- **Windows symlinks:** Symlink creation tests require Developer Mode or elevated privileges (`EPERM` skipped in Phase 19 `E2E-16`).
- **Proposal store concurrency:** `.upgradeguard-data/proposals.json` has no file lock for simultaneous CLI writers.
- **No license file yet:** The repository owner has not yet selected a license.

## 17. Testing Instructions

Start local ChromaDB first so RAG tests pass (for isolated tests, you can use port `8001` via `CHROMA_PORT=8001`), verify `/api/v2/heartbeat`, then run:

```bash
npm test
```

`package.json` explicitly scopes `npm test` to `node --test tests/*.test.js` so historical fixtures under `validation/` are never executed.

Existing validation suites and reports live under:
- `validation/scanner/` (Phase 12–13 synthetic dataset)
- `validation/real-world/` (Phase 14–15 pinned OSS dataset)
- `validation/holdout/` (Phase 16 independent negative holdout)
- `validation/positive-holdout/` (Phase 17 targeted positive holdout)
- `validation/phase18-reevaluation/` (Phase 18 re-evaluation)
- `validation/e2e/` (Phase 19 end-to-end workflow validation)
- `validation/release-readiness/` (Phase 20 audit & release-readiness reports)

## 18. Troubleshooting

- **`Unsupported Windows architecture: x64` from `chroma`:** Do not invoke the npm `chromadb` CLI binary on Windows x64; install and run `chromadb` via Python `.venv` as shown in Section 10.
- **`ChromaDB` connection refused / timeout:** Start `npm run rag:serve` (Windows) or `.venv/bin/chroma run ...` (POSIX) and confirm `http://127.0.0.1:8000/api/v2/heartbeat` responds before running `analyze`, `rag:ingest`, or `npm test`.
- **`Missing or placeholder GEMINI_API_KEY`:** Replace `your_gemini_api_key_here` in `.env`, or pass `--no-ai`.
- **`Node.js <version> executable was not found`:** Install the exact version with `nvm install 22.19.0` / `nvm install 24.18.0`, or set `NVM_HOME`.
- **`Missing package-lock.json` during `verify`:** Generate a lockfile in the target project first, or explicitly pass `--allow-npm-install` only if non-reproducible installs are acceptable.
- **`Stale source` in `apply-approved` / `apply-final`:** Target files changed since proposal creation or verification; re-run `proposals`, review, `apply-approved`, and `verify`.

## 19. Future Improvements

- Additional verified Node.js 22 → 24 (and 24 → 26) deprecation rules backed by official docs.
- Optional container / OS-level sandbox backend for runtime verification.
- Fallback LLM provider (e.g., Groq) using the existing provider-independent `src/llm/llmProvider.js` contract.
- File locking on `.upgradeguard-data/proposals.json`.
- Project license selection and CI workflow automation.
- Cross-file/TypeScript AST support for improved provenance accuracy.

## 20. Repository Structure

```text
UpgradeGuard/
├── src/
│   ├── cli/            # Command-line entry point (8 commands)
│   ├── core/           # Orchestration, exact semver, 4-concept assessment
│   ├── dependencies/   # Advisory package.json / lockfile / node_modules checker
│   ├── fixes/          # Proposals, store, working copy, patching, backup & rollback
│   ├── llm/            # Provider contract, Gemini provider, prompt builder, validator
│   ├── plugins/node/   # Node.js 22 -> 24 AST rule definitions
│   ├── rag/            # ChromaDB client, chunking, ingestion, retrieval
│   ├── reports/        # Console report formatting
│   ├── runner/         # nvm resolver, test discovery, subprocess runner, verification
│   └── scanner/        # Acorn parser, AST traversal, recursive file scanner
├── knowledge/
│   └── node-22-to-24/ # 4 curated official JSON deprecation records
├── docs/               # ARCHITECTURE.md and SECURITY_REVIEW.md
├── fixtures/           # Sample target project
├── tests/              # Unit, integration, and regression tests (npm test)
└── validation/         # Preserved Phase 12-20 evaluation datasets and reports
```
