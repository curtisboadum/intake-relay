# Code and security findings recheck — Intake Relay v2

**Rechecked commit:** `a68b35c` (`feat/intake-relay-v2`)  
**Previous reviewed commit:** `1b35ac8`  
**Reviewer:** Independent read-only subagent  
**Date:** 2026-12-22  
**Verdict:** **Still changes required.** One Blocking finding remains reopened by a new cause. Most original fixes are correct; one new Medium migration regression and two Low residuals were found.

## Scope and method

- Reviewed the full diff `1b35ac8..a68b35c` for `src/v2/*`, `scripts/pilot.ts` context, v2 tests, relevant docs and evidence.
- Re-ran targeted adversarial probes against `a68b35c` source. No tracked files were edited. Only this recheck report was written.
- `eval/` changes (`eval/*`, AI evaluation docs) are outside this code/security recheck per instruction and were not evaluated.
- Did **not** run Playwright, full `make verify`, legacy v1 tests, hosted/reverse-proxy behavior, or live provider tests.
- Worktree was clean at `a68b35c` during review.

## Commands actually run

| Command | Result |
| --- | --- |
| `node --test tests/v2-*.test.ts` | **39 passed, 0 failed** |
| `DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/repository_check.mjs` | **Exit 1:** `review/code-security.md: private-path` |
| Inline `node --input-type=module` probes | Asserted backup temp directory mode/cleanup, failed-delivery closure, identifier conflict/attach, malformed verifier rejection, duplicate alias after window, restore cleanup, exact media type, challenge replay, retention cleanup, proxy rightmost-hop behavior, `.test` suffix rule, backup failure cleanup, and migration on a pre-existing contact |

`node --version`: `v26.13.1`.

## Status of each original finding

| ID | Original severity | Recheck status | Reason |
| --- | --- | --- | --- |
| B1 | Blocking | **Not fixed** | Original evidence files are clean, but tracked `review/code-security.md:35` now contains an absolute user-home path and fails the same gate. `make-verify.txt:873,883` still claims 817 pass and `repository_check: ok`. |
| H1 | High | **Fixed** | `encryptBackup` now creates a fresh 0700 temp directory (`mkdtempSync`), snapshots inside it, chmods snapshot to 0600, and removes the temp directory on success and failure. Probe: parent 0755, temp dir 700, output 600, zero residue after success and after simulated post-VACUUM failure. |
| H2 | High | **Fixed** | `closeJob` and inbox now allow closing approved jobs with `accepted` **or** `failed` delivery. Probe closed fatal, retry-exhausted and uncertain→failed jobs; unresolved `uncertain` still returns `DELIVERY_NOT_TERMINAL`. Docs and UI text updated. |
| H3 | High | **Fixed** (new regression R1) | Added `contact_identifiers(kind,value)` uniqueness and request-scoped contact display. Probe: secondary phone attaches to the existing contact; a second existing contact with conflicting email/phone gives `CONTACT_AMBIGUOUS`; no split across contacts; job view shows the request's phone. New migration backfill regression is R1 below. |
| M1 | Medium | **Fixed** | `parseVerifier` now validates salt 16 bytes, hash 32 bytes and canonical base64url, and is used at startup. Probe rejected truncated/non-canonical variants; tests added. |
| M2 | Medium | **Fixed** | Duplicate now returns the original request reference and persists `request_aliases`. Probe: duplicate returns original ID; same alias after the window replays the original job; changed content under the alias returns `REQUEST_ID_REUSED`; one job only. |
| M3 | Medium | **Fixed / accepted** | `docs/v2-security.md:7-10` now accurately states customer email becomes recipient unless an override exists, and explicitly notes staging test-recipient allowlisting is not implemented. Staging CLI remains disabled, so no false enforcement claim remains. |
| M4 | Medium | **Fixed** (residual R3) | Restore now checks foreign keys and removes output plus sidecars on any post-write validation failure. Probe with valid GCM ciphertext of non-SQLite bytes left no output or sidecars. Residual partial-write gap is R3. |
| L1 | Low | **Fixed** | Media type is parsed before `;` and compared exactly to `application/json`. Probe: `application/jsonp` and `application/json-seq` → 415; `application/json` → 201; `Application/JSON; charset=utf-8` → 200. |
| L2 | Low | **Fixed** | Challenge is consumed after first CSRF-valid POST before password check; login page GET is throttled 60/10 min. Probe: failed login 401 then same challenge replay 403. Tests and docs updated. |
| L3 | Low | **Fixed** (residual note) | `runRetention(...,apply:true)` now throws when deliveries exist without `captureDir`; deletes aliases, events by job or request, identifiers and capture files. Probe: audit events, aliases and identifiers 0; `.eml` files 0; no-captureDir apply throws. Residual unlink-after-commit note below. |
| L4 | Low | **Fixed** | `clientKey` uses the rightmost X-Forwarded-For hop. Probe with `trustProxy:true`: changing leftmost value with same rightmost gave 201 then 429; changing rightmost gave 201. |
| L5 | Low | **Fixed** | Auth tests now cover clock expiry, separate-login token/CSRF rotation, malformed variants and challenge consumption; server tests assert HttpOnly/SameSite and staging Secure; backup/retention tests cover temp dir and capture deletion. 39/39 pass. |
| L6 | Low | **Fixed** (new regression R1) | Migration rows now run in one transaction; test verifies rollback of a mid-run unrepresentable row. New issue: lookup now depends on `contact_identifiers` but direct migration does not backfill it — R1 below. |
| L7 | Low | **Fixed** | `startPilotServer` rejects non-loopback hosts in `local-capture`; test added. CLI inherits the guard. Probe/test passes. |
| N1 | Nit | **Fixed** | `isReservedEmail` now requires `.test`. Probe: `.example`, `.invalid`, `.localhost` rejected in capture mode. Docs/UI match. |
| N2 | Nit | **Fixed** | `docs/evidence/v2/v2-node-tests.txt:40` now records 39 tests, matching the 39 run at HEAD. (B1 still invalidates the overall gate claim.) |

## Remaining findings

### Blocking

#### B1. Repository gate still fails — now due to tracked review report containing an absolute home path

- **Files:** `review/code-security.md:35`; `scripts/verify.sh:9`; `docs/evidence/v2/make-verify.txt:873,883`
- **Failure scenario:** The three previously offending evidence files are clean. However commit `a68b35c` includes `review/code-security.md`, whose line 35 contains a literal absolute path under the macOS user home directory. `scripts/repository_check.mjs` scans tracked files with its `PRIVATE_PATH` rule and fails the whole `make verify` gate. `make-verify.txt` still claims `pass 817` and `repository_check: ok`, so the committed evidence is again stale relative to the frozen tree.
- **Evidence:** `DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/repository_check.mjs` → `review/code-security.md: private-path`, exit 1. The same file is tracked (`git ls-files review` → `review/code-security.md`).
- **Suggested correction:** Sanitize the literal home path in `review/code-security.md` (or exclude review artifacts from the check, though sanitizing is cleaner), commit that change, regenerate `docs/evidence/v2/make-verify.txt` after the final tree exists, and rerun `make verify` from a clean clone.

### New regressions / residuals

#### R1 — Medium (new regression): direct v1 migration no longer finds pre-existing contacts because `contact_identifiers` is not backfilled in the migration path

- **Files:** `src/v2/domain.ts:371-372` (backfill only in `createPilotService`), `src/v2/domain.ts:796-852` (migration queries `contact_identifiers`), `scripts/pilot.ts:69-83` (CLI calls `openPilotDatabase` then `migrateV1Database`, not `createPilotService`)
- **Failure scenario:** An upgraded database from `1b35ac8` has existing `contacts` rows but no `contact_identifiers` rows (the table is new). Running the documented `pilot.ts migrate-v1 DIR --apply` directly creates the table via schema, but never runs `createPilotService`'s backfill. Migration then sees no owner for an existing contact's email/phone, tries to insert a new contact with the same identifiers, and fails with a `UNIQUE constraint failed` on `contacts.email_norm` or `contacts.phone_norm`. The whole transaction rolls back, so data is safe, but migration is blocked until the operator happens to start the service first (or manually backfills).
- **Evidence:** Probe inserted a pre-existing `contacts` row without `contact_identifiers`, then called `migrateV1Database` on a v1 row matching that contact:
  ```text
  migration into pre-existing v2 contact (no backfill): UNIQUE constraint failed: contacts.phone_norm
  ```
  The new atomic migration test manually seeds `contact_identifiers`, so it does not exercise the upgrade path.
- **Suggested correction:** Backfill `contact_identifiers` from `contacts` (and, ideally, reconstruct secondary identifiers from existing `requests.payload_json`) at the start of `migrateV1Database` or in a shared database-upgrade routine called by both `createPilotService` and the migration CLI. Add a test migrating into a pre-existing contact created without identifier rows.

#### R2 — Low (new regression): backup output uses one `writeSync` call and ignores short writes

- **Files:** `src/v2/operations.ts:131-141`
- **Failure scenario:** `writeSync(fd, output)` can return fewer bytes than `output.length` (for example on a short write/disk-full boundary) without throwing; the code ignores the return value, fsyncs, reports `bytes: output.length`, and reports success. The encrypted file would then be truncated and only fail later at restore. The previous `writeFileSync` looped until the whole buffer was written.
- **Evidence:** Code inspection. Probe on a normal filesystem wrote the full 151,584 bytes, but there is no length check or write loop.
- **Suggested correction:** Use `writeFileSync(fd, output)` (which handles full writes) or loop on `writeSync` until all bytes are written; verify the written count before returning.

#### R3 — Low (residual after M4): restore writes plaintext before the cleanup `try`, so a partial write failure can still leave a plaintext output

- **Files:** `src/v2/operations.ts:165-182`
- **Failure scenario:** `writeFileSync(input.outPath, plain, { flag:'wx', mode:0o600 })` executes before the `try` block that removes the output on validation failure. If `writeFileSync` partially writes and then throws (for example `ENOSPC`), the catch cleanup is never entered and a partial plaintext database remains at `outPath`. Invalid-database cleanup itself is fixed and verified.
- **Evidence:** Code inspection; the M4 probe for decryptable non-database bytes now leaves no output.
- **Suggested correction:** Extend the cleanup `try/catch` to cover the write itself, or write via a temp file and remove it on any failure before final validation.

### Residual notes (not separately counted)

- If retention removes the database rows successfully but a capture-file `unlinkSync` then throws a non-`ENOENT` error, the DB commit is already done and subsequent retention runs can no longer find that orphan `.eml` file. The new throw is better than silent success, but a preflight or quarantine/move-before-commit step would make failure recoverable.
- A process crash during backup can leave the private 0700 `.ir-backup-*` directory with a 0600 snapshot; this is no longer cross-user readable, but operator cleanup should be documented.
- H3 fixes new/upgraded service paths; identifiers supplied only as secondary values in old `1b35ac8` request payloads are not reconstructed unless explicitly backfilled.

## Remaining counts

- **Original findings:** 16 fixed, 0 accepted, **1 not fixed** (B1, Blocking).
- **New/residual findings:** 1 Medium (R1), 2 Low (R2, R3).
- **Grand remaining:** **Blocking 1, High 0, Medium 1, Low 2, Nits 0.**

## What was not run

- Full `make verify` (its `repository_check.mjs` step was run directly and failed).
- Playwright/browser suite; browser tests were inspected only through the commit diff.
- Legacy v1 test suite, live reverse proxy/TLS, real mail provider, external hosted environment.
- `eval/` harness or its 70-case evaluation; out of code/security scope per instruction.

## Blocking/high summary

The only remaining Blocking item is **B1**, reopened by the tracked `review/code-security.md` private-path match rather than by the original evidence files. There are **no remaining High findings**; H1–H3 are fixed, with the migration-upgrade regression R1 tracked as Medium.
