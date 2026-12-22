# v2 security model

This describes the v2 pilot service in local capture mode. Public hosting and a real mail provider were not tested.

## Trust boundaries

- **Public customer input** is untrusted JSON over the public form route. It is length-bounded, validated with the shared browser/server module and stored as data. It never controls sender, host, file path or SQL. The customer's submitted email becomes the intended reply recipient after staff approval when no administrator-configured delivery override is set. Local capture limits that address to `.test`. The staging SMTP bridge additionally enforces one configured test-recipient allowlist immediately before the network call. It reuses the v1 SMTP adapter and was verified with one Gmail-to-test-mailbox staging message on 22 December 2026.
- **Staff browser** is untrusted until authenticated. Every staff page and mutation requires an opaque session cookie; every mutation also requires a CSRF token derived from that session.
- **Operator process** loads the business profile, database path, staff verifier, optional delivery override and backup key from private configuration. These are never accepted from the customer form.
- **Delivery worker** reads the stored delivery row. That row is copied from the approved job, whose recipient came from the customer email or the administrator-configured override. An audit note cannot change it.

## Staff authentication

- One operator passphrase is represented by a salted scrypt verifier (`N=16384`, `r=8`, `p=1`, 32-byte output). Plaintext is never stored.
- Session tokens are 32 random bytes. SQLite stores only their SHA-256 hashes. Sessions expire after eight hours and logout deletes the row.
- CSRF tokens are derived from the unguessable session token, which is inaccessible to script because the cookie is `HttpOnly`. Comparison is constant-time.
- Sign-in challenges are consumed after the first CSRF-valid attempt, expire in ten minutes and bind the hidden CSRF value to a separate `HttpOnly`, `SameSite=Strict` cookie. Sign-in page minting is also throttled.
- Five wrong passwords in fifteen minutes lock sign-in for fifteen minutes. The counter is persisted in SQLite.
- There is no anonymous inbox. Missing or malformed verifier configuration fails startup in every mode.
- Cookies carry `Secure` when `cookieSecure` is enabled; staging mode defaults it on. Local loopback HTTP explicitly disables it because the loopback connection is not TLS.

Limits: this is one shared staff passphrase, not multi-user identity, roles, MFA or SSO. Anyone with the passphrase is the operator.

## Browser controls

Every response carries:

- `Content-Security-Policy` with `default-src 'none'`, same-origin script/style/connect, `frame-ancestors 'none'`, `base-uri 'none'` and no inline script or style.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a restrictive permissions policy.
- `Cache-Control: no-store` for HTML and API responses. Assets are an explicit three-file allowlist; path traversal is not a file lookup.

Staff pages escape every stored value before insertion into HTML. The form uses DOM text nodes and never inserts API error text as HTML.

## Customer endpoint

- Accepts only `POST /api/enquiries` with `application/json` and at most 65,536 bytes.
- If an `Origin` header is present, its host must equal the request `Host`. No wildcard CORS response is sent.
- Intake is throttled per client key with a persistent fixed window (30 requests per five minutes by default) and returns `429` with `Retry-After`.
- Forwarded client addresses are trusted only when `trustProxy` is explicitly enabled and the socket peer is loopback. Otherwise the socket address is used.
- Capture mode rejects valid non-test email addresses and requires the shared validation rule for reserved `.test` domains.
- Validation returns field names and messages only. It does not return SQL, stack traces, contact matches or internal job IDs.
- A request reference is an idempotency key, not an authorization secret. Replay requires the same canonical content; it returns the same public receipt only.

Limits: rate limiting is in the application database, not an upstream bot-protection service. A public deployment still needs edge controls, monitoring and a controlled test window.

## Data and identity

A separate identifier table enforces uniqueness for every normalized email and phone, including identifiers first supplied on a later request. Intake attaches to one contact only when the incoming identifiers resolve consistently. If email and phone point to different contacts, the request stops with `CONTACT_AMBIGUOUS`; records are not merged. Job detail shows the identity supplied on that request, not only the contact's first stored values.

Requests are immutable. A request reference can never be reused for different content. The semantic dedupe window suppresses only an identical new request for the same contact inside the configured window. After the window, the same contact can open a new job. This replaces the v1 contact-wide behaviour only on v2 routes.

## Approval and delivery

- Approving, inserting the delivery row and writing audit events occur in one SQLite transaction.
- The delivery has a unique job constraint and unique idempotency key. Repeating approval returns `unchanged`; it cannot queue another row.
- Job state and delivery state are separate. A job closes only after rejection or a delivery in `accepted` or `failed`.
- The worker claims a queued row with a random claim token. A thrown or timed-out transport becomes `uncertain`. It is never retried automatically.
- A synchronous capture writes with exclusive creation (`wx`), so a repeated attempt cannot overwrite or add another message for that delivery ID.
- Startup recovery inspects capture files for in-flight claims; a missing capture file becomes `uncertain`. Operator reconciliation requires a note and is written to the audit trail.
- `replay` and `duplicate` never enqueue mail. A reused reference with changed content is a conflict and never mutates the original job.

Limits: a real SMTP provider can accept a message before a local crash prevents recording that acceptance. Reconciliation would then be required. The staging SMTP bridge was tested once against Gmail SMTP and an external disposable test mailbox. A live provider timeout was not forced; that path remains covered by tests.

## Storage and secrets

- Workspace directories are forced to 0700; profile, database and env files are checked or set to 0600. Environment files with group/world permissions are refused by the CLI.
- Captured `.eml` files and the SQLite database are plaintext and equally sensitive. Use host disk encryption or an encrypted volume; this was not verified without a host.
- Encrypted backups use AES-256-GCM with a 32-byte key supplied outside the database. The key is not stored by the project. Losing it loses the backup; there is no key escrow.
- Structured request logs contain time, method, normalized route, status and duration only. Tests check that customer fields, passwords, cookies and raw job IDs do not appear.

## Known limits

- No public deployment, SMTP provider, SPF/DKIM/DMARC receipt, MFA, bot service, antivirus, attachment handling or multi-tenant isolation has been verified.
- A local operator can read the SQLite file and captured mail. Application controls do not protect against that host user.
- The legacy v1 routes and n8n workflows are not part of the v2 public process. Do not expose them as substitutes for this model.
