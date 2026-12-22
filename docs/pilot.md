# v2 pilot guide

This guide runs the v2 direct service locally in capture mode. It uses synthetic data only. Tier B hosting and live-provider steps are in [the staging checklist](#tier-b-checklist-not-yet-verified).

## Requirements

- Node 26 or later.
- A POSIX shell and `make` for the convenience commands.
- For browser checks only: `npm ci --ignore-scripts`, then `npx playwright install chromium`.

The runtime uses Node built-ins and SQLite. It does not need n8n, Python, Ollama or a package install.

## One-command demo

```bash
make v2-demo
```

The command creates a temporary 0700 directory, a random temporary staff password, a scrypt verifier in a 0600 env file and a local-capture workspace. It prints the customer URL, staff URL and password, starts on `127.0.0.1:15870`, and deletes the workspace on exit.

Set `PILOT_DEMO_PORT` to use another loopback port.

## Persistent local workspace

```bash
export PILOT_STAFF_PASSWORD_HASH="$(printf '%s' 'choose a long unique passphrase' | node scripts/pilot.ts hash-password)"
node scripts/pilot.ts init "$HOME/.intake-relay-v2" config/pilot-alder-pine.json
node scripts/pilot.ts serve "$HOME/.intake-relay-v2"
```

The workspace directory and its profile/database are kept private to the current user. The example above puts the verifier in shell history if typed literally; for real use, write a 0600 env file and pass `--env FILE`:

```bash
# Create a verifier without putting the passphrase in shell history.
read -r -s PILOT_NEW_PASSPHRASE
PILOT_HASH="$(printf '%s' "$PILOT_NEW_PASSPHRASE" | node scripts/pilot.ts hash-password)"
unset PILOT_NEW_PASSPHRASE
umask 077
printf 'PILOT_STAFF_PASSWORD_HASH=%s\n' "$PILOT_HASH" > "$HOME/.intake-relay-v2.env"
chmod 600 "$HOME/.intake-relay-v2.env"
unset PILOT_HASH
node scripts/pilot.ts serve "$HOME/.intake-relay-v2" --env "$HOME/.intake-relay-v2.env"
```

There is no anonymous inbox. Startup fails if `PILOT_STAFF_PASSWORD_HASH` is missing or malformed. The server binds to loopback by default.

## Workspace modes

`init` pins a workspace to `local-capture` or `staging`. `serve` refuses a mode mismatch. A capture workspace cannot become a staging workspace, and a staging workspace cannot reuse capture data, keys or test mail.

Staging mode in this build checks for an HTTPS public URL and an explicit test recipient, then stops because the live v2 mail transport is not implemented and was not provider-tested. This is deliberate: there is no switch that can accidentally treat capture delivery as a provider send.

## Data behaviour

- **Contact**: matched by normalized email and UK/international phone. If the two keys resolve to different contacts, intake returns a conflict for operator resolution.
- **Request**: immutable record keyed by a client request reference. The same reference and content is a replay. Changed content under the same reference is a conflict.
- **Job**: staff workflow record. A new request for the same contact creates a new job. A materially identical request inside the profile’s dedupe window returns the original job without creating another request.
- **Appointment**: optional record under a job, entered by the operator. It does not claim to book an external calendar.
- **Deletion**: no job deletion control exists in the inbox. Closing keeps the audit trail.

## Operator workflow

1. Open `/staff/login` and enter the single staff passphrase.
2. Open **Enquiry inbox** and select a customer job.
3. Check the request, contact details and draft. The draft is generated deterministically; the operator approves that exact text.
4. **Approve and queue reply** creates one delivery row and audit event. Double clicking or replaying the form does not create another row.
5. The local worker runs once a second and captures the `.eml` file under the workspace `capture/` directory. Reload the job to see **Accepted**.
6. Add a closing note after acceptance (or after a terminal failed delivery) and close the job.
7. **Reject request** records a reason and queues nothing. The job can then be closed.
8. A delivery marked **Uncertain** requires a note and an explicit reconciliation decision. Only then can an approved job close.

The inbox does not display captured mail bodies in the browser. The capture file is local data with the same sensitivity as the database.

## Migrating a v1 copy

Work on a copy first. The command makes a private `VACUUM INTO` backup beside the workspace database before changing it.

```bash
node scripts/pilot.ts migrate-v1 "$HOME/.intake-relay-v2" --apply
```

The migration reads `intake_events` without editing it. It imports non-blocked rows into Contact/Request/Job records marked `migrated`, read-only in the inbox. It creates no delivery, approval or outbox row. Running it again reports already-migrated rows. Blocked v1 rows are counted and left untouched.

Limits: v1 suppressed some real repeat requests and never stored them, so migration cannot recover them. A migrated job cannot be approved or sent from v2.

## Backup and restore

Generate a 32-byte backup key and keep it outside the workspace. It is not stored in the database or backup.

```bash
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64')+'\n')"
```

Put it in a 0600 env file as `PILOT_BACKUP_KEY=...`. Then:

```bash
node scripts/pilot.ts backup "$HOME/.intake-relay-v2" --out "$HOME/private-backups/pilot.backup.enc" --env "$HOME/private-backups/backup.env"
node scripts/pilot.ts restore "$HOME/private-backups/pilot.backup.enc" --out "$HOME/private-backups/restored.sqlite" --env "$HOME/private-backups/backup.env"
```

Backups use AES-256-GCM, refuse to overwrite an existing output and come from a consistent SQLite `VACUUM INTO` copy. Restore decrypts to a new path, runs `PRAGMA integrity_check` and starts no worker. Inspect the restored copy before using it. There is no key rotation or remote key vault in this scope.

## Retention

Dry run is the default:

```bash
node scripts/pilot.ts retention "$HOME/.intake-relay-v2"
node scripts/pilot.ts retention "$HOME/.intake-relay-v2" --apply
```

Defaults remove closed jobs older than 365 days and rejected jobs older than 180 days, plus expired sessions/rate-limit rows and capture files whose delivery rows are removed. Contacts survive while another job references them. Adjust with `--closed-days` and `--rejected-days`. Backup before applying.

## Checks and evidence

```bash
make verify
npm ci --ignore-scripts
npx playwright install chromium
make verify-browser
make v2-load-smoke
node scripts/operator_journey.ts
```

Recorded outputs are under `docs/evidence/v2/`. The synthetic operator journey is automated, not a human usability study.

## Free Tier B path (verified 22 December 2026)

The zero-cost path uses free Gmail SMTP for one message and a temporary public HTTPS tunnel. It needs no paid service and no custom domain. Cloudflare Quick Tunnel DNS failed during the verification, so the recorded run and `staging_free.sh` now use a free Serveo SSH tunnel. The steps below remain the rerun path.

1. In a Google account you control, enable 2-Step Verification and create a free App Password. Keep it out of chat and git.
2. Choose one test mailbox address you can read. A second free Gmail address works; the business sender and test recipient may also be the same account for this single test.
3. Initialise a separate staging workspace, never reusing the local capture workspace:

```bash
export STAGING_DIR="$HOME/.intake-relay-v2-staging"
node scripts/pilot.ts init "$STAGING_DIR" config/pilot-alder-pine.json --mode staging
```

4. Create a private env file without echoing the App Password or staff passphrase into shell history:

```bash
umask 077
read -r -s PILOT_NEW_PASSPHRASE
PILOT_HASH="$(printf '%s' "$PILOT_NEW_PASSPHRASE" | node scripts/pilot.ts hash-password)"
unset PILOT_NEW_PASSPHRASE
read -r -s PILOT_GMAIL_APP_PASSWORD
GMAIL_USER="youraccount@gmail.com"
TEST_MAILBOX="your-test-mailbox@gmail.com"
cat > "$HOME/.intake-relay-v2-staging.env" <<EOF
PILOT_STAFF_PASSWORD_HASH=$PILOT_HASH
PILOT_ALLOW_LIVE_SEND=1
PILOT_DELIVERY_TEST_RECIPIENT=$TEST_MAILBOX
PILOT_SMTP_HOST=smtp.gmail.com
PILOT_SMTP_FROM=$GMAIL_USER
PILOT_SMTP_USER=$GMAIL_USER
PILOT_SMTP_PASS=$PILOT_GMAIL_APP_PASSWORD
EOF
unset PILOT_HASH PILOT_GMAIL_APP_PASSWORD
chmod 600 "$HOME/.intake-relay-v2-staging.env"
```

5. Start the loopback staging service and free tunnel:

```bash
bash scripts/staging_free.sh "$HOME/.intake-relay-v2-staging.env" "$STAGING_DIR"
```

If the Cloudflare hostname is not resolvable, use a free Serveo SSH tunnel against the running loopback service: `ssh -R 80:localhost:15871 serveo.net`. Submit a synthetic `.test` enquiry, sign in, approve one reply, confirm receipt in the test mailbox, and preserve the received raw source for DKIM, SPF and DMARC verification. Stop the server and tunnel when finished. The free tunnel has no account-level bot service; the application still enforces body limits, origin checks, validation and per-client rate limits. Do not send to any address other than the configured test mailbox.

## Tier B checklist (not yet verified)


Before a real staging run, the owner must supply outside chat:

- A host account and deployment path with a persistent encrypted volume.
- An HTTPS hostname or reverse-proxy route.
- A mail provider account in test/sandbox mode with a verified sending domain.
- Sending credentials in a local 0600 env file or Keychain reference, never in chat or git.
- One test mailbox address and a way to export or read its raw received `.eml`.
- Explicit approval to deploy, send one test message and change nothing in DNS unless separately listed.

A staging workspace must be initialised separately with `--mode staging`. The public form must carry the synthetic-test notice and be disabled outside the controlled window. Delivery must be allowlisted to the supplied test mailbox. Acceptance requires provider acceptance plus the received message headers for SPF, DKIM and DMARC, with no duplicate on replay or timeout.

Without those items, Tier A evidence stands and Tier B remains blocked.
