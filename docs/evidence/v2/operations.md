# v2 operations evidence

Date: 22 December 2026. All data synthetic. No hosted environment was used.

## Structured logs and metrics

- `src/v2/server.ts` emits one JSON request line when a logger is supplied: timestamp, method, normalised route, status and duration.
- `tests/v2-server.test.ts` sends a customer enquiry, logs in, opens a job and asserts that no customer name, email, phone, message, cookie, staff passphrase or raw job ID appears in the captured log lines.
- `src/v2/operations.ts` derives counts and timing percentiles from persisted job and delivery timestamps.
- `tests/v2-operations.test.ts` proves duplicate count, accepted and uncertain delivery counts, approval wait, delivery-after-approval and empty state. Its serialized metrics contain no customer fields.

## Retention

- `runRetention` is dry-run by default and removes eligible closed/rejected jobs only when `apply` is true.
- Test coverage: a 366-day-old closed job is selected while an active job survives; the old contact is removed and the active job keeps its contact; foreign-key check is empty.
- CLI evidence is in `backup-restore.txt` (dry-run on an empty workspace only). The populated destructive path is covered by the test, not by a production data run.

## Backup and restore

- AES-256-GCM encrypted backup from a consistent `VACUUM INTO` copy; 0600 output; existing output refused.
- Test coverage proves the ciphertext does not contain the customer email or message, restored SQLite passes integrity and row checks, tampering fails authentication and a wrong key fails.
- CLI empty-workspace drill: 131,104 encrypted bytes, restored 131,072 bytes, integrity `ok`, worker not started. See `backup-restore.txt`.
- No backup key was written to the repository. No backup key escrow, rotation or remote storage was tested.

## Load smoke

`load-smoke.json` records 120 synthetic requests at concurrency 12 on 22 December 2026: all 120 returned `201`, 120 jobs were created, p50 5.95 ms, p95 21.38 ms, elapsed 82.75 ms, database 491520 bytes, Node 26.13.1 on Apple M4 Pro (arm64, 14 logical CPUs, 24 GiB memory reported by Node).

This is one local capture-mode run through loopback HTTP. It excludes TLS, reverse-proxy overhead, hosted disks, bot protection and real mail. It is not a capacity or SLA promise.

## At rest

- Database and captured `.eml` files are plaintext. Workspace permissions are private, and backups are encrypted.
- Host volume encryption was not available to test because Tier B supplied no host.
- Therefore no database-at-rest encryption claim is made in README or security documentation.

## Synthetic operator journey

`operator-journey.json` records one automated HTTP journey: customer accepted, staff sign-in, approval, capture accepted and closure. Milestones were 11, 36.49, 39.67, 66.57 and 67.53 ms from script start. One capture file was created and the audit contains request, approval, queue, acceptance and closure actions. This is not a human usability or live-email result.

## Limits

No production logs were collected, no retention job ran against real customer data, no restored database was started with a worker, and no load test crossed a network boundary.
