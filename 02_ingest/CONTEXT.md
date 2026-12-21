# 02_ingest

**Inputs:** synthetic website-form, email and partner-webhook payloads, with optional PDF attachments.
**Process:** validate, normalise and deduplicate inbound enquiries. IR-01 defines the contract; runtime intake arrives in IR-02/IR-03.
**Outputs:** accepted envelopes or structured validation errors.
**Check:** `src/contract.ts` plus `fixtures/valid` and `fixtures/invalid`.
