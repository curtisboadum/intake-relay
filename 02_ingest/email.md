# Email adapter (IR-04)

**Inputs:** one synthetic inbound email object with `event_id`, `correlation_id`, `idempotency_key`, `occurred_at`, `name`, `email`, `phone`, `consent`, `subject`, exactly one of `text` or `html`, and an optional `attachments` array of `{filename, content_type, base64}`.
**Outputs:** `adaptEmail(email)` returns `{ok, code, envelope?, provenance?}` synchronously.

## Behaviour

- The envelope is built with `source: "email"`, `event_type: "intake.received"`, the contract version, and `producer: "email-adapter"`, then checked by `validateEnvelope`.
- HTML is stripped locally: script and style blocks are removed first, then comments, tags and a small entity set. Nothing is rendered, fetched or executed.
- At most one attachment is accepted, and it must be `application/pdf`. Base64 must be canonical, whitespace-free and bounded before decoding. The decoded bytes pass `validateAttachment` and `extractPdf`; no failure is ignored or truncated.
- Service type and urgency come from deterministic rules over the extracted PDF text when present, with the body as fallback. The body itself remains the envelope message.
- `provenance` records `body_type` (`text` or `html`), a safe `name` (the PDF name or a body name), a SHA-256 `hash`, and `source: "email"`.
- There is no mailbox, SMTP, network, model or delivery access. `fixtures/synthetic-inbox/inbox.json` is the fake inbox used by tests.

## Rejections

`INVALID_EMAIL`, `INVALID_ATTACHMENT`, `OVERSIZE_ATTACHMENT`, `OVERSIZE_MESSAGE`, the `extractPdf` codes (`INVALID_PDF`, `OCR_UNSUPPORTED`, `PDF_TOOL_UNAVAILABLE`, `PDF_TEXT_LIMIT`, `PDF_TIMEOUT`) and `INVALID_ENVELOPE`. Only `OK` carries an envelope and provenance.

## Check

`node --test tests/email.test.ts`, then `make verify` and `CI=true make verify`. The PDF path needs `pdftotext` from poppler-utils; CI installs it when missing and prints its version.
