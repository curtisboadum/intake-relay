# Architecture

Intake Relay runs on one host and binds every listener to `127.0.0.1`. Three entry paths share one business core. The current default is `make office-desk`, a local n8n test workspace. `make office-serve` is a separate signed loopback server for a private website back end. `make demo` is the legacy v1.0.0 simulator.

See [setup](business.md) for configuration, [operations](operations-business.md) for operating notes and [new run](evidence/desk-run.json) for the observed desk run.

```mermaid
flowchart LR
  subgraph Desk["Current default, make office-desk"]
    Form["Staff form"] --> Gateway["Local gateway"] -->|"signed intake"| N8n["Local signed n8n"]
    N8n -->|"signed command"| Core["Business core"]
    Core --> Db[("Local SQLite")]
    Core -.->|"advisory only"| Qwen["Qwen3 4B via Ollama"]
    Core -->|"test SMTP"| Smtp["Loopback SMTP receiver"]
    Smtp --> Mail[("Captured email")]
    Core --> Queue[("Staff SQLite queue")]
  end
  subgraph Serve["Current, make office-serve"]
    Customer["Customer form on 15864"] --> Site["Private website back end"] -->|"signed request"| Server["Loopback office server"]
    Server --> Core2["Same business core"]
    Core2 --> Db2[("Local SQLite")]
    Core2 --> Capture[("Default local capture")]
  end
  subgraph Legacy["Legacy only, make demo"]
    DemoForm["Demo browser form"] --> DemoGw["Demo gateway"]
    DemoGw --> DemoN8n["Demo n8n"]
    DemoN8n --> DemoCore["Demo relay core"]
    DemoCore --> Wait["n8n Wait approval"]
    Wait --> Sim["Delivery simulator"]
    Sim --> Crm["Local CRM dry run"]
  end
```

## Entry paths

### Office desk, the current default

`make office-desk` starts an actual local n8n test workspace from a prepared data directory. The browser form posts to the local gateway. The gateway sends a signed intake envelope to the local signed n8n, and n8n passes a signed command to the business core. The core validates transport, the signed wrapper, the command schema and contract state before any business mutation.

Outbound test mail goes to an isolated `.test` SMTP receiver. Accepted mail is captured locally. Staff work is stored in a local SQLite queue. The desk path skips the legacy Wait and has no live CRM.

The test recipient is `jordan.miles@example.test`. No live mail provider is configured. The real SMTP option stays disabled until an authorised deployment and has never been tested with a real provider.

### Office serve, the signed website back end

`make office-serve` runs a separate signed loopback server for a private website back end. It uses the same business core with local SQLite. Delivery defaults to local capture. It does not start the desk n8n workspace and it does not use the legacy Wait.

### Demo, the legacy simulator

`make demo` is the prior release v1.0.0 simulator. It keeps the demo gateway, relay core, n8n instance and runners broker on loopback ports, with local Wait approvals, simulated delivery and a local CRM dry run. The [legacy simulator section](#legacy-simulator-path) preserves the technical detail. It is not the current desk path.

## Desk intake and branches

```mermaid
flowchart TD
  Request["Signed form request"] --> Validate["Check signature, schema and consent"]
  Validate --> Identity{"Request keys and content"}
  Identity -->|"matching retry or repeat inside window"| Duplicate["Return the existing job"]
  Identity -->|"same key with changed content"| Conflict["Return IDENTITY_CONFLICT"]
  Identity -->|"new request"| Rules["Apply service and review rules"]
  Rules -.->|"advisory"| Qwen["Qwen3 4B via Ollama"]
  Qwen -.-> Suggestion["Suggestion recorded separately"]
  Rules --> Family{"Configured service family"}
  Family -->|"leak_repair"| Plumbing["Plumbing queue"]
  Family -->|"other configured service"| Other["Mapped queue"]
  Rules --> Route{"Business route"}
  Route -->|"support"| Draft["Draft reply"]
  Draft --> Receiver["Loopback SMTP receiver"]
  Receiver -->|"accepted"| Accepted["SMTP_ACCEPTED and captured mail"]
  Route -->|"quote or approval"| Review[("Staff SQLite queue")]
  Review --> Pending["AWAITING_APPROVAL"]
  Pending --> Decision{"Staff decision"}
  Decision -->|"none recorded in this run"| Open["Still pending"]
```

A new request ID can still be a repeat. The service compares email, phone, service, message and effective urgency within the configured window. A new question from the same contact can open a separate job. Reusing an old ID for changed content returns `IDENTITY_CONFLICT`.

On the asynchronous path a committed duplicate or identity conflict is returned before any model call. Two concurrent first submissions can both pass that check and both call the model. Only one commit wins, and the loser rechecks identity in its commit transaction and returns a duplicate.

## Mail status and job status

Three states are separate.

- Transport state. The loopback SMTP receiver accepted a message and captured it.
- Workflow state. The n8n execution ended with a status.
- Business state. The job is open, awaiting approval or decided in the staff queue.

SMTP acceptance is not a completed job. In the observed run all three n8n executions succeeded, one message was accepted and received, and both business cases remained `OPEN`. One case was `AWAITING_APPROVAL` in the staff queue even though its n8n execution had succeeded. The pending approval is a queue record, not an n8n Wait.

## Observed desk run

The run was synthetic and used local n8n with a loopback SMTP receiver. It recorded three form requests, two jobs and one duplicate submission. One message was SMTP accepted, one was received locally, and the draft matched the mail. One review was pending, with zero approval decisions and zero CRM changes.

| Execution | Queue | Status | Rules | Suggestion | Score |
| --- | --- | --- | --- | --- | --- |
| 1 | plumbing | SMTP_ACCEPTED | SUPPORT | NEW_ENQUIRY | 70 |
| 3 | quote_approval | AWAITING_APPROVAL | QUOTE_REQUEST | QUOTE_REQUEST | 70 |

All three n8n executions reported success. The observed machine timings were 3008 ms from receipt to draft and 3232 ms from receipt to test SMTP. They are machine measurements, not human timings. The test recipient was `jordan.miles@example.test`.

## Advisory model and service mapping

Qwen3 4B runs through Ollama in advisory mode. The case records show `qwen3:4b` with model mode `ollama`. The model may add a suggestion. It does not set the score, queue, approval or permissions. In execution 1 the prior intake was classified `SUPPORT` by the rules while the model suggested `NEW_ENQUIRY`. Both values are kept.

The configured service mapping recognises leak or leaking language as `leak_repair`, and the service family map places `leak_repair` in `plumbing`. Execution 1 therefore appears in the plumbing queue.

## Legacy simulator path

The following detail applies to `make demo` only.

### Legacy layout and state

The demo binds gateway 15860, relay core 15861, n8n 15862 and the n8n runners broker 15863 to loopback. An optional local Ollama listener on 11434 serves the advisory model. `make demo` removes the temporary database on normal shutdown.

SQLite holds the durable record, including intake events, approval token hashes, consumed nonces, outbox rows, delivery attempts and their owner process ids, CRM sync claims, dead letters and the audit log. The gateway keeps some mappings in memory, including the n8n Wait path and one pending Wait recovery entry per approved intake. The form holds the approval token.

### Legacy approval and Wait

After an operator decision the gateway submits it with a signed POST to `/intake/:id/approval`. Only if the core accepts the decision does the gateway resume the stored n8n Wait URL.

The pending Wait recovery entry is used by `gateway.retryWaiting`. It is limited to 120 seconds and one attempt and has no public retry route. A gateway restart loses the Wait path and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file.

### Legacy delivery and CRM

Delivery uses a local simulator, never a provider. Before the transport call, the outbox commits an exclusive claim with an attempt row and the owning process id. A concurrent caller sees `IN_FLIGHT` and sends nothing. A timeout or crash leaves `DELIVERY_UNKNOWN`, and a retry requires fresh reconciliation evidence for the latest attempt.

Reconciliation reads the attempt's stored transport kind. Simulator attempts are checked against the local inbox, while injected test transports rely on operator attestation. The CRM sync is a local SQLite dry run. The full recovery procedure is in the [runbook](runbook.md).

### Legacy replay and errors

`/replay` is a signed command with a `dead_letter_id` and an `approved` decision. It applies only to an unresolved workflow error where the intake is `AWAITING_APPROVAL` with a pending approval and saved draft, and no outbox row exists. A delivery dead letter is refused with `WRONG_STAGE`. Replay rotates the approval token and returns the new token to a private callback. The demo gateway does not register that callback, so replay in the demo returns `REPLAY_UNAVAILABLE`.

The [error workflow](../workflows/intake-errors.json) starts on an Error Trigger and posts the execution ID and a bridge credential header to the gateway bridge at `/bridge/errors`. The gateway validates both, maps the execution to an intake and signs a report to the relay core at `/errors`. The core records a dead letter and an audit entry.

## Workflow files

Both n8n workflows are importable JSON.

- [intake-relay.json](../workflows/intake-relay.json)
- [intake-errors.json](../workflows/intake-errors.json)

## Related documents

- [Workflow](workflow.md)
- [Setup](business.md)
- [Operations](operations-business.md)
- [Security model](security.md)
- [Operator runbook](runbook.md)
- [Limits](limits.md)
- [Legacy demo](demo.md)
