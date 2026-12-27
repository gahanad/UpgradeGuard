# Phase 12: Scanner Validation Report

- **Generated:** 2026-12-26T19:20:28.373Z
- **Node.js Runtime:** v24.18.0
- **Dataset:** `validation/scanner/dataset/` (12 files, 30 labeled examples)
- **Ground Truth:** `validation/scanner/ground-truth/labels.json`
- **Scope:** Node.js 22.19.0 → 24.18.0 rules (`DEP0178`, `DEP0100`, `DEP0194`, `DEP0176`). Results apply **only** to this dataset.

> [!IMPORTANT]
> Primary precision, recall, and F1 metrics evaluate **confirmed detections only**. `potential` detections are **never** counted as `confirmed` true positives or false positives; they are tracked separately in the last two columns.

## 1. Dataset Summary

- **Files scanned:** 12 (parse errors: 0)
- **Total labeled examples:** 30
- **Genuine positive examples:** 13
- **Negative examples (lookalikes, modern code, comments/strings):** 17
- **Raw scanner findings emitted:** 15 (unmatched extra findings: 0)

## 2. Metrics (Confirmed-Only Primary + Potential Tracked Separately)

| Rule | Examples | Pos | Neg | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DEP0178 | 7 | 3 | 4 | 3 | 0 | 4 | 0 | 100.0% | 100.0% | 100.0% | 0 | 2 |
| DEP0100 | 8 | 3 | 5 | 3 | 0 | 5 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| DEP0194 | 7 | 3 | 4 | 3 | 0 | 4 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| DEP0176 | 8 | 4 | 4 | 4 | 0 | 4 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| **OVERALL** | **30** | **13** | **17** | **13** | **0** | **17** | **0** | **100.0%** | **100.0%** | **100.0%** | **0** | **2** |

## 3. Confirmed False Positives

None.
## 4. False Negatives (Missed Confirmed Detections)

None.
## 5. Potential Warnings on Negative Lookalikes (Tracked Separately)

- **DEP0178-N1** (`web-router.mjs:2`, `DEP0178`, `req.path`): req.path is flagged as potential because the rule has no negative type filter or allowlist excluding web request objects and emits potential for every non-Dirent .path access. *(Heuristic: DEP0178 MemberExpression visitor reports every .path property access regardless of receiver type.)*
- **DEP0178-N2** (`web-router.mjs:6`, `DEP0178`, `config.path`): config.path is flagged as potential solely because its property name is path. *(Heuristic: DEP0178 MemberExpression visitor reports every .path property access regardless of receiver type.)*

## 6. Per-Example Comparison

| ID | File:Line | Rule | Expected | Actual | Outcome | Matched Code |
| --- | --- | --- | --- | --- | --- | --- |
| DEP0178-P1 | `fs-walk.mjs:9` | DEP0178 | confirmed | confirmed | TP | `entry.path` |
| DEP0178-P2 | `fs-walk.mjs:16` | DEP0178 | confirmed | confirmed | TP | `item.path` |
| DEP0178-P3 | `fs-indirect.cjs:4` | DEP0178 | confirmed | confirmed | TP | `d.path` |
| DEP0178-N1 | `web-router.mjs:2` | DEP0178 | no_detection | potential | TN (confirmed-only) / potential warning | `req.path` |
| DEP0178-N2 | `web-router.mjs:6` | DEP0178 | no_detection | potential | TN (confirmed-only) / potential warning | `config.path` |
| DEP0178-N3 | `modern-fs.mjs:17` | DEP0178 | no_detection | no_detection | TN | — |
| DEP0178-N4 | `modern-fs.mjs:21` | DEP0178 | no_detection | no_detection | TN | — |
| DEP0100-P1 | `legacy-assert.cjs:4` | DEP0100 | confirmed | confirmed | TP | `process.assert(cond, 'flag must be true')` |
| DEP0100-P2 | `legacy-assert.mjs:4` | DEP0100 | confirmed | confirmed | TP | `proc.assert(ok)` |
| DEP0100-P3 | `assert-lookalikes.js:6` | DEP0100 | confirmed | confirmed | TP | `assertFn(ok)` |
| DEP0100-N1 | `legacy-assert.cjs:5` | DEP0100 | no_detection | no_detection | TN | — |
| DEP0100-N2 | `assert-lookalikes.js:14` | DEP0100 | no_detection | no_detection | TN | — |
| DEP0100-N3 | `assert-lookalikes.js:10` | DEP0100 | no_detection | no_detection | TN | — |
| DEP0100-N4 | `assert-lookalikes.js:1` | DEP0100 | no_detection | no_detection | TN | — |
| DEP0100-N5 | `assert-lookalikes.js:2` | DEP0100 | no_detection | no_detection | TN | — |
| DEP0194-P1 | `http2-client.mjs:4` | DEP0194 | confirmed | confirmed | TP | `priority: { weight: 16 }` |
| DEP0194-P2 | `http2-client.mjs:10` | DEP0194 | confirmed | confirmed | TP | `stream.priority({ weight: 8 })` |
| DEP0194-P3 | `http2-client.mjs:17` | DEP0194 | confirmed | confirmed | TP | `reqOpts` |
| DEP0194-N1 | `task-scheduler.js:2` | DEP0194 | no_detection | no_detection | TN | — |
| DEP0194-N2 | `task-scheduler.js:6` | DEP0194 | no_detection | no_detection | TN | — |
| DEP0194-N3 | `task-scheduler.js:15` | DEP0194 | no_detection | no_detection | TN | — |
| DEP0194-N4 | `http2-modern.mjs:5` | DEP0194 | no_detection | no_detection | TN | — |
| DEP0176-P1 | `fs-access.cjs:4` | DEP0176 | confirmed | confirmed | TP | `fileApi.F_OK` |
| DEP0176-P2 | `modern-fs.mjs:1` | DEP0176 | confirmed | confirmed | TP | `R_OK` |
| DEP0176-P3 | `fs-access.cjs:8` | DEP0176 | confirmed | confirmed | TP | `fileApi['X_OK']` |
| DEP0176-P4 | `fs-access.cjs:12` | DEP0176 | confirmed | confirmed | TP | `fsApi.X_OK` |
| DEP0176-N1 | `modern-fs.mjs:9` | DEP0176 | no_detection | no_detection | TN | — |
| DEP0176-N2 | `modern-fs.mjs:13` | DEP0176 | no_detection | no_detection | TN | — |
| DEP0176-N3 | `fs-lookalikes.cjs:4` | DEP0176 | no_detection | no_detection | TN | — |
| DEP0176-N4 | `fs-lookalikes.cjs:8` | DEP0176 | no_detection | no_detection | TN | — |

## 7. Known Limitations & Recommended Improvements

### Limitations Observed
1. **No lexical scope tracking for shadowed parameters:** Local function parameters named `process` or `fs` are treated as Node.js built-ins because `analyzeNodeBindings()` only tracks import/require shadowing.
2. **No inter-procedural dataflow:** Passing `node:fs` as a function argument (`checkViaParam(fileApi, target)`) or passing a named Dirent helper into `.map(formatDirent)` loses provenance.
3. **No local variable indirection for options or method aliases:** `const reqOpts = { priority: ... }; client.request(..., reqOpts)` and `const assertFn = process.assert; assertFn(ok)` are missed.
4. **High potential-warning noise on generic property/variable names:** `DEP0178` reports every `.path` property access as `potential`, and `DEP0194` flags any identifier matching `STREAM_NAME_PATTERN` even when `node:http2` is not imported.

### Recommended Future Improvements (Not Applied in Phase 12)
1. Add lexical scope awareness (parameter/local `const`/`let`/`var` shadowing) to `analyzeNodeBindings()` for `process`, `fs`, and `http2`.
2. Track simple single-file `const alias = process.assert` and `const opts = { priority: ... }` bindings in Pass 2.
3. Gate `DEP0194`'s `STREAM_NAME_PATTERN` fallback on `bindings.hasHttp2Import` (or downgrade messaging clearly when `http2` is absent).
4. Track named function references passed directly to `direntArray.map(fn)` within the same file.
5. Expand the validation dataset with real open-source package snippets (including TypeScript-compiled JS, destructured `require("node:fs")`, and `http2.createSecureServer`) before claiming broader accuracy.
