# Final code and security recheck — Intake Relay v2

**Rechecked commit:** `291bd2b` (`feat/intake-relay-v2`)  
**Previous commit:** `a68b35c`  
**Scope:** Only the remaining items B1, R1, R2 and R3, plus confirmation of prior-finding disposition.  
**Reviewer:** Independent read-only subagent  
**Verdict:** **Pass — no Blocking, High, Medium or Low finding remains.** Two Nits are recorded: one evidence-count regression at the frozen commit and one narrow restore cleanup race.

## Commands actually run

| Command | Result |
| --- | --- |
| `node --test tests/v2-*.test.ts` | **40 passed, 0 failed** |
| `DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/repository_check.mjs` | **Exit 0:** `repository_check: ok` |
| Targeted Node probes | Confirmed R1 direct migration into a pre-existing contact, R2 written byte count/cleanup, R3 invalid-restore cleanup |
| `git grep` against `HEAD` for home-directory absolute paths | No matches in tracked files |

`node --version`: `v26.13.1`.

**Working-tree note:** while this recheck ran, another process modified tracked documentation/evidence files (`README.md`, `docs/evidence/v2/browser.txt`, `docs/evidence/v2/humanizer-surface.json`, `docs/evidence/v2/v2-node-tests.txt`). Code and tests were unchanged. B1 was verified both by `repository_check.mjs` passing and by scanning the `HEAD` tree directly. The frozen commit's `v2-node-tests.txt` still says 19 tests; the working tree has an uncommitted update to 40. This is recorded as Nit N-1 below.

## Remaining-item verification

### B1 — Fixed

- `repository_check.mjs` now prints `repository_check: ok` and exits 0.
- Tracking scan of `HEAD` (including `review/`, `eval/` and evidence) finds no absolute user-home paths; `review/code-security.md:35` was sanitized to `$HOME/...` and `review/code-security-recheck.md` contains no matching path.
- The earlier three evidence-file failures do not recur.

### R1 — Fixed

- `backfillContactIdentifiers(db)` (`src/v2/domain.ts:263-278`) inserts normalized identifiers from existing contacts **and** existing request payloads.
- `migrateV1Database` calls it before v1 lookup (`src/v2/domain.ts:813-816`), and `createPilotService` uses the same helper (`src/v2/domain.ts:389`).
- New test `direct v1 migration backfills identifiers for a pre-existing v2 contact` (`tests/v2-domain.test.ts:332-347`) creates a contact without identifier rows, migrates a matching v1 row, and asserts one contact, contact id `pre`, and two identifiers.
- Probe reproduced the prior failure setup: `report: {"migrated":1,"skippedBlocked":0,"alreadyMigrated":0}`, contacts 1, job contact `pre`, identifiers 2.

### R2 — Fixed

- `encryptBackup` now calls `writeFileSync(fd, output)` on the open descriptor (`src/v2/operations.ts:131-140`), which handles full writes, then `fsyncSync`.
- Probe: `bytes: 151584`, actual file size `151584`, exact match, zero `.ir-backup-*` residue.

### R3 — Fixed

- `restoreBackup` now writes the plaintext inside the cleanup `try` (`src/v2/operations.ts:165-182`). A partial `writeFileSync` failure enters the catch and removes the output plus `-wal`, `-shm` and `-journal` sidecars.
- Invalid-database cleanup from the prior recheck still works: valid GCM ciphertext of non-SQLite bytes produces `file is not a database`, `outputLeft:false`, no sidecars.
- Narrow residual race is recorded as Nit N-2 below; it does not reopen the partial-write finding.

## New Nits (outside Blocking/High/Medium)

### N-1. Frozen commit evidence count regressed (`v2-node-tests.txt` says 19, suite has 40)

- **Files:** `docs/evidence/v2/v2-node-tests.txt:1-27` at `291bd2b`; `node --test tests/v2-*.test.ts` output (40 passing).
- **Detail:** The commit replaces the 39-test evidence file with a 19-test transcript (only domain/operations tests), while the suite at `HEAD` now has 40 tests including the new R1 test. The working tree already has an uncommitted corrected transcript showing 40 passed. `docs/evidence/v2/make-verify.txt:873,883` still records the earlier 817-test run and `repository_check: ok`. This is documentation/evidence hygiene, not a reproducible gate failure (the gate command itself passes).
- **Correction:** Commit the corrected evidence file (and regenerate `make-verify.txt` after the final commit) so the frozen commit matches its own evidence.

### N-2. Restore cleanup can remove another process's file on a tight `EEXIST` race

- **Files:** `src/v2/operations.ts:149,166-181`
- **Detail:** `existsSync(input.outPath)` is checked, then `writeFileSync(..., { flag: 'wx' })` runs inside a `try` whose `catch` unlinks `input.outPath` for any error. If another restore creates the same output path between the check and the write, this call throws `EEXIST` and then unlinks the other process's file. Single-operator local use makes this unlikely; normal `wx` refusal is preserved.
- **Correction:** Do not unlink when the write failed with `EEXIST` (or track whether this call actually created the output before removing it).

## Prior findings disposition

All prior code/security findings are fixed or explicitly dispositioned:

- **B1, H1, H2, H3, M1, M2, M3, M4, L1, L2, L3, L4, L5, L6, L7, N1:** fixed and verified previously; B1's reopened private-path cause is fixed at `291bd2b` (gate passes, HEAD scan clean).
- **N2:** evidence-count issue had been fixed at `a68b35c`; it re-appeared as a Nit at frozen commit `291bd2b` (N-1 above), with a correction already present in the working tree but not committed.
- **R1, R2, R3:** fixed as detailed above.

## Final counts

- **Blocking:** 0
- **High:** 0
- **Medium:** 0
- **Low:** 0
- **Nits:** 2 (N-1 stale committed evidence count; N-2 narrow restore `EEXIST` cleanup race)

## What was not run

- Full `make verify` (the required `repository_check.mjs` step was run directly).
- Playwright/browser suite, legacy v1 suite, live host/TLS/reverse proxy, real mail provider.
- `eval/` evaluation harness (out of code/security scope).

## Final verdict

**Pass.** No Blocking, High, Medium or Low finding remains. All prior findings are fixed or explicitly dispositioned; the two Nits above are evidence hygiene and a low-likelihood local concurrency edge, not release blockers for this pilot.
