# QA and claims recheck — Intake Relay v2

- **Target commit:** `9c688f84f847b162b25dbc1a86a1ecf2156fb1e0` (`Correct QA claims and regenerate evidence`)
- **Previous review:** `review/qa-claims.md` (findings F1–F13 against `a68b35c`)
- **Date:** 2026-12-22
- **Scope:** targeted read-only verification of F1–F13 and the corrected docs/evidence/screenshots. No unrelated code re-audit.
- **Verdict:** **PASS — no High or Medium findings remain.** All 13 prior findings are closed (12 fixed, 1 accepted). One Low residual remains: the committed `docs/evidence/v2/make-verify.txt` was not regenerated after two tests were added (it records 817 tests; `9c688f8` runs 819 tests, all passing).

## Method and worktree drift

Verdicts are against `9c688f8`. I exported the commit with `git archive` into a temporary directory under the approved temp root, created a temporary git index there so `git ls-files` sees all 507 tracked files, and ran verification against that export. All file references below are from `9c688f8`.

During the recheck another process modified the working tree (`docs/evidence/v2/browser.txt` and `docs/evidence/v2/make-verify.txt` show as modified); those uncommitted changes are not part of `9c688f8` and were not assessed. Source, tests, config and docs other than those two evidence files matched `9c688f8`. The host shell requires `DEVELOPER_DIR=/Library/Developer/CommandLineTools` for `/usr/bin/make` and `/usr/bin/git` because the Xcode licence is not accepted in this shell; that is a host condition, not a repository defect.

## Commands run

| Command | Result |
| --- | --- |
| `make verify` (clean `9c688f8` export) | **exit 0.** Node tests: `819` tests, `819` pass, `0` fail (16 suites). `contract fragment parity: ok`; `n8n workflows parity: ok`; `repository_check: ok`; `mutation check passed: 4/4 mutants killed`. |
| `node scripts/repository_check.mjs` (clean export and current worktree) | **exit 0**, `repository_check: ok` both times. No `private-path` finding. |
| `npx playwright test --config=playwright.config.ts` | First run, while another process was modifying evidence/output: 5 passed, 5 failed (ENOENT trace artifacts and `ERR_CONNECTION_REFUSED` on port 15981 mid-run). Isolated rerun with `PILOT_TEST_PORT=15995` and `--output=/tmp/qa2-playwright-artifacts`: **10 passed (5.6 s)**. Exact command rerun after contention cleared: **10 passed (5.2 s)**. The commit's `docs/evidence/v2/browser.txt` records 10 passed (5.3 s) with the same 5 desktop + 5 mobile test titles. |
| Test counts in `9c688f8` | v2 tests: auth 7, domain 16, operations 4, server 10, validation 3, workspace 1 = **41**; v1 tests: 778; total **819**. `v2-node-tests.txt` records 41 pass; commit `make-verify.txt` still records 817 (see R1). |

## F1–F13 disposition

| ID | Status | Verified at `9c688f8` |
| --- | --- | --- |
| F1 | **Fixed** (residual R1 Low) | The matching home-path example in `review/code-security.md:35` was replaced with `$HOME/Code/intake-relay-v2/...`; the generic `/Users/...` phrase left in the sentence does not match `PRIVATE_PATH`. `git grep` over tracked docs finds no matching private path. `node scripts/repository_check.mjs` exits 0 and clean `make verify` exits 0 with 819/819 tests. Residual: committed `docs/evidence/v2/make-verify.txt` still records 817 tests (R1). |
| F2 | **Fixed** | `docs/evidence/v2/operations.md:22` now reads 155,680 encrypted bytes / 155,648 restored bytes, matching `docs/evidence/v2/backup-restore.txt:4-5`. |
| F3 | **Fixed** | `docs/v2-security.md:56` now reads "A job closes only after rejection or a delivery in `accepted` or `failed`", matching `src/v2/domain.ts` (`closeJob`), README, pilot guide and operations runbook. |
| F4 | **Fixed** | `docs/evidence/v2/ai-evaluation.md:99-100` now states `AP-061` stayed `out_of_scope` and `AP-066` became `support` after the 8 `ask` cases; lines 84-88 now say the rules baseline failed to match three locations exactly, with `AP-011` and `AP-043` returning postcode-only values. |
| F5 | **Fixed** | `docs/evidence/v2/operations.md:10` no longer claims an "empty state" test. `tests/v2-server.test.ts:232` now checks both `+447700900101` and `07700 900101` against the log output. |
| F6 | **Fixed** | `docs/v2-operations.md:65` now says "an isolated temporary on-disk SQLite workspace in the OS temp directory", matching `scripts/load_smoke.ts`. |
| F7 | **Fixed** | `README.md:87` now states that the v2 runtime uses Node built-ins and that the full `make verify` suite needs `git`, `python3` and Poppler `pdftotext` on `PATH` in addition to Node 26. |
| F8 | **Fixed** | `docs/evidence/v2/humanizer-surface.json` line numbers are now 74 and 108; the excerpts are at lines 74 and 108 of `README.md` in `9c688f8`. |
| F9 | **Fixed** | Per-slice logs regenerated and match `9c688f8` test counts: auth 7, domain 16, domain-validation 19 (16+3), operations 4, server 10, workspace 1, `v2-node-tests.txt` 41 pass. The two new tests (`direct v1 migration backfills identifiers for a pre-existing v2 contact`, `capture mode refuses an administrator delivery override outside .test`) appear in `v2-node-tests.txt:22-23`. |
| F10 | **Fixed** | `docs/evidence/v2/ai-evaluation.md:73-75` now says the 70 measured cases summed to 59,360 ms (mean 848 ms), and that the 61.4 s wall window also includes warm-up and the post-run digest check. |
| F11 | **Accepted** | `docs/evidence/v2/ai-evaluation.md:34-37,161-163` and `eval/HANDOFF.md:58` now describe this as a second read within the evaluation track and explicitly say no signed note or agreement statistic is stored, so it is a process statement rather than independently auditable evidence. Claim strength now matches the available artifact. |
| F12 | **Fixed** | `README.md:14` now says "Every operator decision is in the audit trail; accepted delivery and worker recovery transitions are recorded on the delivery row plus acceptance events where implemented", no longer claiming every worker transition is an audit event. |
| F13 | **Fixed** | `src/v2/domain.ts:396-398` rejects a `deliveryRecipientOverride` outside `.test` when capture mode is configured without a custom transport; `tests/v2-domain.test.ts:349` adds the override-refusal test, and `v2-node-tests.txt` records it passing. |

## Remaining finding

### R1 (Low). Committed `make-verify.txt` is stale after the two new tests

- **Files:** `docs/evidence/v2/make-verify.txt:873-876` in `9c688f8`; `docs/evidence/v2/v2-node-tests.txt:42-44`; `tests/v2-domain.test.ts:332,349`.
- **Evidence:** `9c688f8:docs/evidence/v2/make-verify.txt` is byte-identical to the `a68b35c` file and records `ℹ tests 817`, `ℹ pass 817`, `ℹ fail 0`; it does not contain the two new v2-domain tests. A clean `make verify` of `9c688f8` runs `819` tests, `819` pass, `0` fail, with parity checks, `repository_check: ok` and 4/4 mutants killed. The `v2-node-tests.txt` file was regenerated (41 tests) and matches the two new tests, so the mismatch is confined to `make-verify.txt`.
- **Correction:** Regenerate `docs/evidence/v2/make-verify.txt` from a clean `9c688f8` tree (or a later commit) showing 819 tests and commit it. Note that another process had uncommitted modifications to this file in the working tree during this recheck; those were not part of `9c688f8`.

## Spot-checks

- **Docs/evidence:** Re-read the corrected lines in README, `docs/v2-security.md`, `docs/v2-operations.md`, `docs/evidence/v2/operations.md`, `ai-evaluation.md`, `humanizer-surface.json`, `HANDOFF.md`, and the regenerated slice logs; all match the claims above. `docs/evidence/v2/backup-restore.txt` is unchanged (155,680 / 155,648 bytes).
- **Screenshots:** All six `docs/media/v2/*.png` blobs are identical to `a68b35c` (no screenshot changes in `9c688f8`). Spot-checked `03-staff-review.png` and `06-mobile-form.png` with the image viewer: staff page still shows "You can close the job after delivery is accepted or terminally failed", request `req-64a3b5df-...`, normalized phone `+447700900301`, draft reply and audit trail; mobile form still shows the local-capture notice, default `Boiler repair` and visible `Send enquiry` button. `screenshots.json` still reports `{"ok":true,"screenshots":6,"directory":"docs/media/v2"}`.

## Not run or not verified in this recheck

- Did not re-audit unrelated code or re-run the Ollama evaluation; the AI recomputation in `review/qa-claims.md` still applies and the new wording was checked against `eval/report.json`.
- Did not verify Tier B, a real provider, or a hosted deployment; nothing in `9c688f8` changes those blocked statuses.
- Did not run `npm ci --ignore-scripts`; `node_modules` and browsers were already present and match `package-lock.json`.
- Did not regenerate screenshots (unchanged blobs) or modify any tracked file; only this recheck file was written.
