# Decisions after the independent reviews

The [code](code.md), [security](security.md) and [clean-clone](qa.md) reviews used separate read-only checkouts of `859db44`. The release builder made the changes in isolation. Test names and paths below refer to the corrected version. Historical counts in the [original log](clean-clone.txt) describe the earlier checkout.

| ID | Decision | Reason and recheck |
|---|---|---|
| CR-01 | Fixed | Simulator reconciliation checks the original transport and an exact inbox receipt. A conflicting claim cannot reverse the outcome. Startup refuses a missing inbox after prior attempts. Injected transports still use operator attestation. See `tests/destination-proof.test.ts`. |
| CR-02 | Fixed documentation | The scope is one lead per contact. A genuine second job can be suppressed even after rejection. The limits now explain that risk. Changing the identity model would break the existing contact invariant in `tests/idempotency.test.ts`. |
| CR-03 | Fixed documentation | The limits and runbook confine replay to eligible workflow errors. An uncertain delivery requires reconciliation. Delivery and CRM dead letters stay open. See the wrong-stage checks in `tests/server.test.ts`. |
| CR-04 | Fixed | After an approval resume fails, the gateway can retry the identical signed request once within 120 seconds. Five recovery tests in `tests/gateway.test.ts` cover concurrency, stale state and expiry. The hook is process-local. |
| CR-05 | Rejected with reason | An execution ID belongs to one temporary n8n instance. Reusing a previous association could attach an error to another enquiry. Unknown IDs return 404, so an early or post-restart callback can lack a dead letter. See the gateway tests and limits. |
| CR-06 | Fixed | The persisted approval requirement now governs delivery. The fourth mutation deliberately removes the guard and breaks the assertion in `tests/persisted-policy.test.ts`. |
| CR-07 | Rejected with reason | The contract reserves `DUPLICATE`. A replay must return the original intake ID and status. The audit log and duplicate count record the event. Replacing that status would lose the original result. The idempotency tests check this. |
| SR-01 | Fixed | Separate read credentials cannot sign commands. Server startup rejects reuse of the signing keys. See `tests/server.test.ts`. |
| SR-02 | Fixed | Approval expires after one hour. Expiry, reuse and approval against another intake fail closed. See `tests/approval_adversarial.test.ts`. |
| SR-03 | Fixed | Committed repeats and conflicts skip extraction. Concurrent first submissions can both call the model. The transaction still admits one lead. See `tests/persisted-policy.test.ts`. |
| SR-04 | Rejected with reason | The local fixtures are synthetic. Plaintext storage precludes real customer records. The security guide and limits disclose it. A production deployment would need separate controls. |
| SR-05 | Rejected with reason | SQLite consumes each nonce before mutation. Concurrent and post-restart replay tests in `tests/server.test.ts` check the durable boundary. |
| QA-01 | Fixed | The evidence map links the twelve workflow requirements to reproducible checks. |
| QA-02 | Fixed | The five-minute target counts completed responses over 300,000 ms. The example breach uses a simulated approval delay. See `tests/metrics.test.ts`. |
| QA-03 | Fixed | The verification script and Makefile now set the developer tools path only on macOS when unset. The environment checks covered an existing override and a Linux branch. |
| QA-04 | Fixed | The workflow pins checkout and setup-node to full commit IDs. Their signatures were checked. Checkout leaves no credentials behind. |
| AV-01 | Fixed | Two additional pricing cases reached billing without approval. The synchronous and asynchronous checks now require review. See `tests/pricing-policy.test.ts` and the adversarial rerun. |

## Walkthrough checks

A separate recording review found that the original screen did not establish the number of delivered replies. The revised walkthrough includes the database counts from a labelled second n8n run. The narration follows one enquiry, and the demo discloses scripted approval. The website replay also shows a contact conflict. No human cold-read study was conducted.
