# Business Intake Relay

Use one office per business. It runs on one host, binds every listener to `127.0.0.1` and uses the local capture inbox by default. It is a local test workspace, not a turnkey production service.

For the operator workflow see [operations](operations-business.md). The observed local desk run is recorded in the [new run](evidence/desk-run.json).

## Requirements

- Node 26, the pinned runtime. It provides native TypeScript and `node:sqlite`.
- Python 3.9 or newer for the mail helper.
- No npm install. The application uses Node built-in modules only.
- n8n 2.50.17 for the desk path, cached once. The desk starts it locally.
- A repository checkout. Run every command from the repository root.
- A private data parent outside the repository.

Check the runtime.

```bash
node --version
```

The major version must be 26.

If n8n is not cached, cache the pinned package once with network access.

```bash
npx --yes n8n@2.50.17 --version
```

## Quick start

```bash
export DATA_DIR="$(mktemp -d)/office"
make office-init
make office-check
```

`DATA_DIR` must be set, absolute and outside the repository. It is passed through quoted, so a value with spaces is safe. `make office-init` creates the private workspace with `profile.json`, `keys.json` and `mail/`. `make office-check` validates the modes, the profile and the database.

`mktemp -d` is disposable. For a workspace you keep, use a durable private parent and a new target name.

```bash
export DATA_DIR="/path/to/private/intake-relay/alder-pine"
make office-init
```

The target must not exist. A second `make office-init` on the same path is refused.

Capture and SMTP are separate workspaces. Initialise a separate private directory with its own `keys.json` for each mode. The database binds the mail mode and the signing key, so a workspace cannot be switched between them or opened with another workspace's key. Never queue or replay captured `.test` mail to a real address.

`PROFILE` defaults to `$PWD/config/alder-pine.json`, the Alder & Pine Home Services template. The profile source must be absolute. Pass an override for another business.

```bash
export DATA_DIR="/path/to/private/intake-relay/north-studio"
make office-init PROFILE="$PWD/config/north-studio.json"
```

The [customer form guide](customer-form.md) uses that profile for a portrait booking enquiry, a repeat and a price question.

## Run the desk

The desk serves the enquiry form, the work queue and the capture inbox at `http://127.0.0.1:15860/`. It uses fixed loopback ports and starts a local n8n test workspace with an isolated loopback SMTP receiver for `.test` addresses. The acknowledgement email is captured and the staff queue is kept in SQLite. The desk path skips the legacy Wait step and there is no live CRM.

```bash
make office-desk
```

The page is headed How can we help? It shows the duplicate count, the work queue and the captured mail from the actual `.test` inbox. The receipt has no resume link. No flag, key or token is shown.

The recorded run in [new run](evidence/desk-run.json) made three form requests and kept two jobs. It flagged one duplicate, accepted one message at the loopback receiver, matched the draft to the received mail and left one quote request pending review. It made no approval decision and no CRM change.

The local model is opt-in. Prepare it first, then start the desk.

```bash
ollama pull qwen3:4b
ALLOW_REAL_MODEL=1 make office-desk
```

Stop the desk with Ctrl+C.

## Enter a realistic enquiry

These are synthetic values for the local workspace. Use them in the form.

- Name, Jordan Miles.
- Company, leave it blank. It is optional.
- Email, jordan.miles@example.test.
- Phone, +447700900101.
- Service, Leak repair.
- Urgency, Normal.
- Message, There's a leak under my kitchen sink. Could someone come and have a look?
- Consent, ticked only after the customer has read the notice.

Submit the form. The staff desk shows a receipt for the request. The work queue shows the job and its queue. The acknowledgement appears under Captured email and as an `.eml` file in `"$DATA_DIR/mail/"`. No mail leaves the host.

Wait a few seconds and refresh if the captured message is not there yet. The desk drains due work after its fallback delay.

Submit the same details again. The receipt has `duplicate` true and the same intake id. The desk shows a repeat notice and keeps one job.

Keep the contact details and change the message to “How much would it cost to fix the leak under my kitchen sink?” Send it as a new request. The price question goes to `quote_approval` for staff review.

A retry keeps the same request ID. If the content has changed, reusing that ID produces `IDENTITY_CONFLICT`. For a new ID the service compares normalised email, phone, service, message and effective urgency. A match inside `dedupeWindowMinutes` returns the existing job. Changing normal urgency to high opens a new job with a new ID. The older simulator matches contacts more broadly.

## Customer form on this machine

With `make office-serve` running, use [the form guide](customer-form.md) to start `make office-form` in a second terminal. Both commands need the same private `DATA_DIR`. Open the form on 127.0.0.1 port 15864. The launcher reads local keys under the operator account and passes only the intake secret to the signed connector. The browser sees the business name and the available services. The launcher refuses an SMTP workspace and accepts only `.test` recipients.

## Signed serve mode

`make office-serve` runs the signed relay API without the gateway or n8n. It is the mode for a website server. It uses the same business core and local SQLite database, and capture is the default.

```bash
make office-serve
```

It binds the relay to `127.0.0.1:15861` and keeps the capture inbox for the acknowledgement. It does not serve the desk page. The website server must run on the same host because the relay is loopback only. The relay is loopback HTTP and has no TLS. Terminate HTTPS on the public website that calls it.

## Website server example

Keep this code on the website server. The browser posts to your own site, and your site calls the adapter. The browser never calls the relay API directly.

```ts
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { submitEnquiry, WebsiteAdapterError } from './src/adapters/website.ts';

// Provide only the intake secret. Never put keys.json on the web server.
// Use the deployment secret store or a protected single-secret file.
const secret =
  process.env.INTAKE_SECRET ??
  readFileSync('/run/secrets/intake-secret', 'utf8').trim();

const payload = {
  name: 'Jordan Miles',
  email: 'jordan.miles@example.test',
  phone: '+447700900101',
  source: 'website_form',
  service_type: 'leak_repair',
  urgency: 'normal',
  message: "There's a leak under my kitchen sink. Could someone come and have a look?",
  consent: true,
  // company is optional and is omitted here
};

// Create one id when the site first accepts the submission.
const requestId = randomUUID();

try {
  const receipt = await submitEnquiry(
    { port: 15861, secret: Buffer.from(secret, 'hex') },
    requestId,
    payload,
  );
  // receipt has exactly intake_id, status and duplicate
  console.log(receipt.intake_id, receipt.status, receipt.duplicate);
} catch (error) {
  if (error instanceof WebsiteAdapterError) {
    console.error(error.code);
  } else {
    throw error;
  }
}
```

Store the request id with the submission and reuse it on every retry. A fresh id on retry can create a second intake.

The administrator provides only the intake `secret`, through the deployment secret store as `INTAKE_SECRET` or as a protected single-secret file. Do not echo it in a shell or paste it into a command. The site never needs `signingKey` or `readKey`, and no key or token is shown to a customer.

`submitEnquiry(options, requestId, payload)` is the typed adapter. `options` has `port`, `secret` and an optional `timeoutMs` from 1 to 30000. `requestId` is a lowercase UUID v4. The result is `{ intake_id, status, duplicate }`.

The adapter signs the JSON body with the intake secret. The signature covers a millisecond timestamp, a random nonce and the body. The relay rejects a timestamp outside five minutes and a reused nonce.

## Configuration

`init` validates the admin-owned template and writes a normalised `profile.json`.

- `id` is lowercase kebab-case, at most 40 characters.
- `name` is plain text, at most 80 characters.
- `from` is the sender mailbox. In capture mode it must end in `.test`. In SMTP mode it must be a real domain.
- `subject` is the fixed acknowledgement subject, at most 120 characters.
- `services` maps each website `service_type` to a `label`, a `queue` and a `review` boolean. A service whose key or label contains a pricing word must set `review` to true.
- `dedupeWindowMinutes` is an integer from 1 to 1440.

`keys.json` holds three independent values, `secret`, `signingKey` and `readKey`. Each is 32 bytes written as 64 lowercase hex characters. The file is mode 0600 and stays in the private directory. `secret` signs intake commands. `signingKey` signs approval tokens and stays with the operator. `readKey` is the bearer credential for read routes. Each workspace has its own `keys.json`. Do not copy one workspace's keys into another, and do not put `keys.json` on the website server.

## Payload fields

- `name` required, at most 200 characters.
- `email` required by this adapter, at most 254 characters.
- `phone` required key, at most 32 characters.
- `source` required and exactly `website_form`.
- `service_type` required, lowercase snake case and present in the profile.
- `message` required and within the contract limit of 5000 characters.
- `consent` required and exactly the boolean true.
- `urgency` optional, `normal` or `high`.
- `company` optional, at most 200 characters.

Unknown keys are refused. The adapter trims the short text fields and omits an empty company or urgency. The message is kept as supplied.

## Errors

| Code | Meaning | Action |
| --- | --- | --- |
| `VALIDATION_FAILED` | Local options, request id or payload are invalid, or the relay blocked the intake | Fix the input. Do not retry unchanged |
| `IDENTITY_CONFLICT` | The request id matches an existing intake with different details | Investigate. Do not create a new id to get around it |
| `UNCERTAIN` | A timeout, a dropped connection or an unreadable reply | The outcome is unknown. Retry with the same request id or check the relay |
| `UNAVAILABLE` | Connection refused or unreachable, a non-200 reply, or a bad key | Check the relay and the secret before retrying |

## Consent and abuse edges

Consent must be an explicit opt-in and the boolean true. The adapter accepts only `true`. It cannot detect a pre-ticked box, so the website operator must make sure the customer actively agrees and must not pre-tick the control. The string `"true"` and a missing field are refused. Show a privacy notice that explains the reply.

The relay enforces loopback host and origin, the HMAC wrapper, nonce reuse, a five minute clock window, JSON content type and body bounds. It does not provide a rate limiter. The public site must add its own rate limit, input checks and bot control, and it must not log secrets or full enquiry bodies.

## Deployment status

This workspace does not deploy anything. A live deployment still needs an authorised SMTP account and credentials, a real sender domain, an HTTPS front end, a secret store for the intake secret, staff access control, and a reviewed retention and backup policy. Treat live SMTP as disabled until that deployment is authorised. It has never been tested with a real mail provider.
