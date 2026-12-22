# Architecture

Intake Relay runs on one host and binds every listener to `127.0.0.1`. The demo layout is gateway 15860, relay core 15861, n8n 15862 and the n8n runners broker 15863. An optional local Ollama listener on 11434 serves the advisory model.

```mermaid
flowchart LR
  Browser["Browser form"] -->|request ID and 9-field payload| Gateway["Gateway 15860"]
  Gateway -->|signed intake envelope| N8n["n8n 15862"]
  N8n --> Runners["Runners broker 15863"]
  N8n -->|signed command| Core["Relay core 15861"]
  Gateway -->|decisions and status| Core
  Errors["Error workflow"] -->|execution ID and bridge credential| Gateway
  Core --> Sqlite[("SQLite state, outbox, audit")]
  Core --> Sim["Delivery simulator"]
  Core --> Crm["Local CRM SQLite dry run"]
  Core --> Receiver["Signed loopback receiver optional test"]
  Core -.->|optional advisory| Ollama["Ollama 11434"]
```

## Request path

The browser posts a request ID and a nine-field payload to the gateway. The gateway checks consent and the payload shape, signs the command and posts it to n8n at `/webhook/intake`. n8n passes the signed command to the relay core for validation and processing. The core validates transport, the signed wrapper, the command schema and contract state before any business mutation.

Email and phone are identity keys alongside the event id and idempotency key. A second enquiry from the same contact is returned as a duplicate of the original intake. If a supplied email or phone conflicts with a stored value on a matching record, the service returns `IDENTITY_CONFLICT`.

On the asynchronous path a committed duplicate or identity conflict is returned before any model call. Two concurrent first submissions can both pass that check and both call the model. Only one commit wins, and the loser rechecks identity in its commit transaction and returns a duplicate.

The gateway calls the core directly for decisions and status. n8n is never treated as authority for a signed approval.

## Decision path

The gateway submits the operator's decision with a signed POST to `/intake/:id/approval`. Only if the core accepts the decision does the gateway resume the stored n8n Wait URL.

## Durable and in-memory state

SQLite holds the durable record. That includes intake events, approval token hashes, consumed nonces, outbox rows, delivery attempts and their owner process ids, CRM sync claims, dead letters and the audit log.

The gateway keeps some mappings in memory, including the n8n Wait path and one pending Wait recovery entry per approved intake. The entry is used by `gateway.retryWaiting`, is limited to 120 seconds and one attempt, and has no public retry route. The form holds the approval token. A gateway restart loses the Wait path and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file. `make demo` removes the temporary database on normal shutdown.

## Delivery in test mode

Delivery uses a local simulator, never a provider. Before the transport call, the outbox commits an exclusive claim with an attempt row and the owning process id. A concurrent caller sees `IN_FLIGHT` and sends nothing. A timeout or crash leaves `DELIVERY_UNKNOWN`, and a retry requires fresh reconciliation evidence for the latest attempt. Reconciliation reads the attempt's stored transport kind. Simulator attempts are checked against the local inbox, while injected test transports rely on operator attestation. The full recovery procedure is in the [runbook](runbook.md).

## Replay

`/replay` is a signed command with a `dead_letter_id` and an `approved` decision. It applies only to an unresolved workflow error where the intake is `AWAITING_APPROVAL` with a pending approval and saved draft, and no outbox row exists. A delivery dead letter is refused with `WRONG_STAGE`. Replay rotates the approval token and returns the new token to a private callback. The demo gateway does not register that callback, so replay in the demo returns `REPLAY_UNAVAILABLE`. The executable reference is [tests/server.test.ts](../tests/server.test.ts).

## Error workflow

The [error workflow](../workflows/intake-errors.json) starts on an Error Trigger and posts the execution ID and a bridge credential header to the gateway bridge at `/bridge/errors`. The gateway validates both, maps the execution to an intake and signs a report to the relay core at `/errors`. The core records a dead letter and an audit entry.

## Optional capture and advisory model

The recorded capture, narrated video and offline replay are optional documentation. They are not runtime inputs. Model classification is advisory. Deterministic rules remain the authority for score, approval, routing and permissions.

## Workflow files

Both n8n workflows are importable JSON.

- [intake-relay.json](../workflows/intake-relay.json)
- [intake-errors.json](../workflows/intake-errors.json)

## Related documents

- [Workflow](workflow.md)
- [Security model](security.md)
- [Operator runbook](runbook.md)
- [Limits](limits.md)
