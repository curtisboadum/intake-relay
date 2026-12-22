# Local relay-core HTTP API

`src/server.ts` exposes a private loopback HTTP server used by the gateway and both n8n workflows. It runs in test mode.

```ts
startRelayServer({
  port?, filename?, secret, signingKey?, readKey?, allowRealModel?, smokeFailureEventId?,
  onApproval?, onReplayApproval?, onReceipt?,
}): Promise<{ url, close, relay }>
```

`secret` is a `Buffer` of at least 32 bytes. `signingKey` is optional and must also be at least 32 bytes when supplied. `startRelayServer` performs no global startup on import. `close()` stops the listener and closes the relay database.

## Transport rules

- The listener binds only `127.0.0.1`. Tests use port `0` and the returned URL.
- Every request must carry the literal `Host: 127.0.0.1:<port>`.
- A present `Origin` must be exactly `http://127.0.0.1:<port>`. Foreign origins are refused. `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Port` and `X-Real-IP` are never trusted and their presence is refused.
- POST bodies must be `application/json`. Bodies are byte-bounded at 16 MiB per request, 65 536 characters of mail text or HTML and 10 MiB decoded PDF. The request timeout is 30 seconds and the headers timeout is 10 seconds.
- Errors are minimal `{ "error": "CODE" }` objects. Credentials, tokens, raw payloads and contacts are never logged or echoed.
- Real Ollama access requires `allowRealModel: true` and a process where `CI` is unset or empty. Test mode and rules extraction are the defaults.

## Signed commands

Every POST carries the wrapper produced by `signPost(JSON.stringify(command), secret, Date.now())`.

```json
{ "timestamp": 1766300000000, "nonce": "<32 lowercase hex>", "body": "<command JSON>", "signature": "<64 lowercase hex>" }
```

`verifyPost` checks the exact four keys, the HMAC-SHA256 signature over `` `${timestamp}.${nonce}.${body}` ``, the plus or minus five minute window, the nonce shape and the body bound of 65 536 bytes. The server then records the nonce in the `auth_nonces` table of the same SQLite database, so replay protection survives a restart. Expired rows are pruned and a nonce is retained for its full validity window. Invalid, tampered, expired and replayed wrappers are rejected with 401 before any business mutation.

The HMAC covers the timestamp, nonce and body only. Each route enforces its own HTTP method and command kind. For id routes, the command `intake_id` must equal the path id.

| Path | Method | Command |
| --- | --- | --- |
| `/intake` | POST | `{kind:'intake', envelope}` |
| `/email` | POST | `{command: <signed wrapper for {kind:'email', sha256}>, email: <message>}` |
| `/intake/:id/approval` | POST | `{kind:'approval', intake_id, token, decision:'approved'\|'rejected'}` |
| `/intake/:id/deliver` | POST | `{kind:'deliver', intake_id}` |
| `/intake/:id/crm-sync` | POST | `{kind:'crm-sync', intake_id}` |
| `/errors` | POST | `{kind:'error', intake_id, reason:'WORKFLOW_ERROR'}` |
| `/replay` | POST | `{kind:'replay', intake_id, dead_letter_id, decision:'approved'}` |

## Command responses

`POST /intake` forwards the signed envelope to `relay.receiveAsync`. A handled outcome, including `BLOCKED`, returns 200 with `intake_id`, `status` and `duplicate`, plus `model_mode` and `reason_code` when present. On a fresh `DELIVERY_QUEUED` receipt it adds a signed one-use `deliveryCommand`. A successful approval does the same.

`POST /intake/:id/approval` returns `intake_id`, `ok`, `status`, `attempts` and an optional `reason_code`. A successful approval adds `deliveryCommand`.

`POST /intake/:id/deliver` returns `intake_id`, `ok`, `status`, `attempts` and an optional `reason_code`. A successful test delivery adds a signed `crmCommand`.

`POST /intake/:id/crm-sync` returns `intake_id`, `ok`, `status` and `event_types`.

`POST /errors` records a workflow dead letter and one redacted audit entry per intake. It returns `intake_id`, `recorded` and `dead_letter_id`. The optional `X-N8N-Execution` header is metadata only and is accepted only when it is 1 to 32 digits. The header grants no authority. When `smokeFailureEventId` matches a validated event id at startup, the intake is stored and the request is then forced to 500 `SMOKE_FAILURE` before any delivery command. The optional `onReceipt(eventId, intakeId, executionId?)` callback exposes that mapping for the Error Trigger integration. There is no caller-controlled failure switch.

`POST /replay` returns `intake_id`, `ok`, `status` and either `dead_letter_id` or `reason_code`. It rotates a lost approval only when the dead letter is an unresolved workflow error for the same intake, the intake is `AWAITING_APPROVAL` with a pending approval and draft, no outbox row exists and the server has the private `onReplayApproval` callback. The new token goes only to that callback. See `05_exceptions/dead_letter.md`.

The relay core passes a fresh approval token through its in-process `onApproval(id, token)` callback. The demo gateway includes it in the first browser response over loopback HTTP. The form holds it in memory until the operator decides. The approval table stores only a hash.

## Detached email

`POST /email` is the only detached-body route because the signed body is capped at 65 536 bytes. `sha256` is the lowercase SHA-256 of `JSON.stringify(email)`. The signature, command schema and digest are checked before `adaptEmail`. Unsupported mail and attachments are rejected before ingestion. No mailbox or network is touched. Accepted messages persist safe provenance in `email_provenance` by intake id, with body type, filename, SHA-256 and source. A duplicate keeps the first row.

## Internal read surface

All read routes require `Authorization: Bearer <readKey.toString('hex')>`, compared in constant time, except `/health`. Supply a separate `readKey` buffer of at least 32 bytes when you need access to these routes. The server generates a random read key if you omit it. The read key must differ from the command and approval signing keys.

| Path | Method | Response fields |
| --- | --- | --- |
| `/health` | GET | `ok`, `mode` |
| `/intakes/:id` | GET | `intake_id`, `status`, `mode`, `pipeline_ms`, `approval_wait_ms`, `total_ms`, `duplicates`, `owner`, `draft`, `score`, `intent`, `audit` |
| `/metrics` | GET | `mode`, `intakes`, `statuses`, plus the aggregate metrics below |

`/health` is unauthenticated and returns `{ "ok": true, "mode": "test" }`.

`/intakes/:id` returns only the intake id, status, test mode, owner queue, draft template, score with label and breakdown, deterministic and advisory intent, and audit actions with timestamps. It never returns raw payloads, contacts or tokens. It returns 404 for an unknown id.

`/metrics` counts intakes and statuses and returns these aggregate fields. `sla_ms`, `pipeline_ms`, `approval_wait_ms`, `total_ms`, `sla_breaches`, `pending_over_sla`, `response_count`, `clock_anomalies`, `duplicates`, `dead_letters`, `unresolved_dead_letters`, `extractions`, `schema_valid`, `schema_valid_rate`, `fallbacks`, `fallback_rate` and `model_modes`. The three duration fields are `{n, p50, p95}` with `null` percentiles when there are no samples. The response contains no identifiers or input values.

## Tests

`tests/server.test.ts` uses a real ephemeral loopback HTTP server and Node built-ins only. It covers intake, approval, rejection, delivery, CRM dry run, duplicates including concurrent, tampering, expiry, replay across restart, opt-in gating, host, origin and forwarding, method and path, exact schemas, internal redaction, metrics, error deduplication, the smoke-failure 500, detached email provenance, size bounds, concurrent nonce replay and replay recovery. Evidence is in `docs/evidence/ir05-server-red.txt` and `docs/evidence/ir05-server-green.txt`. The security model is in `../docs/security.md`.
