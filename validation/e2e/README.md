# Phase 19: End-to-End Upgrade Workflow Validation

Validates UpgradeGuard's full workflow from scanning through verified final patch application using isolated temporary copies, real Node.js `22.19.0` and `24.18.0` runtimes, an isolated ChromaDB collection (`upgradeguard_e2e_test_knowledge`), and a deterministic mocked LLM provider.

## Fixtures (`validation/e2e/fixtures/`)
- `01-single-dep0176` — Valid Node.js 22 project with `fs.F_OK` (`DEP0176`) and passing tests.
- `02-multiple-findings` — Project with `DEP0176`, `DEP0178`, and `DEP0100` for selective approve/reject testing.
- `03-clean-project` — Modern `fs.constants.F_OK` and `dirent.parentPath` project (0 findings).
- `04-failing-baseline` — Deliberately failing baseline test (`EXISTING_FAILURE`).
- `05-failing-candidate` — Passes on Node.js 22, fails on Node.js 24 (`REGRESSION`).
- `06-stale-source` — Used to verify post-verification developer edits block `apply-final`.

## Running
Start a local ChromaDB server (optional; tests needing Chroma skip cleanly if unreachable), then run:

```powershell
& "C:\nvm\v24.18.0\node.exe" validation/e2e/runE2E.js
```

Outputs are written to `validation/e2e/reports/e2e-report.json` and `validation/e2e/reports/E2E_REPORT.md`.
