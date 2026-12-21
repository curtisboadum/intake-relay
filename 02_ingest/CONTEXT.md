# 02_ingest

**Inputs:** synthetic website-form, email and partner-webhook payloads, with optional PDF attachments.
**Process:** validate, normalise and deduplicate inbound enquiries. IR-01 defines the contract; IR-02/IR-03 provide runtime intake. IR-04 adds the local email adapter in `email.md`: bounded body cleaning, one canonical PDF attachment and contract validation, with no mailbox or network access.
**Outputs:** accepted envelopes or structured validation errors. `adaptEmail` returns `{ok, code, envelope?, provenance?}`.
**Check:** `src/contract.ts` plus `fixtures/valid`, `fixtures/invalid` and `tests/email.test.ts`.
