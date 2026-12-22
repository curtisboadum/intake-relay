# Independent code and security review — Intake Relay v2

**Reviewed commit:** `1b35ac8` (HEAD, `feat/intake-relay-v2`), diff against `4309c2a`  
**Reviewer:** Independent read-only subagent  
**Date:** 2026-12-22  
**Verdict:** **Changes required.** The frozen commit fails its own offline repository gate, and there are substantive security, domain-invariant and recovery defects.

## Scope and method

- Inspected the complete v2 diff (`src/v2/*`, `scripts/pilot.ts`, `docs/v2-*.md`, `docs/pilot.md`, `README.md`, v2 tests, browser tests, CI/Makefile) at commit `1b35ac8` using `git show HEAD:…`.
- Compared against the v1 core schema in `src/db.ts` and the v1 contract in `01_contract/intake.state.json`.
- Ran adversarial Node probes against the frozen v2 source (source files were unchanged in the working tree throughout).
- Did **not** inspect the full legacy v1 source/tests, real provider behavior, hosted deployment, or Playwright runtime. No Playwright test was run.
- Did **not** run full `make verify`; its `repository_check.mjs` step was run directly instead and failed on the frozen commit.
- **Working-tree drift:** the worktree was clean except `?? eval/` at review start. During review another process modified tracked docs/tests (`CHANGELOG.md`, `README.md`, several `docs/evidence/v2/*` files, `tests/browser/pilot.spec.ts`, `tests/v2-server.test.ts`). The reviewer did not edit any tracked file. No file under `src/v2/` was modified. All line references below are to `HEAD` (`1b35ac8`), not the drifted working tree.

## Commands actually run

| Command | Result |
| --- | --- |
| `node --test tests/v2-*.test.ts` | **29 passed, 0 failed** (at frozen HEAD, before working-tree drift) |
| `node scripts/repository_check.mjs` | First run: exit 1, `repository_check: cannot list tracked files` because `/usr/bin/git` hit the Xcode licence shim in this shell. Rerun with `DEVELOPER_DIR=/Library/Developer/CommandLineTools` as `scripts/verify.sh` does on Darwin: **exit 1** with `private-path` findings in three evidence files |
| Inline `node --input-type=module` probes (no source files written) | Confirmed: contact-identifier split; duplicate reference reused after window; failed delivery cannot close; malformed verifier accepted at startup; backup temp file mode 0644/PII; restore failure leaves output; login challenge still valid after failed login; `application/jsonp` accepted; retention without `captureDir` leaves `.eml` and reports it as removed; contact-created event survives retention |
| `git diff --name-only -- src/v2` | empty (approved source matches HEAD) |

`node --version`: `v26.13.1`.

## Findings by severity

### Blocking

#### B1. Frozen commit fails `repository_check.mjs` / `make verify`, while evidence claims it passed

- **Files:** `docs/evidence/v2/domain-validation-green.txt:1,3,15,17`; `docs/evidence/v2/operations-green.txt:1,3`; `docs/evidence/v2/operations-red.txt:1,3,22-47`; `scripts/verify.sh:9`; `docs/evidence/v2/make-verify.txt:862-870`; `docs/evidence/v2/v2-node-tests.txt:36`
- **Failure scenario:** CI runs `make verify` → `scripts/verify.sh` → `node scripts/repository_check.mjs`. That script lists tracked files from HEAD and flags any absolute `/Users/...` path via `PRIVATE_PATH`. Three committed evidence transcripts contain `/Users/curtis/Code/intake-relay-v2/...`, so the frozen commit fails its advertised verification gate.
- **Evidence:**
  ```text
  docs/evidence/v2/domain-validation-green.txt: private-path
  docs/evidence/v2/operations-green.txt: private-path
  docs/evidence/v2/operations-red.txt: private-path
  EXIT:1
  ```
  Yet `docs/evidence/v2/make-verify.txt:862,870` records `pass 804` and `repository_check: ok`. `v2-node-tests.txt` records 28 tests while `tests/v2-*.test.ts` at HEAD contains 29. The evidence appears to have been generated before all evidence files were added.
- **Suggested correction:** Scrub machine paths to `<repo>`/`$REPO`, regenerate all evidence after the final tree is assembled, commit, and rerun `make verify` from a clean clone. Do not cite a green gate from a pre-change run.

### High

#### H1. Backup writes a plaintext SQLite snapshot with default (0644) permissions inside the chosen output directory

- **Files:** `src/v2/operations.ts:109-130`; CLI path `scripts/pilot.ts:94-105`; docs `docs/v2-operations.md:41-49`
- **Failure scenario:** An operator runs `pilot.ts backup … --out ~/private-backups/pilot.backup.enc` where `~/private-backups` already exists with normal mode 0755. `mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 })` does not tighten an existing directory. `VACUUM INTO` then creates `pilot.backup.enc.plain-<uuid>.sqlite` in that directory with the process umask (0644). Any other local user can read the complete plaintext customer database during encryption; a crash, `SIGKILL`, or full disk before `finally` leaves the plaintext file behind indefinitely. The encrypted output is mode 0600, but the temporary snapshot is the sensitive artifact.
- **Evidence:** Probe with a pre-existing 0755 directory and `umask 022`:
  ```text
  parent mode: 755   temp mode during VACUUM: 644
  temp contains PII: true   temp exists after: false
  encrypted output mode: 600
  ```
  The mode was observed by wrapping `db.exec` and reading the SQLite temp path immediately after `VACUUM INTO`.
- **Suggested correction:** Create a fresh 0700 temp directory with `mkdtempSync` on the same filesystem, put the snapshot there, and `chmod 0600` the snapshot immediately after `VACUUM INTO`; reject or tighten an unsafe existing output directory. Write the encrypted output through a temp file + rename/fsync and remove partial output on failure. Add a test that inspects the temp file mode and the existing-directory case.

#### H2. A failed (or reconciled-to-failed) delivery traps the job permanently: no close path and no retention path

- **Files:** `src/v2/domain.ts:584-604` (`closeJob`), `src/v2/domain.ts:718-733` (`resolveDelivery`), `src/v2/ui.ts:153`; docs `docs/v2-operations.md:32-39`
- **Failure scenario:** A transport returns `fatal`, exhausts `max_attempts`, or a timeout is reconciled as `failed` after operator checks. The delivery is `failed`, the job remains `approved`. `closeJob()` only accepts `delivery.state === 'accepted'` and returns `DELIVERY_NOT_TERMINAL`; `resolveDelivery()` only accepts `uncertain` and returns `NOT_UNCERTAIN`; the inbox hides the close form. Because retention only deletes `closed`/`rejected` jobs, the job and its customer data can never be closed or retained.
- **Evidence:**
  ```text
  fatal: run.failed=1; delivery=failed; close => {"kind":"conflict","reason":"DELIVERY_NOT_TERMINAL"}
  timeout-then-failed: resolve=delivery_resolved; delivery=failed; close => {"kind":"conflict","reason":"DELIVERY_NOT_TERMINAL"}
  ```
  The runbook tells the operator to record `failed` when evidence shows no acceptance, but gives no way to terminate the job afterward.
- **Suggested correction:** Define an explicit terminal path for failed delivery: allow closing an approved job once delivery is terminally failed with a required close note, or add a separate reviewed recovery/requeue state. Update `closeJob`, UI, runbook, retention eligibility and tests. Test both fatal/retry-exhausted and uncertain→failed.

#### H3. Contact identity and ambiguity checks are bypassed by secondary email/phone changes

- **Files:** `src/v2/domain.ts:413-430` (lookup/create), `src/v2/domain.ts:464` (recipient), `src/v2/domain.ts:479-500` (job view); docs `docs/v2-security.md:48`
- **Failure scenario:**
  1. Contact C1 is created with email A and phone P1.
  2. C1 submits a new request with email A and a new phone P2. Lookup matches only `byEmail=C1`; `byPhone` is undefined because P2 was never stored in `contacts`. The request payload stores P2, but `contacts.phone` remains P1. The staff job view returns `contact.phone = P1`, not the P2 the customer just supplied.
  3. Another person submits email B and phone P2. Neither lookup finds a contact, so a new contact C2 is created. The system now has two contacts whose persisted requests share P2 and never raised `CONTACT_AMBIGUOUS`.
  This directly contradicts “Contacts are unique by normalized email and by normalized phone” and means ambiguity detection only sees the original contact row, not identifiers supplied on later requests.
- **Evidence:** Probe output:
  ```text
  b contact in job: +447700900101   payload phone: +447700900202
  third result: created   contacts total: 2   sameContactAB: true
  distinct contacts sharing phone in persisted requests: 2
  ```
- **Suggested correction:** Normalize contact identifiers into a separate table with unique `(kind, value)` constraints, check incoming email and phone against all known identifiers, and either attach/update both identifiers transactionally after ambiguity checks or refuse the mismatch for operator resolution. Surface the request's own normalized email/phone in the job view. Add regression tests for both changed-email and changed-phone repeats.

### Medium

#### M1. Malformed verifier with a valid scrypt prefix passes startup validation even though all logins fail

- **Files:** `src/v2/auth.ts:17,98-107`; docs `docs/v2-security.md:19`; test `tests/v2-auth.test.ts:51-56`
- **Failure scenario:** The regex accepts arbitrary-length base64url salt/hash fields, and `createStaffAuth` checks only the regex and `N/r/p`. A truncated/corrupted value such as `scrypt$16384$8$1$aa$bb` starts the server successfully, but `verifyPassword` rejects it because salt length is not 16 and hash length is not 32. Every login then returns “password not recognised”, contradicting “malformed verifier configuration fails startup”.
- **Evidence:** Probe: `createStaffAuth({passwordHash:'scrypt$16384$8$1$aa$bb'})` succeeded; login with any password returned `{ ok:false, reason:'invalid' }`. The test named “refuses … malformed verifier” only tries `''` and `'plaintext'`.
- **Suggested correction:** Validate decoded salt length (16) and hash length (32), canonical base64url encoding and format in one shared parser used by both `createStaffAuth` and `verifyPassword`. Add tests for truncated salt/hash, invalid base64 and wrong cost parameters.

#### M2. Duplicate receipts return an unbound request reference that can later create a different job

- **Files:** `src/v2/domain.ts:432-448`; `src/v2/server.ts:253-254`; `src/v2/public/form.js:134-140`; docs `docs/pilot.md:56-57`
- **Failure scenario:** Job A is created with request reference R1. Within the 30-minute window the same contact submits the identical content with a new reference R2. The domain returns `kind:'duplicate'` with `jobId` A but `requestId: R2` and `originalRequestId: R1`; the server responds with `requestId: R2`; the browser clears its pending state and displays R2 as the customer’s reference. No `requests` row exists for R2. After the window expires, resubmitting R2 with identical content creates a new Job B under R2. The customer was told a reference that neither identifies the original job to staff nor remains idempotent.
- **Evidence:** Probe: duplicate returned `requestId=req-…0002`, `originalRequestId=req-…0001`; after advancing the clock, the same R2 produced `kind=created`, a new job and 2 jobs total.
- **Suggested correction:** Either return `originalRequestId` on duplicate (and have the form display it), or persist a durable alias mapping the duplicate R2 to the original request/job so replays after the window still resolve the original job. Add an end-to-end test covering the receipt reference and post-window replay.

#### M3. Security documentation falsely states that public input never controls the delivery recipient

- **Files:** `src/v2/domain.ts:464`; `docs/v2-security.md:7,10`; `docs/pilot.md:138`; config `config/pilot-alder-pine.json`
- **Failure scenario:** The security model says “Public customer input … never controls recipient, sender, host, file path or SQL” and “Delivery worker … does not accept a recipient from a browser form”. In fact, when no `deliveryRecipientOverride` is configured (the shipped pilot profile has none), `input.email` becomes `jobs.recipient` and is copied into `deliveries.recipient`. Local capture is mitigated by rejecting non-reserved test emails, but any future staging enablement based on this document would assume an allowlist that the code does not enforce. The staging checklist itself says delivery must be allowlisted to the supplied test mailbox; no such code exists in the v2 path.
- **Evidence:** Source line 464; pilot config has no override; docs lines cited. Staging CLI currently stops before serving, so this is a trust-boundary/documentation defect rather than an active provider exploit.
- **Suggested correction:** Correct the docs to state that the customer email can become the recipient after staff approval, or enforce `deliveryRecipientOverride`/an explicit test-recipient allowlist in staging before enabling it. Add a test proving the intended recipient boundary.

#### M4. Restore failure leaves a plaintext, unverified database file at the requested output path

- **Files:** `src/v2/operations.ts:132-159`
- **Failure scenario:** A valid AES-GCM backup decrypts to bytes that are not a valid SQLite database (or fails `integrity_check`). `writeFileSync` has already created `outPath` mode 0600; `new DatabaseSync(outPath)` or `PRAGMA integrity_check` throws, and the `finally` only closes the handle. The unverified plaintext file remains. A retry is refused because the output now exists, and an operator could mistake the leftover for a usable restore.
- **Evidence:** Probe with a valid GCM ciphertext of non-SQLite bytes:
  ```text
  restore error: file is not a database | output left behind: true | size: 512
  ```
- **Suggested correction:** Track whether validation completed and unlink `outPath` (and any `-wal`/`-shm`/journal sidecars) on any failure after creation. Consider `PRAGMA foreign_key_check` and expected schema checks too. Add a test for failed-restore cleanup and overwrite refusal.

### Low

#### L1. `Content-Type` validation accepts `application/jsonp` and other prefixes

- **Files:** `src/v2/server.ts:228-230`; docs `docs/v2-security.md:36`
- **Failure scenario:** `String(req.headers['content-type']).toLowerCase().startsWith('application/json')` accepts `application/jsonp`, `application/json-seq`, etc. Probe returned `201` for `Content-Type: application/jsonp`. This is not a browser-simple CORS type, but it violates the documented “only `application/json`” contract and complicates future proxy/body-parser assumptions.
- **Suggested correction:** Parse the media type before `;`, trim, lowercase, and require exact equality with `application/json`. Add a negative test for `application/jsonp`.

#### L2. Login challenges are not one-time on failure, and unauthenticated GETs can mint challenge rows without limit

- **Files:** `src/v2/server.ts:276-292`; `src/v2/auth.ts:148-166`; docs `docs/v2-security.md:17`
- **Failure scenario:** `consumeLoginChallenge` is called only after a successful `login()`. A failed password attempt leaves the challenge/cookie valid, so the same challenge can be replayed until success or ten-minute expiry. Probe confirmed `verifyLoginChallenge()` still returns true after a failed login. Separately, every `GET /staff/login` inserts a challenge row with no rate limit; an unauthenticated client can grow `staff_login_challenges` until retention/cleanup.
- **Suggested correction:** Consume the challenge after the first CSRF-valid verification attempt (including failures), or document that it is bound to cookie/CSRF but reusable; rate-limit or bound challenge minting and test replay after failure and repeated GETs.

#### L3. Retention reports capture files as removed even when it leaves `.eml` files; request-scoped events survive

- **Files:** `src/v2/operations.ts:210-216,221-251`; docs `docs/v2-operations.md:55`
- **Failure scenario:** `runRetention(db, { apply: true })` does not require `captureDir`. It deletes delivery rows and reports `captureFiles: N` but skips the unlink loop, leaving captured email files with PII. Additionally, deletion of `job_events` is only by `job_id`; the `contact.created` event (`job_id = NULL`, `request_id = R`) survives after the request and contact are deleted. The CLI passes `captureDir`, but the exported service/API and the test path do not, and unlink errors are silently swallowed.
- **Evidence:** Probe with an accepted delivery, `runRetention(...,{apply:true})` and no `captureDir`: report `captureFiles:1`; `.eml` still present; only remaining `job_events` row was `contact.created` with `job_id:null`.
- **Suggested correction:** Require `captureDir` or a delivery-file resolver when deleting deliveries, surface unlink failures, and delete events by `job_id OR request_id`; add tests that actually verify file removal and residual events.

#### L4. `trustProxy` trusts the first `X-Forwarded-For` hop from a loopback socket

- **Files:** `src/v2/server.ts:131-138,231,285`
- **Failure scenario:** With `trustProxy: true` behind a common proxy that appends the real peer (`X-Forwarded-For: client-supplied, real-ip`), the code uses the first, client-controlled value. An attacker can rotate that value to bypass the per-IP intake limit and the staff login lockout. The CLI currently hardcodes `trustProxy:false`, so this is dormant until a proxied deployment uses the option.
- **Suggested correction:** Trust only the rightmost hop appended by a configured trusted proxy (or a trusted-proxy allowlist), strip/ignore client-supplied XFF, and add proxy-spoof regression tests.

#### L5. Auth tests claim expiry, CSRF rotation and cookie hardening without asserting them

- **Files:** `tests/v2-auth.test.ts:19-35,51-56`; `tests/v2-server.test.ts:61-84`; `tests/v2-operations.test.ts:62-112`
- **Failure scenario:** The test named “sessions are stored hashed, expire, rotate CSRF and are revoked” never advances the clock to expiry and never checks that CSRF changes; it only checks hash/main/logout. The server test named “login sets a hardened session cookie” never inspects `Set-Cookie` at all, so it would pass if `HttpOnly`/`SameSite=Strict`/`Secure` were removed. The malformed-verifier test tries only empty/plaintext values. The backup test checks only final ciphertext mode, not temporary plaintext mode; the retention test omits `captureDir`, so capture deletion is untested.
- **Suggested correction:** Split and strengthen tests: clock-advance session expiry, cookie-attribute assertions for both modes, malformed verifier variants, temp-file permission cleanup, and retention file removal.

#### L6. v1 migration commits row-by-row and aborts mid-run on the first unrepresentable/ambiguous row

- **Files:** `src/v2/domain.ts:763-818`; docs `docs/pilot.md:82`
- **Failure scenario:** If row 1 migrates and row 2 has an unrepresentable payload or an email/phone pointing at two existing contacts, row 1 is committed and row 2 throws `MIGRATION_UNREPRESENTABLE`. The database is left partially migrated; rerunning skips row 1 via `migration_map` and stops at row 2 again. There is a pre-migration backup and the operation is documented as idempotent/re-runnable, so impact is limited, but there is no atomic or explicit partial-report contract.
- **Suggested correction:** Wrap the whole migration in one transaction or document/return partial progress and the exact blocking source IDs; add a test with a mid-run conflict.

#### L7. `serve` allows a non-loopback `--host` while forcing `cookieSecure:false` in local-capture

- **Files:** `scripts/pilot.ts:145-150`; docs `docs/pilot.md:45`
- **Failure scenario:** `node scripts/pilot.ts serve DIR --host 0.0.0.0` binds the local-capture service to all interfaces over plain HTTP with session cookies lacking `Secure`. The docs only say loopback is the default, but local-capture is presented as a local boundary. An operator following the CLI usage can accidentally expose the staff inbox (shared passphrase, no TLS) to the LAN.
- **Suggested correction:** Reject non-loopback hosts in local-capture (or require an explicit unsafe override with a warning and Secure/TLS configuration); add a startup test.

### Nits

#### N1. Capture-mode wording says `.test` only, but all reserved suffixes are accepted

- **Files:** `src/v2/public/validation.js:5,19-24`; `README.md:65`; `docs/v2-security.md:40`; `src/v2/ui.ts:45`; `src/v2/server.ts:246`
- **Scenario:** Capture mode accepts valid addresses ending in `.example`, `.invalid` and `.localhost` as well as `.test`, while the UI, README and error text say `.test only`. All are reserved, so this is a wording inconsistency, not a safety bypass.
- **Correction:** Say “reserved test domains” everywhere or restrict `isReservedEmail` to `.test`.

#### N2. Evidence test counts are stale relative to frozen HEAD

- **Files:** `docs/evidence/v2/v2-node-tests.txt:36`; `docs/evidence/v2/make-verify.txt:862`
- **Scenario:** `v2-node-tests.txt` reports 28 tests, while `node --test tests/v2-*.test.ts` at HEAD runs 29 (the workspace test is included). This is secondary to B1 but reinforces that evidence was not regenerated from the frozen tree.
- **Correction:** Regenerate evidence from the final commit and assert the recorded count matches the command the document names.

## What I did not inspect or run

- Full `make verify` (only `tests/v2-*.test.ts` and `repository_check.mjs` directly; B1 already blocks the gate).
- Playwright/browser suite (`make verify-browser`); browser tests were inspected statically only. The current working tree has an added keyboard test from another process that is not part of `1b35ac8`.
- Legacy v1 test suite and full v1 implementation; only the v1 schema/contract relevant to migration was inspected.
- Clean-clone verification, live HTTPS/reverse proxy, real SMTP/provider send, host disk encryption, and real customer data.
- Multi-process concurrency stress of SQLite beyond the single-process transaction code path.

## Overall assessment

The v2 boundary has solid pieces: shared browser/server validation, parameterized SQL, server-rendered escaping, strict CSP, hashed server-side sessions, CSRF checks, idempotent approval/enqueue, explicit uncertain delivery state, and refusal to enable staging mail. However, the frozen commit is not acceptable as a verified candidate because its repository gate fails, backup handling can expose plaintext customer data to other local users, failed deliveries have no terminal path, and contact identity can split or go stale while bypassing ambiguity detection. Fix B1 and H1–H3 before recutting the candidate; then disposition the medium findings and regenerate evidence from a clean tree.
