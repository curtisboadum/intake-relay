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

## Stale pid reuse

A recycled PID may keep the claim `IN_FLIGHT` while an unrelated process
occupies that ID. Operators must never kill unrelated processes or overwrite
records to resolve this state. Reconciliation is only possible after owner
exit is confirmed and the next `deliver` call makes `DELIVERY_UNKNOWN`. Until
then operators must hold and investigate by verifying receipt with the
provider.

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
