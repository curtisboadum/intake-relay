# Case study of a water heater quote at Alder & Pine

This is a synthetic scenario. Jordan Miles and Alder & Pine Home Services are fictional. The contact details are reserved test values and no real customer data is used.

## The enquiry

Jordan sends a website enquiry about a leaking water heater and asks for a replacement quote. Urgency is high and consent is initially unticked. The form refuses the submission until consent is ticked. The relay then treats the enquiry as untrusted input and runs the pipeline.

## Manual baseline, counted illustration

This illustrative manual process has eight steps and five handoffs. A handoff is an operator transferring information to or from a tool. Reading the enquiry and internal automated steps are not handoffs. The comparison covers steps only.

| Step | Manual action | Handoff |
| --- | --- | --- |
| 1 | Read the website enquiry | None |
| 2 | Check the CRM for an existing contact | CRM to owner |
| 3 | Enter the lead in the CRM | Owner to CRM |
| 4 | Decide quote or support | None |
| 5 | Write the acknowledgement | None |
| 6 | Send the reply | Owner to mail |
| 7 | Log the outcome in the CRM | Owner to CRM |
| 8 | Create a follow-up task | Owner to CRM |

## Automated path

| Step | What the relay does | Evidence |
| --- | --- | --- |
| 1 | Gateway validates nine fields and true consent | [tests/gateway.test.ts](../tests/gateway.test.ts) |
| 2 | Core normalises contacts and checks event, idempotency, email and phone scopes | [src/state.ts](../src/state.ts), [tests/idempotency.test.ts](../tests/idempotency.test.ts) |
| 3 | Rules extractor classifies, optional local model returns an advisory label only | [src/extract.ts](../src/extract.ts), [tests/extraction.test.ts](../tests/extraction.test.ts) |
| 4 | Scorer applies six factors and routes to a queue | [src/score.ts](../src/score.ts), [tests/score.test.ts](../tests/score.test.ts) |
| 5 | Draft is persisted and a quote waits for approval | [tests/pipeline.test.ts](../tests/pipeline.test.ts) |
| 6 | Operator reviews the draft and decides, one operation. The decision is scripted in this demonstration | [tests/approval.test.ts](../tests/approval.test.ts) |
| 7 | Outbox claims one attempt and the test simulator records one delivery | [src/outbox.ts](../src/outbox.ts), [tests/delivery.test.ts](../tests/delivery.test.ts) |
| 8 | CRM dry run writes to local SQLite | [src/adapters/crm_sync.ts](../src/adapters/crm_sync.ts), [tests/crm-sync.test.ts](../tests/crm-sync.test.ts) |

The automated path has eight steps and one operator handoff. Review and approval count as one operation. A conflict would require a separate check.

## Cases exercised

| Case | Observed behaviour | Test |
| --- | --- | --- |
| Duplicate with mixed email case | The same key and event with changed casing returns the original intake | [tests/idempotency.test.ts](../tests/idempotency.test.ts) |
| Missing phone | Accepted when a valid email is present, while a malformed supplied value is rejected | [tests/contract.test.ts](../tests/contract.test.ts) |
| Quote request, support email or invoice query | Support keeps `priority_inbox`. New quote work waits for `quote_approval`. Past-invoice questions stay billing | [tests/billing-context.test.ts](../tests/billing-context.test.ts), [tests/pipeline-guard.test.ts](../tests/pipeline-guard.test.ts) |
| Malformed model output | Falls back to rules without storing or echoing the raw output | [tests/extraction.test.ts](../tests/extraction.test.ts), [tests/extractors.test.ts](../tests/extractors.test.ts) |
| Expired approval | Refused with no state change | [tests/approval.test.ts](../tests/approval.test.ts) |
| Uncertain delivery | Timeout stays unknown with no repeat send until fresh evidence is reconciled | [tests/delivery.test.ts](../tests/delivery.test.ts), [tests/delivery_recovery.test.ts](../tests/delivery_recovery.test.ts) |
| CRM conflict | A shared email or phone with a different identity is reported and not overwritten | [tests/crm_conflict.test.ts](../tests/crm_conflict.test.ts), [tests/gateway.test.ts](../tests/gateway.test.ts) |
| Duplicate in the demo | The existing record returns and the delivery count stays at one | [tests/gateway.test.ts](../tests/gateway.test.ts) |

## Two defects found and fixed

### Overlapping delivery claims

The outbox claim is committed before the transport call. A nested or concurrent `deliver` could therefore reach the same row while the first attempt was still in flight.

The regression tests are `overlapping success keeps the receipt and adds no duplicate attempt` and `overlapping uncertain delivery stays unknown with one attempt until fresh evidence` in [tests/delivery_recovery.test.ts](../tests/delivery_recovery.test.ts). They assert one transport call, one attempt row and an `IN_FLIGHT` response to the nested caller. The uncertain case stays unknown until evidence arrives.

The fix keeps the exclusive claim, records the owner process id and treats a live owner as in flight. Settlement is guarded by the attempt number and the `IN_FLIGHT` status, so a late writer cannot overwrite a receipt. The change is commit `f69d1d0`.

### Timing counter scoped to one enquiry

The defect was an aggregate duplicate count applied to individual enquiries, not an inherited wait. The regression test is `status shows timing and counts duplicates for just this enquiry` in [tests/gateway.test.ts](../tests/gateway.test.ts). It submits two enquiries, repeats one and asserts that the first reports one duplicate while the other reports zero. It also checks that pipeline time comes from that enquiry's own received and drafted timestamps, with approval wait and first response still null before a decision.

The fix scopes the status queries to the intake id. The change is commit `a2dc1ac`. An operator reading one lead can no longer see another lead's duplicate count.

## Measured performance

The first runs for each mode used Node v26.13.1 on an Apple M4 Pro with 24 GiB of memory. Each run used 21 distinct synthetic enquiries from seven categories. Three spam messages were blocked and 18 test replies were recorded. Each mode then ran a repeat.

| Run | Pipeline p50/p95 ms | Approval wait p50/p95 ms | First response p50/p95 ms | Rule agreement | Advisory agreement |
| --- | --- | --- | --- | --- | --- |
| Rules | 0 / 7 | 1 / 1 | 1 / 11 | 18/18 | Not used |
| Rules repeat | 0 / 4 | 0 / 3 | 1 / 7 | 18/18 | Not used |
| Qwen3, first | 1621 / 2184 | 2 / 4 | 1625 / 2188 | 18/18 | 14/18 |
| Qwen3 repeat | 1626 / 2029 | 3 / 3 | 1628 / 2032 | 18/18 | 14/18 |

The repeat rows are verified in [docs/evidence/ir07-repeat.json](evidence/ir07-repeat.json).

These are the same development fixtures in both runs. With 18 replies the nearest-rank p95 is the slowest observation. Timings cover the core only and exclude n8n and the browser. A script approved three of the 18 responses in each mode on each run. One replay per mode tested duplicate prevention. One machine and one model digest were used. No human usability study and no cross-language accuracy measurement took place. A simulated six-minute approval wait produced one breach and was excluded from the measured percentiles.

The records are [docs/benchmark.json](benchmark.json), [the timing dashboard](metrics.html) and [the repeat run](evidence/ir07-repeat.json).
