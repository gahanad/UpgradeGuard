# Phase 17: Targeted Positive Holdout Validation

Contains genuine positive and negative examples for all four UpgradeGuard rules (`DEP0178`, `DEP0100`, `DEP0194`, `DEP0176`) from repositories not used in Phase 14 or Phase 16.

- `sources/repositories.json` — Pinned commit manifest and SHA-256 freeze hashes.
- `sources/` — Unmodified files from 4 production OSS pre-fix commits (`prettier`, `aziontech/lib`, `create-react-app`, `newman`) plus `nodejs/userland-migrations` official codemod fixtures (clearly tagged as `official-codemod-fixture`).
- `ground-truth/labels.json` — Labels created prior to running the frozen scanner.
- `runEvaluation.js` — Evaluation runner.
- `results/scanner-output.json` & `reports/evaluation-report.json` & `reports/EVALUATION_REPORT.md` — Outputs.

Run with:
```powershell
& "C:\nvm\v24.18.0\node.exe" validation/positive-holdout/runEvaluation.js
```
