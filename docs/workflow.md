# Workflow

n8n coordinates the intake. The relay core makes every state decision. The intake workflow is [workflows/intake-relay.json](../workflows/intake-relay.json) and the error workflow is [workflows/intake-errors.json](../workflows/intake-errors.json).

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

The intake path accepts a signed webhook, calls the core and returns a receipt. It waits when a fresh approval is required. The gateway keeps the n8n Wait URL in memory and the form holds the approval token. After an operator decision the gateway submits it with a signed POST to `/intake/:id/approval`. Only if the core accepts the decision does the gateway resume the stored Wait URL. A resumed or already queued delivery is sent to the test core once. A CRM command then runs the dry-run sync. Every other branch stops without a delivery route. The workflow also contains a contract guard note, which is documentation rather than a route.

The gateway calls the core directly for decisions and status. Initial intake goes through n8n.

Replay is separate from this diagram. It is a signed `/replay` command for an unresolved workflow dead letter, and it rotates the approval token. The demo gateway does not register the replay callback, so the demo reports `REPLAY_UNAVAILABLE`. See [05_exceptions/dead_letter.md](../05_exceptions/dead_letter.md).

Delivery is test mode only. The transport is the local simulator, and the outbox claim prevents a second send while an attempt is in flight. An uncertain outcome stays `DELIVERY_UNKNOWN` until reconciliation.

The error workflow starts on an Error Trigger and posts the execution ID and a bridge credential header to `/bridge/errors`. The gateway validates both, maps the execution to an intake and signs a report to the relay core at `/errors`. The core records a dead letter and an audit entry.
