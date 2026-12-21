# Security

## Data

This repository contains synthetic data only. Do not add real customer, lead, patient, employee or private workspace data to fixtures, logs, screenshots or docs. Test contacts use reserved example values.

## Defaults

- `TEST_MODE=1`, `DRY_RUN=1`, `ALLOW_LIVE_SEND=0` are the intended runtime defaults.
- No live email, SMS, WhatsApp, telephony or CRM send is implemented in IR-01.
- No secret belongs in this repository. Credentials would live in the macOS keychain or untracked local environment files.

## Contract controls

- Unknown envelope and payload fields are rejected.
- Only `intake.received` is accepted as an intake envelope event.
- Timestamps must be strict UTC ISO 8601.
- Email or phone is required; a malformed provided value is rejected even when the other contact is valid.
- Delivery from `SCORED` requires an explicit `requires_approval: false`; the guard never defaults.
- Uncertain delivery cannot retry without fresh `confirmed_not_delivered` evidence and an explicit reconciliation event.
- Approval and dead-letter paths enforce their declared reason and evidence guards.
- Attachment filenames must be plain basenames and sizes are bounded by the contract.

## Reporting

Report a suspected issue privately to the repository owner through GitHub. Do not include secrets or personal data in an issue.
