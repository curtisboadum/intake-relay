# Security

The full security model is in [docs/security.md](docs/security.md). Operator procedures and recovery steps are in [docs/runbook.md](docs/runbook.md).

## Data

This repository and its runtime use synthetic data only. Do not add real customer, lead, patient, employee or private workspace data to fixtures, databases, logs, screenshots or docs. Test contacts use reserved example values such as `jordan.miles@example.test` and `+447700900101`.

Accepted intake envelopes are persisted verbatim in the SQLite `intake_events.raw_json` column. Redaction applies to HTTP summaries, audit details and adapter provenance, not to that stored payload. Treat the local database as sensitive even when the fixtures are synthetic.

## Defaults

- The desk and private server default to a loopback SMTP inbox. The legacy simulator uses a simulated inbox and a local CRM dry run.
- The private server has an opt-in SMTP adapter. No real provider was tested. The public replay has no server access. SMS, WhatsApp, telephony and vendor CRM delivery are outside this release.
- `ALLOW_REAL_MODEL=1` permits the fixed loopback Ollama endpoint with `qwen3:4b` only when `CI` is unset or empty. Under CI the rules extractor is always used.
- No secret belongs in this repository. The relay generates its own random secrets at runtime. Each local n8n instance gets a generated bridge credential that is deleted from disk after import.
- Never expose the local demo or the local n8n instance beyond loopback.

## Controls

- Every command POST uses an HMAC-SHA256 signed wrapper with a timestamp, a single-use nonce and a body bound. Nonces are recorded in SQLite so replay protection survives a restart.
- The signed body is limited to 65 536 bytes. Request bodies are limited to 16 MiB and the HTTP request timeout is 30 seconds.
- The listener binds to `127.0.0.1` only and refuses a foreign `Host`, a foreign `Origin` and the [listed forwarding headers](02_ingest/validation.md).
- Unknown envelope and payload fields are rejected.
- Only `intake.received` is accepted as an intake envelope event.
- Timestamps must be strict UTC ISO 8601.
- Email or phone is required. A malformed provided value is rejected even when the other contact is valid.
- Queuing directly from `SCORED` requires an explicit `requires_approval: false`. The guard never defaults.
- Approval tokens are hashed at rest, bound to the intake and expiry, and consumed once in a transaction.
- Uncertain delivery cannot retry without fresh reconciliation evidence and an explicit event.
- Approval, replay and dead-letter paths enforce their declared reason and evidence guards.
- Attachment filenames must be plain basenames and sizes are bounded by the contract.

## Reporting

Report a suspected vulnerability privately to the repository owner through GitHub. Use private vulnerability reporting on the repository Security tab when the owner has enabled it. If it is not available, contact the owner through their GitHub profile and ask for a private channel. Keep exploit details out of public issues. Omit secrets and personal data from reports.
