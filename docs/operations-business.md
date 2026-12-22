# Business operations

This covers the local operator workflow for the single-business Intake Relay. It assumes a private workspace created as described in [setup](business.md). It does not describe a live deployment. The recorded run is in [new run](evidence/desk-run.json).

## Scope

The current default desk is `make office-desk`. It starts a local n8n test workspace with an isolated loopback SMTP receiver for `.test` addresses, captured email and the staff SQLite queue. It skips the legacy Wait step and there is no live CRM. `make office-serve` is a separate signed loopback server for a private website back end. It uses the same business core and local SQLite, with capture as the default.

The v1.0.0 simulator is still available as `make demo`. That release used local Wait approvals, simulated delivery and a local CRM dry run. It is not the current desk.

The operator queue is SQLite. The relay, the capture inbox and the staff commands are enough for the queue. This is not turnkey production.

The examples use capture mode. No live mail is sent and no provider is contacted. Live mail is a separate mode and is outside this guide. Treat live SMTP as disabled until an authorised deployment.

## Who runs this

The business operator owns the workspace, the keys and the approval decisions. Only staff with permission to read the private directory and use the keys run these commands. The review output is restricted and stays out of logs and chat. The website operator is responsible for explicit consent on the public form.

## Set the workspace once

```bash
cd /path/to/intake-relay
export DATA_DIR="/path/to/private/intake-relay/alder-pine"
```

Every command below uses that absolute private directory. The quick start in business.md creates it with `make office-init` and validates it with `make office-check`.

Capture and SMTP workspaces are separate. Initialise a second private directory for SMTP with `make office-init` and its own `keys.json`. Do not add SMTP settings to the capture workspace, and do not copy keys between them. The database binds the mail mode and the signing key, so it refuses a mode or key change.

## Daily sequence

The commands below read a capture workspace. In an SMTP-mode workspace, add `--smtp` as the last argument of each staff command. It selects the workspace mode. It does not send mail and it does not turn on live mail. A capture workspace refuses it with `LIVE_MAIL_NOT_CONFIGURED`.

1. List the queue.

```bash
node scripts/business.ts list "$DATA_DIR"
```

The output is a JSON array of up to 200 rows with `intake_id`, `status`, `queue` and `attempt`. It has no contact details, message text or tokens. Open tasks come first, then delivery failures, oldest first.

2. Review one intake.

```bash
node scripts/business.ts review "$DATA_DIR" INTAKE_ID
```

This is the deliberate private read. It returns the restricted recipient, the enquiry, the draft, the bounded contact fields, the queue and the `reviewHash`. Check the recipient, the message, the draft and the service before you decide. Keep this output out of logs and chat.

3. Approve or reject.

```bash
node scripts/business.ts approve "$DATA_DIR" INTAKE_ID REVIEW_HASH
node scripts/business.ts reject "$DATA_DIR" INTAKE_ID REVIEW_HASH
```

Approve queues the draft for delivery. Reject closes it without sending. Both refuse a hash that does not match the current row with `REVIEW_MISMATCH`. Both issue one fresh approval internally. A second decision on the same intake fails with `INVALID_STATE`. If anything changed since `review`, run `review` again.

The CLI issues and consumes an internal one-hour token when you decide. Staff work with the current review hash. If the row changes, read the latest draft before acting.

4. Resolve an uncertain delivery only with evidence.

```bash
node scripts/business.ts resolve "$DATA_DIR" INTAKE_ID ATTEMPT accepted OBSERVED_MS
node scripts/business.ts resolve "$DATA_DIR" INTAKE_ID ATTEMPT not_accepted OBSERVED_MS
```

Use this only for `DELIVERY_UNKNOWN`. Supply the latest attempt number and the time you obtained the evidence in whole milliseconds since the Unix epoch. The evidence must fall between the start of that attempt and now. Check the actual SMTP record first. A timeout alone cannot tell you whether the server accepted the email. An incorrect `not_accepted` decision can cause a duplicate send.

5. Finish the job after the work is done.

```bash
node scripts/business.ts finish "$DATA_DIR" INTAKE_ID REVIEW_HASH
```

Run `review` again after the mail server accepts the message and use the current hash. The command closes an open job only after `SMTP_ACCEPTED` and any required approval. It leaves the mail record untouched and saves the closure in the audit trail.

## Confirmed sent versus open job

| State | Meaning | Operator action |
| --- | --- | --- |
| `DELIVERY_QUEUED` | Queued, not sent | Wait for dispatch |
| `SMTP_ACCEPTED` | The mail server accepted the message. In the local test workspace this is the loopback receiver, not a real provider | The job is still OPEN. Do the work, then `finish` |
| `DELIVERED_TEST` | The v1 simulator recorded it | Not a live send. No provider proof |
| `RETRY_WAIT` | A later attempt is scheduled | Wait for the due time |
| `DELIVERY_UNKNOWN` | The outcome is unknown | Do not resend. Gather evidence and `resolve` |
| `DEAD_LETTER` | Attempts or a permanent error stopped it | Investigate. Do not delete the row |
| `AWAITING_APPROVAL` | A human decision is required | `review` then approve or reject |
| `REJECTED` or `BLOCKED` | Closed without a send | No action unless the customer contacts you again |

`finish` is the only command that completes the follow-up task. Acceptance alone leaves it open on purpose.

Acceptance is not delivery. For a real send, reconcile with the provider's sent log before you treat a message as delivered.

## Private storage and isolation

- The workspace is absolute, outside the repository, owned by you, mode 0700 and not a symlink.
- `profile.json`, `keys.json`, `smtp.json` and `relay.sqlite` are regular files with one link, mode 0600.
- `mail/` is mode 0700. Captured messages are `.eml` files.
- `relay.sqlite` stores the full enquiry, including contact details and message text, without encryption at rest. Treat the database, its WAL and SHM files, the mail directory and every backup as sensitive.
- Never copy `keys.json` or `smtp.json` into the repository, a website bundle, a ticket or a chat message.
- Run one desk per workspace. The fixed ports allow only one instance.
- Keep every listener on loopback. Do not forward or proxy the relay.
- Capture and SMTP use separate workspaces with separate keys. Never queue or replay captured `.test` mail to a real address.
- The relay is loopback HTTP and has no TLS. Put HTTPS on the public website that fronts it. SMTP mode requires port 465 and a provider that supports TLS.

## Check, back up and restore

These commands take absolute paths outside the repository. They print one JSON object and never print file contents, keys or paths.

### Check

```bash
node scripts/office-storage.ts check "$DATA_DIR"
```

A healthy workspace prints `{"ok":true,"command":"check","privacy":"ok","profile":"ok","sqlite":"ok","active_attempts":0,"unknown":0}`. `sqlite` is `absent` before the first intake. The command fails with one reason code, such as `INSECURE_MODE`, `SYMLINK`, `HARD_LINK` or `SQLITE_INVALID`, if a mode, an owner, a link or the database is wrong.

### Back up

```bash
BACKUP_DIR="/path/to/private/backups/alder-pine-2026-12-22"
node scripts/office-storage.ts backup "$DATA_DIR" "$BACKUP_DIR"
```

`BACKUP_DIR` must be absolute and must not exist. Its parent must exist. The command checks the workspace first, then refuses `IN_FLIGHT`, `UNRESOLVED_DELIVERY` or `PENDING_MAIL`. Resolve a stale send attempt from evidence before you back up, and never retry it later.

The archive holds `profile.json`, a consistent `relay.sqlite` snapshot and `manifest.json` with a SHA-256 and byte count for each file. It does not hold `keys.json`, `smtp.json` or `mail/`. Do not copy `relay.sqlite` by hand, and do not copy it while the desk is running.

Keep the keys separately. Copy `keys.json` to a separate encrypted location with mode 0600.

### Restore

```bash
RESTORE_DIR="/path/to/private/intake-relay/alder-pine-restored"
node scripts/office-storage.ts restore "$BACKUP_DIR" "$RESTORE_DIR"
```

Restore into a new empty private path, never over the original. The command verifies the manifest, the hashes, the profile, the database integrity and the delivery state. It writes `profile.json`, `relay.sqlite` and an empty `mail/` with private modes. It does not write `keys.json`.

Reconcile the keys before you check the restored workspace. Copy the matching `keys.json` from the separate secure location into `RESTORE_DIR` with mode 0600. Never move a key through a shell echo, a chat message or a repository file.

```bash
node scripts/office-storage.ts check "$RESTORE_DIR"
```

Then run `list` and `review` against the restored path. Keep the archive and the original until the restored copy is verified. Never replay an old send attempt after a restore.

## Retention

Decide and record a retention period for intake records, audit rows, dead letters, captured mail, the SQLite WAL and SHM files, and every backup. No retention job ships with this mode, so removal must be a reviewed process rather than an ad hoc delete.

Encrypt every backup and keep the backup key somewhere else. An unencrypted archive contains enquiry data even though it contains no keys. Test a restore before you rely on the backup.

## Deployment status

This is a local workspace, not a deployment. A live deployment still needs an authorised SMTP account and credentials, a real sender domain, an HTTPS front end, a secret store, staff access control, and a reviewed retention and backup policy. The SMTP path has never been tested with a real provider in this repository.
