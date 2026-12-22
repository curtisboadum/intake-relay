# Intake Relay evidence

All enquiries here are synthetic. Delivery, CRM and n8n checks run in test mode on the local machine. No real send, vendor account or human usability study took place.

## v2 pilot candidate

The v2 evidence index is [docs/evidence/v2](docs/evidence/v2). It covers the v2 domain, staff auth and HTTP boundary, browser checks, encrypted local backup, retention, load smoke, synthetic operator journey, screenshots and the frozen AI evaluation. Tier B live staging and provider receipt remain blocked; see the Tier B status there. Everything below is the preserved v1.1.0 and earlier record.

## v1.1.0 office desk run (22 December 2026)

This is one recorded local run with synthetic data. The mode was "Local n8n with a loopback SMTP receiver". The test recipient was `jordan.miles@example.test`. The full record is the [new run](docs/evidence/desk-run.json).

| Measure | Recorded value |
| --- | --- |
| Form requests | 3 |
| Jobs | 2 |
| Duplicate submissions | 1 |
| SMTP accepted | 1 |
| Local mail received | 1 |
| Draft matches mail | Yes |
| Reviews pending | 1 |
| Approval decisions | 0 |
| CRM changes | 0 |
| Receipt to draft | 3008 ms |
| Receipt to test SMTP | 3232 ms |

The desk handled two jobs.

| Execution | Queue | Status | Rules | Model | Model suggestion | Score |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | plumbing | SMTP_ACCEPTED | SUPPORT | qwen3:4b via Ollama | NEW_ENQUIRY | 70 |
| 3 | quote_approval | AWAITING_APPROVAL | QUOTE_REQUEST | qwen3:4b via Ollama | QUOTE_REQUEST | 70 |

The case timestamps are UTC.

| Execution | Received | Drafted | Updated |
| --- | --- | --- | --- |
| 1 | `2026-12-22T01:16:44.229Z` | `2026-12-22T01:16:47.237Z` | `2026-12-22T01:16:47.461Z` |
| 3 | `2026-12-22T01:17:16.504Z` | `2026-12-22T01:17:17.647Z` | `2026-12-22T01:17:17.647Z` |

Three n8n executions ran and all ended with status success.

| n8n execution | Status | Started (UTC) | Ended (UTC) |
| --- | --- | --- | --- |
| 1 | success | 2026-12-22 01:16:44.205 | 2026-12-22 01:16:47.466 |
| 2 | success | 2026-12-22 01:17:03.498 | 2026-12-22 01:17:03.515 |
| 3 | success | 2026-12-22 01:17:16.496 | 2026-12-22 01:17:17.652 |

For execution 1, receipt to draft took 3008 ms and receipt to the test SMTP record took 3232 ms.

This is one run on one machine. It does not measure human response, real mail delivery, a live CRM or model accuracy. The qwen3:4b 14/18 agreement in the previous sample is a known development result, not a general accuracy claim.

## Customer form and final candidate checks (22 December 2026)

The [final verification log](docs/evidence/ir11-verify.txt) records two runs of `make verify` on the final code. Local and CI mode each passed 778 tests, the contract and n8n parity checks, the repository check and all four mutation checks. The separate customer-site test passed once with a loopback service and captured email. The form was checked at 320, 390, 768, 830 and 1280 pixels in a local headless Chrome tab. In each case the submit button remained visible after scrolling and a blank form was rejected. That layout check used a Playwright helper outside the offline test suite, with viewport heights of 760 pixels below 400 pixels wide and 854 pixels otherwise.

The [studio browser run](docs/evidence/website-run.json) used the North Studio profile, the signed local service and a loopback SMTP receiver. Three requests returned HTTP 202 and one was a duplicate. Two jobs were stored: the portrait booking finished as `SMTP_ACCEPTED` in `bookings`, and the print-price question stayed `AWAITING_APPROVAL` in `quote_approval`. One message reached the local capture inbox and matched the stored draft. One review was pending, with no approval decision and no CRM change. The [screenshot](docs/media/customer-form.png) shows the form with the synthetic details, a browser-formatted phone number and consent checked.

The [repeat desk run](docs/evidence/desk-repeat.json) re-ran the n8n path on the final candidate. It recorded 3 form requests, 2 jobs, 1 duplicate submission, 1 SMTP acceptance, 1 local captured message that matched the draft, 1 pending review, 0 approval decisions and 0 CRM changes. All three n8n executions succeeded. Receipt to draft took 2772 ms and receipt to test SMTP took 2949 ms. These are single local runs with synthetic data.

## What v1.1.0 does not prove

- Real SMTP delivery. The option is disabled until an authorised deployment, and no real provider has been tested.
- A live CRM. The office path has none.
- A hosted deployment or a production website back end.
- Human timing, usability or how staff handle the approval queue. The run had no approval decision.
- Accuracy of the local model on new messages.

## Previous release evidence (v1.0.0, 22 December 2026)

These records describe the previous simulator with `make demo`, local Wait approvals, simulated delivery and a local CRM dry run. They are kept as measured and are not v1.1.0 results. Old media is at the [v1.0.0 tag](https://github.com/curtisboadum/intake-relay/tree/v1.0.0/docs/media).

### Acceptance evidence map

Run each command from the repository root with Node 26. For the latest checks, see the [verification log](docs/evidence/ir10-verify.txt), [local integration run](docs/evidence/ir10-smoke.txt) and [pricing challenge](docs/evidence/ir10-adversarial.txt).

| # | Requirement | Command | Proof | Limits |
|---|---|---|---|---|
| 1 | Local form to pinned n8n with duplicate protection | `node --test tests/gateway.test.ts tests/server.test.ts` | [Gateway tests](tests/gateway.test.ts) · [Server tests](tests/server.test.ts) · [n8n pin](scripts/n8n_instance.mjs) · [Smoke script](scripts/n8n_demo.ts) · [Recorded n8n run](docs/evidence/ir06-recovery-transcript.txt) | Loopback n8n 2.50.17 only. Inputs are synthetic. The smoke script prints SQLite counts after resubmission and asserts one intake, one attempt, one CRM sync and one inbox row. |
| 2 | Invalid schema fixtures blocked before extraction | `make contract` | [Contract tests](tests/contract.test.ts) · [Negative fixtures](tests/contract-negative.test.ts) · [Saved contract log](docs/evidence/IR-01-contract-green.log) · [Saved fixture log](docs/evidence/IR-01-fixtures.txt) | Checks declared envelope and fixture errors at the contract boundary. A separate guard test also covers an invalid envelope before extraction in [pipeline tests](tests/pipeline.test.ts). |
| 3 | Rule and local model extractors pass contract tests, bad output falls back | `node --test tests/extractors.test.ts tests/extraction.test.ts` | [Extractor tests](tests/extractors.test.ts) · [Extraction guard](tests/extraction.test.ts) · [Measured run](docs/benchmark.json) · [Saved extract log](docs/evidence/ir04-extract-green.txt) · [Independent check](docs/evidence/ir07-independent.txt) | The local model is `qwen3:4b`. Malformed responses and timeouts use a controlled transport with at most two attempts. `make -s benchmark-ollama` repeats the measured run when the model is installed. A schema-valid extraction can still hold a wrong label. |
| 4 | Email routing covers enquiry, quote, support, invoice and spam or other | `node --test tests/email.test.ts tests/extractors.test.ts` | [Email adapter](tests/email.test.ts) · [Intent table](tests/extractors.test.ts) · [Saved email log](docs/evidence/ir04-email-green.txt) · [Measured run](docs/benchmark.json) | Known synthetic examples only. There is no held-out accuracy claim. |
| 5 | Email body and PDF extraction keeps provenance | `node --test tests/email.test.ts tests/pdf.test.ts` | [Email tests](tests/email.test.ts) · [PDF tests](tests/pdf.test.ts) · [Saved PDF log](docs/evidence/ir04-pdf-green.txt) · [Saved email log](docs/evidence/ir04-email-green.txt) | Synthetic mail and local PDFs only. An image-only scan yields no text. Tests keep the source and attachment name in the envelope. |
| 6 | Score breakdown with optional model signal and fixed threshold | `node --test tests/score.test.ts tests/pipeline-guard.test.ts tests/persisted-policy.test.ts` | [Score tests](tests/score.test.ts) · [Routing guard](tests/pipeline-guard.test.ts) · [Persisted policy](tests/persisted-policy.test.ts) · [Saved score log](docs/evidence/ir04-score-green.txt) · [Saved policy log](docs/evidence/ir10-gate-green.txt) | The score is a fixed local formula with named factors. The model classification is advisory and does not alter the score, threshold or queue. |
| 7 | Instant reply in test mode with a first-response stamp | `node --test tests/pipeline.test.ts tests/delivery-sim.test.ts tests/metrics.test.ts` | [Pipeline tests](tests/pipeline.test.ts) · [Simulator tests](tests/delivery-sim.test.ts) · [Metric tests](tests/metrics.test.ts) · [Saved pipeline log](docs/evidence/ir04-pipeline-green.txt) · [Saved simulator log](docs/evidence/ir04-sim-green.txt) | Delivery uses the local simulator only. The acknowledgement is deterministic and a reply stays a draft when approval is needed. The timestamp comes from the local clock. |
| 8 | Speed-to-lead report splits latency and shows p50, p95 and SLA | `make -s benchmark` | [Measured run](docs/benchmark.json) · [Timing dashboard](docs/metrics.html) · [Independent check](docs/evidence/ir07-independent.txt) · [Metric tests](tests/metrics.test.ts) | 21 synthetic enquiries on one machine. Pipeline time ends at the draft and approval wait runs from request to decision. The five-minute SLA counts completed responses above 300000 ms and counts overdue open enquiries separately as `pending_over_sla`. |
| 9 | Human approval gate with an expiring single-use token | `node --test tests/approval.test.ts tests/approval_adversarial.test.ts tests/persisted-policy.test.ts` | [Approval tests](tests/approval.test.ts) · [Adversarial tests](tests/approval_adversarial.test.ts) · [Saved auth log](docs/evidence/ir10-auth-green.txt) · [Bypass red log](docs/evidence/approval-bypass-red.txt) · [Mutation log](docs/evidence/ir10-mutations.txt) | Token lifetime is one hour. Tests use scripted decisions, so they do not measure human response. |
| 10 | Signed Follow-up Desk sync with duplicate and conflict handling | `make smoke-follow-up-desk` | [CRM sync tests](tests/crm-sync.test.ts) · [Conflict tests](tests/crm_conflict.test.ts) · [Saved CRM log](docs/evidence/ir04-crm-green.txt) · [Browser run](docs/evidence/ir07-ui.txt) | The receiver is a local signed loopback simulator. No vendor or sibling deployment is used. Conflict handling uses synthetic contacts. |
| 11 | Dead letter, outbox, audit, retries and uncertain delivery | `node --test tests/delivery.test.ts tests/delivery_recovery.test.ts tests/audit.test.ts tests/destination-proof.test.ts` | [Delivery tests](tests/delivery.test.ts) · [Recovery tests](tests/delivery_recovery.test.ts) · [Audit tests](tests/audit.test.ts) · [Destination proof](tests/destination-proof.test.ts) · [Saved destination log](docs/evidence/ir10-loss-green.txt) · [Four mutation checks](docs/evidence/ir10-mutations.txt) | The transport is a simulator. An uncertain result stays unknown until fresh evidence. Retries back off and then dead-letter. |
| 12 | n8n JSON import, headless smoke and error dead letter | `make smoke-n8n` | [Smoke script](scripts/n8n_demo.ts) · [Main workflow](workflows/intake-relay.json) · [Error workflow](workflows/intake-errors.json) · [Recorded smoke output](docs/evidence/ir10-smoke.txt) · [Saved recovery log](docs/evidence/ir06-recovery-transcript.txt) | Runs local n8n 2.50.17 on loopback from the cached package. The smoke forces one workflow error. No remote n8n or vendor service is used. |

### v1.0.0 release checks

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Offline checks | [Verification](docs/evidence/ir10-verify.txt) | 378 tests passed. All four mutations failed their intended assertions. | 2026-12-22 | Local CI mode |
| Duplicate replay | [Local n8n run](docs/evidence/ir10-smoke.txt) | After two submissions, SQLite held one intake, one delivery attempt, one test inbox row and one CRM update. | 2026-12-22 | Separate synthetic check, CRM dry run |
| Pricing policy | [Rerun](docs/evidence/ir10-adversarial.txt) | Both intake paths held the two previously misrouted pricing enquiries for approval. | 2026-12-22 | Ten prompts, one observational |

### Historical measurement records

These tables are earlier records, kept as measured. They are separate from the acceptance map and were not re-measured for it. Dates are UTC.

These tests used synthetic enquiries. In the benchmark, a script approved drafts immediately. The recorded walkthrough deliberately waited before approval. Delivery and CRM writes were simulated. No human usability study took place.

Open the [timing dashboard](docs/metrics.html), [first run](docs/benchmark.json) or [repeat](docs/evidence/ir07-repeat.json). Run `make -s benchmark-ollama` for both modes or `make -s benchmark` for offline rules.

Both runs used Node v26.13.1 on an Apple M4 Pro with 24 GiB of memory (darwin arm64). The runner checked the local qwen3:4b digest through `/api/tags` before and after each run.

`359d7dd4bcdab3d86b87d73ac27966f4dbb9f5efdfcc75d34a8764a09474fae7`

#### Enquiries and response times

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

#### Failure and recovery checks

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Timing checks | [Independent checks](docs/evidence/ir07-independent.txt) | We checked batches of 1 to 100 synthetic deliveries. All 400 percentile checks and 100 breach counts matched independent calculations. | 2026-12-21 | Controlled clock with scripted replies. |
| Mutation checks | [Three mutations](docs/evidence/ir06-mutations.txt) | Each of three changes broke the intended assertion. The checks caught missing approval, idempotency and dead-letter writes. | 2026-12-21 | Three safeguards tested. |
| Workflow recovery | [Recovery log](docs/evidence/ir06-recovery-transcript.txt) | Two simultaneous signed recovery requests on a local n8n 2.50.17 error restored one approval. A separate approval produced one simulated reply. | 2026-12-21 | Pending workflow reviews only, never an uncertain delivery. |
| Form to CRM dry run | [Browser run](docs/evidence/ir07-ui.txt) | The local Qwen3 form passed approval and dry-run CRM checks. A duplicate was blocked. Conflicting details returned HTTP 409. | 2026-12-21 | One local Chrome tab, no vendor CRM. |
| Website quote walkthrough | [Replay](docs/index.html) · [Capture log](docs/evidence/ir08-capture.txt) | 1167 ms draft, 22803 ms waiting for scripted approval, 23997 ms total | 2026-12-21 | One local run, scripted decision, simulated delivery |
| Clock reversal | [Regression test](docs/evidence/ir07-clock.txt) | One reversed clock sequence retained its delivery count and was excluded from latency summaries. | 2026-12-21 | Does not diagnose the system clock. |

#### Earlier contract checks

| Claim | Command or record | Observed result | Date (UTC) | Limit |
|---|---|---|---|---|
| Offline acceptance passes | `make verify` / `docs/evidence/IR-01-verify.log` | 26 tests passed, including fragment parity. Exit 0. | 2026-12-21 | IR-01 contract layer only |
| Contract tests pass | `node --test tests/contract.test.ts tests/contract-negative.test.ts` / `docs/evidence/IR-01-contract-green.log` | 26 passed, 0 failed | 2026-12-21 | No runtime services exercised |
| Earlier failure record | `docs/evidence/IR-01-local-review-red.txt` | 12 of 17 local review tests failed before fixes | 2026-12-21 | Saved by supervisor before fixes |
| Invalid fixtures fail for intended reasons | `tests/contract.test.ts` | 11 invalid fixtures each return their declared error code | 2026-12-21 | Contract-level checks only |
| Workflow fragment parity | `make workflow-check` | generated fragment equals the full canonical contract | 2026-12-21 | Contract checks only at this stage |
| Earlier red cases preserved | `docs/evidence/IR-01-contract-red.log`, `IR-01-contract-red-v2.log`, `IR-01-contract-red-v2b.log` | original failures retained with `<repo>` path scrub | 2026-12-21 | Historical transcripts |
