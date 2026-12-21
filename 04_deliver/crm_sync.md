# CRM sync

`syncCrm(db, intakeId, options)` in `src/adapters/crm_sync.ts` is the IR-04
delivery module for the local CRM. It is deterministic, offline by default and
returns `{ ok, status, events }` where status is `DRY_RUN`, `SYNCED`, `CONFLICT`,
`BLOCKED` or `UNKNOWN`.

## Gates

Events are issued only when the intake is `DELIVERED_TEST` and its stored
payload has `consent === true`. Missing, blocked, unknown, awaiting-approval and
unconsented intakes return `BLOCKED` with no events and no CRM claim.

## Events

The ordered pair is `lead.created` then `lead.qualified`. Each event carries
exactly `event_id`, `event_type`, `schema_version` (`1.0`), `occurred_at` (UTC),
`correlation_id`, a stable opaque `idempotency_key`, `producer`
(`intake-relay`) and a payload with `lead_id`, `name`, `email`, `phone`,
`company`, `source`, `service_type`, `score` and `label`. Contact values are
normalised. Event ids and idempotency keys are hashes of the intake and event
type, never contact data, so they survive a process restart.

## Dry run (default)

`dry_run` persists the exact event JSON in `crm_events`, inserts the contact in
`crm_leads` as `created`, updates it to `qualified`, and records
`crm_sync.status = 'DRY_RUN'` for the `dry_run` sink. It performs no network
call even when a URL is supplied. A repeated call returns the persisted events.
If another contact already has the same email or phone but any part of its
normalised identity tuple differs (name, company, service type, email or
phone), the result is `CONFLICT`: a `CRM_IDENTITY_CONFLICT` dead letter and a
redacted audit entry are written and the existing contact is not overwritten.
The tuple is JSON-encoded so field boundaries are unambiguous.

## Signed webhook

`signed_webhook` is a software-only localhost test connector. It requires
`allowSigned === true`, a `Buffer` secret of at least 32 bytes, and exactly
`http://127.0.0.1:<nonprivileged-port>/doPost`. Arbitrary hosts, alternate IP
encodings, credentials, query strings, fragments, HTTPS and privileged ports
are rejected with `BLOCKED`.

Each event is posted as JSON containing `signPost(JSON.stringify(event),
secret, nowMs)`. Redirects are never followed. A success acknowledgement must
be an object from a 2xx response whose media type is exactly
`application/json` (parameters allowed, `application/jsonp` rejected), with
`ok === true`, the same `event_id` as the signed event and a bounded, nonblank
opaque `external_id`. Both events must acknowledge the same `external_id`: it
identifies the single lead, not an event. Response bodies are read with a byte
bound, and the request timeout covers reading the body as well as the headers;
unused bodies are cancelled. HTTP 409 records `CONFLICT` and the second event is
not sent. Timeouts, invalid acknowledgements, differing lead ids, uncertain HTTP
results and interrupted work record `UNKNOWN` and are never resent
automatically. A partial success is therefore conservative, never a success.

A durable `crm_sync` claim is written for `intake_id + mode` before the first
await. A pending or partial claim returns `UNKNOWN` on re-entry, and a
successful repeat returns the memoized `SYNCED` result without posting again.

## Quote handoff

`buildQuoteRequestedEvent(db, intakeId)` is a separate deterministic outbound
event builder for an approved quote handoff. It returns `quote.requested` only
when all of these hold: the intake has explicit consent, its status is
`DELIVERY_QUEUED` or `DELIVERED_TEST`, the latest deterministic
`extractions.classification` is `QUOTE_REQUEST`, and the persisted approval is
`approved`. It performs no HTTP and never reads `reported_classification`, so
model-reported intent cannot define a quote.

## Audit

Audit actions (`crm.sync.claimed`, `dry_run`, `synced`, `conflict`, `unknown`,
`blocked`) contain only mode, reason codes, event counts, payload hashes and
presence flags. Raw intake, messages, contact-bearing idempotency keys, tokens,
signatures, secrets and HTTP errors are never written to the audit log.

## Verification

`tests/crm-sync.test.ts` uses only `node:test`, `node:sqlite`, standard crypto
and an ephemeral Node HTTP receiver bound to `127.0.0.1`. It covers dry-run
persistence and replay, blocked and unapproved intakes, identity conflict
including mismatched contact fields, signed success and replay, opt-in and URL
gating, 409, stale acknowledgement, wrong content type, timeout including while
reading, differing lead ids across events and restart idempotency. Red and green
transcripts are `docs/evidence/ir04-crm-red.txt`,
`docs/evidence/ir04-crm-green.txt`, `docs/evidence/ir04-crm-guard-red.txt` and
`docs/evidence/ir04-crm-guard-green.txt`.
