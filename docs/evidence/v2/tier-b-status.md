# Tier B staging status

**Status: blocked on owner-supplied access. No live deploy or provider send was attempted.**

## What is missing

The Tier A work does not include any of the following:

- a host account or deployment path with a persistent volume;
- an HTTPS hostname or reverse-proxy route;
- a mail-provider test account, SMTP credentials or verified sender domain;
- one authorised test mailbox and a way to export its received `.eml`;
- owner approval to deploy and send one test message;
- owner confirmation of the at-rest control and whether DNS changes are permitted.

No credentials were requested in chat. No account was created. No DNS record, public host or external address was changed or contacted.

## What the v2 build does and does not contain

The v2 server has a `staging` mode label with secure-cookie defaults, a separate pinned workspace mode, a public-form synthetic notice and noindex metadata. The CLI refuses a capture workspace reused as staging, requires an HTTPS public URL and a test recipient, and then stops because a provider-tested v2 SMTP transport is not implemented.

That refusal is intentional. Treating local capture acceptance as provider acceptance would be false evidence.

## Evidence that remains unverified

The following exit-gate criteria are **not** satisfied and must not be claimed:

- public HTTPS form to protected staff inbox on a host;
- provider acceptance through a real mail provider;
- received-message SPF, DKIM and DMARC headers;
- no duplicate receipt under replay or timeout with a live provider;
- host disk encryption or equivalent at-rest control.

## What would unblock it

Supply the items under [Tier B checklist](../../pilot.md#tier-b-checklist-not-yet-verified) outside chat, approve a controlled test window, and approve the exact deployment and single test-recipient send. Tier A results remain valid as local evidence only.
