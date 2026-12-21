# Architecture

Intake Relay runs on one host and binds every listener to `127.0.0.1`. The demo layout is gateway 15860, relay core 15861, n8n 15862 and the n8n runners broker 15863.

```mermaid
flowchart LR
  Browser["Browser form"] --> Gateway["Gateway 15860"]
  Gateway --> Core["Relay core 15861"]
  Gateway --> N8n["n8n 15862"]
  N8n --> Runners["Runners broker 15863"]
  N8n --> Core
  Errors["Error workflow"] --> Gateway
  Core --> Sqlite[("SQLite state, outbox, audit")]
  Core --> Sim["Delivery simulator"]
  Core --> Crm["Local CRM SQLite dry run"]
  Core --> Receiver["Signed loopback receiver optional test"]
```

## Request path

The browser posts a nine-field enquiry to the gateway. The gateway checks the payload shape and true consent, then calls the core. The core validates transport, the signed wrapper, the command schema and contract state before any business mutation. n8n coordinates the same intake through its webhook and calls the core for receipt, delivery and CRM commands. n8n is never treated as authority for a signed approval.

## Durable and in-memory state

SQLite holds the durable record. That includes intake events, approval token hashes, consumed nonces, outbox rows, delivery attempts and their owner process ids, CRM sync claims, dead letters and the audit log.

The gateway keeps some mappings in memory. The n8n Wait path and signature stay server-side, and an approval token lives in memory for one browser response. A gateway restart loses those mappings. A consumed nonce survives a restart because it is stored in SQLite.

## Delivery in test mode

Delivery uses a local simulator, never a provider. Before the transport call, the outbox commits an exclusive claim with an attempt row and the owning process id. A concurrent caller sees `IN_FLIGHT` and sends nothing. A timeout or crash leaves `DELIVERY_UNKNOWN`, and a retry requires fresh reconciliation evidence for the latest attempt. The full recovery procedure is in the [runbook](runbook.md).

## Replay

`/replay` is a signed command with a `dead_letter_id` and an `approved` decision. It applies only to an unresolved workflow error where the intake is `AWAITING_APPROVAL` with a pending approval and saved draft, and no outbox row exists. Replay rotates the approval token and returns the new token to a private callback. The demo gateway does not register that callback, so replay in the demo returns `REPLAY_UNAVAILABLE`. The executable reference is [tests/server.test.ts](../tests/server.test.ts).

## Error workflow

The [error workflow](../workflows/intake-errors.json) starts on an Error Trigger and posts a signed report to the gateway bridge at `/bridge/errors`. The gateway records the incident through the core. The core keeps the dead letter and the audit entry.

## Optional capture and advisory model

The recorded capture, silent video and offline replay are optional documentation. They are not runtime inputs. Model classification is advisory. Deterministic rules remain the authority for score, approval, routing and permissions.

## Workflow files

Both n8n workflows are importable JSON.

- [intake-relay.json](../workflows/intake-relay.json)
- [intake-errors.json](../workflows/intake-errors.json)

## Related documents

- [Workflow](workflow.md)
- [Security model](security.md)
- [Operator runbook](runbook.md)
- [Limits](limits.md)
