# Evidence

All observed results are local, from 2026-12-21, with Node v26.13.1. No CI run has been made from this local repository.

| Claim | Command or artifact | Observed | Date | Limit |
|---|---|---|---|---|
| Offline acceptance passes | `make verify` / `docs/evidence/IR-01-verify.log` | exit 0; 26 tests pass; fragment parity ok | 2026-12-21 | IR-01 contract layer only |
| Contract tests pass | `node --test tests/contract.test.ts tests/contract-negative.test.ts` / `docs/evidence/IR-01-contract-green.log` | 26 passed, 0 failed | 2026-12-21 | No runtime services exercised |
| Negative review was genuinely red | `docs/evidence/IR-01-local-review-red.txt` | 12 of 17 local review tests failed before fixes | 2026-12-21 | Saved by supervisor before fixes |
| Invalid fixtures fail for intended reasons | `tests/contract.test.ts` | 11 invalid fixtures each return their declared error code | 2026-12-21 | Contract-level checks only |
| Workflow fragment parity | `make workflow-check` | generated fragment equals the full canonical contract | 2026-12-21 | n8n import not exercised yet |
| Earlier red cases preserved | `docs/evidence/IR-01-contract-red.log`, `IR-01-contract-red-v2.log`, `IR-01-contract-red-v2b.log` | original failures retained with `<repo>` path scrub | 2026-12-21 | Historical transcripts |
