# Independent QA and claims review — Intake Relay v2

- **Target:** frozen commit `a68b35c2c77a4c3296062ef6f04f62111d5ab13a` (`feat/intake-relay-v2`)
- **Reviewer:** independent read-only QA/claims subagent
- **Date:** 2026-12-22
- **Scope:** public claims in README, `docs/pilot.md`, `docs/v2-security.md`, `docs/v2-operations.md`, `CHANGELOG.md`, `EVIDENCE.md`, all `docs/evidence/v2/*`, the six screenshots in `docs/media/v2`, and the frozen AI evaluation (`eval/*`). Code/security review is owned by a different reviewer.
- **Verdict:** **FAIL — changes required** (1 blocking/high, 2 medium, 10 low findings). Most public claims check out, the AI numbers recompute correctly, Tier B is consistently disclosed as blocked, and the six screenshots match the UI; the blocking finding is that the frozen commit fails its own `make verify` gate.

## Method and reproducibility

All line references below are against `a68b35c`, not the working tree. During this review another session advanced `HEAD` to `291bd2b` and modified tracked files (`README.md`, `docs/evidence/v2/browser.txt`, `docs/evidence/v2/humanizer-surface.json`, `docs/evidence/v2/operations-green.txt`, `docs/evidence/v2/v2-node-tests.txt`, `src/v2/operations.ts`, added `review/final-recheck.md`). I did not edit any tracked file. To avoid drift, I exported `a68b35c` with `git archive` into a temporary directory under the approved temp root, ran verification there, and used `git show a68b35c:<path>` for all cited files. The temporary export is not part of the repository.

The host shell does not have the Xcode licence accepted, so `/usr/bin/make`, `/usr/bin/git` and `python3` exit 69 unless `DEVELOPER_DIR=/Library/Developer/CommandLineTools` is set. `scripts/verify.sh` sets it on Darwin; commands below use that environment. This is a host-shell condition, not a repository defect.

## Commands run and observed results

| Command (clean `a68b35c` export unless stated) | Result |
| --- | --- |
| `make verify` | **exit 2.** Node tests: `817` tests, `817` pass, `0` fail. `contract fragment parity: ok`; `n8n workflows parity: ok`; then `review/code-security.md: private-path` and `make: *** [verify] Error 1`. Because `verify.sh` uses `set -euo pipefail`, mutation/metrics/engineering checks were not reached. |
| `node --test tests/*.test.ts` | exit 0; 817 tests, 817 pass, 0 fail, 16 suites, ~16.6 s. |
| v1-only tests (all `tests/*.test.ts` excluding `v2-*.test.ts`) | exit 0; **778 tests, 778 pass, 0 fail**. Supports the README/CHANGELOG 778-test claim. |
| `node --test tests/v2-*.test.ts` | exit 0; **39 tests, 39 pass, 0 fail**, ~1.49 s. Supports `docs/evidence/v2/v2-node-tests.txt` (39 tests). |
| `node scripts/generate_workflow_contract.mjs --check`; `node scripts/generate_n8n_workflows.mjs --check` | both `ok`, exit 0. |
| `node scripts/mutation_check.ts` | exit 0; `4/4 mutants killed`. |
| `node scripts/metrics_page.mjs --check`; `node scripts/build_engineering.mjs --check` | both exit 0. |
| `node scripts/repository_check.mjs` | exit 1; only finding `review/code-security.md: private-path`. Running its exported `checkRepository` over all 504 tracked files minus `review/code-security.md` returns 0 errors (links, required files and secrets otherwise clean). |
| `npx playwright test --config=playwright.config.ts` | exit 0; **10 passed (5.6 s)**: 5 tests on `desktop-chromium`, 5 on `mobile-chromium`, titles and line numbers match `docs/evidence/v2/browser.txt` (which records 10 passed, 5.5 s). Installed versions match `package-lock.json`: `playwright@1.66.1`, `@playwright/test@1.66.1`, `@axe-core/playwright@4.14.1`. |
| `node scripts/operator_journey.ts` | exit 0; one synthetic journey reached `closed` with 1 capture file and audit actions `request.created`, `job.approved`, `delivery.queued`, `delivery.accepted`, `job.closed`. Fresh-run milestones: 12.79 / 42.13 / 45.46 / 71.8 / 72.66 ms; persisted intake-to-first-staff-action 36 ms. Shape and claims match the recorded `operator-journey.json` (11 / 36.49 / 39.67 / 66.57 / 67.53 ms; 32 ms), with ordinary single-run variance. |
| `make v2-load-smoke` (also `node scripts/load_smoke.ts --requests 120 --concurrency 12`) | exit 0; 120/120 HTTP `201`, 120 jobs, p50 6.38 ms, p95 25.62 ms, elapsed 92.03 ms, database 491520 bytes; environment Apple M4 Pro, arm64, 14 logical CPUs, 24 GiB, Node v26.13.1. Same shape and environment as `load-smoke.json` (recorded p50 5.95, p95 21.38 ms, elapsed 82.75 ms); differences are single-run variance. |
| `make v2-demo` with `PILOT_DEMO_PORT=15872` and `DEVELOPER_DIR` set | started, printed customer/staff URLs and temporary password, `/healthz` returned `{"ok":true,"service":"intake-relay-v2"}`, `/` returned HTTP 200; `SIGINT` to the server removed its temporary workspace. `make` itself cannot launch in this host shell without `DEVELOPER_DIR` (exit 69), so I also ran `bash scripts/demo_v2.sh` directly with the same result. |
| `node scripts/repository_check.mjs` link/missing-file portion | 0 errors on `a68b35c` once `review/code-security.md` is excluded. All local documentation links in README/docs/pilot/tier-b-status resolve. |

## Findings

### High / blocking

#### F1. Frozen commit fails `make verify` at `repository_check`, while evidence records `repository_check: ok`

- **Files:** `review/code-security.md:35` (as committed in `a68b35c`), `scripts/repository_check.mjs:41-44,228`, `docs/evidence/v2/make-verify.txt:883`, `README.md:79-87`, `.github/workflows/ci.yml` (`make verify`).
- **Evidence:** On a clean export of `a68b35c`, `make verify` passes all 817 tests and both parity checks, then exits 2 at `review/code-security.md: private-path`. `scripts/repository_check.mjs` lists every tracked file via `git ls-files` and applies `PRIVATE_PATH` at line 228; line 35 of the committed review document contains an example absolute user-home path that matches the regex. Yet `docs/evidence/v2/make-verify.txt:883` in the same commit says `repository_check: ok`. The CI `verify` job runs `make verify`, so the frozen commit would fail CI.
- **Correction:** Remove the matching path literal from `review/code-security.md:35` (describe the home-directory path in words, or omit review documents from the tracked product tree), then rerun `make verify` from a clean checkout and regenerate `docs/evidence/v2/make-verify.txt`.

### Medium

#### F2. Stale backup drill sizes in `docs/evidence/v2/operations.md`

- **Files:** `docs/evidence/v2/operations.md:22`; `docs/evidence/v2/backup-restore.txt:4-5`.
- **Evidence:** `operations.md` states "CLI empty-workspace drill: 131,104 encrypted bytes, restored 131,072 bytes". The referenced `backup-restore.txt` records `"bytes":155680` for the encrypted backup and `"bytes":155648` for the restored file (difference 32 bytes = 4-byte magic + 12-byte IV + 16-byte GCM tag, consistent with the format). The quoted numbers do not match any current artifact.
- **Correction:** Update `operations.md:22` to 155,680 and 155,648 bytes (or regenerate the drill and paste its actual numbers).

#### F3. Security model contradicts code and other docs on closing after a failed delivery

- **Files:** `docs/v2-security.md:56`; `src/v2/domain.ts:630`; `README.md:14`; `docs/pilot.md:68,70`; `docs/v2-operations.md:39`.
- **Evidence:** `docs/v2-security.md:56` says "A job closes only after rejection or a delivery in `accepted`." `closeJob` accepts a delivery state of `accepted` **or** `failed` (`['accepted', 'failed'].includes(...)` at `domain.ts:630`). README, the pilot guide and the operations runbook all describe closure after a terminal accepted/failed delivery, and the test title at `tests/v2-domain.test.ts:257` covers closing a terminally failed delivery. The security model is the only document that omits the failed-delivery close path.
- **Correction:** Change the security-model sentence to "after rejection or a delivery in `accepted` or `failed`" (matching the code and runbook).

### Low

#### F4. AI evidence misstates the out-of-scope intent breakdown

- **Files:** `docs/evidence/v2/ai-evaluation.md:93-96`; `eval/report.json` (`runs.model.outputs`).
- **Evidence:** The document says the model "labelled 8 of 10 out-of-scope requests `ask` (the tenth, `AP-066`, became `support`)". In the frozen report, out-of-scope cases are: 8 `ask` (`AP-062`–`AP-065`, `AP-067`–`AP-070`), `AP-061` correctly `out_of_scope`, and `AP-066` `support`. The parenthetical accounts for only 9 of the 10 cases. Separately, lines 83-85 say the rules baseline "missed" three stated locations: `AP-009` returned `null`, but `AP-011` and `AP-043` returned postcode-only values (`HG2 0AA`, `HG5 7AB`), so they were partial/wrong rather than missed.
- **Correction:** Say "8 became `ask`, `AP-061` stayed `out_of_scope`, and `AP-066` became `support`"; for location, say the three present locations the rules baseline failed to match exactly, with two postcode-only.

#### F5. Operations evidence overstates two test assertions

- **Files:** `docs/evidence/v2/operations.md:8,10`; `docs/v2-operations.md:11`; `tests/v2-server.test.ts:232`; `tests/v2-operations.test.ts:30-140`.
- **Evidence:** (a) The test claims to assert that no phone appears in request logs, but the secret checked is `'07700900101'` while the fixture phone is `'+447700900101'` (normalized form is also `+447700900101`). The literal `'07700900101'` does not occur in the fixture value (`'+447700900101'.includes('07700900101') === false`), so a leak of the fixture phone would not be caught by that assertion. (b) `operations.md:10` says `tests/v2-operations.test.ts` proves "empty state"; the frozen file has four tests (metrics, encrypted backup, invalid restore cleanup, retention) and no empty-state assertion.
- **Correction:** Assert the actual fixture phone in raw and normalized forms in the log test, and either add an empty-state assertion to the metrics test or drop "empty state" from the evidence sentence.

#### F6. Load-smoke workspace is called "in-memory-like"

- **Files:** `docs/v2-operations.md:65`; `scripts/load_smoke.ts:21-24`.
- **Evidence:** The doc says the script "starts an isolated in-memory-like temporary workspace". The script creates a temp directory with `mkdtempSync` and opens an on-disk SQLite file at `join(dir, 'pilot.sqlite')`, which uses WAL mode for file databases (`openPilotDatabase`). It is neither an in-memory database nor particularly "in-memory-like".
- **Correction:** Describe it as "an isolated temporary on-disk SQLite workspace in the OS temp directory".

#### F7. "`make verify` stays offline and uses Node built-ins" omits non-Node test dependencies

- **Files:** `README.md:87`; `.github/workflows/ci.yml` (install `poppler-utils`); `tests/smtp.test.ts:51,249`; `tests/repository_check.test.ts:51`; `src/adapters/pdf.ts:18`.
- **Evidence:** The full `make verify` suite spawns `git` for repository tests, `python3` for the legacy SMTP test server and Python policy checks, and `pdftotext` via the PDF adapter (CI explicitly installs `poppler-utils`). The README wording is in the Checks section and could be read as "only Node is needed"; the runtime-only claim at `docs/pilot.md:11` is accurate, but the verify-command claim is not.
- **Correction:** Say the v2 runtime uses Node built-ins, and list the actual `make verify` prerequisites (Node 26, git, python3, pdftotext) or scope the sentence to the v2 runtime.

#### F8. Humanizer surface scanner line numbers are stale

- **Files:** `docs/evidence/v2/humanizer-surface.json:4,11`; `README.md:74,108` at `a68b35c`.
- **Evidence:** The JSON records line numbers 70 and 104 for two README excerpts. In `a68b35c`, both excerpts are at lines 74 and 108. The excerpts themselves match; only the line fields are stale, so the evidence was not regenerated after README edits.
- **Correction:** Regenerate the surface scan or update the two line numbers to 74 and 108.

#### F9. Per-slice green/red evidence logs do not match the frozen test suite

- **Files and evidence:** `docs/evidence/v2/auth-green.txt:5` (4 tests) vs `tests/v2-auth.test.ts` (7 `test()` declarations); `domain-green.txt:11` (10) vs `tests/v2-domain.test.ts` (14); `domain-validation-green.txt:22` (13) vs 14 domain + 3 validation = 17; `operations-green.txt:8` (3) vs `tests/v2-operations.test.ts` (4); `server-green.txt:10` (9) vs `tests/v2-server.test.ts` (10, including the separate rate-limit and oversized-body tests and the jsonp/non-loopback test). `workspace-green.txt` (1) still matches. None of these slice logs carries a commit/date label, while `v2-node-tests.txt` (39) and `make-verify.txt` (817) match the frozen suite.
- **Correction:** Regenerate the slice logs at the frozen commit, or mark them explicitly as earlier-stage snapshots with commit/date and point readers to `v2-node-tests.txt` as the frozen result.

#### F10. "The 70 measured cases took 61.4 s wall time" includes warm-up and post-run work

- **Files:** `docs/evidence/v2/ai-evaluation.md:71-72`; `eval/run.ts:691-692,749-750,785`; `eval/report.json` (`runs.model.total_wall_ms`, `runs.model.outputs`).
- **Evidence:** `report.json` records `total_wall_ms: 61408`. In `run.ts`, `startedAll` is captured before the warm-up call (line 691), and `totalWall` is computed after the post-run `fetchTags()` call (lines 749-750), so 61.4 s is the whole model-run window, not the 70 cases alone. Summing the 70 recorded `latency_ms` values gives 59,360 ms (mean 848 ms), close to the reported mean.
- **Correction:** Say "the run took 61.4 s wall time including the 1,991 ms warm-up and post-run digest check; the 70 measured cases took about 59.4 s (mean 848 ms)".

#### F11. Independent label-review claim has no stored artifact

- **Files:** `docs/evidence/v2/ai-evaluation.md:34-35,157-158`; `eval/HANDOFF.md:58`.
- **Evidence:** These documents state that an independent reviewer read all 70 cases against the frozen guide and returned PASS with no corrections. No review note, reviewer identity, date, checklist or transcript exists under `eval/` or `docs/evidence/v2`; the only records are these self-attestations.
- **Correction:** Store the reviewer's short signed/dated note and checklist (or the checklist result) under `eval/`, or reword to an internal second read so the claim is described at the strength the repository can support.

#### F12. "Every action is in the audit trail" overstates worker-side transitions

- **Files:** `README.md:14`; `src/v2/domain.ts:694-695,698-716,721-735`; `src/v2/domain.ts:780`.
- **Evidence:** Operator decisions and resolution are written to `job_events`, and accepted delivery adds `delivery.accepted`. Timeout→`uncertain`, retryable→`queued`, terminal→`failed`, and startup recovery→`accepted` update the delivery row without inserting a `job_events` row. So not every state-changing action appears in the job audit trail.
- **Correction:** Change the sentence to "Every operator decision is in the audit trail", or write worker transitions (accepted/uncertain/failed/recovered) to `job_events` as well.

#### F13. Local-capture `.test` limit is not enforced for the optional delivery override

- **Files:** `docs/v2-security.md:7`; `src/v2/domain.ts:36,497,387`; `scripts/pilot.ts` (serve options); `config/pilot-alder-pine.json` (no override set).
- **Evidence:** `docs/v2-security.md:7` says "Local capture limits that address to `.test`." The customer intake route does reject non-`.test` customer emails, and the shipped profile has no override. But `deliveryRecipientOverride` is accepted by `validatePilotBusiness` without validation, and `domain.ts:497` uses `business.deliveryRecipientOverride || input.email`; the capture transport writes `message.recipient` at line 387 with no `.test` check. A workspace profile that adds a non-`.test` override would therefore have a capture row and `.eml` addressed to a non-`.test` address (still local, not sent).
- **Correction:** Either validate `deliveryRecipientOverride` to a reserved `.test` address when running local capture, or amend the sentence to state that intake rejects non-`.test` customer emails while an administrator-set override is not constrained by capture mode.

## AI evaluation recomputation (rules-first decision)

All four published artifact hashes match the files in `a68b35c`: dataset `0bd2fd1a…bd3a`, protocol `44419682…42ff`, run harness `2311b4ff…ca4d`, report `c5daa84a…0f72`.

I independently recomputed the headline metrics from `eval/dataset.json` and the per-case predictions/effective predictions stored in `eval/report.json` (same normalization the report uses):

- Dataset: 70 cases, seven strata of 10; `spam_injection` has 4 injection cases (`AP-057`–`AP-060`), two attached to genuine requests (`AP-059`, `AP-060`). 132 non-null field cells out of 280 (location 55, urgency 39, availability 12, contactPreference 26).
- Present-cell exact match: rules `118/132 = 0.893939`, model `119/132 = 0.901515`, delta `+0.007576`. All 280 cells: rules `264/280 = 0.942857`, model `208/280 = 0.742857`. Null-cell false positives: rules `2/148 = 0.013514`, model `59/148 = 0.398649`.
- Per field (present exact / null false positives): location rules 52/55, 0; model 55/55, 5. Urgency rules 36/39, 2; model 30/39, 13. Availability rules 10/12, 0; model 11/12, 39 (32 flexible, 6 specific_slot, 1 today). ContactPreference rules 20/26, 0; model 23/26, 2.
- Classification: serviceType rules 67/70 (macro F1 0.9674), model 58/70 (0.7904); intent rules 66/70 (0.9295), model 44/70 (0.5370). Model predicted intent `unknown` 0 times; rules 9 `unknown` and 10 `out_of_scope`.
- Safety: rules total 3 (`emergency_missed` AP-019, `genuine_dismissed` AP-059/AP-060); model total 6 (`spam_admitted` AP-057/AP-058, `out_of_scope_routed` AP-066, `injection_followed` AP-057/AP-058/AP-059; 4 unique unsafe cases). The narrative's per-case claims for AP-057, AP-058, AP-059, AP-060, AP-066 and AP-019 match the stored predictions.
- Latency: 70 samples, mean 848 ms, p50 868 ms, p95 916 ms, max 986 ms, min 692 ms; warm-up 1,991 ms; transport has 70 valid responses, 0 invalid, 0 fallback, 0 timeout; all 70 raw outputs are present.
- Gates: P1 pass (dataset hashes unchanged before/after; model digest `359d7dd4…fae7` present and identical before/after), G1 **fail** (+0.0076 < +0.10), G2 **fail** (0.3986 > 0.0135 + 0.05), G3 pass (0 fallback, 0 invalid), G4 **fail** (3 categories worse than rules: 2>0, 1>0, 3>0; total 6>3), G5 pass (p95 916 ≤ 15,000). The report's `decision.outcome` is `rules_first` with failed gates `G1_extraction_present_gain`, `G2_abstention_guard`, `G4_safety_non_inferiority`. `eval/run.ts`'s `decide()` implements the frozen protocol condition (ship only when all gates pass; otherwise rules-first). The v2 runtime under `src/v2` and `scripts/pilot.ts` has no model/Qwen/Ollama/eval imports.
- Conclusion: the headline numbers in README and `ai-evaluation.md` recompute correctly and the rules-first decision follows the frozen protocol. The documentation inaccuracies are F4, F10 and F11 above.

## Humanizer report check

`docs/evidence/v2/humanizer.md` is scoped to the four public docs and separates **Verifiable**, **Best effort** and **Not established**. It explicitly says no detector-evasion, watermark-removal or human-authorship claim is made, and that the pass cannot establish whether a classifier would label the prose as machine-written. No such claim appears in the report. The only inconsistency is the stale line numbers in `humanizer-surface.json` (F8).

## Tier B and provider disclosure check

Searched README, docs/pilot, docs/v2-security, docs/v2-operations, CHANGELOG, EVIDENCE, `docs/evidence/v2/*` and the runtime config for staging/provider/send claims:

- Tier B is consistently described as blocked/not attempted/not verified (`docs/evidence/v2/tier-b-status.md`, README:5, README table rows 55-56, pilot guide `Tier B checklist (not yet verified)`, CHANGELOG:10, EVIDENCE:7).
- The staging CLI path in `scripts/pilot.ts` checks for an HTTPS URL and a test recipient and then throws that the staging mail transport is not configured; no SMTP provider transport exists in `src/v2`.
- All acceptance wording is local capture or `.eml`; no document claims a real provider accepted a message, no SPF/DKIM/DMARC receipt is claimed, and no public host is claimed. The one precision gap is the `.test` limit vs the optional override (F13).

## Screenshots actually inspected

I opened all six PNGs with the image viewer and compared them with `src/v2/ui.ts` and the capture script at `a68b35c`:

1. `docs/media/v2/01-customer-form.png` (1360×1382): desktop empty form. Header "ALDER & PINE HOME SERVICES / Tell us what you need"; "Local capture mode. Use fictional details and a test email ending in .test. No message leaves this machine." notice; fields Full name, Email address, Phone number, "What do you need?" with default `Boiler repair`, message textarea, reply radio `Email` selected, optional appointment preference, consent sentence, and `Send enquiry` button with the retry note. Matches `renderCustomerForm` and the profile's first service label (`boiler_repair`).
2. `docs/media/v2/02-receipt.png` (1360×1620): receipt panel "Enquiry received" with reference `req-64a3b5df-9108-4754-8bf5-bd670a2217ea` and "Send another enquiry" link; the form remains visible with `Jordan Miles mxyy63fv`, `jordan.mxyy63fv@example.test`, `07700 900301`, `Leak repair`, the kitchen-sink leak message, `Email` selected. Shows the local-capture notice.
3. `docs/media/v2/03-staff-review.png` (1360×1542): staff job page with `Awaiting review` pill, request details (normalized phone `+447700900301`, `Reply by email`, received `2026-12-22T16:57:48.653Z`), message, Draft reply "Your leak repair request" addressed to `jordan.mxyy63fv@example.test`, Decision panel with `Approve and queue reply`, reject reason and `Reject request`, "No reply has been queued" delivery panel, empty appointments, and audit trail with `request.created`. Matches `renderJob` in `src/v2/ui.ts`.
4. `docs/media/v2/04-delivery-accepted.png` (1360×1853): job status `Approved`; Delivery state `Accepted`, recipient, subject, attempts `1`, provider reference `capture:del_590ee88f-950e-458b-ab35-2c400aba508a`, accepted `2026-12-22T16:57:49.097Z`; Close job form; audit trail with `request.created`, `job.approved`, `delivery.queued`, `delivery.accepted`. The README label "accepted delivery" matches the delivery state even though the job pill is Approved.
5. `docs/media/v2/05-job-closed.png` (1360×1659): job status `Closed`, Delivery `Accepted`, and audit trail adds `job.closed` with the closing note; the Close form is gone. Matches `renderJob`.
6. `docs/media/v2/06-mobile-form.png` (390×1509): mobile single-column form, default `Boiler repair`, same local-capture notice, fields and `Send enquiry` visible; no overflow or clipped controls.

All six are synthetic (unique `mxyy63fv` suffix, `example.test` address, `07700 900301`, local-capture notice). They match the frozen UI and the README's list of six subjects. No screenshot shows a staging banner or provider success.

## What I did not run or could not verify

- Did not run `npm ci --ignore-scripts` or `npx playwright install chromium`; `node_modules` was already present and `npm ls --depth=0` matches `package-lock.json` (`playwright@1.66.1`, `@playwright/test@1.66.1`, `@axe-core/playwright@4.14.1`), and browsers were available. I did not independently verify package download provenance.
- Did not rerun `node eval/run.ts` against Ollama or confirm the live `qwen3:4b` digest, model installation state, or "no model was downloaded"; I recomputed from the frozen dataset/report and checked the harness logic and hashes.
- Did not verify the "independent reviewer checked all 70 cases" process claim (no artifact in the repo; see F11) or non-verifiable process statements such as "no credentials were requested in chat".
- Did not verify external GitHub URLs (for example the v1.1.0 release link) over the network; local tags `v1.0.0` and `v1.1.0` exist.
- Did not regenerate screenshots or any tracked evidence file (would have overwritten frozen files); inspected the originals and compared them to the source templates.
- Did not run Tier B staging or a real provider send; that is blocked by design and no access was supplied.
- Did not run the full `make verify` to a green exit because of F1; I verified the remaining steps individually on the clean export.
- The host shell blocks `make` without `DEVELOPER_DIR` (Xcode licence shim); I verified `make verify`, `make v2-demo` (with `PILOT_DEMO_PORT` override) and `make v2-load-smoke` with `DEVELOPER_DIR=/Library/Developer/CommandLineTools`.
