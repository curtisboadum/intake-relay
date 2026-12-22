# Tier B staging evidence — verification record

Date: 22 December 2026. Synthetic enquiry only.

## Path used

- **Service:** Intake Relay v2 staging mode, loopback `127.0.0.1:15871`, separate workspace `~/.intake-relay-v2-staging-final`, mode pinned to `staging`.
- **Public HTTPS:** Serveo free SSH tunnel (browser warning accepted). Cloudflare Quick Tunnel was attempted first but returned NXDOMAIN for its issued hostnames, so it was not used.
- **Sender:** Gmail account `<owner>@gmail.com`, SMTP `smtp.gmail.com:465`, free Google App Password created through the signed-in Chrome session. The password was written directly to a local 0600 env file and not displayed.
- **Final test mailbox:** `eyokljrc@guerrillamailblock.com`, a free disposable mailbox.
- **Browser:** Playwright Chromium headless over the public HTTPS URL. The operator password was read from a private 0600 file and not displayed.

## Final controlled journey

Reference `req-163dedc0-64dd-49a3-b642-ff9ab9aa30d0` (synthetic `Morgan Hale …`, `morgan…@example.test`):

1. Public HTTPS customer form accepted the enquiry with the staging notice and noindex metadata.
2. Staff signed in through the public HTTPS staff route.
3. Operator opened the job and approved the exact displayed draft.
4. Gmail SMTP accepted the reply; the staff job moved to **Accepted**.
5. The received message appeared in the external test mailbox.
6. Operator closed the job with a note.
7. Replay of the request reference and an identical new reference returned the original receipt; deliveries stayed at 1 and jobs stayed at 1.

Evidence: `staging-journey.json`, `staging-replay.json`, screenshots `docs/media/v2/07`–`09`.

## Received message and authentication

- Full received source SHA-256: `204f8bf1783ce3e6048f8d75170dc284c192812bdde75e880bd4756b1fb00809`.
- Raw source was read from Guerrilla Mail "Show Original"; the full source stayed in a private local file and only non-secret header fields were copied to `staging-receipt-headers.txt`.
- DKIM signature from the received message verified cryptographically with `dkimpy` against DNS.
- SPF: received sender IP `209.85.128.43` is inside Gmail's published SPF `ip4:209.85.128.0/17`; Gmail publishes `v=spf1 redirect=_spf.google.com`.
- DMARC: Gmail publishes `v=DMARC1; p=none; sp=quarantine; ...`; the verified DKIM `d=gmail.com` aligns with `From: <owner>@gmail.com`.
- The disposable receiving service does **not** add an `Authentication-Results` header. SPF, DKIM and DMARC were therefore evaluated independently from the received headers plus live DNS, not copied from a receiver verdict header.

## Exploratory sends before the clean final run

To get a readable raw message, earlier synthetic test messages were also sent to the owner's Gmail account (received, but Gmail omitted transport authentication headers for same-account delivery) and to a disposable Maildrop test address (SMTP accepted, no mailbox readback observed). No real customer or other external address was used. The final clean staging workspace and evidence use only the Guerrilla test mailbox above.

## Not verified or limited

- The public URL was temporary and is not a durable production hostname.
- The free tunnel shows a browser warning and has no edge bot service; application rate limits, body bounds, origin checks and validation remain active.
- A live provider timeout was not artificially induced. Timeout→uncertain/no-resend is covered by unit/integration tests.
- Host volume encryption was not available on the temporary path.
