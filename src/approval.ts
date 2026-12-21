// Approval tokens: fresh random nonce, HMAC context binding, hash-only storage,
// constant-time verification and transactional single-use consumption.
import type { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hashHex, nowIso, transaction, transition } from './db.ts';
import { validateApproval, loadContract } from './contract.ts';

export const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sign(signingKey: Buffer, nonce: string, intakeId: string, expiresAt: string): Buffer {
  return createHmac('sha256', signingKey)
    .update(`v1:${nonce}:${intakeId}:${expiresAt}`)
    .digest();
}

function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface IssueApprovalInput {
  intakeId: string;
  nowMs: number;
  signingKey: Buffer;
  replacePending?: boolean;
}

export function issueApproval(db: DatabaseSync, input: IssueApprovalInput): { approvalId: string; token: string } {
  const expiresAt = nowIso(input.nowMs + APPROVAL_TTL_MS);
  const nonce = randomBytes(32).toString('base64url');
  const signature = sign(input.signingKey, nonce, input.intakeId, expiresAt).toString('base64url');
  const token = `v1.${nonce}.${signature}`;
  const tokenHash = hashHex(token);

  let approvalId = `apr_${randomUUID()}`;
  if (input.replacePending) {
    const pending = db.prepare(
      "SELECT approval_id FROM approvals WHERE intake_id = ? AND status = 'pending'",
    ).get(input.intakeId) as any;
    if (!pending) throw new Error('approval_pending_missing');
    approvalId = String(pending.approval_id);
  }

  const check = validateApproval(
    {
      approval_id: approvalId,
      intake_id: input.intakeId,
      decision: 'pending',
      expires_at: expiresAt,
      token_hash: tokenHash,
    },
    loadContract(),
    nowIso(input.nowMs),
  );
  if (!check.ok) throw new Error(`approval_invalid:${check.errors.map((e) => e.code).join(',')}`);

  if (input.replacePending) {
    const update = db.prepare(
      "UPDATE approvals SET token_hash = ?, expires_at = ? WHERE approval_id = ? AND status = 'pending'",
    ).run(tokenHash, expiresAt, approvalId);
    if (Number(update.changes) !== 1) throw new Error('approval_pending_conflict');
    return { approvalId, token };
  }

  db.prepare(
    `INSERT INTO approvals (approval_id, intake_id, status, token_hash, expires_at, decided_at, actor, created_at)
     VALUES (?, ?, 'pending', ?, ?, NULL, NULL, ?)`,
  ).run(approvalId, input.intakeId, tokenHash, expiresAt, nowIso(input.nowMs));
  return { approvalId, token };
}

export interface DecideApprovalInput {
  intakeId: string;
  token: string;
  decision: unknown;
  nowMs: number;
  signingKey: Buffer;
  actor?: string;
  onApproved: (db: DatabaseSync, intakeId: string, nowMs: number) => void;
}

export interface DecideApprovalResult {
  ok: boolean;
  status: string;
  reason_code?: string;
}

export function decideApproval(db: DatabaseSync, input: DecideApprovalInput): DecideApprovalResult {
  const actor = input.actor ?? 'operator:approval';
  return transaction(db, () => {
    const intake = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(input.intakeId) as any;
    if (!intake) return { ok: false, status: 'NOT_FOUND', reason_code: 'NOT_FOUND' };

    if (input.decision !== 'approved' && input.decision !== 'rejected') {
      return { ok: false, status: intake.status, reason_code: 'INVALID_DECISION' };
    }
    const decision = input.decision;

    const approval = db.prepare('SELECT * FROM approvals WHERE intake_id = ?').get(input.intakeId) as any;
    if (!approval) return { ok: false, status: intake.status, reason_code: 'NO_APPROVAL' };
    if (approval.status !== 'pending') return { ok: false, status: intake.status, reason_code: 'TOKEN_USED' };
    if (intake.status !== 'AWAITING_APPROVAL') {
      return { ok: false, status: intake.status, reason_code: 'INVALID_STATE' };
    }

    const token = input.token;
    if (typeof token !== 'string' || token.length === 0) {
      return { ok: false, status: intake.status, reason_code: 'INVALID_TOKEN' };
    }
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
      return { ok: false, status: intake.status, reason_code: 'INVALID_TOKEN' };
    }

    const expected = sign(input.signingKey, parts[1], input.intakeId, approval.expires_at);
    let provided: Buffer;
    try {
      provided = Buffer.from(parts[2], 'base64url');
    } catch {
      return { ok: false, status: intake.status, reason_code: 'INVALID_TOKEN' };
    }
    if (!constantTimeEqual(expected, provided)) {
      return { ok: false, status: intake.status, reason_code: 'INVALID_TOKEN' };
    }
    const providedHash = Buffer.from(hashHex(token), 'hex');
    const storedHash = Buffer.from(String(approval.token_hash), 'hex');
    if (!constantTimeEqual(providedHash, storedHash)) {
      return { ok: false, status: intake.status, reason_code: 'INVALID_TOKEN' };
    }

    const approvalCheck = validateApproval(
      {
        approval_id: approval.approval_id,
        intake_id: input.intakeId,
        decision,
        expires_at: approval.expires_at,
        token_hash: approval.token_hash,
      },
      loadContract(),
      nowIso(input.nowMs),
    );
    if (!approvalCheck.ok) {
      const reason = approvalCheck.errors.some((e) => e.code === 'expired_token') ? 'TOKEN_EXPIRED' : 'INVALID_APPROVAL';
      return { ok: false, status: intake.status, reason_code: reason };
    }

    const at = nowIso(input.nowMs);
    const update = db.prepare(
      "UPDATE approvals SET status = ?, decided_at = ?, actor = ? WHERE approval_id = ? AND status = 'pending'",
    ).run(decision, at, actor, approval.approval_id);
    if (Number(update.changes) !== 1) {
      return { ok: false, status: intake.status, reason_code: 'TOKEN_USED' };
    }

    if (decision === 'approved') {
      transition(db, input.intakeId, {
        from: 'AWAITING_APPROVAL',
        to: 'APPROVED',
        event: 'approval.approved',
        actor,
        nowMs: input.nowMs,
      });
      input.onApproved(db, input.intakeId, input.nowMs);
      return { ok: true, status: 'DELIVERY_QUEUED' };
    }

    transition(db, input.intakeId, {
      from: 'AWAITING_APPROVAL',
      to: 'REJECTED',
      event: 'approval.rejected',
      reason: 'APPROVAL_REJECTED',
      reasonCode: 'APPROVAL_REJECTED',
      actor,
      nowMs: input.nowMs,
    });
    return { ok: true, status: 'REJECTED', reason_code: 'APPROVAL_REJECTED' };
  });
}
