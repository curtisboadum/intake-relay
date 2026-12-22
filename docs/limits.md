# Limits

These limits describe the repository as tested. There is no live or production deployment.

## Deployment

- One host only. Every listener binds to `127.0.0.1` and the design assumes a single machine.
- Test mode only. Delivery is the local simulator and CRM sync is a dry run against local SQLite.
- No real customer sends. No provider is contacted and no customer reply leaves the host.
- No production use. There is no live deployment, no monitoring service and no encryption at rest.
- Local n8n only, pinned to 2.50.17 for smoke checks. Its own security posture is outside this repository.

## Integrations

- No WhatsApp, GoHighLevel, Respond.io, vendor CRM, Azure, OpenAI cloud model, Gmail or IMAP connection is used.
- The follow-up desk is an optional signed loopback receiver test only. There is no deployed sheet.

## Data and measurement

- Synthetic development fixtures only. The 21 benchmark enquiries were used during development.
- No measured cross-language accuracy.
- The five-minute service level target (SLA) counts completed first responses over 300,000 ms as breaches. An open enquiry has no completed response time. The draft clock stops when the relay saves the draft. The approval clock measures the wait for a decision.
- The recorded walkthrough used a scripted decision. Its 1167, 22803 and 23997 ms readings describe that one run.
- No human reviewer has tried the instructions or completed a usability study.
- A gateway restart loses the n8n Wait path, the pending Wait recovery entry and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file. `make demo` removes the temporary database on normal shutdown.
- Reconciliation for a simulator attempt is checked against the local inbox. An injected test transport has no inbox, so its evidence is an operator attestation. A restart with prior simulator attempts and no inbox refuses to start.
- All fixtures are synthetic. Accepted envelopes are stored verbatim in SQLite with no encryption at rest.
- Benchmarks come from one machine, one Node version and one model digest. With 18 replies the nearest-rank p95 is the slowest observation.
- The local model is advisory. It does not decide score, approval, routing or permissions.

## Operator decisions

- Approval is a human gate in design but was scripted in the benchmark and the capture.
- Tests exercise workflow recovery. The demo gateway lacks the private callback and returns `REPLAY_UNAVAILABLE` for that command.
- An uncertain delivery requires fresh reconciliation evidence. A timeout is not proof that nothing was sent.
- One lead per contact. Email and phone are identity keys next to event id and idempotency key. A repeat genuine enquiry from the same contact returns the original intake as a duplicate, even after a rejection, and gets no new approval token. If a supplied email or phone conflicts with a stored value on a matching record, the service returns `IDENTITY_CONFLICT`. There is no merge or reopen action.
- Wait recovery is in process and in memory. It keeps one entry per approved intake for at most 120 seconds and allows one attempt. There is no public retry route.

## What a retry can recover

Only a workflow dead letter awaiting approval is eligible for `/replay`. Delivery and CRM dead letters need investigation and remain open. If a workflow error arrives before the gateway maps its execution ID to an intake, or after the gateway restarts, the callback returns 404 and cannot create a linked dead letter. Each demo starts a separate n8n instance. Reusing an older instance's execution IDs could attach an error to the wrong enquiry.

The contract reserves `DUPLICATE`. A repeat request returns the original intake and its current state. It increments the duplicate count and adds an audit entry. A business that takes repeat jobs from the same contact would need separate job identifiers.
