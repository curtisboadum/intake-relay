# Security model

This document describes the controls as implemented in this repository. The default desk and serve modes run on a single local host against a private data directory. Neither is a production service. Capture is the default delivery mode, and no real mail provider has been used.

## Trust boundaries

The staff desk binds to loopback. Its gateway on 15860 calls a private relay on 15861. The local n8n workspace uses 15862 and 15863. It holds a generated credential for the bridge. The desk stores review decisions in SQLite and captures test email locally. Never expose this staff interface to customers.

The website path uses the signed relay on 15861 without n8n. The [local form](customer-form.md) runs on 15864. It shows the configured business name and service labels. It sends only form data and a request ID. The server supplies the source, signs the request and returns the same receipt for an accepted repeat. A browser cannot read the queue or mailbox through this interface.

The test launcher runs under the operator’s account. Its settings loader opens the profile and keys locally and passes only the intake secret to the connector. For production, isolate the website process and provision only that secret. The form server limits request size, concurrent requests and total attempts. It checks Host and Origin, refuses forwarding headers and disables caching. These controls alone cannot verify that a person owns an email address. Keep the example private and provide abuse controls on any public front end.

## Data directories and operating system permissions

Each workspace uses its own private data directory, outside the repository. The form and signed service use the same test workspace. Stop the desk before running the website service. Never share a workspace between businesses or mail modes. The directory is owned by the operator account, mode 0700 and not a symlink. Profile, keys, mail settings and the SQLite database are regular single-link files with mode 0600. The mail directory is mode 0700. Access is limited by the operating system permissions of that account. Other users on the host, copied archives and repository files must not receive these contents.

A request is untrusted at every boundary. The core validates transport, signature, command schema and contract state before any business mutation. n8n is a coordinator only and is never treated as authority for a signed decision.

## Transport controls

`src/server.ts` enforces the following on every request.

- The literal `Host` header must equal `127.0.0.1` plus the actual port.
- A present `Origin` must equal `http://127.0.0.1` plus the actual port.
- `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Port` and `X-Real-IP` are refused when present.
- POST bodies must be `application/json`.
- The request timeout is 30 seconds and the headers timeout is 10 seconds.

The gateway applies the same loopback rules to the browser surface and serves only allowlisted demo assets with a self-only content security policy. It adds no CORS headers.

## Signed wrapper and route binding

`src/adapters/signed_post.ts` defines `signPost` and `verifyPost`. The signature is HMAC-SHA256 over the UTF-8 string `` `${timestamp}.${nonce}.${body}` ``.

A wrapper has exactly four keys.

```json
{ "timestamp": 1766300000000, "nonce": "<32 lowercase hex>", "body": "<command JSON>", "signature": "<64 lowercase hex>" }
```

`verifyPost` requires a safe positive integer timestamp, a 32 character lowercase hex nonce, a non-empty body of at most 65 536 bytes, a 64 character lowercase hex signature, a secret of at least 32 bytes and a timestamp within five minutes of the server clock. The signature comparison uses `timingSafeEqual`.

The HMAC covers the timestamp, nonce and body. It does not cover the HTTP method or path. Route binding is enforced after verification in the following way.

- Each route enforces its own method. Read routes accept only GET and command routes accept only POST. A wrong method returns 405.
- Each route parses the command body against an exact key list and an exact `kind`.
- For `/intake/:id/approval`, `/intake/:id/deliver` and `/intake/:id/crm-sync`, the command `intake_id` must equal the id in the path.
- `/replay` additionally requires a positive integer `dead_letter_id` and `decision` equal to `approved`.

A captured wrapper therefore cannot be moved to a different id route with a different path id. It also cannot be reused at all because the nonce is consumed.

## Nonce replay protection

`consumeNonce` in `src/server.ts` runs in a SQLite transaction. It deletes expired rows, inserts the nonce with `ON CONFLICT(nonce) DO NOTHING` and returns 401 when no row was inserted. The `auth_nonces` table has the nonce as its primary key and an expiry index.

The nonce is retained until `timestamp + 300000` milliseconds. Protection therefore survives a server restart on the same database. A nonce is consumed after wrapper and command validation and before the business mutation. Concurrent use of one wrapper yields one accepted request.

`tests/server.test.ts` covers replay across a restart and concurrent nonce replay. Evidence is in `docs/evidence/ir05-server-red.txt` and `docs/evidence/ir05-server-green.txt`.

## Body bounds

- Signed command body, 65 536 bytes.
- HTTP request body, 16 MiB.
- Mail text and HTML, 65 536 characters each.
- Decoded PDF attachment, 10 MiB.
- CRM acknowledgement body, 4096 bytes.

`readBoundedBody` checks a declared `Content-Length` and also counts streamed bytes, so a false or missing length does not bypass the bound. Oversize requests return 413 and the connection is closed.

## Approval tokens

`src/approval.ts` issues tokens in the form `v1.<nonce>.<signature>`. The signature is an HMAC with the relay signing key over `` `v1:${nonce}:${intakeId}:${expiresAt}` ``. The token is bound to one intake and one expiry time. The lifetime is one hour and the exact expiry instant is already too late. The gateway uses a separate random 32-byte read key. `startRelayServer` refuses a read key equal to the command secret or the approval signing key. A read credential cannot sign a command or approve a draft.

Only `hashHex(token)` is stored in `approvals.token_hash`. Verification recomputes the signature and compares both the signature and the stored hash in constant time. Consumption is a transactional `UPDATE` guarded by `status = 'pending'`, so a token works once, including for a rejection. Expired, forged, reused and wrong-intake tokens are refused with no state change.

Tokens are never returned by the relay HTTP API. The private `onApproval` callback receives a new token, and the gateway keeps it in memory for one browser response only.

## Operator callbacks and the legacy Wait URL

`onApproval`, `onReplayApproval` and `onReceipt` are in-process callbacks passed to `startRelayServer`. They are not HTTP endpoints.

The current desk path skips the legacy Wait node. The mechanism below is retained for the v1.0.0 simulator workflow and the tests. The n8n intake webhook returns a `resumeUrl` for its Wait node. The gateway validates the exact loopback prefix, the mapped n8n execution id and the signature shape. It then stores only the waiting path and signature in memory in `resumePaths`. The browser response omits the Wait URL. When an operator decides, the gateway resumes that stored path itself. The browser never receives the Wait URL or its signature.

`/replay` requires `onReplayApproval`. Without it the command returns 200 with `ok: false` and `reason_code: 'REPLAY_UNAVAILABLE'`. The local demo gateway does not register this callback, so replay is not available in the demo. `05_exceptions/dead_letter.md` documents the replay boundary and `tests/server.test.ts` exercises it.

## Delivery modes and the model boundary

Capture is the default. The desk writes the acknowledgement to the local inbox under the private data directory as an `.eml` file. The serve mode does the same. Neither mode contacts an external mail provider. A real SMTP option exists in the code but stays disabled until an authorised deployment. It has never been tested with a real provider.

The [private runtime](../src/business-runtime.ts) accepts an SMTP configuration only from a separate private directory. The mail mode and key identity bind to the database. A capture database cannot become a live queue. For an authorised deployment, the operator provisions an owner-only `smtp.json` with exactly `host`, `port`, `username` and `password`, a verified sender in the profile and the same host in the process allowlist. The adapter requires implicit TLS on port 465 and the system trust store. It rejects test domains. Keep provider credentials out of the website, the repository and logs.

An operator must explicitly select SMTP for the private service and satisfy every [mail policy check](../src/mail-policy.ts) and runtime gate. The website cannot choose a transport. Leave test mode and dry run enabled for this exercise. In a separate authorised deployment test the provider against a controlled mailbox first. Check authentication, TLS, message IDs, rejection and the provider’s acceptance log. Stop the service on an uncertain result and [reconcile the attempt](operations-business.md) before considering a resend.

### Simulator subset (v1.0.0)

The v1.0.0 release simulator remains available as `make demo`. Delivery uses the local simulator and CRM sync uses the local SQLite CRM in dry-run mode. The optional CRM connector is a signed localhost test webhook. No external vendor is called at runtime.

Real model access requires `allowRealModel: true` and a process where `CI` is unset or empty. The only endpoint is the fixed loopback Ollama URL and the model is `qwen3:4b`. Rules extraction is the default and remains the deterministic authority.

Model output is advisory. It cannot set the score, approval, routing or permissions. `reported_classification` is stored separately and is never used to define a quote. The quote handoff reads only the deterministic `extractions.classification` and the persisted approval.

## Prompt injection

Enquiry text is untrusted data. The model prompt labels it as untrusted, instructs the model to ignore instructions inside it and asks only for the schema JSON. Every model response is parsed and schema-validated. Invalid JSON or invalid fields fall back to the rules result. Deterministic guards then make the decisions.

`tests/injection.test.ts` covers instruction text in the enquiry. `tests/pipeline-guard.test.ts` covers the separation between deterministic and reported classification. This reduces the impact of injected instructions. It does not make the model trustworthy.

## Redaction limits

Redaction is applied to the following surfaces.

- `GET /intakes/:id` returns only the id, status, test mode, owner queue, draft template, score and breakdown, deterministic and advisory intent, and audit action names with timestamps. It returns no contact values, raw payloads or tokens.
- Audit details contain hashes, reason codes, counts and presence flags. They contain no tokens, signatures, secrets or contact-bearing idempotency keys.
- Email provenance stores body type, filename, SHA-256 and source by intake id.
- Extraction summaries redact email addresses and phone numbers.

Redaction applies to the summaries. The accepted envelope is stored verbatim in `intake_events.raw_json`, including contact fields and message text. The SQLite database, its WAL and SHM files, the captured mail and every backup are private contact data. Protect them as sensitive local data. Backups exclude keys but still contain enquiry data, so encrypt every backup and keep the key separately. No retention job ships with the desk or serve mode. Decide a retention period and remove records through a reviewed manual process. The fixtures in this repository are synthetic. Do not put real personal data in a repository file or a shared log.

## Crash and claim handling

A delivery attempt is claimed transactionally with an attempt row and the owning local process id in `delivery_attempts.owner_pid`. On a later `deliver` call an `IN_FLIGHT` claim is handled as follows.

- If the owner process is alive, the call returns `DELIVERY_QUEUED` with `reason_code: 'IN_FLIGHT'` and sends nothing.
- If the owner is gone or the attempt is legacy without an owner, the intake and outbox move to `DELIVERY_UNKNOWN`, the attempt is marked `unknown` with `CLAIM_RECOVERY`, and no second send occurs.
- An uncertain liveness check is treated as possibly alive. Only signal 0 is used and no other process signal is sent.

An SMTP acceptance reply means the receiving server took the message. It never proves the message reached the recipient inbox. Real delivery evidence must be gathered by hand from the provider or the recipient.

A timeout is never proof that a send did not happen. A retry requires reconciliation evidence for the latest attempt. Reconciliation reads the attempt's stored transport kind. For a simulator attempt the local inbox receipt must agree on outbox, intake and reply before a `delivered` claim is accepted. A present receipt blocks a `not_delivered` claim. An injected test transport has no inbox, so its evidence is a trusted-operator attestation. A missing inbox is reported as unavailable and a legacy attempt without provenance fails closed. `05_exceptions/retry_policy.md` documents the full policy.

CRM sync writes a durable `crm_sync` claim before its first await. Re-entry with a pending or partial claim returns `UNKNOWN` and does not post again.

## CRM identity conflicts in the simulator

The desk has no live CRM. This section applies to the v1.0.0 simulator CRM path. The local CRM matches contacts by normalised email or phone. If another contact shares an email or phone but any part of the identity tuple differs, sync returns `CONFLICT`. It writes a `CRM_IDENTITY_CONFLICT` dead letter and a redacted audit entry, and it does not overwrite the existing contact.

The signed localhost connector treats HTTP 409 as `CONFLICT` and does not send the second event. The gateway maps an `IDENTITY_CONFLICT` receipt to HTTP 409 for the browser. `04_deliver/crm_sync.md` has the event and acknowledgement details.

## Known limits

- This is a single-host, loopback-only design. The in-memory token, receipt, Wait and pending Wait recovery mappings do not survive a gateway restart.
- There is no encryption at rest. SQLite files, WAL and SHM files, the local inbox, backups and any copied database are in scope for data protection.
- Capture is the default delivery path in the desk and serve modes. The local receiver is not a vendor integration, and a real provider has never been used.
- The real SMTP option is disabled until an authorised deployment and the TLS, provider and authorisation preconditions above are evidenced.
- No retention job ships. Removal is manual and reviewed.
- n8n is third-party software pinned to 2.50.17 for local smoke checks. Its own security posture is outside this repository.
- The static metrics page and benchmark reports are offline artefacts, not a monitoring service.

## Related documents

- [SECURITY.md](../SECURITY.md) for data rules and reporting.
- [Business setup](business.md) and [business operations](operations-business.md) for the desk and serve modes.
- [Primary desk run](evidence/desk-run.json) and [repeat run](evidence/desk-repeat.json) for the observed local counts.
- [docs/runbook.md](runbook.md) for operator procedures.
- [02_ingest/validation.md](../02_ingest/validation.md) for the HTTP surface.
- [05_exceptions/retry_policy.md](../05_exceptions/retry_policy.md) for recovery policy.
- [05_exceptions/dead_letter.md](../05_exceptions/dead_letter.md) for replay.

## Audit integrity

The SQLite connection enables recursive triggers so attempts to change an `audit_log` row with `UPDATE`, `DELETE` or `INSERT OR REPLACE` abort. Someone with direct control of the database file could remove these triggers. See the [database setup](../src/db.ts), [audit tests](../tests/audit.test.ts) and [integrity checks](../tests/integrity.test.ts).

## Distribution

The [MIT licence](../LICENSE) applies to original code and authored workflow JSON. The n8n runtime is separate and has its own Sustainable Use License. The bundled fonts use the SIL Open Font License. See the notices for [Fraunces](media/fonts/fraunces-OFL.txt) and [Public Sans](media/fonts/public-sans-OFL.txt).

The walkthrough includes my AI-cloned narration. The code licence does not grant rights to reproduce or reuse my voice. The chapter symbols use Lucide 0.542.0. See the [Lucide and Feather notices](media/lucide-LICENSE.txt).
