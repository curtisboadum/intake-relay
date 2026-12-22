# When a repeat request becomes a new job

Jordan wants a plumber to look at a leak under his kitchen sink. He sends the form twice. If the office handles both copies, two people might start work on the same problem. If it ignores everything from the same address, it could miss his next question about cost.

I built Intake Relay to tell those cases apart. Jordan and Alder & Pine Home Services are fictional. I ran the [test](demo.md) with a local n8n workflow, SQLite, Ollama and an SMTP server on the same machine.

## How the office would handle it

The manual column illustrates a possible small office process. I counted the actions in the workflow and measured the software. I have no observation of how quickly a person would do the work.

| Incoming request | Manual example | Recorded run |
| --- | --- | --- |
| First request | Check the address, log the job, write a confirmation and send it | The desk checked consent, saved the job for plumbing and sent one confirmation to the test inbox |
| Identical message | Search the inbox and compare the details | A new request ID matched the earlier details inside the 30-minute window. The desk kept one job |
| Same customer asks for a price | Read the question, open a new task and ask a colleague to check the reply | The desk saved a second job and held the draft for a person to review |

Jordan chose **Leak repair** with normal urgency. That service belongs to the plumbing queue. On the first job the local model suggested a new enquiry, while the rules recognised a support request. The [earlier evaluation](engineering.html#model) found four disagreements across 18 known examples. I kept the model’s suggestions visible and left the decisions in code.

## Observed local run

| Measure | Observed value |
| --- | --- |
| Mode | Local n8n with a loopback SMTP receiver |
| Synthetic data | Yes |
| Form requests | 3 |
| Jobs | 2 |
| Duplicate submissions | 1 |
| SMTP accepted | 1 |
| Local mail received | 1 |
| Draft matches captured mail | Yes |
| Reviews pending | 1 |
| Approval decisions | 0 |
| CRM changes | 0 |
| Receipt to draft | 3008 ms |
| Receipt to local SMTP acceptance | 3232 ms |
| n8n executions | 3, all successful |

The test recipient is `jordan.miles@example.test`. These are single-run observations from one local machine, not a benchmark.

| Execution | Queue | Work | Status | Model | Rules | Suggestion | Score |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `plumbing` | `OPEN` | `SMTP_ACCEPTED` | `qwen3:4b` | `SUPPORT` | `NEW_ENQUIRY` | 70 |
| 3 | `quote_approval` | `OPEN` | `AWAITING_APPROVAL` | `qwen3:4b` | `QUOTE_REQUEST` | `QUOTE_REQUEST` | 70 |

The first case was received at `2026-12-22T01:16:44.229Z`, drafted at `2026-12-22T01:16:47.237Z` and updated at `2026-12-22T01:16:47.461Z`. The second was received at `2026-12-22T01:17:16.504Z` and drafted and updated at `2026-12-22T01:17:17.647Z`.

| n8n execution | Status | Started, UTC | Ended, UTC |
| --- | --- | --- | --- |
| 1 | success | 2026-12-22 01:16:44.205 | 2026-12-22 01:16:47.466 |
| 2 | success | 2026-12-22 01:17:03.498 | 2026-12-22 01:17:03.515 |
| 3 | success | 2026-12-22 01:17:16.496 | 2026-12-22 01:17:17.652 |

## What this run establishes

The [recorded evidence](evidence/desk-run.json) covers one computer and one test inbox. The team still needs to handle both jobs. Nobody approved a quote. These measurements say nothing about a provider’s delivery time, staff response time or customer satisfaction.

See [the business setup](business.md) to change the queues and sender, [operations](operations-business.md) to review a job and [limits](limits.md) for what remains untested.

## Engineering appendix for the legacy simulator

The previous `make demo` path used a local n8n Wait node, simulated delivery and a CRM dry run. The comparison below belongs to v1.0.0.

### Manual quote example for the earlier simulator

For the earlier water heater quote I counted eight manual steps. Five involved moving information between the operator and a tool. These counts describe an example process.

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

### Legacy automation example

The legacy automated path had eight steps and one operator handoff. Review and approval counted as one operation. It validated nine form fields and true consent, normalised contacts, checked event and idempotency scopes, classified the enquiry, applied six scoring factors, persisted a draft, waited for a local approval, claimed one delivery attempt and wrote to a local SQLite CRM dry run.

The legacy cases included a duplicate with mixed email case, a missing phone number with a valid email, quote and support routing, malformed model output, an expired approval, an uncertain delivery and a CRM identity conflict. A shared email or phone with a different identity was reported and not overwritten.

### Two defects found and fixed

#### Overlapping delivery claims

The outbox claim is committed before the transport call. A nested or concurrent `deliver` could therefore reach the same row while the first attempt was still in flight.

The regression tests are `overlapping success keeps the receipt and adds no duplicate attempt` and `overlapping uncertain delivery stays unknown with one attempt until fresh evidence` in [tests/delivery_recovery.test.ts](../tests/delivery_recovery.test.ts). They assert one transport call, one attempt row and an `IN_FLIGHT` response to the nested caller. The uncertain case stays unknown until evidence arrives.

The fix keeps the exclusive claim, records the owner process id and treats a live owner as in flight. Settlement is guarded by the attempt number and the `IN_FLIGHT` status, so a late writer cannot overwrite a receipt. The change is commit `f69d1d0`.

#### Timing counter scoped to one enquiry

The defect was an aggregate duplicate count applied to individual enquiries, not an inherited wait. The regression test is `status shows timing and counts duplicates for just this enquiry` in [tests/gateway.test.ts](../tests/gateway.test.ts). It submits two enquiries, repeats one and asserts that the first reports one duplicate while the other reports zero. It also checks that pipeline time comes from that enquiry's own received and drafted timestamps, with approval wait and first response still null before a decision.

The fix scopes the status queries to the intake id. The change is commit `a2dc1ac`. An operator reading one lead can no longer see another lead's duplicate count.

### Legacy benchmark

The benchmark was recorded on 21 December 2026 at `2026-12-21T22:26:19.571Z` with `qwen3:4b`, digest `359d7dd4bcdab3d86b87d73ac27966f4dbb9f5efdfcc75d34a8764a09474fae7`, on Node v26.13.1, an Apple M4 Pro and 24 GiB of memory.

Each first run used 21 distinct synthetic enquiries from seven categories. Three spam messages were blocked and 18 test replies were recorded. Each mode then ran a repeat.

| Run | Pipeline p50/p95 ms | Approval wait p50/p95 ms | First response p50/p95 ms | Rule agreement | Advisory agreement |
| --- | --- | --- | --- | --- | --- |
| Rules | 0 / 7 | 1 / 1 | 1 / 11 | 18/18 | Not used |
| Rules repeat | 0 / 4 | 0 / 3 | 1 / 7 | 18/18 | Not used |
| Qwen3, first | 1621 / 2184 | 2 / 4 | 1625 / 2188 | 18/18 | 14/18 |
| Qwen3 repeat | 1626 / 2029 | 3 / 3 | 1628 / 2032 | 18/18 | 14/18 |

The repeat rows are verified in [the repeat run](evidence/ir07-repeat.json). The records are [the benchmark data](benchmark.json) and [the timing dashboard](metrics.html).

These are the same development fixtures in both runs. With 18 replies the nearest-rank p95 is the slowest observation. Timings cover the core only and exclude n8n and the browser. A script approved three of the 18 responses in each mode on each run. One replay per mode tested duplicate prevention. One machine and one model digest were used. No human usability study and no cross-language accuracy measurement took place. A simulated six-minute approval wait produced one breach and was excluded from the measured percentiles.

The earlier film used a scripted approval wait. Its three clocks were 1167 ms pipeline, 22803 ms scripted approval wait and 23997 ms first response. Those readings belong to the legacy recording and are not part of the current desk demo.
