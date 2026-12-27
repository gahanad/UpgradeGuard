# Phase 17: Targeted Positive Holdout Validation Report

- **Generated:** 2026-12-27T12:02:04.353Z
- **Node.js Runtime:** v24.18.0
- **Frozen Git HEAD:** `d3b669609483d13b657a6912f41b6da2ec169840`
- **Repositories:** 5 (0 overlap with Phase 14 or Phase 16)
- **Source files scanned:** 48 (parse errors: 0)
- **Labeled examples:** 64 (37 positive, 22 negative, 5 ambiguous)
- **Raw scanner findings:** 34 (32 confirmed, 2 potential, 0 unmatched)

> [!IMPORTANT]
> **Provenance Transparency:** 4 files come from **real production OSS pre-fix commits** (`prettier/prettier`, `aziontech/lib`, `react/create-react-app`, `postmanlabs/newman`), and 44 files come from **`nodejs/userland-migrations`** (official MIT-licensed Node.js codemod test fixtures — distinct from `nodejs/node` and `nodejs/undici`). Results are NOT combined across phases.

## 1. Per-Rule Metrics (Confirmed-Only)

| Rule | Examples | Pos | Neg | Amb | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DEP0178 | 13 | 8 | 5 | 0 | 5 | 0 | 5 | 3 | 100.0% | 62.5% | 76.9% | 2 | 0 |
| DEP0100 | 16 | 5 | 6 | 5 | 5 | 0 | 6 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| DEP0194 | 11 | 6 | 5 | 0 | 4 | 0 | 5 | 2 | 100.0% | 66.7% | 80.0% | 0 | 0 |
| DEP0176 | 24 | 18 | 6 | 0 | 18 | 0 | 6 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| **OVERALL** | **64** | **37** | **22** | **5** | **32** | **0** | **22** | **5** | **100.0%** | **86.5%** | **92.8%** | **2** | **0** |

## 2. Comparison Across All 5 Separate Datasets (Not Combined)

| Phase / Dataset | Kind | Examples (Pos/Neg/Amb) | TP | FP | TN | FN | Precision | Recall | F1 | Pot on Pos | Pot on Neg |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Phase 12 baseline (synthetic) | dev/synthetic | 30 (13/17/0) | 9 | 2 | 15 | 4 | 81.8% | 69.2% | 75.0% | 1 | 3 |
| Phase 14 original (real-world) | eval (pre-tune) | 71 (27/44/0) | 24 | 0 | 44 | 3 | 100.0% | 88.9% | 94.1% | 3 | 37 |
| Phase 15 tuned (same real-world) | dev/tuned | 71 (27/44/0) | 26 | 0 | 44 | 1 | 100.0% | 96.3% | 98.1% | 1 | 7 |
| Phase 16 holdout (11 new repos) | negative holdout | 25 (0/25/0) | 0 | 0 | 25 | 0 | N/A | N/A | N/A | 0 | 12 |
| Phase 17 targeted positive holdout | positive holdout | 64 (37/22/5) | 32 | 0 | 22 | 5 | 100.0% | 86.5% | 92.8% | 2 | 0 |

## 3. False Positives

None (0 confirmed false positives).

## 4. False Negatives (Missed Confirmed Detections)

- **PH-DEP0178-P2** (`aziontech-lib/packages/builder/src/polyfills/azion/storage/context/storage.context.js:95`, `DEP0178`, actual: `potential`): file.path inside entries.filter(...).map((file) => ...) where entries comes from fs.promises.readdir(..., { withFileTypes: true, recursive: true }).
- **PH-DEP0178-P5** (`userland-migrations/recipes/dirent-path-to-parent-path/tests/03/input.js:6`, `DEP0178`, actual: `no_detection`): Destructured path property from fs.Dirent inside fs.readdir callback dirents.forEach().
- **PH-DEP0178-P8** (`userland-migrations/recipes/dirent-path-to-parent-path/tests/06/input.js:8`, `DEP0178`, actual: `potential`): dirent.path inside chained dirents.filter(...).map(...).
- **PH-DEP0194-P2** (`userland-migrations/recipes/http2-priority-signaling/tests/case2-request-priority/input.js:5`, `DEP0194`, actual: `no_detection`): priority option placed inside the first headers/options argument of session.request().
- **PH-DEP0194-P5** (`userland-migrations/recipes/http2-priority-signaling/tests/case5-dynamic-import/input.mjs:5`, `DEP0194`, actual: `no_detection`): priority setting in session.settings() via dynamic import('node:http2').then((http2) => ...).

## 5. Parse Errors

None (0 parse errors).

## 6. Unmatched Findings

None (0 unmatched findings).

## 7. Repository Manifest

- **prettier/prettier** (`PR #17633 base` @ `1652973553677de297782643ca0263f6331eb0d3`, MIT, `production-oss-prefix`): rules `DEP0178`
- **aziontech/lib** (`PR #527 base` @ `c173d701e9fe8e95056965781877230dbe2e0dfa`, MIT, `production-oss-prefix`): rules `DEP0178`
- **react/create-react-app** (`PR #17290 base` @ `6254386531d263688ccfa542d0e628fbc0de0b28`, MIT, `production-oss-prefix`): rules `DEP0176`
- **postmanlabs/newman** (`PR #3360 base` @ `942d1390f81ee4e2cb7d84913b181d5dafe8b2cc`, Apache-2.0, `production-oss-prefix`): rules `DEP0176`
- **nodejs/userland-migrations** (`main` @ `96ef5a13424581c5bf95d5dd101af37f0994bd16`, MIT, `official-codemod-fixture`): rules `DEP0178, DEP0100, DEP0194, DEP0176`
