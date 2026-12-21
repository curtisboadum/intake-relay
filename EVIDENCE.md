# Intake Relay evidence

These tests used synthetic enquiries. In the benchmark, a script approved drafts immediately. The recorded walkthrough deliberately waited before approval. Delivery and CRM writes were simulated. No human usability study took place.

Open the [timing dashboard](docs/metrics.html), [first run](docs/benchmark.json) or [repeat](docs/evidence/ir07-repeat.json). Run `make -s benchmark-ollama` for both modes or `make -s benchmark` for offline rules.

Both runs used Node v26.13.1 on an Apple M4 Pro with 24 GiB of memory (darwin arm64). The runner checked the local qwen3:4b digest through `/api/tags` before and after each run.

`359d7dd4bcdab3d86b87d73ac27966f4dbb9f5efdfcc75d34a8764a09474fae7`

## Enquiries and response times

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Case mix | [Measured run](docs/benchmark.json) | Each run used 21 distinct synthetic enquiries from seven categories. The relay blocked three spam messages and recorded 18 test replies. | 2026-12-21 | Same fixtures in both modes. |
| Structured extraction | [Measured run](docs/benchmark.json) · [Repeat](docs/evidence/ir07-repeat.json) | Both Qwen3 runs yielded 18 valid extractions and zero fallbacks each. | 2026-12-21 | Valid structure can still contain a wrong label. |
| Category agreement | [Independent checks](docs/evidence/ir07-independent.txt) | Deterministic routing matched 18/18 reference labels. Local advisory model matched 14/18, missing three OTHER and one INVOICE_QUERY in each run. | 2026-12-21 | Known development examples, no held-out claim. |
| Duplicate prevention | [Measured run](docs/benchmark.json) | One extra submission per mode blocked as a duplicate. | 2026-12-21 | One replay per mode. |
| Processing time | [Timing dashboard](docs/metrics.html) | Receipt to draft with Qwen, median 1621 ms and p95 2184 ms. | 2026-12-21 | Core time only, excluding n8n and the browser. |
| Approval wait | [Timing dashboard](docs/metrics.html) | Request to decision with Qwen, median 2 ms and p95 4 ms across three scripted approvals. | 2026-12-21 | A script made all three decisions. |
| First response | [Measured run](docs/benchmark.json) · [Repeat](docs/evidence/ir07-repeat.json) | Median and p95 in ms. Rules 1 and 11. With Qwen 1625 and 2188. Repeat with Qwen 1628 and 2032. | 2026-12-21 | With 18 replies, nearest-rank p95 is the slowest observation. |
| Five-minute target | [Timing dashboard](docs/metrics.html) | No measured total exceeded 300000 ms. A simulated six-minute approval wait caused one breach. | 2026-12-21 | Excluded from measured percentiles. |

## Failure and recovery checks

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Timing checks | [Independent checks](docs/evidence/ir07-independent.txt) | We checked batches of 1 to 100 synthetic deliveries. All 400 percentile checks and 100 breach counts matched independent calculations. | 2026-12-21 | Controlled clock with scripted replies. |
| Mutation checks | [Three mutations](docs/evidence/ir06-mutations.txt) | Each of three changes broke the intended assertion. The checks caught missing approval, idempotency and dead-letter writes. | 2026-12-21 | Three safeguards tested. |
| Workflow recovery | [Recovery log](docs/evidence/ir06-recovery-transcript.txt) | Two simultaneous signed recovery requests on a local n8n 2.50.17 error restored one approval. A separate approval produced one simulated reply. | 2026-12-21 | Pending workflow reviews only, never an uncertain delivery. |
| Form to CRM dry run | [Browser run](docs/evidence/ir07-ui.txt) | The local Qwen3 form passed approval and dry-run CRM checks. A duplicate was blocked. Conflicting details returned HTTP 409. | 2026-12-21 | One local Chrome tab, no vendor CRM. |
| Website quote walkthrough | [Replay](docs/index.html) · [Capture log](docs/evidence/ir08-capture.txt) | 1167 ms draft, 22803 ms waiting for scripted approval, 23997 ms total | 2026-12-21 | One local run, scripted decision, simulated delivery |
| Clock reversal | [Regression test](docs/evidence/ir07-clock.txt) | One reversed clock sequence retained its delivery count and was excluded from latency summaries. | 2026-12-21 | Does not diagnose the system clock. |

## Earlier contract checks

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Offline acceptance passes | `make verify` / `docs/evidence/IR-01-verify.log` | 26 tests passed, including fragment parity. Exit 0. | 2026-12-21 | IR-01 contract layer only |
| Contract tests pass | `node --test tests/contract.test.ts tests/contract-negative.test.ts` / `docs/evidence/IR-01-contract-green.log` | 26 passed, 0 failed | 2026-12-21 | No runtime services exercised |
| Earlier failure record | `docs/evidence/IR-01-local-review-red.txt` | 12 of 17 local review tests failed before fixes | 2026-12-21 | Saved by supervisor before fixes |
| Invalid fixtures fail for intended reasons | `tests/contract.test.ts` | 11 invalid fixtures each return their declared error code | 2026-12-21 | Contract-level checks only |
| Workflow fragment parity | `make workflow-check` | generated fragment equals the full canonical contract | 2026-12-21 | Contract checks only at this stage |
| Earlier red cases preserved | `docs/evidence/IR-01-contract-red.log`, `IR-01-contract-red-v2.log`, `IR-01-contract-red-v2b.log` | original failures retained with `<repo>` path scrub | 2026-12-21 | Historical transcripts |
