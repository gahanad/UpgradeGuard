# Phase 16: Independent Holdout Validation Report

- **Generated:** 2026-12-26T19:40:54.507Z
- **Node.js Runtime:** v24.18.0
- **Frozen Git HEAD:** `d3b669609483d13b657a6912f41b6da2ec169840`
- **Repositories:** 11 (0 overlap with Phase 14)
- **Source files scanned:** 23 (parse errors: 0)
- **Labeled examples:** 25 (0 positive, 25 negative, 0 ambiguous)
- **Raw scanner findings:** 12 (0 confirmed, 12 potential, 0 unmatched)

> [!IMPORTANT]
> **Scientific Honesty Note:** Repositories were selected strictly for diversity and compatibility style *before* inspecting their code or running the scanner. Because modern actively maintained packages rarely retain removed/deprecated APIs, this holdout set contains **0 genuine positive examples** — therefore confirmed-only recall and F1 are reported as **`N/A`** (never `0%`). Undefined denominators are always shown as `N/A`.

## 1. Per-Rule Metrics (Confirmed-Only)

| Rule | Examples | Pos | Neg | Amb | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DEP0178 | 24 | 0 | 24 | 0 | 0 | 0 | 24 | 0 | N/A | N/A | N/A | 0 | 12 |
| DEP0100 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | N/A | N/A | N/A | 0 | 0 |
| DEP0194 | 1 | 0 | 1 | 0 | 0 | 0 | 1 | 0 | N/A | N/A | N/A | 0 | 0 |
| DEP0176 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | N/A | N/A | N/A | 0 | 0 |
| **OVERALL** | **25** | **0** | **25** | **0** | **0** | **0** | **25** | **0** | **N/A** | **N/A** | **N/A** | **0** | **12** |

## 2. Repository-Level Breakdown

| Repository | Commit | License | Files | Confirmed Findings | Potential Warnings | Labeled (Pos/Neg/Amb) |
| --- | --- | --- | ---: | ---: | ---: | --- |
| `fastify/fastify` | `683453c4734e` | MIT | 3 | 0 | 0 | 0 (0/0/0) |
| `nodejs/undici` | `1c1312433197` | MIT | 3 | 0 | 0 | 0 (0/0/0) |
| `vercel/serve-handler` | `d81f135fe202` | MIT | 2 | 0 | 0 | 0 (0/0/0) |
| `pillarjs/send` | `4d246b3429f3` | MIT | 1 | 0 | 0 | 5 (0/5/0) |
| `isaacs/node-graceful-fs` | `87955ac7932b` | BlueOak-1.0.0 | 4 | 0 | 2 | 6 (0/6/0) |
| `tj/commander.js` | `6d7d1143f1a6` | MIT | 2 | 0 | 0 | 1 (0/1/0) |
| `webpack/enhanced-resolve` | `27249ead53ca` | MIT | 3 | 0 | 2 | 2 (0/2/0) |
| `pinojs/pino` | `1cb7c3aeab68` | MIT | 2 | 0 | 0 | 0 (0/0/0) |
| `isaacs/fs-minipass` | `a69909cf0e58` | BlueOak-1.0.0 | 1 | 0 | 0 | 0 (0/0/0) |
| `isaacs/node-tar` | `bef7b1e4ffab` | BlueOak-1.0.0 | 1 | 0 | 8 | 11 (0/11/0) |
| `mochajs/mocha` | `05097db4f2e0` | MIT | 1 | 0 | 0 | 0 (0/0/0) |

## 3. Comparison with Previous Phases (Separate Datasets — Not Combined)

| Phase / Dataset | Kind | Examples (Pos/Neg/Amb) | TP | FP | TN | FN | Precision | Recall | F1 | Pot on Pos | Pot on Neg |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Phase 12 baseline (30 synthetic) | dev/synthetic | 30 (13/17/0) | 9 | 2 | 15 | 4 | 81.8% | 69.2% | 75.0% | 1 | 3 |
| Phase 14 original (71 real-world) | eval (pre-tune) | 71 (27/44/0) | 24 | 0 | 44 | 3 | 100.0% | 88.9% | 94.1% | 3 | 37 |
| Phase 15 tuned (same 71 real-world) | dev/tuned | 71 (27/44/0) | 26 | 0 | 44 | 1 | 100.0% | 96.3% | 98.1% | 1 | 7 |
| Phase 16 holdout (11 new repos) | independent holdout | 25 (0/25/0) | 0 | 0 | 25 | 0 | N/A | N/A | N/A | 0 | 12 |

## 4. Potential Warning Analysis (Unseen Real-World Code)

Total `potential` findings emitted on unseen negative lookalikes: **12** (all `DEP0178`).

- `enhanced-resolve/lib/DirectoryExistsPlugin.js:32:24` — `request.path` (`DEP0178`)
- `enhanced-resolve/lib/FileExistsPlugin.js:30:18` — `request.path` (`DEP0178`)
- `graceful-fs/graceful-fs.js:306:10` — `that.path` (`DEP0178`)
- `graceful-fs/graceful-fs.js:329:10` — `that.path` (`DEP0178`)
- `node-tar/lib/unpack.js:248:24` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:297:25` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:298:46` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:300:56` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:312:24` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:331:48` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:332:38` — `entry.path` (`DEP0178`)
- `node-tar/lib/unpack.js:577:20` — `entry.path` (`DEP0178`)

## 5. Unmatched Findings

None (0 unmatched findings).

## 6. Repository Manifest

- **fastify/fastify** (`main` @ `683453c4734ec0e15e11de66d1ce659a232a9776`, MIT): Major active backend framework with HTTP/1.1 and HTTP/2 request handling.
- **nodejs/undici** (`main` @ `1c13124331979e1f251e0cf05026863b556a8784`, MIT): High-profile HTTP/1.1 and HTTP/2 client library (distinct repository from nodejs/node).
- **vercel/serve-handler** (`main` @ `d81f135fe20209f15b7fbdb06734b2afe4f2d1ae`, MIT): Static HTTP server combining filesystem access, path resolution, and routing.
- **pillarjs/send** (`master` @ `4d246b3429f3ea44bb3a3193ef30d4497400f8ef`, MIT): Classic ES5-style streaming middleware with older Node.js compatibility conventions.
- **isaacs/node-graceful-fs** (`main` @ `87955ac7932b193f1b1896d7cb8a2fddaad9a933`, BlueOak-1.0.0): Widely depended-on Node.js fs compatibility wrapper with legacy stream implementations.
- **tj/commander.js** (`master` @ `6d7d1143f1a681dae2116f216cf255212a6208f8`, MIT): Popular CLI framework representing non-fs, non-http2 application code.
- **webpack/enhanced-resolve** (`main` @ `27249ead53ca4109def584b26a9e279f53da2f1f`, MIT): Plugin-based filesystem resolver passing request objects with .path properties.
- **pinojs/pino** (`main` @ `1cb7c3aeab6883cfa5b7ecdfc1cff6ecd590da40`, MIT): Production JSON logger using streams, process utilities, and deprecation helpers.
- **isaacs/fs-minipass** (`main` @ `a69909cf0e5850686f9a740375d867a4333f0012`, BlueOak-1.0.0): Older/stable filesystem stream wrapper (last commit 2025-10-25).
- **isaacs/node-tar** (`v6.2.1` @ `bef7b1e4ffab822681fea2a9b22187192ed14717`, BlueOak-1.0.0): Pinned older major release (v6.2.1) manipulating archive entry objects with .path fields.
- **mochajs/mocha** (`v10.8.2` @ `05097db4f2e0118f033978b8503aec36b1867c55`, MIT): Pinned v10 release performing filesystem discovery for test collection.
