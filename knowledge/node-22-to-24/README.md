# Node.js 22 → 24 Knowledge Base

This directory stores verified, official Node.js migration records used by UpgradeGuard's RAG pipeline.

## Included Records

| Rule ID | API | Status in Node.js 24 | Official Source |
| --- | --- | --- | --- |
| `DEP0100` | `process.assert()` | Doc-only v0.3.7; runtime v10.0.0; EOL/removed v23.0.0 | https://nodejs.org/api/deprecations.html#DEP0100 |
| `DEP0178` | `dirent.path` | Doc-only v18.20.0/v20.12.0/v21.5.0; runtime v23.0.0; EOL/removed v24.0.0 | https://nodejs.org/api/deprecations.html#DEP0178 |
| `DEP0176` | `fs.F_OK`, `fs.R_OK`, `fs.W_OK`, `fs.X_OK` | Doc-only v20.8.0; runtime v24.0.0 (**not removed** in v24; EOL in v25.0.0) | https://nodejs.org/api/deprecations.html#DEP0176 |
| `DEP0194` | HTTP/2 priority signaling | Doc-only v22.17.0 (backported to v20.19.6); EOL/removed v24.2.0 | https://nodejs.org/api/deprecations.html#DEP0194 |

## Why Only Four Records?

A fifth candidate (`DEP0180` – `fs.Stats` constructor) was researched, but its official documentation shows it became a runtime deprecation in Node.js `v22.0.0` (already active in Node.js 22), and this step does not modify the AST scanner. Only records backed by verified Node.js 22 → 24 evidence and matching scanner rules are included here.

## Local Vector Store

Persisted ChromaDB database files are stored under `knowledge/chroma-data/` and excluded from version control via `.gitignore`. The structured JSON records under `records/` remain tracked in Git.
