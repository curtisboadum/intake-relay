# Local relay-core HTTP API (IR-05)

`src/server.ts` exposes the completed relay core over HTTP for the n8n workflow.
It is a private, loopback-only API: there is no CLI, no public listener and no
n8n workflow or form in this task.

```ts
startRelayServer({
  port?, filename?, secret, signingKey?, allowRealModel?, smokeFailureEventId?,
  onApproval?, onReceipt?,
}): Promise<{ url, close, relay }>
```

`secret` is a `Buffer` of at least 32 bytes. `signingKey` is optional.
`startRelayServer` performs no global startup on import; `close()` stops the
listener and closes the relay database.

## Transport rules

- The listener binds only `127.0.0.1`. Tests use port `0` and the returned URL.
- Every request must carry the literal `Host: 127.0.0.1:<port>`.
- A present `Origin` must be exactly `http://127.0.0.1:<port>`; foreign origins
  are refused. `Forwarded`, `X-Forwarded-*` and `X-Real-IP` are never trusted and
  their presence is refused.
- POST bodies must be `application/json`. Bodies are byte-bounded
  (16 MiB request, 65 536 characters of mail text/html, 10 MiB decoded PDF) and
  the request has a 30 s timeout.
- Errors are minimal `{ "error": "CODE" }` objects. Credentials, tokens, raw
  payloads and contacts are never logged or echoed.
- Real Ollama access still requires `allowRealModel: true` **and** an actual
  non-CI process (`process.env.CI` absent/false). Test mode is the default.

## Signed commands

Every POST carries the wrapper produced by
`signPost(JSON.stringify(command), secret, Date.now())`:

```json
{ "timestamp": 1766300000000, "nonce": "<32 lowercase hex>", "body": "<command JSON>", "signature": "<64 lowercase hex>" }
```

`verifyPost` checks the exact four keys, the HMAC, the ±5 minute window and the
nonce shape. The server then records the nonce in the `auth_nonces` table of the
same SQLite database, so replay protection survives a restart. Expired rows are
pruned; a nonce is retained for its full validity window. Invalid, tampered,
expired and replayed wrappers are rejected before any business mutation.

Commands use exact schemas, and the command id must equal the path id:

| Path | Command |
| --- | --- |
| `POST /intake` | `{kind:'intake', envelope}` |
| `POST /intake/:id/approval` | `{kind:'approval', intake_id, token, decision:'approved'\|'rejected'}` |
| `POST /intake/:id/deliver` | `{kind:'deliver', intake_id}` |
| `POST /intake/:id/crm-sync` | `{kind:'crm-sync', intake_id}` |
| `POST /errors` | `{kind:'error', intake_id, reason:'WORKFLOW_ERROR'}` |

`POST /intake` forwards the signed envelope to `relay.receiveAsync`. A handled
outcome, including `BLOCKED`, returns 200 with
`{intake_id, status, duplicate, model_mode?, reason_code?}`. On a fresh
`DELIVERY_QUEUED` receipt it adds a signed one-use `deliveryCommand`; a
successful approval does the same. A successful delivery adds a signed
`crmCommand`. Duplicates, blocked intakes and rejections never receive a
delivery command. Awaiting-approval tokens are never returned over HTTP: the
optional operator-only `onApproval(id, token)` callback receives them on initial
receipt, and the local gateway delivers them directly to the browser. No token
is stored in plaintext or in a global cache.

`POST /errors` records a workflow dead letter and one redacted audit entry per
intake. The optional `X-N8N-Execution` header is metadata only, accepted only
when it is 1-32 digits; it is never authority. When `smokeFailureEventId`
matches a validated event id at startup, the intake is stored and then the
request is forced to 500 `SMOKE_FAILURE` before any delivery command. The
optional `onReceipt(eventId, intakeId, executionId?)` callback exposes that
mapping for the Error Trigger integration. There is no caller-controlled
failure switch.

## Detached email

`POST /email` is the only detached-body route because the signed body is capped
at 65 536 bytes:

```json
{ "command": <signed wrapper for {kind:'email', sha256}>,
  "email": <synthetic inbound message> }
```

`sha256` is the lowercase SHA-256 of `JSON.stringify(email)`. The signature,
command schema and digest are checked before `adaptEmail`; unsupported mail and
attachments are rejected before ingestion. No mailbox or network is touched.
Accepted messages persist safe provenance in `email_provenance` by intake id:
body type, filename, SHA-256 and source. A duplicate keeps the first row.

## Internal read surface

`GET /health` is unauthenticated and returns `{ok:true, mode:'test'}`.

`GET /intakes/:id` and `GET /metrics` require
`Authorization: Bearer <secret.toString('hex')>`, compared in constant time.
`/intakes/:id` returns only the intake id, status, test mode, owner queue, draft,
score/label with breakdown, deterministic and advisory intent, and audit actions
with timestamps. It never returns raw payloads, contacts or tokens. `/metrics`
counts intakes, statuses, duplicate detections and dead letters.

## Tests

`tests/server.test.ts` uses a real ephemeral loopback HTTP server and Node
built-ins only. It covers intake, approval, rejection, delivery, CRM dry run,
duplicates (including concurrent), tampering, expiry, replay across restart,
opt-in gating, host/origin/forwarding, method/path, exact schemas, internal
redaction, metrics, error deduplication, the smoke-failure 500, detached email
provenance, size bounds and concurrent nonce replay. Evidence is in
`docs/evidence/ir05-server-red.txt` and `docs/evidence/ir05-server-green.txt`.
