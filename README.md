# UpgradeGuard – Upgrade Impact Checker

UpgradeGuard analyzes JavaScript/Node.js projects to identify potential compatibility issues when upgrading from **Node.js 22** to **Node.js 24**.

> **Status:** Day 1 – Step 1 (Project Initialization). Only the repository structure and baseline configuration are in place. Scanner, RAG, LLM, fix, runner, report, and CLI modules are not yet implemented.

## Project Objective

Help developers safely plan and verify Node.js runtime upgrades (starting with Node.js 22 → 24) by combining static analysis, dependency inspection, curated upgrade knowledge retrieval, and isolated verification—without executing untrusted project code during static inspection.

## Proposed Architecture

UpgradeGuard is organized as a modular pipeline with a plugin boundary so additional language or runtime upgrade plugins can be added later alongside Node.js:

```text
CLI -> Core Orchestrator -> Language Plugin (plugins/node)
                              ├── Scanner (static / AST analysis)
                              ├── Dependencies (manifest & lockfile inspection)
                              ├── RAG (knowledge retrieval from knowledge/)
                              ├── LLM (explanations & upgrade guidance)
                              ├── Fixes (proposed patches / recommendations)
                              ├── Runner (isolated verification workspaces)
                              └── Reports (structured upgrade impact output)
```

### Directory Structure

```text
UpgradeGuard/
├── src/
│   ├── core/          # Orchestration, shared interfaces, and plugin contracts
│   ├── plugins/
│   │   └── node/      # Node.js upgrade plugin (extensible to other runtimes later)
│   ├── scanner/       # Static/AST source scanning (planned)
│   ├── dependencies/  # Package dependency analysis (planned)
│   ├── rag/           # Knowledge indexing and retrieval (planned)
│   ├── llm/           # LLM provider integration (planned)
│   ├── fixes/         # Suggested fix generation (planned)
│   ├── runner/        # Isolated compatibility verification runner (planned)
│   ├── reports/       # Report generation (planned)
│   └── cli/           # Command-line entry point (planned)
├── knowledge/
│   └── node-22-to-24/ # Curated Node.js 22 -> 24 upgrade knowledge base (planned)
├── fixtures/
│   └── sample-project/# Sample target project for local testing (planned)
├── tests/
│   ├── snippets/      # Focused compatibility test snippets (planned)
│   └── evaluation/    # Evaluation cases and benchmarks (planned)
├── config/            # Project and rule configuration (planned)
├── .env.example       # Template for future LLM/embedding API credentials
├── .gitignore
├── package.json
└── README.md
```

## Planned Features (MVP)

- **Static Code Scanning:** Detect code patterns affected by Node.js 22 → 24 changes without executing target code.
- **Dependency Inspection:** Inspect `package.json` / dependency metadata for version or compatibility risks.
- **Curated Knowledge Base & RAG:** Ground findings in official documentation stored under `knowledge/node-22-to-24/`.
- **LLM-Assisted Explanations & Fixes:** Provide concise explanations and proposed code changes with clear reviewability.
- **Isolated Verification Runner:** Optionally run checks against Node.js 22 and Node.js 24 in isolated environments (e.g., containers or version-switched temporary workspaces).
- **Reporting & CLI:** Generate human- and machine-readable upgrade impact reports via a simple CLI.

## Requirements

- **Node.js:** `>=22.0.0` (ES Modules enabled via `"type": "module"`). Testing target upgrades requires access to both Node.js 22 and Node.js 24 runtimes.
- **Environment Configuration:** When RAG/LLM features are added, copy `.env.example` to `.env` and populate credentials locally. Never commit `.env` or real API keys.

## Scripts

```bash
npm start   # Planned CLI entry point (src/cli/index.js — not yet created)
npm test    # Runs Node.js built-in test runner (node --test)
```

## Security Principles

- Never execute arbitrary code from scanned target projects during static analysis.
- Keep temporary verification workspaces isolated and excluded from version control.
- Keep API keys and secrets out of source control via `.env` (gitignored).
