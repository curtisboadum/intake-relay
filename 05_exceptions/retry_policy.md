# Delivery retry and recovery policy

Applies to the delivery outbox (`src/outbox.ts`) on a single local host. Sends
are simulated in test mode.

## Claim ownership

- Each new delivery attempt records the owning worker's local process id
  (`delivery_attempts.owner_pid`) in the same transaction as the attempt row
  and the outbox claim.
- Legacy attempts from before this column may have `owner_pid` NULL. The
  migration adds the column only when it is absent, so it is idempotent.

## IN_FLIGHT recovery

When `deliver` finds an `IN_FLIGHT` outbox claim:

1. **Owner still running:** return
   `{ ok: false, status: 'DELIVERY_QUEUED', reason_code: 'IN_FLIGHT', attempts }`
   without mutating state and without sending. The owner settles the attempt.
2. **Owner gone or legacy:** if `process.kill(pid, 0)` raises `ESRCH`, or the
   attempt has no owner, recover immediately: the intake and outbox move to
   `DELIVERY_UNKNOWN`, the attempt is marked `unknown` with `CLAIM_RECOVERY`,
   and no second send occurs.
3. **Liveness uncertain:** `EPERM`, an invalid pid or an out-of-range pid is
   treated as possibly alive, so case 1 applies. Only signal 0 is used; no
   other process signal is sent.

A timeout alone is never proof that a send did not happen. Recovery to
`DELIVERY_UNKNOWN` always requires reconciliation with evidence before a retry.

## Transport outcome mapping

`deliver` maps the transport result as follows.

- `success` moves the intake to `DELIVERED_TEST` and records the attempt as
  `success`.
- `retryable` records the attempt as `retryable` with `TRANSPORT_RETRYABLE`.
  The intake moves to `RETRY_WAIT` with backoff, or to `DEAD_LETTER` with
  `MAX_ATTEMPTS` when the attempt cap is reached.
- `fatal` records the attempt as `fatal` with `TRANSPORT_FATAL` and moves the
  intake to `DEAD_LETTER`.
- `timeout` records the attempt as `timeout` with `TRANSPORT_TIMEOUT` and moves
  the intake to `DELIVERY_UNKNOWN`.
- Any other value, including a thrown exception, records the attempt as
  `unknown` with `TRANSPORT_UNKNOWN` and moves the intake to
  `DELIVERY_UNKNOWN`.

The built-in simulator returns only `success` or `fatal`. The other results
come from an injected test transport. A timeout or an unknown result is never
treated as a failed send.

## Stale pid reuse

A recycled PID may keep the claim `IN_FLIGHT` while an unrelated process
occupies that ID. Operators must never kill unrelated processes or overwrite
records to resolve this state. Reconciliation is only possible after owner
exit is confirmed and the next `deliver` call makes `DELIVERY_UNKNOWN`. Until
then operators must hold and investigate by checking the destination receipt,
which is `simulator_inbox` for the local simulator.

## Reconciliation

- Evidence applies only to the latest attempt, and its attempt number must
  match the outbox attempt count.
- Evidence must be a plain object with exactly `attempt`, `outcome` and
  `observed_at`; `outcome` is `delivered` or `not_delivered`.
- `observed_at` must be no earlier than the attempt's `created_at_ms` and no
  later than now.
- `delivered` moves the intake to `DELIVERED_TEST`. `not_delivered` schedules a
  retry, or dead-letters it when the attempt cap is reached.
- Malformed, stale or mismatched evidence is refused without changing state.

Retries use bounded exponential backoff (1 minute base, 24 hour cap) and never
exceed `maxAttempts`.

## Evidence and destination proof

Each attempt records which transport handled the reply. Reconciliation
checks the claim against the record for that attempt.
Reopening the database with a different transport therefore cannot change how
an earlier attempt is judged.

- A simulator attempt is checked against `simulator_inbox` by outbox id. The
  receipt must match the intake id and the exact reply in the outbox payload.
- A present receipt with a `not_delivered` claim is refused with
  `DESTINATION_RECEIPT_CONFLICT`.
- A receipt with the wrong intake or reply is refused with
  `DESTINATION_PROOF_MISMATCH`. A receipt with non-string fields is refused
  with `DESTINATION_INBOX_CORRUPT`.
- A `delivered` claim with no receipt is refused with
  `DESTINATION_PROOF_MISSING`.
- A `not_delivered` claim with no receipt is accepted only for the synchronous
  local simulator and only when the outbox payload has a string reply. This
  inference never applies to another adapter.
- An injected test transport has no inbox. Accepted evidence there is a
  trusted operator’s statement. No external provider is involved.
- An attempt with no stored transport kind fails closed with
  `DESTINATION_PROVENANCE_UNKNOWN`.
- A missing inbox table at reconciliation returns
  `DESTINATION_INBOX_UNAVAILABLE`.

## Restart behaviour

- An `IN_FLIGHT` claim is settled by the stored owner pid on the next `deliver`
  call. A live worker keeps the claim. A claim with a missing or dead
  worker becomes `DELIVERY_UNKNOWN` with `CLAIM_RECOVERY` and no second send.
- Consumed nonces and the simulator inbox are in SQLite and survive a restart
  on the same file.
- If prior simulator attempts exist but the inbox table is missing,
  `createRelay` refuses to start with `simulator_inbox_missing` instead of
  recreating an empty inbox.
- Gateway mappings do not survive a restart. This includes the n8n Wait path
  and the pending Wait recovery entry.
