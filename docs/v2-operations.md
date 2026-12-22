# v2 operations

## Signals

The service writes one JSON line per HTTP request when a logger is configured:

```json
{"ts":"...","event":"http.request","method":"POST","route":"/api/enquiries","status":201,"durationMs":1.88}
```

Routes are normalised, so `/staff/jobs/<id>` becomes `/staff/jobs/:job` and delivery IDs do not appear. Logs contain no customer name, email, phone, message, draft, cookie, CSRF value, password or raw job ID. Test coverage asserts this.

Persisted metrics come from SQLite timestamps and delivery rows through `summarizePilotMetrics`:

- **Intake to first staff action**: `jobs.first_staff_action_at - jobs.created_at`, where the first staff action is approve or reject.
- **Approval wait**: `jobs.approved_at - jobs.created_at`. It is approval latency, not total time awaiting a decision.
- **Delivery after approval**: `deliveries.accepted_at - jobs.approved_at`.
- **Intake to closed**: `jobs.closed_at - jobs.created_at`.
- **Counts**: jobs by status, duplicate blocks, and queued/in-flight/accepted/uncertain/failed deliveries.

Each timing reports count, nearest-rank p50 and p95. Samples with no value are excluded, not turned into zero. A single sample says nothing about typical service.

## Daily checks

```bash
node scripts/pilot.ts stats "$HOME/.intake-relay-v2"
curl -fsS http://127.0.0.1:15870/healthz
```

`stats` currently prints job, duplicate and delivery counts. Per-timing metrics are available through `summarizePilotMetrics` and are written by `scripts/operator_journey.ts`.

## Uncertain delivery runbook

1. Do not approve the job again. Approval is idempotent and does not create a second delivery.
2. Do not edit the database or delete the delivery row.
3. Check the provider dashboard or test mailbox for the subject, recipient and job reference. For capture mode, look for the delivery ID in the capture file.
4. Record what you checked in the job's reconciliation form.
5. Choose **accepted** only with evidence the message left the system. Choose **failed** only when evidence shows it was not accepted. When evidence is absent, leave it uncertain.
6. If failed and the business still wants a reply, a new send needs a separately reviewed recovery path; this build does not offer an automatic resend after uncertainty. A delivery marked failed is terminal, so the operator may close the job with a note after deciding not to resend. A queued, in-flight or uncertain delivery still blocks closure.

## Backup drill

1. Generate the backup key once and store it away from the workspace.
2. Run the backup command in [the pilot guide](pilot.md#backup-and-restore).
3. Restore to a new path. The command starts no worker and returns the SQLite integrity result.
4. Open the restored copy read-only and compare job, request and delivery counts with the source taken at the backup point.
5. Only after those checks should an operator replace a failed live database with the restored copy. Start the worker only after confirming no eligible queued delivery predates a send that may already have happened.

The recorded drill used an empty synthetic workspace. The populated encryption, tamper-rejection and row-parity checks are in `tests/v2-operations.test.ts`; neither replaces a drill on the real host.

## Retention

Dry run first and save the JSON output. Apply only after an encrypted backup and a restore check.

A retention application deletes eligible jobs, requests, appointments, events, deliveries, migration links and orphaned contacts in one transaction. Expired sessions, login challenges and old rate-limit rows are also removed. Capture files are unlinked only after the database commit. Contacts with another remaining job are kept.

Deleting a job deletes its timings and audit trail. Retention therefore lowers historical metric coverage. Export aggregate evidence first if it is needed. There is no legal-hold feature.

## Load smoke

```bash
make v2-load-smoke
```

The script starts an isolated temporary on-disk SQLite workspace in the OS temp directory and a loopback server, sends 120 unique synthetic enquiries at concurrency 12 and prints status counts, job count, latency percentiles, database size, machine details and limits. It is useful for regression comparison on one machine. It does not use a reverse proxy, TLS, real network latency, bot protection or a remote database.

## Incident boundaries

- **Full disk or SQLite error**: stop the service, preserve the database/WAL files, take no manual partial copy while writes are running, then restore and verify from the latest encrypted backup.
- **Lost staff passphrase**: generate a new scrypt verifier in a 0600 env file, restart, and invalidate sessions by deleting `staff_sessions`. There is no recovery of the old passphrase.
- **Lost backup key**: the backup cannot be decrypted. Generate a new key and take a new backup from the live database.
- **Wrong workspace mode**: startup refuses. Create a new workspace; never copy capture rows into staging to make startup pass.
