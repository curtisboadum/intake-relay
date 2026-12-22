// Business operator commands over the Intake Relay core: bounded due dispatch,
// a privacy-safe work list, an explicit review read, a staff decision that
// reissues one fresh approval, and local evidence resolution. This module owns
// no worker loop, no transport and no CLI; it composes the existing relay.
import type { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { digest, insertAudit, nowIso, transaction } from './db.ts';
import { claimOwnerState } from './outbox.ts';
import { issueApproval } from './approval.ts';
import type { Relay, RelayResult } from './state.ts';

const MAX_DISPATCH_LIMIT = 100;
const MAX_WORK_ROWS = 200;
const MAX_CANDIDATE_ROWS = 1000;

export interface DispatchSummary {
  checked: number;
  accepted: number;
  unknown: number;
  failed: number;
}

export interface WorkReview {
  intake_id: string;
  status: string;
  recipient: string;
  message: string;
  draft: string;
  name: string;
  phone: string;
  company: string;
  service_type: string;
  queue: string;
  reviewHash: string;
}

function bounded(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return text.slice(0, max);
}

function attemptsOf(db: DatabaseSync, intakeId: string): number {
  const row = db.prepare('SELECT attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  const attempt = row ? Number(row.attempt_count) : 0;
  return Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0;
}

function failure(status: unknown, attempts: number, reasonCode: string): RelayResult {
  return { ok: false, status: bounded(status, 64) || 'UNKNOWN', attempts, reason_code: reasonCode };
}

// --- dispatch ---------------------------------------------------------------

// One bounded pass over due work. It only calls the existing relay.deliver, so
// claiming, backoff, dead letters and abandoned-claim recovery stay in the
// outbox. Uncertain, dead, accepted and approval-waiting rows are never
// selected, and an active in-flight claim is skipped through the same owner
// check the outbox uses. That check also lets an SMTP claim past its lease be
// recovered even when its pid is still alive. A caller that shares the
// queue with another producer can require a minimum queue age, so a job that
// was just created is not stolen before it is visible elsewhere. That cutoff
// applies only to fresh QUEUED rows: due retries and in-flight recovery are
// never delayed by it.
export function dispatchDue(
  relay: Relay,
  nowMs = Date.now(),
  limit = 8,
  minimumQueueAgeMs = 0,
): DispatchSummary {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('INVALID_NOW');
  if (!Number.isInteger(limit) || limit < 1) throw new Error('INVALID_LIMIT');
  if (!Number.isSafeInteger(minimumQueueAgeMs) || minimumQueueAgeMs < 0) {
    throw new Error('INVALID_MINIMUM_QUEUE_AGE');
  }
  const cap = Math.min(limit, MAX_DISPATCH_LIMIT);
  // outbox.created_at is a fixed-width UTC ISO timestamp. Normalize the numeric
  // cutoff to the same form (clamped at the epoch) so SQLite compares like with
  // like; a zero age includes a row created at exactly now.
  const queuedBefore = nowIso(Math.max(0, nowMs - minimumQueueAgeMs));

  const candidates = relay.db
    .prepare(
      `SELECT i.intake_id AS intake_id, o.status AS outbox_status,
              a.owner_pid AS owner_pid, a.created_at_ms AS created_at_ms, a.transport_kind AS transport_kind
       FROM intake_events i
       JOIN outbox o ON o.intake_id = i.intake_id
       LEFT JOIN delivery_attempts a ON a.outbox_id = o.outbox_id AND a.attempt_number = o.attempt_count
       WHERE (i.status = 'DELIVERY_QUEUED' AND o.status = 'IN_FLIGHT')
          OR (i.status = 'DELIVERY_QUEUED' AND o.status = 'QUEUED' AND o.created_at <= ?)
          OR (i.status = 'RETRY_WAIT' AND o.status = 'RETRY_WAIT'
              AND o.next_attempt_at IS NOT NULL AND o.next_attempt_at <= ?)
       ORDER BY COALESCE(o.next_attempt_at, 0), i.intake_id
       LIMIT ?`,
    )
    .all(queuedBefore, nowMs, MAX_CANDIDATE_ROWS) as any[];

  const summary: DispatchSummary = { checked: 0, accepted: 0, unknown: 0, failed: 0 };
  for (const row of candidates) {
    if (summary.checked >= cap) break;
    if (row.outbox_status === 'IN_FLIGHT' && claimOwnerState(row, nowMs) === 'active') continue;
    summary.checked += 1;
    const result = relay.deliver(String(row.intake_id));
    if (result.ok && (result.status === 'DELIVERED_TEST' || result.status === 'SMTP_ACCEPTED')) {
      summary.accepted += 1;
    } else if (result.status === 'DELIVERY_UNKNOWN') {
      summary.unknown += 1;
    } else {
      summary.failed += 1;
    }
  }
  return summary;
}

// --- work list --------------------------------------------------------------

// Actionable open tasks plus any failed delivery, one bounded row per intake.
// Only non-private routing data is selected: never a contact, message, draft or
// token. A settled simulator delivery is filtered out, but SMTP_ACCEPTED is only
// an acknowledgement: its OPEN task stays listed until an operator finishes it.
// OPEN task rows lead, delivery-only failures follow, and each group is oldest
// first so an old unclosed job cannot be starved by newer traffic.
export function listWork(relay: Relay): any[] {
  const rows = relay.db
    .prepare(
      `SELECT * FROM (
         SELECT i.intake_id AS intake_id, i.status AS status, t.owner_queue AS queue,
                COALESCE(o.attempt_count, 0) AS attempt,
                0 AS pending_order, i.received_at AS received_at
         FROM tasks t
         JOIN intake_events i ON i.intake_id = t.intake_id
         LEFT JOIN outbox o ON o.intake_id = i.intake_id
         WHERE t.status = 'OPEN'
           AND i.status NOT IN ('DELIVERED_TEST', 'REJECTED', 'BLOCKED', 'DUPLICATE')
         UNION
         SELECT i.intake_id, i.status, COALESCE(t.owner_queue, 'delivery'), COALESCE(o.attempt_count, 0),
                1, i.received_at
         FROM intake_events i
         JOIN outbox o ON o.intake_id = i.intake_id
         LEFT JOIN tasks t ON t.intake_id = i.intake_id
         WHERE i.status IN ('DELIVERY_UNKNOWN', 'RETRY_WAIT', 'DEAD_LETTER')
            OR o.status IN ('DELIVERY_UNKNOWN', 'RETRY_WAIT', 'DEAD_LETTER')
       )
       ORDER BY pending_order, received_at, intake_id
       LIMIT ?`,
    )
    .all(MAX_WORK_ROWS * 4) as any[];

  const seen = new Set<string>();
  const work: any[] = [];
  for (const row of rows) {
    const intakeId = bounded(row.intake_id, 128);
    if (!intakeId || seen.has(intakeId)) continue;
    seen.add(intakeId);
    const attempt = Number(row.attempt);
    work.push({
      intake_id: intakeId,
      status: bounded(row.status, 64),
      queue: bounded(row.queue, 40),
      attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0,
    });
    if (work.length >= MAX_WORK_ROWS) break;
  }
  return work;
}

// --- review -----------------------------------------------------------------

interface ReviewRow {
  status: string;
  recipient: string;
  message: string;
  draft: string;
  name: string;
  phone: string;
  company: string;
  service_type: string;
  queue: string;
}

// The restricted contact is the persisted email, else the phone. It is only
// exposed by the explicit privileged review command.
function restrictedContact(payload: Record<string, any>): string {
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (email) return bounded(email, 320);
  const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
  return bounded(phone, 32);
}

// Persisted contact text is untrusted. It is collapsed to one bounded line so
// padding, control characters or an oversized value cannot disguise a
// substitution between the review, the decision and the finish.
function sanitizedContact(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function readReviewRow(db: DatabaseSync, intakeId: string): ReviewRow | null {
  const intake = db.prepare('SELECT status, raw_json FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
  if (!intake) return null;
  const draftRow = db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(intakeId) as any;
  const taskRow = db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(intakeId) as any;
  let payload: Record<string, any> = {};
  try {
    const parsed = JSON.parse(String(intake.raw_json));
    if (parsed && typeof parsed === 'object' && parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)) {
      payload = parsed.payload;
    }
  } catch {
    payload = {};
  }
  return {
    status: bounded(intake.status, 64),
    recipient: restrictedContact(payload),
    message: bounded(payload.message, 5000),
    draft: draftRow ? String(draftRow.template) : '',
    name: sanitizedContact(payload.name, 120),
    phone: sanitizedContact(payload.phone, 32),
    company: sanitizedContact(payload.company, 120),
    service_type: sanitizedContact(payload.service_type, 64),
    queue: sanitizedContact(taskRow?.owner_queue, 40),
  };
}

// The review hash binds exactly what the reviewer is shown: the intake id, the
// persisted draft, the restricted recipient, the original enquiry message and
// every bounded contact field plus the owning queue. Each validation path
// recomputes it through this one function, so a substituted field can never be
// carried from the review into a decision or a finish.
// It carries no token and can be recomputed after a restart.
function reviewHashFor(intakeId: string, row: ReviewRow): string {
  return digest({
    intake_id: intakeId,
    draft: row.draft,
    recipient: row.recipient,
    enquiry: row.message,
    name: row.name,
    phone: row.phone,
    company: row.company,
    service_type: row.service_type,
    queue: row.queue,
  });
}

function sameHash(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(provided, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function reviewWork(relay: Relay, intakeId: string): WorkReview {
  if (typeof intakeId !== 'string' || intakeId.length === 0 || intakeId.length > 128) {
    throw new Error('INVALID_INTAKE_ID');
  }
  const row = readReviewRow(relay.db, intakeId);
  if (!row) throw new Error('NOT_FOUND');
  if (!row.draft) throw new Error('DRAFT_MISSING');
  return {
    intake_id: intakeId,
    status: row.status,
    recipient: row.recipient,
    message: row.message,
    draft: row.draft,
    name: row.name,
    phone: row.phone,
    company: row.company,
    service_type: row.service_type,
    queue: row.queue,
    reviewHash: reviewHashFor(intakeId, row),
  };
}

// --- decisions --------------------------------------------------------------

// Staff decision under trusted local authority. The review hash is rechecked
// against the live row inside one transaction, a fresh approval replaces any
// pending one, and the audit records no PII. relay.decide runs afterwards, out
// of the transaction because it opens its own. A concurrent decider can only
// make this token stale, never queue the same request twice.
export function decideWork(
  relay: Relay,
  signingKey: Buffer,
  intakeId: string,
  decision: 'approved' | 'rejected',
  reviewHash: string,
): RelayResult {
  if (typeof intakeId !== 'string' || intakeId.length === 0 || intakeId.length > 128) {
    return failure('INVALID', 0, 'INVALID_INTAKE_ID');
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    return failure(relay.get(intakeId).status, attemptsOf(relay.db, intakeId), 'INVALID_DECISION');
  }
  if (typeof reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(reviewHash)) {
    return failure(relay.get(intakeId).status, attemptsOf(relay.db, intakeId), 'INVALID_REVIEW_HASH');
  }
  if (!Buffer.isBuffer(signingKey) || signingKey.length === 0) {
    return failure(relay.get(intakeId).status, attemptsOf(relay.db, intakeId), 'INVALID_SIGNING_KEY');
  }

  const current = readReviewRow(relay.db, intakeId);
  if (!current) return failure('NOT_FOUND', 0, 'NOT_FOUND');
  const attempts = attemptsOf(relay.db, intakeId);
  if (!current.draft) return failure(current.status, attempts, 'DRAFT_MISSING');
  if (current.status !== 'AWAITING_APPROVAL') return failure(current.status, attempts, 'INVALID_STATE');
  if (!sameHash(reviewHashFor(intakeId, current), reviewHash)) {
    return failure(current.status, attempts, 'REVIEW_MISMATCH');
  }

  const nowMs = Date.now();
  let issued: { approvalId: string; token: string } | undefined;
  let outcome: RelayResult | undefined;
  try {
    transaction(relay.db, () => {
      const row = readReviewRow(relay.db, intakeId);
      if (!row) {
        outcome = failure('NOT_FOUND', 0, 'NOT_FOUND');
        return;
      }
      const liveAttempts = attemptsOf(relay.db, intakeId);
      if (!row.draft) {
        outcome = failure(row.status, liveAttempts, 'DRAFT_MISSING');
        return;
      }
      if (row.status !== 'AWAITING_APPROVAL') {
        outcome = failure(row.status, liveAttempts, 'INVALID_STATE');
        return;
      }
      if (!sameHash(reviewHashFor(intakeId, row), reviewHash)) {
        outcome = failure(row.status, liveAttempts, 'REVIEW_MISMATCH');
        return;
      }
      const approval = relay.db
        .prepare('SELECT approval_id, status FROM approvals WHERE intake_id = ?')
        .get(intakeId) as any;
      if (!approval) {
        outcome = failure(row.status, liveAttempts, 'NO_APPROVAL');
        return;
      }
      if (approval.status !== 'pending') {
        outcome = failure(row.status, liveAttempts, 'TOKEN_USED');
        return;
      }

      issued = issueApproval(relay.db, { intakeId, nowMs, signingKey, replacePending: true });
      insertAudit(relay.db, {
        intakeId,
        actor: 'operator:review',
        action: 'approval.reissued',
        beforeHash: digest({ intake_id: intakeId, approval_id: approval.approval_id, decision: null }),
        afterHash: digest({ intake_id: intakeId, approval_id: issued.approvalId, decision }),
        details: { decision, approval_id: issued.approvalId },
        nowMs,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'approval_pending_missing' || message === 'approval_pending_conflict') {
      const status = readReviewRow(relay.db, intakeId)?.status ?? 'UNKNOWN';
      return failure(status, attemptsOf(relay.db, intakeId), 'APPROVAL_CONFLICT');
    }
    throw error;
  }

  if (!issued) {
    return outcome ?? failure('UNKNOWN', attemptsOf(relay.db, intakeId), 'DECISION_NOT_ISSUED');
  }
  return relay.decide(intakeId, issued.token, decision);
}

// --- follow-up closure ------------------------------------------------------

// An SMTP acknowledgement proves the server took the message, not that the
// team has done the job. The OPEN task is closed explicitly by an operator who
// re-reads the same review the hash binds: id, recipient, message and draft.
// State and hash are rechecked inside one transaction, and a stored approval
// requirement must already be approved. Only the task row changes: delivery
// and outbox status stay as they are, nothing is deleted and the transport is
// never called from here.
export function finishWork(relay: Relay, intakeId: string, reviewHash: string): RelayResult {
  if (typeof intakeId !== 'string' || intakeId.length === 0 || intakeId.length > 128) {
    return failure('INVALID', 0, 'INVALID_INTAKE_ID');
  }
  if (typeof reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(reviewHash)) {
    return failure(relay.get(intakeId).status, attemptsOf(relay.db, intakeId), 'INVALID_REVIEW_HASH');
  }

  let outcome: RelayResult | undefined;
  transaction(relay.db, () => {
    const intake = relay.db
      .prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?')
      .get(intakeId) as any;
    const attempts = attemptsOf(relay.db, intakeId);
    if (!intake) {
      outcome = failure('NOT_FOUND', 0, 'NOT_FOUND');
      return;
    }
    const task = relay.db.prepare('SELECT status FROM tasks WHERE intake_id = ?').get(intakeId) as any;
    if (!task) {
      outcome = failure(intake.status, attempts, 'TASK_MISSING');
      return;
    }
    // Acceptance is a prerequisite, never completion, and a closed task can
    // never be closed twice.
    if (intake.status !== 'SMTP_ACCEPTED' || task.status !== 'OPEN') {
      outcome = failure(intake.status, attempts, 'INVALID_STATE');
      return;
    }
    const row = readReviewRow(relay.db, intakeId);
    if (!row) {
      outcome = failure(intake.status, attempts, 'NOT_FOUND');
      return;
    }
    if (!row.draft) {
      outcome = failure(intake.status, attempts, 'DRAFT_MISSING');
      return;
    }
    if (!sameHash(reviewHashFor(intakeId, row), reviewHash)) {
      outcome = failure(intake.status, attempts, 'REVIEW_MISMATCH');
      return;
    }
    // The persisted policy is authoritative: a pending or rejected decision
    // can never be bypassed by an acknowledgement.
    const approval = relay.db.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(intakeId) as any;
    if (Number(intake.requires_approval) === 1 || approval) {
      if (!approval || approval.status !== 'approved') {
        outcome = failure(intake.status, attempts, 'APPROVAL_PENDING');
        return;
      }
    }
    const closed = relay.db
      .prepare("UPDATE tasks SET status = 'COMPLETED' WHERE intake_id = ? AND status = 'OPEN'")
      .run(intakeId);
    if (Number(closed.changes) !== 1) {
      outcome = failure(intake.status, attempts, 'INVALID_STATE');
      return;
    }
    insertAudit(relay.db, {
      intakeId,
      actor: 'operator:followup',
      action: 'task.completed',
      beforeHash: digest({ intake_id: intakeId, task_status: 'OPEN', delivery_status: 'SMTP_ACCEPTED' }),
      afterHash: digest({ intake_id: intakeId, task_status: 'COMPLETED', delivery_status: 'SMTP_ACCEPTED' }),
      details: { task_status: 'COMPLETED', delivery_status: 'SMTP_ACCEPTED' },
      nowMs: Date.now(),
    });
    outcome = { ok: true, status: 'SMTP_ACCEPTED', attempts };
  });
  return outcome ?? failure('UNKNOWN', attemptsOf(relay.db, intakeId), 'FINISH_NOT_APPLIED');
}

// --- local evidence ---------------------------------------------------------

// Explicit evidence from a human who checked the mail server. It is only
// accepted for an uncertain delivery and is passed unchanged to the relay's
// reconciliation, which owns freshness and destination proof. No receipt is
// ever fabricated here.
export function resolveWork(
  relay: Relay,
  intakeId: string,
  attempt: number,
  outcome: 'accepted' | 'not_accepted',
  observedAt: number,
): RelayResult {
  if (typeof intakeId !== 'string' || intakeId.length === 0 || intakeId.length > 128) {
    return failure('INVALID', 0, 'INVALID_INTAKE_ID');
  }
  const current = relay.get(intakeId);
  if (current.status === 'NOT_FOUND') return current;
  if (!Number.isSafeInteger(attempt) || attempt <= 0) {
    return failure(current.status, current.attempts, 'INVALID_ATTEMPT');
  }
  if (outcome !== 'accepted' && outcome !== 'not_accepted') {
    return failure(current.status, current.attempts, 'INVALID_OUTCOME');
  }
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
    return failure(current.status, current.attempts, 'INVALID_OBSERVED_AT');
  }
  if (current.status !== 'DELIVERY_UNKNOWN') {
    return failure(current.status, current.attempts, 'INVALID_STATE');
  }
  return relay.reconcile(intakeId, {
    attempt,
    outcome: outcome === 'accepted' ? 'delivered' : 'not_delivered',
    observed_at: observedAt,
  });
}
