# Local operator form gateway (IR-05)

`src/gateway.ts` serves the synthetic operator form and bridges it to the local
relay core and a numeric loopback n8n listener. It is a private, loopback-only
service: no public listener, no external calls, no browser automation.

```ts
startGateway({
  port?, corePort?, n8nPort, bridgeKey,
  filename?, allowRealModel?, smokeFailureEventId?,
}): Promise<{ url, core, close }>
```

- `n8nPort` is a number in `1..65535`; the gateway always targets
  `http://127.0.0.1:<n8nPort>` and never accepts a caller-supplied URL.
- `bridgeKey` is at least 32 printable random characters.
- `corePort` and `port` default to `0` (ephemeral). `startGateway` starts
  `startRelayServer` in the same process, generates a 32-byte secret with
  `randomBytes(32)`, and forwards `filename`, `allowRealModel` and
  `smokeFailureEventId` to it. `core` is the returned relay server object.
- `close()` stops the gateway listener and closes the relay core.

## Transport rules

- The listener binds only `127.0.0.1`.
- Every request must carry the literal `Host: 127.0.0.1:<gateway port>`.
- `Forwarded`, `X-Forwarded-*` and `X-Real-IP` are refused.
- A present `Origin` must be exactly `http://127.0.0.1:<gateway port>`.
- No CORS headers are ever sent; `OPTIONS` is not supported.
- API bodies are `application/json`, byte-bounded to 16 KiB and timed out.
- Outbound bridge and core requests are bounded. The timeout is 15 s, raised to
  60 s when `allowRealModel` is enabled so a local model has at least 45 s.
  Redirects are never followed.
- Errors are minimal `{ "error": "CODE" }` objects. User data, bridge keys and
  approval tokens are never logged.

## Static surface

Only these paths are served, from `demo/`:

| Path | File |
| --- | --- |
| `/`, `/form.html` | `form.html` |
| `/form.js` | `form.js` |
| `/heater.svg` | `heater.svg` |
| `/style.css` | `style.css` |
| `/fonts/fraunces.woff2` | `fonts/fraunces.woff2` |
| `/fonts/public-sans.woff2` | `fonts/public-sans.woff2` |

Directories, dotfiles, `.git`, `.env`, environment files, source files and every
other path return `404`. Static responses carry a self-only CSP
(`default-src 'self'`, `script-src 'self'`, `frame-ancestors 'none'`,
`base-uri 'none'`, `form-action 'self'`, no inline script), `nosniff` and
`no-store`.

## API surface

All `/api` routes are `POST` only and require the exact gateway `Origin`,
`Content-Type: application/json` and `X-Relay-Demo: 1`.

### `POST /api/enquiries`

Body is exactly `{ request_id, payload }`.

- `request_id` is a lowercase UUID v4, as produced by `crypto.randomUUID`.
- `payload` is exactly the nine form fields: `name`, `company`, `email`,
  `phone`, `service_type`, `urgency`, `message`, `source`, `consent`.
- `source` is `website_form`; `consent` must be the boolean `true`; `urgency`
  is `normal` or `high`; `service_type` is a bounded snake-case value.
- `company`, `email` and `phone` may be empty, but at least one of `email` or
  `phone` is required and a supplied value must match the contract format.
  An empty company is omitted downstream; the required contact slots stay
  present as empty strings.

The gateway constructs the canonical envelope itself:

```json
{
  "event_id": "evt-<request_id>",
  "event_type": "intake.received",
  "schema_version": "1.0",
  "occurred_at": "<server time>",
  "correlation_id": "corr-<request_id>",
  "idempotency_key": "website_form:<request_id>",
  "producer": "website_form",
  "payload": { "…": "validated form fields" }
}
```

It signs `{kind:'intake',envelope}` with
`signPost(JSON.stringify(command),secret,Date.now())` and posts the wrapper to
`http://127.0.0.1:<n8nPort>/webhook/intake` with `X-Relay-Bridge: bridgeKey`.
The client controls no ID other than its UUID.

n8n forwards the wrapper unchanged to relay-core `/intake` with
`X-N8N-Execution: <digits>` and returns a receipt
`{intake_id,status,duplicate,model_mode?,reason_code?,resumeUrl}`. The gateway uses
`onReceipt(eventId,intakeId,executionId?)` to map the execution to the intake
and `onApproval(id,token)` to hold the token in memory. The browser response is
`{intake_id,status,duplicate,model_mode?,approval_token?}` and contains no other
secret. A token is returned directly to exactly one initiating browser
response, never through n8n, a URL, a log, a plaintext database or a duplicate
(including concurrent submissions), and pending tokens are cleared on
completion or failure.

### `POST /api/status`

Body is exactly `{ intake_id }`. It returns the redacted internal
`GET /intakes/:id` summary plus `duplicates` from `/metrics`, `model_mode` from
the latest extraction and `crm_status` from the local `crm_sync` table. It never
returns an approval token or raw contact data. Unknown ids return `404`.

n8n replies to the local gateway with the receipt and a signed `resumeUrl`. The browser never receives the URL.

### `POST /api/decision`

Approval or rejection consumes the decision token before the gateway posts to the signed n8n Wait webhook. The gateway accepts only `http://127.0.0.1`, the configured n8n port, the matching numeric execution ID and the single 64-character lowercase hex `signature` query parameter.

Body is exactly `{ intake_id, token, decision: 'approved'|'rejected' }`. A known
n8n execution is required. The gateway signs `{kind:'approval',…}` and posts it
to core `/intake/:id/approval`. Only an accepted decision is resumed by posting
`{intake_id,status,deliveryCommand?}` (never the token) to
`http://127.0.0.1:<n8nPort>/webhook-waiting/<digits>?signature=<signature>` with `X-Relay-Bridge`.
Only a Wait endpoint returning 404 or a 409 naming the same execution as still running permits a bounded retry. Other failures, including finished executions, stop and produce `RESUME_FAILED`. Delivery itself is never retried by the gateway.
The response is `{ intake_id, status }`; the browser polls `/api/status`.

### `POST /bridge/errors`

Internal route for n8n's Error Trigger. `X-Relay-Bridge` must equal `bridgeKey`.
Body is exactly `{ execution_id: "<digits>" }`. The gateway resolves a known
receipt by execution id and posts the signed
`{kind:'error',reason:'WORKFLOW_ERROR',intake_id}` command to core `/errors`.
No arbitrary intake id or error text is accepted. Unknown executions return
`404`; missing or wrong bridge credentials return `401`.

`n8n@2.50.17` requires the error workflow `relayErr0001` and the main workflow `relayMain0001` to be published locally. Import alone leaves the error trigger inactive and the forced failure has no dead letter. These local steps publish nothing online.

## Tests

`tests/gateway.test.ts` runs real ephemeral loopback sockets with a fake n8n
HTTP listener forwarding to the real relay-core. It covers signed intake,
canonical envelopes, receipt/execution mapping, approval-token single delivery
under duplicates and concurrent submits, approve/reject resume, bounded Wait
retry and explicit failure, workflow-error mapping, smoke failure forwarding,
duplicate privacy, consent, missing contact, schema and size boundaries,
foreign origin, missing custom header, Host/forwarding rules and traversal.
Evidence is in `docs/evidence/ir05-gateway-red.txt` and
`docs/evidence/ir05-gateway-green.txt`.
