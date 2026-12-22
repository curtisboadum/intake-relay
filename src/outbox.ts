// Transactional delivery outbox, exclusive claims, reconciliation and retries.
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { hashHex, nowIso, transaction, transition, insertAudit, digest } from './db.ts';
import { recordDeadLetter } from './dead_letter.ts';

export interface OutboxOutcome {
  ok: boolean;
  status: string;
  attempts: number;
  next_attempt_at?: number;
  reason_code?: string;
}

export interface OutboxRuntime {
  db: DatabaseSync;
  now: () => number;
  transport: (job: any) => unknown;
  maxAttempts: number;
  // Recorded on every attempt. Reconciliation reads the persisted value, never
  // this live setting, so reopening with another transport cannot change how an
  // earlier attempt is verified.
  transportKind: 'simulator' | 'injected';
}

const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

export function backoffDelay(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (safeAttempt - 1));
}

const MAX_PID = 2_147_483_647;

// Local single-host liveness check for a claim owner. Only a safe bounded
// positive pid is passed to process.kill(pid, 0): ESRCH proves it is gone,
// while EPERM or any other uncertainty is treated as alive so a possibly
// in-flight delivery is never recovered or sent twice. A null owner is a
// legacy attempt with unknown origin and follows crash recovery.
function ownerLiveness(ownerPid: unknown): 'alive' | 'dead' | 'unknown' {
  if (ownerPid === null || ownerPid === undefined) return 'unknown';
  const pid = typeof ownerPid === 'bigint' ? Number(ownerPid) : ownerPid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return 'alive';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'alive';
  }
}

export interface QueueInput {
  intakeId: string;
  nowMs: number;
  payload: Record<string, unknown>;
}

export function queueOutbox(db: DatabaseSync, input: QueueInput): string {
  const existing = db.prepare('SELECT outbox_id FROM outbox WHERE intake_id = ?').get(input.intakeId) as any;
  if (existing) return String(existing.outbox_id);
  const outboxId = `out_${randomUUID()}`;
  const now = nowIso(input.nowMs);
  // Never store a raw idempotency key: it can contain contact details.
  const outboxKey = hashHex(`outbox:${input.intakeId}`);
  db.prepare(
    `INSERT INTO outbox
     (outbox_id, intake_id, idempotency_key, destination, payload_json, mode, status, attempt_count, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?)`,
  ).run(
    outboxId,
    input.intakeId,
    outboxKey,
    'simulator',
    JSON.stringify(input.payload),
    'test',
    input.nowMs,
    now,
    now,
  );
  return outboxId;
}

function attemptCount(db: DatabaseSync, intakeId: string): number {
  const row = db.prepare('SELECT attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  return row ? Number(row.attempt_count) : 0;
}

function currentStatus(db: DatabaseSync, intakeId: string): string | undefined {
  const row = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
  return row?.status;
}

export function deliverOutbox(rt: OutboxRuntime, intakeId: string): OutboxOutcome {
  const db = rt.db;
  let immediate: OutboxOutcome | undefined;
  let claimed: { outbox: any; attemptId: string; attemptNumber: number; job: any } | null = null;

  transaction(db, () => {
    const intake = db.prepare('SELECT status, reason_code FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
    if (!intake) {
      immediate = { ok: false, status: 'NOT_FOUND', attempts: 0, reason_code: 'NOT_FOUND' };
      return;
    }
    const outbox = db.prepare('SELECT * FROM outbox WHERE intake_id = ?').get(intakeId) as any;
    const attempts = outbox ? Number(outbox.attempt_count) : 0;

    if (intake.status === 'DELIVERED_TEST') {
      immediate = { ok: true, status: 'DELIVERED_TEST', attempts };
      return;
    }
    if (!outbox) {
      immediate = {
        ok: false,
        status: intake.status,
        attempts: 0,
        ...(intake.reason_code ? { reason_code: intake.reason_code } : {}),
      };
      return;
    }

    const nowMs = rt.now();
    if (intake.status === 'RETRY_WAIT') {
      const nextAt = outbox.next_attempt_at == null ? 0 : Number(outbox.next_attempt_at);
      if (nowMs < nextAt) {
        immediate = { ok: false, status: 'RETRY_WAIT', attempts, next_attempt_at: nextAt, reason_code: 'BACKOFF' };
        return;
      }
      transition(db, intakeId, {
        from: 'RETRY_WAIT',
        to: 'DELIVERY_QUEUED',
        event: 'delivery.requested',
        actor: 'system:delivery',
        nowMs,
      });
    } else if (intake.status !== 'DELIVERY_QUEUED') {
      immediate = {
        ok: false,
        status: intake.status,
        attempts,
        ...(intake.reason_code ? { reason_code: intake.reason_code } : {}),
      };
      return;
    }

    // A committed claim with no settled outcome means a prior crash or in-flight
    // worker. A live owner still holds it: do not mutate and never send again.
    if (outbox.status === 'IN_FLIGHT') {
      const claim = db.prepare(
        'SELECT owner_pid FROM delivery_attempts WHERE outbox_id = ? AND attempt_number = ?',
      ).get(outbox.outbox_id, attempts) as any;
      if (ownerLiveness(claim?.owner_pid) === 'alive') {
        immediate = { ok: false, status: 'DELIVERY_QUEUED', attempts, reason_code: 'IN_FLIGHT' };
        return;
      }
      transition(db, intakeId, {
        from: 'DELIVERY_QUEUED',
        to: 'DELIVERY_UNKNOWN',
        event: 'delivery.unknown',
        actor: 'system:delivery',
        nowMs,
      });
      db.prepare(
        "UPDATE delivery_attempts SET status = 'unknown', error_code = 'CLAIM_RECOVERY' WHERE outbox_id = ? AND attempt_number = ?",
      ).run(outbox.outbox_id, attempts);
      db.prepare(
        "UPDATE outbox SET status = 'DELIVERY_UNKNOWN', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?",
      ).run(nowIso(nowMs), outbox.outbox_id);
      immediate = { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: 'DELIVERY_UNKNOWN' };
      return;
    }

    if (outbox.status !== 'QUEUED' && outbox.status !== 'RETRY_WAIT') {
      immediate = { ok: false, status: intake.status, attempts, reason_code: 'OUTBOX_NOT_CLAIMABLE' };
      return;
    }

    if (attempts >= rt.maxAttempts) {
      transition(db, intakeId, {
        from: 'DELIVERY_QUEUED',
        to: 'DEAD_LETTER',
        event: 'dead_lettered',
        reason: 'MAX_ATTEMPTS',
        reasonCode: 'MAX_ATTEMPTS',
        actor: 'system:delivery',
        nowMs,
      });
      db.prepare("UPDATE outbox SET status = 'DEAD_LETTER', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
        .run(nowIso(nowMs), outbox.outbox_id);
      recordDeadLetter(db, {
        intakeId,
        stage: 'delivery',
        reasonCode: 'MAX_ATTEMPTS',
        payload: { intake_id: intakeId, destination: outbox.destination, mode: outbox.mode, attempts },
        nowMs,
      });
      immediate = { ok: false, status: 'DEAD_LETTER', attempts, reason_code: 'MAX_ATTEMPTS' };
      return;
    }

    const attemptNumber = attempts + 1;
    const attemptId = `att_${randomUUID()}`;
    const createdAt = nowIso(nowMs);
    db.prepare(
      `INSERT INTO delivery_attempts
       (attempt_id, outbox_id, mode, status, response_code, response_hash, error_code, created_at, created_at_ms, attempt_number, owner_pid, transport_kind)
       VALUES (?, ?, ?, 'in_flight', NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
    ).run(attemptId, outbox.outbox_id, outbox.mode, createdAt, nowMs, attemptNumber, process.pid, rt.transportKind);
    const update = db.prepare(
      `UPDATE outbox SET status = 'IN_FLIGHT', attempt_count = ?, next_attempt_at = NULL, updated_at = ?
       WHERE outbox_id = ? AND status IN ('QUEUED','RETRY_WAIT') AND attempt_count = ?`,
    ).run(attemptNumber, createdAt, outbox.outbox_id, attempts);
    if (Number(update.changes) !== 1) throw new Error('outbox_claim_conflict');
    insertAudit(db, {
      intakeId,
      actor: 'system:delivery',
      action: 'delivery.claimed',
      beforeHash: digest({ intake_id: intakeId, status: 'DELIVERY_QUEUED', attempt: attempts }),
      afterHash: digest({ intake_id: intakeId, status: 'DELIVERY_QUEUED', attempt: attemptNumber, claimed: true }),
      details: { attempt: attemptNumber, outbox_id: outbox.outbox_id },
      nowMs,
    });
    claimed = {
      outbox,
      attemptId,
      attemptNumber,
      job: {
        outbox_id: outbox.outbox_id,
        intake_id: intakeId,
        attempt: attemptNumber,
        destination: outbox.destination,
        mode: outbox.mode,
        payload: JSON.parse(outbox.payload_json),
      },
    };
  });

  if (!claimed) return immediate ?? { ok: false, status: currentStatus(db, intakeId) ?? 'NOT_FOUND', attempts: attemptCount(db, intakeId) };

  const claim = claimed;
  let rawOutcome: unknown;
  try {
    rawOutcome = rt.transport(claim.job);
  } catch {
    rawOutcome = 'exception';
  }
  const outcome =
    rawOutcome === 'success' || rawOutcome === 'timeout' || rawOutcome === 'retryable' || rawOutcome === 'fatal'
      ? rawOutcome
      : 'unknown';

  let settled: OutboxOutcome = { ok: false, status: 'DELIVERY_UNKNOWN', attempts: claim.attemptNumber };
  transaction(db, () => {
    const current = db.prepare('SELECT * FROM outbox WHERE outbox_id = ?').get(claim.outbox.outbox_id) as any;
    if (!current || current.status !== 'IN_FLIGHT' || Number(current.attempt_count) !== claim.attemptNumber) {
      settled = { ok: false, status: currentStatus(db, intakeId) ?? 'DELIVERY_UNKNOWN', attempts: attemptCount(db, intakeId) };
      return;
    }
    const nowMs = rt.now();
    const at = nowIso(nowMs);
    const responseHash = hashHex(JSON.stringify({ outcome }));

    if (outcome === 'success') {
      transition(db, intakeId, {
        from: 'DELIVERY_QUEUED',
        to: 'DELIVERED_TEST',
        event: 'delivery.succeeded',
        actor: 'system:delivery',
        nowMs,
      });
      db.prepare(
        `UPDATE delivery_attempts SET status = 'success', response_code = 'OK', response_hash = ?, error_code = NULL
         WHERE attempt_id = ?`,
      ).run(responseHash, claim.attemptId);
      db.prepare("UPDATE outbox SET status = 'DELIVERED_TEST', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
        .run(at, current.outbox_id);
      settled = { ok: true, status: 'DELIVERED_TEST', attempts: claim.attemptNumber };
      return;
    }

    if (outcome === 'retryable') {
      db.prepare(
        `UPDATE delivery_attempts SET status = 'retryable', response_code = 'RETRYABLE', response_hash = ?, error_code = ?
         WHERE attempt_id = ?`,
      ).run(responseHash, 'TRANSPORT_RETRYABLE', claim.attemptId);
      if (claim.attemptNumber >= rt.maxAttempts) {
        transition(db, intakeId, {
          from: 'DELIVERY_QUEUED',
          to: 'DEAD_LETTER',
          event: 'dead_lettered',
          reason: 'MAX_ATTEMPTS',
          reasonCode: 'MAX_ATTEMPTS',
          actor: 'system:delivery',
          nowMs,
        });
        db.prepare("UPDATE outbox SET status = 'DEAD_LETTER', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
          .run(at, current.outbox_id);
        recordDeadLetter(db, {
          intakeId,
          stage: 'delivery',
          reasonCode: 'MAX_ATTEMPTS',
          payload: { intake_id: intakeId, destination: current.destination, mode: current.mode, attempts: claim.attemptNumber },
          nowMs,
        });
        settled = { ok: false, status: 'DEAD_LETTER', attempts: claim.attemptNumber, reason_code: 'MAX_ATTEMPTS' };
      } else {
        transition(db, intakeId, {
          from: 'DELIVERY_QUEUED',
          to: 'RETRY_WAIT',
          event: 'retry.scheduled',
          reason: 'TRANSPORT_RETRYABLE',
          reasonCode: 'TRANSPORT_RETRYABLE',
          actor: 'system:delivery',
          nowMs,
        });
        const nextAttemptAt = nowMs + backoffDelay(claim.attemptNumber);
        db.prepare(
          "UPDATE outbox SET status = 'RETRY_WAIT', next_attempt_at = ?, updated_at = ? WHERE outbox_id = ?",
        ).run(nextAttemptAt, at, current.outbox_id);
        settled = {
          ok: false,
          status: 'RETRY_WAIT',
          attempts: claim.attemptNumber,
          next_attempt_at: nextAttemptAt,
          reason_code: 'TRANSPORT_RETRYABLE',
        };
      }
      return;
    }

    if (outcome === 'fatal') {
      db.prepare(
        `UPDATE delivery_attempts SET status = 'fatal', response_code = 'FATAL', response_hash = ?, error_code = ?
         WHERE attempt_id = ?`,
      ).run(responseHash, 'TRANSPORT_FATAL', claim.attemptId);
      transition(db, intakeId, {
        from: 'DELIVERY_QUEUED',
        to: 'DEAD_LETTER',
        event: 'dead_lettered',
        reason: 'TRANSPORT_FATAL',
        reasonCode: 'TRANSPORT_FATAL',
        actor: 'system:delivery',
        nowMs,
      });
      db.prepare("UPDATE outbox SET status = 'DEAD_LETTER', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
        .run(at, current.outbox_id);
      recordDeadLetter(db, {
        intakeId,
        stage: 'delivery',
        reasonCode: 'TRANSPORT_FATAL',
        payload: { intake_id: intakeId, destination: current.destination, mode: current.mode, attempts: claim.attemptNumber },
        nowMs,
      });
      settled = { ok: false, status: 'DEAD_LETTER', attempts: claim.attemptNumber, reason_code: 'TRANSPORT_FATAL' };
      return;
    }

    const attemptStatus = outcome === 'timeout' ? 'timeout' : 'unknown';
    const errorCode =
      outcome === 'timeout' ? 'TRANSPORT_TIMEOUT' : outcome === 'exception' ? 'TRANSPORT_EXCEPTION' : 'TRANSPORT_UNKNOWN';
    db.prepare(
      `UPDATE delivery_attempts SET status = ?, response_code = 'UNKNOWN', response_hash = ?, error_code = ?
       WHERE attempt_id = ?`,
    ).run(attemptStatus, responseHash, errorCode, claim.attemptId);
    transition(db, intakeId, {
      from: 'DELIVERY_QUEUED',
      to: 'DELIVERY_UNKNOWN',
      event: 'delivery.unknown',
      actor: 'system:delivery',
      nowMs,
    });
    db.prepare("UPDATE outbox SET status = 'DELIVERY_UNKNOWN', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
      .run(at, current.outbox_id);
    settled = { ok: false, status: 'DELIVERY_UNKNOWN', attempts: claim.attemptNumber, reason_code: 'DELIVERY_UNKNOWN' };
  });

  return settled;
}

export interface EvidenceInput {
  attempt: number;
  outcome: 'delivered' | 'not_delivered';
  observed_at: number;
}

// Reconcile evidence is a claim, not proof. For an attempt made through the
// local simulator, simulator_inbox is authoritative and must agree on
// outbox_id, intake_id and the exact reply before any state changes. Injected
// test transports have no inbox; their evidence is a trusted-operator
// attestation, explicitly not external provider evidence. A legacy attempt
// with no persisted provenance fails closed.
function destinationProof(
  db: DatabaseSync,
  intakeId: string,
  outbox: any,
  attempt: any,
  evidence: EvidenceInput,
): { ok: true } | { ok: false; reason_code: string } {
  if (attempt.transport_kind === 'injected') return { ok: true };
  if (attempt.transport_kind !== 'simulator') {
    return { ok: false, reason_code: 'DESTINATION_PROVENANCE_UNKNOWN' };
  }

  let receipt: any;
  try {
    receipt = db.prepare('SELECT intake_id, reply FROM simulator_inbox WHERE outbox_id = ?').get(outbox.outbox_id);
  } catch {
    return { ok: false, reason_code: 'DESTINATION_INBOX_UNAVAILABLE' };
  }

  let expectedReply: unknown;
  try {
    expectedReply = JSON.parse(outbox.payload_json)?.reply;
  } catch {
    expectedReply = undefined;
  }

  if (!receipt) {
    // The simulator is synchronous and local: an attempt through it that left
    // no key proves nothing was delivered. This inference never applies to
    // another adapter.
    if (evidence.outcome === 'not_delivered' && typeof expectedReply === 'string') return { ok: true };
    return { ok: false, reason_code: 'DESTINATION_PROOF_MISSING' };
  }
  if (typeof receipt.intake_id !== 'string' || typeof receipt.reply !== 'string') {
    return { ok: false, reason_code: 'DESTINATION_INBOX_CORRUPT' };
  }
  if (receipt.intake_id !== intakeId || typeof expectedReply !== 'string' || receipt.reply !== expectedReply) {
    return { ok: false, reason_code: 'DESTINATION_PROOF_MISMATCH' };
  }
  if (evidence.outcome === 'not_delivered') {
    return { ok: false, reason_code: 'DESTINATION_RECEIPT_CONFLICT' };
  }
  return { ok: true };
}

export function reconcileOutbox(rt: OutboxRuntime, intakeId: string, evidence: EvidenceInput): OutboxOutcome {
  const db = rt.db;
  return transaction(db, () => {
    const intake = db.prepare('SELECT status, reason_code FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
    if (!intake) return { ok: false, status: 'NOT_FOUND', attempts: 0, reason_code: 'NOT_FOUND' };
    const outbox = db.prepare('SELECT * FROM outbox WHERE intake_id = ?').get(intakeId) as any;
    const attempts = outbox ? Number(outbox.attempt_count) : 0;
    if (intake.status !== 'DELIVERY_UNKNOWN') {
      return { ok: false, status: intake.status, attempts, ...(intake.reason_code ? { reason_code: intake.reason_code } : {}) };
    }
    if (!outbox) return { ok: false, status: intake.status, attempts, reason_code: 'NO_OUTBOX' };

    const latest = db.prepare(
      'SELECT * FROM delivery_attempts WHERE outbox_id = ? ORDER BY attempt_number DESC LIMIT 1',
    ).get(outbox.outbox_id) as any;
    if (!latest) return { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: 'NO_ATTEMPT' };

    const plain =
      typeof evidence === 'object' &&
      evidence !== null &&
      !Array.isArray(evidence) &&
      (Object.getPrototypeOf(evidence) === Object.prototype || Object.getPrototypeOf(evidence) === null) &&
      Object.keys(evidence).sort().join(',') === 'attempt,observed_at,outcome';
    const valid =
      plain &&
      Number.isInteger(evidence.attempt) &&
      (evidence.outcome === 'delivered' || evidence.outcome === 'not_delivered') &&
      Number.isInteger(evidence.observed_at);
    if (!valid) return { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: 'INVALID_EVIDENCE' };
    if (evidence.attempt !== Number(latest.attempt_number) || evidence.attempt !== attempts) {
      return { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: 'EVIDENCE_ATTEMPT_MISMATCH' };
    }
    const nowMs = rt.now();
    if (evidence.observed_at > nowMs || evidence.observed_at < Number(latest.created_at_ms)) {
      return { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: 'EVIDENCE_NOT_FRESH' };
    }

    const proof = destinationProof(db, intakeId, outbox, latest, evidence);
    if (!proof.ok) {
      return { ok: false, status: 'DELIVERY_UNKNOWN', attempts, reason_code: proof.reason_code };
    }

    const at = nowIso(nowMs);
    if (evidence.outcome === 'delivered') {
      transition(db, intakeId, {
        from: 'DELIVERY_UNKNOWN',
        to: 'DELIVERED_TEST',
        event: 'delivery.succeeded',
        evidence: { confirmed_delivered: true, fresh: true },
        actor: 'system:reconcile',
        nowMs,
      });
      db.prepare("UPDATE delivery_attempts SET status = 'reconciled_delivered' WHERE attempt_id = ?").run(latest.attempt_id);
      db.prepare("UPDATE outbox SET status = 'DELIVERED_TEST', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
        .run(at, outbox.outbox_id);
      return { ok: true, status: 'DELIVERED_TEST', attempts };
    }

    transition(db, intakeId, {
      from: 'DELIVERY_UNKNOWN',
      to: 'RETRY_WAIT',
      event: 'delivery.reconciled',
      evidence: { confirmed_not_delivered: true, fresh: true },
      reason: 'RECONCILED_NOT_DELIVERED',
      reasonCode: 'RECONCILED_NOT_DELIVERED',
      actor: 'system:reconcile',
      nowMs,
    });
    db.prepare(
      "UPDATE delivery_attempts SET status = 'reconciled_not_delivered', error_code = 'NOT_DELIVERED' WHERE attempt_id = ?",
    ).run(latest.attempt_id);
    if (attempts >= rt.maxAttempts) {
      transition(db, intakeId, {
        from: 'RETRY_WAIT',
        to: 'DEAD_LETTER',
        event: 'dead_lettered',
        reason: 'MAX_ATTEMPTS',
        reasonCode: 'MAX_ATTEMPTS',
        actor: 'system:reconcile',
        nowMs,
      });
      db.prepare("UPDATE outbox SET status = 'DEAD_LETTER', next_attempt_at = NULL, updated_at = ? WHERE outbox_id = ?")
        .run(at, outbox.outbox_id);
      recordDeadLetter(db, {
        intakeId,
        stage: 'delivery',
        reasonCode: 'MAX_ATTEMPTS',
        payload: { intake_id: intakeId, destination: outbox.destination, mode: outbox.mode, attempts },
        nowMs,
      });
      return { ok: false, status: 'DEAD_LETTER', attempts, reason_code: 'MAX_ATTEMPTS' };
    }
    const nextAttemptAt = nowMs + backoffDelay(attempts);
    db.prepare("UPDATE outbox SET status = 'RETRY_WAIT', next_attempt_at = ?, updated_at = ? WHERE outbox_id = ?")
      .run(nextAttemptAt, at, outbox.outbox_id);
    return { ok: true, status: 'RETRY_WAIT', attempts, next_attempt_at: nextAttemptAt };
  });
}
