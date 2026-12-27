# UpgradeGuard Security Review

**Review Date:** 2026-12-27  
**Reviewed Commit:** `8f71372` + Phase 20 minimal hardening fixes  
**Scope:** Focused review of static scanning, RAG/LLM integration, patching, backup/rollback, and runtime verification.

> **Important:** UpgradeGuard does **not** provide OS-level sandboxing. Runtime verification executes target project test scripts (and opted-in npm lifecycle scripts) under the invoking user's OS privileges.

---

## 1. Review Summary Across All 14 Areas

| # | Area | Status | Summary |
| --- | --- | --- | --- |
| 1 | Path traversal handling | **Hardened** | `resolveSafeFilePath()` rejects `..`, absolute paths, drive/UNC paths, and null bytes. Phase 20 closed traversal gaps in `createFixProposal.js` (S1), `analyzeProject.js` (S2), `backupManager.js` (S3), and `checkDependencies.js` (S5). |
| 2 | Symlink handling | **Strong (partial Windows test coverage)** | `workingCopy.js` skips symlinks (`lstat`) and refuses symlink roots. `resolveSafeFilePath()` checks `lstat` on every segment plus `realpath` containment. Windows symlink creation tests are skipped without Developer Mode (`EPERM`). |
| 3 | File boundary validation | **Hardened** | Containment verified across working copies, patch writes, proposal snippet reads, LLM source context reads, rollback targets, dependency metadata reads, and `processRunner` `cwd`. |
| 4 | Proposal persistence | **Acceptable (MVP limitation)** | Stored outside target repos in `.upgradeguard-data/proposals.json`; schema validated on load. No file lock exists for concurrent CLI writers. |
| 5 | Untrusted source code handling | **Strong** | Static scanning (`acorn`) and dependency inspection (`JSON.parse`) never execute target code. Patching enforces strict UTF-8 decoding and rejects binary files containing null bytes. |
| 6 | Prompt injection resistance | **Strong (probabilistic residual risk)** | Source code and RAG docs are wrapped in `<source_code_data>` / `<evidence_data>` with explicit ignore-instructions directives. Residual risk remains because LLMs are probabilistic; human review is mandatory. |
| 7 | LLM output validation | **Strong** | `parseAnalysisResponse.js` enforces exact JSON keys (no extra fields), strict types/enums, scanner-locked `severity`, `evidenceUsed` subset check, and blocks `confidence` escalation without evidence. Illustrative `codeExample` is never executed or patched. |
| 8 | Subprocess execution | **Strong (no OS sandbox)** | `processRunner.js` uses `child_process.spawn` with `shell: false`. `discoverTests.js` rejects shell metacharacters (`; & | \` $ < >`). `npm ci --ignore-scripts` is the default. |
| 9 | Runtime timeouts | **Hardened** | Default 60s command timeout (`120s` install) + 2 MB output cap. Phase 20 fixed CLI `--timeout-ms` so `0`, negative, and non-numeric values are rejected instead of silently disabling timeouts. |
| 10 | Environment variable handling | **Hardened** | `.env` is loaded lazily only when `--ai` is passed (`override: false`, `quiet: true`). Phase 20 updated `buildRuntimeEnv()` (S4) to strip `GEMINI_API_KEY`, `LLM_API_KEY`, and `EMBEDDING_API_KEY` before spawning verification subprocesses. |
| 11 | API key exposure | **Hardened** | `.env` is gitignored; `.env.example` holds placeholders only; `redactSecret()` strips keys from mapped Gemini errors. Phase 20 rejects unmodified placeholder `your_gemini_api_key_here` before any network request. |
| 12 | Backup integrity | **Strong** | `createVerifiedBackup()` uses `mkdir(..., { recursive: false })` (never overwrites existing backups), records SHA-256 hashes, and re-reads every backed-up file to verify hash equality before any write. |
| 13 | Rollback behaviour | **Hardened** | Restores via temp file + `fs.rename` and re-verifies SHA-256 hashes against `manifest.json`. Phase 20 added path containment checks on both `entry.backupRelativePath` and `entry.filePath` (S3). |
| 14 | Stale-source protection | **Strong** | Both Step 9 and Step 11 enforce exact line-range + exact-once snippet checks and SHA-256 matching against `originalFileHashes` before writing. Fails closed on edits, duplicates, or missing manifests. |

---

## 2. Phase 20 Security Fixes Applied

Each fix is minimal, preserves existing scanner detection behavior, and has a regression test in [tests/securityHardening.test.js](../tests/securityHardening.test.js).

### S1 — Path Traversal in `createFixProposal.js`
- **Original weakness:** `readSourceLineSnippet()` called `path.resolve(baseDir, filePath)` and `fs.readFile()` without checking containment or symlinks. A crafted `finding.filePath` (e.g., `../secret.txt`) could read lines outside `rootDir` into `proposal.originalSnippet`.
- **Mitigation:** Routed reads through the existing `resolveSafeFilePath(baseDir, filePath)` helper before calling `fs.readFile()`.
- **Regression test:** `S1: blocks path traversal in createFixProposal source snippet reading`.

### S2 — Path Traversal in `analyzeProject.js`
- **Original weakness:** `getSourceContext()` resolved `finding.filePath` directly against `rootDir` without boundary or symlink checks before embedding file lines into an LLM prompt.
- **Mitigation:** Validated `finding.filePath` with `resolveSafeFilePath(rootDir, finding.filePath)`; falls back to `finding.matchedCode` if rejected.
- **Regression test:** `S2: blocks path traversal when building LLM source context in analyzeProject`.

### S3 — Path Traversal in `backupManager.js` Rollback
- **Original weakness:** `rollbackFromBackup()` joined `entry.backupRelativePath` and resolved `entry.filePath` without checking that paths remain inside `backupDir` and `originalProjectDir`.
- **Mitigation:** Added `isStrictSubPath()` validation and null-byte/absolute/drive-letter rejection for both `backupRelativePath` and `relPath`.
- **Regression test:** `S3: rejects path traversal entries during rollbackFromBackup`.

### S4 — Credential Leakage into Verification Subprocesses
- **Original weakness:** `buildRuntimeEnv()` in `src/runner/verifyRuntime.js` forwarded the entire parent `process.env`, including UpgradeGuard API keys if exported in the user's shell.
- **Mitigation:** Explicitly removed `GEMINI_API_KEY`, `LLM_API_KEY`, and `EMBEDDING_API_KEY` from the child process environment map.
- **Regression test:** `S4: strips UpgradeGuard credential env vars from verification child environments`.

### S5 — Dependency Name Traversal in `checkDependencies.js`
- **Original weakness:** Reading `node_modules/<dep>/package.json` did not check that the resolved path remained inside `node_modules` if a malicious `package.json` declared a dependency name containing `..`.
- **Mitigation:** Added a `path.relative()` containment check against `nodeModulesPath` before reading `package.json`.
- **Regression test:** `S5: ignores dependency names attempting traversal outside node_modules`.

### C1 — Disabling Subprocess Timeouts via CLI `--timeout-ms`
- **Original weakness:** `parseVerifyArgs()` allowed `0` and negative values (which disabled the timeout guard in `runProcess.js`) and silently ignored `NaN`.
- **Mitigation:** Added `parsePositiveIntFlag()` requiring a strictly positive safe integer in milliseconds.
- **Regression test:** `rejects invalid --timeout-ms, unknown flags, and non-exact verify versions with actionable errors`.

---

## 3. Remaining Security Limitations

1. **No OS-level sandboxing:** Test commands and opted-in `--allow-scripts` execute with the user's normal permissions (can access network, user files, and non-redacted environment variables).
2. **Other shell secrets:** Only UpgradeGuard's known API key variables (`GEMINI_API_KEY`, `LLM_API_KEY`, `EMBEDDING_API_KEY`) are stripped from `verify` child environments; arbitrary user env vars remain inherited.
3. **POSIX grandchild process cleanup:** On Windows, timeout cleanup runs `taskkill /PID <pid> /T /F`. On POSIX, `child.kill('SIGTERM')` targets only the direct child PID rather than a process group.
4. **Windows symlink test coverage:** Automated symlink-escape tests (`E2E-16`) require Developer Mode or elevated privileges on Windows (`EPERM`).
5. **Proposal store concurrency:** `.upgradeguard-data/proposals.json` has no inter-process lock.
6. **Manifest write error handling:** `applyApprovedPatches.js` ignores write failures when saving `.upgradeguard-patch-report.json` (which still fails closed later in `apply-final`, but may surface as a missing-manifest error).
7. **Incomplete manifest hash fallback:** `applyFinalPatches.js` checks SHA-256 hashes when present in `originalFileHashes`; an incomplete manifest missing a file key falls back to line/snippet checks.
8. **Scanner resource limits:** `scanProject.js` imposes no max file size or max file count limit on extremely large repositories.
9. **LLM semantic manipulation:** Even with XML delimiters and strict JSON schema validation, an LLM's natural-language explanation or `suggestedFix` text cannot be mathematically guaranteed free of prompt-injection influence; developer approval remains required.
