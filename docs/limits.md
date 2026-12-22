# Limits

These limits describe the repository as tested. The default modes are local and capture-based. There is no production deployment and no real provider evidence. See [setup](business.md), [operations](operations-business.md) and the [new run](evidence/desk-run.json).

## Deployment

- One host only. Every listener binds to `127.0.0.1` and the design assumes a single machine.
- The default desk runs a local n8n test workspace with an isolated `.test` SMTP receiver, captured email and a staff SQLite queue. It skips the legacy Wait node and has no live CRM.
- The serve mode is a separate signed loopback backend for a private website server. It uses the same business core with local SQLite and capture as the default delivery.
- Each workspace has its own private data directory outside the repository, with directory mode 0700 and file mode 0600 under the operator account.
- Capture is the default. No external mail provider is contacted, and no real customer send has been made from this repository.
- The real SMTP option is disabled until an authorised deployment. It has never been tested with a real provider.
- No live deployment or hosted monitoring service was tested. The application does not encrypt the database, captured mail or backups. Use protected storage.
- Local n8n only, pinned to 2.50.17 for smoke checks. Its own security posture is outside this repository.

## Simulator subset (v1.0.0)

`make demo` still runs the earlier local simulator with local Wait approvals, simulated delivery and a local CRM dry run. The recorded walkthrough used a scripted decision, and its 1167, 22803 and 23997 ms readings describe that one run. The simulator does not contact a provider, and its CRM is a dry run against local SQLite.

## Integrations

- No WhatsApp, GoHighLevel, Respond.io, vendor CRM, Azure, OpenAI cloud model, Gmail or IMAP connection is used.
- The follow-up desk is an optional signed loopback receiver test only. There is no deployed sheet.
- The customer form is a local example. It accepts fictional `.test` addresses and returns a receipt. A public deployment needs HTTPS, abuse controls, separate operator access and protected storage.
- The local inbox is a mail directory under the private data directory. It is a capture surface, not a provider or a customer mailbox.

## Data and measurement

- Synthetic development fixtures only. The earlier development benchmark used 21 enquiries.
- No measured cross-language accuracy.
- The five-minute service level target (SLA) counts completed first responses over 300,000 ms as breaches. An open enquiry has no completed response time. The draft clock stops when the relay saves the draft. The approval clock measures the wait for a decision.
- No human reviewer has tried the instructions or completed a usability study.
- A gateway restart loses the n8n Wait path, the pending Wait recovery entry and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file. The v1.0.0 `make demo` removes its temporary database on normal shutdown. The desk and serve modes keep the private data directory.
- Reconciliation for a captured attempt is checked against the local inbox. An injected test transport has no inbox, so its evidence is an operator attestation. A restart with prior captured attempts and no inbox refuses to start.
- All fixtures are synthetic. Accepted envelopes are stored verbatim in SQLite with no encryption at rest. The local inbox and every backup are equally sensitive.
- Benchmarks come from one machine, one Node version and one model digest. With 18 replies the nearest-rank p95 is the slowest observation.
- The local model is advisory. It does not decide score, approval, routing or permissions.
- No retention job ships. Intake records, audit rows, dead letters, captured mail and backups remain until an operator removes them in a reviewed process.

## Current local run

The primary desk run in [desk-run.json](evidence/desk-run.json) and the later [repeat run](evidence/desk-repeat.json) are synthetic. Both ran against the local n8n workspace with a loopback SMTP receiver. Each made three form requests and produced two jobs, one duplicate submission, one SMTP acceptance and one captured local mail. The draft matched the captured mail. One review was pending, with no approval decision and no CRM change.

| Measure | Observed |
| --- | --- |
| Form requests | 3 |
| Jobs | 2 |
| Duplicate submissions | 1 |
| SMTP accepted | 1 |
| Local mail received | 1 |
| Reviews pending | 1 |
| Approval decisions | 0 |
| CRM changes | 0 |
| Receipt to draft | 3008 ms |
| Receipt to test SMTP | 3232 ms |

The cases were a plumbing support enquiry with status `SMTP_ACCEPTED` and a quote request with status `AWAITING_APPROVAL`, both scored 70 by the rules with the local `qwen3:4b` model in Ollama mode. The three n8n executions finished with status success. These are single-run observations from one machine. They are not provider delivery evidence and they say nothing about human response time.

## Operator decisions

- Approval is a human gate in the desk and serve modes. In the v1.0.0 simulator benchmark and capture, the decision was scripted.
- Tests exercise workflow recovery. The v1.0.0 demo gateway lacks the private callback and returns `REPLAY_UNAVAILABLE` for that command.
- An uncertain delivery requires fresh reconciliation evidence. A timeout is not proof that nothing was sent. An SMTP acceptance reply is not proof of inbox delivery, so a real send needs evidence gathered by hand from the provider or the recipient.
- In business mode, a new enquiry can come from the same person. A new message or a different service can open a second job. Reusing an exact event or idempotency key for changed request content produces a conflict. The [setup guide](business.md) explains the matching window.
- Only the v1.0.0 simulator limits a contact to one lead. Email and phone are identity keys next to event id and idempotency key. A repeat genuine enquiry from the same contact returns the original intake as a duplicate, even after a rejection, and gets no new approval token. If a supplied email or phone conflicts with a stored value on a matching record, the service returns `IDENTITY_CONFLICT`. There is no merge or reopen action.
- In the v1.0.0 simulator, Wait recovery is in process and in memory. It keeps one entry per approved intake for at most 120 seconds and allows one attempt. There is no public retry route.

## What a retry can recover

Only a workflow dead letter awaiting approval is eligible for `/replay`. Delivery and CRM dead letters need investigation and remain open. If a workflow error arrives before the gateway maps its execution ID to an intake, or after the gateway restarts, the callback returns 404 and cannot create a linked dead letter. Each demo starts a separate n8n instance. Reusing an older instance's execution IDs could attach an error to the wrong enquiry.

The contract reserves `DUPLICATE`. A repeat request returns the original intake and its current state. It increments the duplicate count and adds an audit entry. Each distinct job in business mode has its own intake ID.
