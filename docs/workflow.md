# Workflow

The current default is the office desk path. n8n coordinates intake, the business core makes every state decision, and staff approvals are held in a local SQLite queue. The importable workflows are [intake-relay.json](../workflows/intake-relay.json) and [intake-errors.json](../workflows/intake-errors.json).

See [setup](business.md), [operations](operations-business.md) and [new run](evidence/desk-run.json).

## Current entry paths

```mermaid
flowchart LR
  subgraph Desk["make office-desk"]
    Form["Staff form"] --> Gateway["Local gateway"] -->|"signed intake"| N8n["Local signed n8n"]
    N8n -->|"signed command"| Core["Business core"]
    Core --> Db[("Local SQLite")]
    Core -.->|"advisory"| Qwen["Qwen3 4B via Ollama"]
    Core -->|"test SMTP"| Smtp["Loopback SMTP receiver"]
    Smtp --> Mail[("Captured email")]
    Core --> Queue[("Staff SQLite queue")]
  end
  subgraph Serve["make office-serve"]
    Customer["Customer form on 15864"] --> Site["Private website back end"] -->|"signed request"| Server["Loopback office server"]
    Server --> Core2["Same business core"]
    Core2 --> Db2[("Local SQLite")]
    Core2 --> Capture[("Default local capture")]
  end
```

## Desk workflow

```mermaid
flowchart TD
  A["Webhook - signed intake"] --> B["Relay core - receive intake"]
  B --> C["Respond with receipt"]
  C --> D{"Duplicate or identity conflict?"}
  D -->|"yes"| E["Return duplicate or IDENTITY_CONFLICT"]
  D -->|"no"| F["Extract, score and route"]
  F -.->|"advisory only"| G["Qwen3 4B via Ollama"]
  G -.-> H["Suggestion recorded separately"]
  F --> I{"Configured service family"}
  I -->|"leak_repair"| J["Plumbing queue"]
  I -->|"other configured service"| K["Mapped queue"]
  F --> L{"Approval needed?"}
  L -->|"no, support draft"| M["Draft reply"]
  M --> N["Loopback SMTP receiver"]
  N -->|"accepted"| O["SMTP_ACCEPTED, mail captured"]
  L -->|"yes, quote"| P[("Staff SQLite queue")]
  P --> Q["AWAITING_APPROVAL"]
  Q --> R{"Staff decision"}
  R -->|"none in this run"| S["Still pending"]
```

The desk path accepts a signed webhook, calls the core and returns a receipt. The core applies identity checks before the model call. A duplicate returns the original intake. A stored-value conflict returns `IDENTITY_CONFLICT`.

The model is advisory. The deterministic rules remain the authority for score, approval, routing and permissions. A quote that needs approval is stored in the staff queue with status `AWAITING_APPROVAL`. The desk path does not enter the legacy Wait.

Test mail goes to an isolated `.test` SMTP receiver. The receiver accepts and captures the message. The test recipient is `jordan.miles@example.test`. The real SMTP option is disabled until an authorised deployment and has never been tested with a real provider.

## What the observed run shows

The run was synthetic and used local n8n with a loopback SMTP receiver.

- Three form requests produced two jobs and one duplicate submission.
- One message was SMTP accepted and one was received locally.
- The draft matched the mail.
- One review was pending.
- Zero approval decisions and zero CRM changes were recorded.

| Execution | Queue | Status | Rules | Suggestion | Score |
| --- | --- | --- | --- | --- | --- |
| 1 | plumbing | SMTP_ACCEPTED | SUPPORT | NEW_ENQUIRY | 70 |
| 3 | quote_approval | AWAITING_APPROVAL | QUOTE_REQUEST | QUOTE_REQUEST | 70 |

All three n8n executions reported success. The machine timings were 3008 ms from receipt to draft and 3232 ms from receipt to test SMTP. No human timing is claimed.

SMTP acceptance is a transport event, not a completed job. Workflow success is also not the same as completed business work. In this run execution 3 had a successful n8n run while its business record stayed `AWAITING_APPROVAL` in the staff queue. The pending approval is a queue record, not an n8n Wait.

## Model and service mapping

Qwen3 4B runs through Ollama in advisory mode. The records show `qwen3:4b` with model mode `ollama`. In execution 1 the prior intake was classified `SUPPORT` by the rules while the suggestion was `NEW_ENQUIRY`. The score was 70 in both recorded cases.

Jordan chose Leak repair in the form. The [business profile](../config/alder-pine.json) maps `leak_repair` to `plumbing`. If a price request requires review, `quote_approval` takes precedence over that queue.

## Office serve path

`make office-serve` exposes the signed API to a website back end on the same host. The request goes directly to the TypeScript service. SQLite stores the job and outgoing message. A separate worker handles mail so the server can accept new requests while a delivery is in progress. It uses the local capture inbox by default. The [setup guide](business.md) covers the website adapter.

## Legacy simulator workflow

Legacy only. This diagram and the detail below apply to `make demo`, the prior release v1.0.0 simulator. They are not the current desk path.

```mermaid
flowchart TD
  A["Webhook - signed intake"] --> B["Relay core - receive intake"]
  B --> C["Respond with receipt"]
  C --> D{"Fresh awaiting approval?"}
  D -- yes --> E["Wait - approval resume"]
  D -- no --> G{"Fresh queued delivery?"}
  E --> F{"Resumed delivery queued?"}
  F -- yes --> H["HTTP - deliver to test core"]
  F -- no --> K["Stop - no delivery route"]
  G -- yes --> H
  G -- no --> K
  H --> I{"CRM command?"}
  I -- yes --> J["HTTP - dry-run CRM sync"]
  I -- no --> K
```

The intake path accepts a signed webhook, calls the core and returns a receipt. It waits when a fresh approval is required. The gateway keeps the n8n Wait URL in memory and the form holds the approval token. After an operator decision the gateway submits it with a signed POST to `/intake/:id/approval`. Only if the core accepts the decision does the gateway resume the stored Wait URL. A resumed or already queued delivery is sent to the test core once. A CRM command then runs the dry-run sync. Every other branch stops without a delivery route.

### Legacy approval detail

The gateway keeps one pending Wait recovery entry per approved intake. It is used by `gateway.retryWaiting`, is limited to 120 seconds and one attempt, and has no public retry route. A gateway restart loses the Wait path and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file.

### Legacy delivery detail

Delivery uses the local simulator, never a provider. The outbox commits an exclusive claim with an attempt row and the owning process id before the transport call. A concurrent caller sees `IN_FLIGHT` and sends nothing. A timeout or crash leaves `DELIVERY_UNKNOWN`, and a retry needs fresh reconciliation evidence for the latest attempt. The CRM sync is a local SQLite dry run.

### Legacy replay and errors

Replay is a signed `/replay` command for an unresolved workflow dead letter, and it rotates the approval token. The demo gateway does not register the replay callback, so the demo reports `REPLAY_UNAVAILABLE`. See [05_exceptions/dead_letter.md](../05_exceptions/dead_letter.md).

The error workflow starts on an Error Trigger and posts the execution ID and a bridge credential header to `/bridge/errors`. The gateway validates both, maps the execution to an intake and signs a report to the core at `/errors`. The core records a dead letter and an audit entry.

## Related documents

- [Architecture](architecture.md)
- [Setup](business.md)
- [Operations](operations-business.md)
- [Legacy demo](demo.md)
- [Operator runbook](runbook.md)
