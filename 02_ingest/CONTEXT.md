# 02_ingest

## Inputs

Synthetic website-form, email and partner-webhook payloads, with optional PDF attachments. Contacts use reserved example values only.

## Process

Validate, normalise and deduplicate inbound enquiries. `src/server.ts` exposes the loopback ingest routes. `adaptEmail` in `src/adapters/email.ts` cleans a bounded message body, accepts one canonical PDF attachment and returns a contract envelope. PDF text comes from Poppler `pdftotext`. No mailbox, vendor or network is touched.

HTTP transport, signed commands, body bounds and the internal read surface are documented in `validation.md`. The form boundary is in `form.md` and the mail boundary is in `email.md`.

## Outputs

Accepted envelopes, structured validation errors, or `adaptEmail` results shaped as `{ok, code, envelope?, provenance?}`. Accepted mail provenance is stored by intake id.

## Check

```bash
node --test tests/contract.test.ts tests/contract-negative.test.ts tests/email.test.ts tests/pdf.test.ts tests/server.test.ts
```

Fixtures live in `fixtures/valid/`, `fixtures/invalid/` and `fixtures/synthetic-pdfs/`. Evidence is in `docs/evidence/`.
