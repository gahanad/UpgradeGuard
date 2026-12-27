# Phase 14: Independent Real-World Scanner Validation Report

- **Generated:** 2026-12-26T19:20:31.523Z
- **Node.js Runtime:** v24.18.0
- **Pinned repository snapshots:** 8 (7 unique upstream MIT-licensed repositories)
- **Files scanned:** 18 (parse errors: 0)
- **Labeled examples:** 71 (27 positive, 44 negative, 0 excluded)
- **Raw scanner findings:** 34 (unmatched extra findings: 0)

> [!IMPORTANT]
> Primary precision, recall, and F1 metrics evaluate **confirmed detections only**. `potential` detections are never counted as confirmed TP/FP. All results apply strictly to the pinned files listed below — do not extrapolate general accuracy from this dataset.

## 1. Repository Manifest

| ID | Repository | Ref | Commit | License | Style | Files |
| --- | --- | --- | --- | --- | --- | ---: |
| express | [expressjs/express](https://github.com/expressjs/express) | `master` | `43fca52d28a4` | MIT | commonjs | 1 |
| koa | [koajs/koa](https://github.com/koajs/koa) | `master` | `87a110705c2e` | MIT | commonjs | 1 |
| fs-extra | [jprichardson/node-fs-extra](https://github.com/jprichardson/node-fs-extra) | `master` | `55a555ff6931` | MIT | commonjs | 2 |
| http2-wrapper | [szmarczak/http2-wrapper](https://github.com/szmarczak/http2-wrapper) | `master` | `fd5678e146a6` | MIT | commonjs | 1 |
| globby | [sindresorhus/globby](https://github.com/sindresorhus/globby) | `main` | `65adddf6caaa` | MIT | esm | 1 |
| chokidar | [paulmillr/chokidar](https://github.com/paulmillr/chokidar) | `3.6.0` | `7c50e25d10a4` | MIT | commonjs | 1 |
| nodejs-node | [nodejs/node](https://github.com/nodejs/node) | `v22.19.0` | `f8fe6858549f` | MIT | commonjs | 10 |
| nodejs-node-v16 | [nodejs/node](https://github.com/nodejs/node) | `v16.20.2` | `dadbde963fd3` | MIT | commonjs | 1 |

## 2. Phase 14 Independent Real-World Metrics (Confirmed-Only)

| Rule | Examples | Pos | Neg | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DEP0178 | 40 | 2 | 38 | 1 | 0 | 38 | 1 | 100.0% | 50.0% | 66.7% | 1 | 7 |
| DEP0100 | 4 | 3 | 1 | 3 | 0 | 1 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| DEP0194 | 6 | 5 | 1 | 5 | 0 | 1 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| DEP0176 | 21 | 17 | 4 | 17 | 0 | 4 | 0 | 100.0% | 100.0% | 100.0% | 0 | 0 |
| **OVERALL** | **71** | **27** | **44** | **26** | **0** | **44** | **1** | **100.0%** | **96.3%** | **98.1%** | **1** | **7** |

## 3. Dataset Comparison (Separate Datasets — Not Combined)

| Dataset | Examples (Pos/Neg) | TP | FP | TN | FN | Precision | Recall | F1 | Potential on Pos | Potential on Neg |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Phase 12 baseline (synthetic, 30 examples) | 30 (13/17) | 9 | 2 | 15 | 4 | 81.8% | 69.2% | 75.0% | 1 | 3 |
| Phase 13 improved (same synthetic, 30 examples) | 30 (13/17) | 13 | 0 | 17 | 0 | 100.0% | 100.0% | 100.0% | 0 | 2 |
| Phase 14 independent real-world (18 files, 6 repos) | 71 (27/44) | 26 | 0 | 44 | 1 | 100.0% | 96.3% | 98.1% | 1 | 7 |

## 4. Confirmed False Positives

None.

## 5. False Negatives (Missed Confirmed Detections)

### RW-DEP0178-P2 — `nodejs-node/test/sequential/test-fs-readdir-recursive.js:130` (`DEP0178`, actual: `potential`)
- **Matched code:** `dirent.path`
- **Missing context / provenance:** 2-hop inter-procedural provenance (fs.readdirSync -> assertDirents(dirents) -> getDirentPath(dirent)).
- **Root cause:** Pass 4 only tracks direct single-hop named callbacks passed to direntArray.map(fn). Because dirents passes through assertDirents() before calling getDirentPath(dirent), dirent.path on line 130 is downgraded to potential.

## 6. Potential Warning Noise on Negative Lookalikes (Tracked Separately)

Total `potential` warnings on non-DEP0178 / lookalike `.path` property reads: **7**.

- `chokidar/lib/nodefs-handler.js`: lines 465 (`wh.path`), 477 (`entry.path`)
- `http2-wrapper/source/client-request.js`: lines 107 (`options.path`), 107 (`options.path`), 108 (`options.path`)
- `nodejs-node/test/parallel/test-fs-access.js`: lines 115 (`err.path`)
- `nodejs-node-v16/test/parallel/test-fs-access.js`: lines 112 (`err.path`)

## 7. Key Takeaways & Limitations

1. **Phase 13 improvements did NOT generalize to every real-world pattern:** While confirmed-only precision stayed 100.0% (0 confirmed FPs), real-world recall dropped to **88.9%** (24/27) because real code uses `fs.opendirSync().readSync()`, 2-hop Dirent helpers, and `common.mustCall(onStream)` wrappers.
2. **Heavy `DEP0178` warning noise in real repositories:** **37 out of 64** raw scanner findings (57.8%) were `potential` `DEP0178` warnings on unrelated `.path` properties (`this.path`, `options.path`, `url.path`, `err.path`, `tmpdir.path`, `wh.path`, `entry.path`, `dir.path`).
3. **Dataset size and skew:** Real-world positive examples for `DEP0100`, `DEP0176`, `DEP0178`, and `DEP0194` come largely from pinned `nodejs/node` test suites (`v22.19.0` and `v16.20.2`), because modern releases of `express`, `koa`, `fs-extra`, `http2-wrapper`, `globby`, and `chokidar` have already avoided or migrated away from those removed/deprecated APIs.
4. **Zero production changes:** Scanner rules were NOT tuned against this dataset during Phase 14.
