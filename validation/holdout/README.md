# Phase 16: Independent Holdout Validation

This directory contains an independent, unseen holdout evaluation of UpgradeGuard's frozen scanner against **11 open-source Node.js repositories** (23 `.js` files) with **zero overlap** with Phase 14 repositories.

## Structure
- `sources/repositories.json` — Pinned commit hashes, licences, selection rationale, and frozen SHA-256 implementation hashes.
- `sources/<repo-id>/` — Unmodified source files downloaded from GitHub at pinned commits.
- `ground-truth/labels.json` — Independently authored ground-truth labels (`positive`, `negative`, `ambiguous`) created before running the scanner.
- `runEvaluation.js` — Evaluation script invoking the frozen scanner without modifying production code.
- `results/scanner-output.json` — Raw scanner findings, parse errors, unmatched findings, and per-example comparisons.
- `reports/evaluation-report.json` — Machine-readable evaluation report and phase comparison.
- `reports/EVALUATION_REPORT.md` — Human-readable report.

## Reproducing the Evaluation
```powershell
& "C:\nvm\v24.18.0\node.exe" validation/holdout/runEvaluation.js
```

No external repository dependencies are installed or executed.
