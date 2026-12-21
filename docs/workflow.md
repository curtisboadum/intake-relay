# Workflow

n8n coordinates the intake. The relay core makes every state decision. The intake workflow is [workflows/intake-relay.json](../workflows/intake-relay.json) and the error workflow is [workflows/intake-errors.json](../workflows/intake-errors.json).

```mermaid
flowchart TD
  A["Webhook - signed intake"] --> B["Relay core - receive intake"]
  B --> C["Respond receipt without secrets"]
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

The intake path accepts a signed webhook, calls the core, returns only a receipt and waits when a fresh approval is required. After an operator decision the gateway resumes the stored Wait path. A resumed or already queued delivery is sent to the test core once. A CRM command then runs the dry-run sync. Every other branch stops without a delivery route. The workflow also contains a contract guard note, which is documentation rather than a route.

Replay is separate from this diagram. It is a signed `/replay` command for an unresolved workflow dead letter, and it rotates the approval token. The demo gateway does not register the replay callback, so the demo reports `REPLAY_UNAVAILABLE`. See [05_exceptions/dead_letter.md](../05_exceptions/dead_letter.md).

Delivery is test mode only. The transport is the local simulator, and the outbox claim prevents a second send while an attempt is in flight. An uncertain outcome stays `DELIVERY_UNKNOWN` until reconciliation.

The error workflow starts on an Error Trigger and posts to the gateway bridge. The gateway passes the report to the core, which records the dead letter and audit entry.
