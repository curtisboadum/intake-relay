// Durable SQLite core for Intake Relay. Node built-ins only.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { validateTransition, loadContract } from './contract.ts';

export function hashHex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
}

export function digest(value: unknown): string {
  return hashHex(canonical(value));
}

export function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

export function openDatabase(filename = ':memory:'): DatabaseSync {
  if (filename !== ':memory:' && !filename.startsWith('file:')) {
    const dir = dirname(filename);
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  // REPLACE deletes the conflicting row; without recursive triggers that
  // delete bypasses the append-only audit trigger.
  db.exec('PRAGMA recursive_triggers = ON;');
  migrate(db);
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intake_events (
      intake_id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      received_at TEXT NOT NULL,
      source TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      raw_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      contract_version TEXT NOT NULL,
      correlation_id TEXT NOT NULL DEFAULT '',
      requires_approval INTEGER NOT NULL DEFAULT 1,
      reason_code TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT NOT NULL,
      scope TEXT NOT NULL,
      intake_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(scope, key),
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_intake ON idempotency_keys(intake_id);

    CREATE TABLE IF NOT EXISTS extractions (
      extraction_id INTEGER PRIMARY KEY AUTOINCREMENT,
      intake_id TEXT NOT NULL,
      model_mode TEXT NOT NULL,
      model TEXT,
      payload_json TEXT NOT NULL,
      confidence REAL,
      schema_ok INTEGER NOT NULL,
      latency_ms INTEGER,
      fallback_reason TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
    CREATE INDEX IF NOT EXISTS idx_extractions_intake ON extractions(intake_id);

    CREATE TABLE IF NOT EXISTS scores (
      intake_id TEXT PRIMARY KEY,
      score REAL NOT NULL,
      label TEXT NOT NULL,
      breakdown_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS approvals (
      approval_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT,
      actor TEXT,
      created_at TEXT NOT NULL,
      CHECK(status IN ('pending','approved','rejected')),
      CHECK(length(token_hash) = 64),
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS outbox (
      outbox_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      destination TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
      next_attempt_at INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS delivery_attempts (
      attempt_id TEXT PRIMARY KEY,
      outbox_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      response_code TEXT,
      response_hash TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      attempt_number INTEGER NOT NULL CHECK(attempt_number >= 1),
      transport_kind TEXT,
      UNIQUE(outbox_id, attempt_number),
      FOREIGN KEY(outbox_id) REFERENCES outbox(outbox_id)
    );

    CREATE TABLE IF NOT EXISTS crm_sync (
      intake_id TEXT NOT NULL,
      sink TEXT NOT NULL,
      status TEXT NOT NULL,
      external_id TEXT,
      last_payload_hash TEXT,
      PRIMARY KEY(intake_id, sink),
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL UNIQUE,
      owner_queue TEXT NOT NULL,
      status TEXT NOT NULL,
      due_at INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS drafts (
      intake_id TEXT PRIMARY KEY,
      template TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS staff_notifications (
      notification_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL UNIQUE,
      queue TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS dead_letters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      intake_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
      intake_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      before_hash TEXT NOT NULL,
      after_hash TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      correlation_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_intake ON audit_log(intake_id);

    CREATE TABLE IF NOT EXISTS metrics_events (
      event_id TEXT PRIMARY KEY,
      intake_id TEXT,
      metric TEXT NOT NULL,
      value REAL NOT NULL,
      unit TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS audit_log_no_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
    BEFORE DELETE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only');
    END;
  `);
  const extractionColumns = db.prepare('PRAGMA table_info(extractions)').all() as Array<{ name: string }>;
  for (const column of ['classification', 'reported_classification']) {
    if (!extractionColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE extractions ADD COLUMN ${column} TEXT`);
    }
  }
  const attemptColumns = db.prepare('PRAGMA table_info(delivery_attempts)').all() as Array<{ name: string }>;
  if (!attemptColumns.some((existing) => existing.name === 'owner_pid')) {
    db.exec('ALTER TABLE delivery_attempts ADD COLUMN owner_pid INTEGER');
  }
  // Persisted attempt provenance: a legacy row stays NULL and reconciliation
  // fails closed rather than guessing which transport produced it.
  if (!attemptColumns.some((existing) => existing.name === 'transport_kind')) {
    db.exec('ALTER TABLE delivery_attempts ADD COLUMN transport_kind TEXT');
  }
}

export interface AuditInput {
  intakeId: string;
  actor: string;
  action: string;
  beforeHash: string;
  afterHash: string;
  details?: Record<string, unknown>;
  nowMs: number;
  correlationId?: string;
}

export function insertAudit(db: DatabaseSync, input: AuditInput): void {
  const row = db.prepare('SELECT correlation_id FROM intake_events WHERE intake_id = ?').get(input.intakeId) as any;
  const correlationId = input.correlationId ?? (row?.correlation_id ?? '');
  const createdAt = nowIso(input.nowMs);
  db.prepare(
    `INSERT INTO audit_log (intake_id, actor, action, before_hash, after_hash, details_json, created_at, correlation_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.intakeId,
    input.actor,
    input.action,
    input.beforeHash,
    input.afterHash,
    JSON.stringify(input.details ?? {}),
    createdAt,
    correlationId,
  );
}

export interface TransitionInput {
  from: string;
  to: string;
  event: string;
  requiresApproval?: boolean;
  evidence?: Record<string, unknown>;
  reason?: string;
  reasonCode?: string;
  actor?: string;
  nowMs: number;
}

export function transition(db: DatabaseSync, intakeId: string, input: TransitionInput): void {
  const row = db.prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
  if (!row) throw new Error('intake_not_found');
  if (row.status !== input.from) throw new Error(`transition_state_mismatch:${row.status}->${input.from}`);

  // The persisted policy is authoritative. A caller cannot skip a stored
  // approval requirement by supplying false or by omitting the flag.
  if (input.from === 'SCORED' && input.to === 'DELIVERY_QUEUED' && Number(row.requires_approval) === 1) {
    throw new Error('approval_required');
  }

  const candidate: Record<string, unknown> = {
    from: input.from,
    to: input.to,
    event: input.event,
  };
  if (input.requiresApproval !== undefined) candidate.requires_approval = input.requiresApproval;
  if (input.evidence !== undefined) candidate.evidence = input.evidence;
  if (input.reason !== undefined) candidate.reason = input.reason;

  const result = validateTransition(candidate, loadContract());
  if (!result.ok) {
    throw new Error(`transition_invalid:${result.errors.map((e) => e.code).join(',')}`);
  }

  const actor = input.actor ?? 'system:relay';
  const at = nowIso(input.nowMs);
  const beforeHash = digest({ intake_id: intakeId, status: input.from, actor, at });
  const afterHash = digest({ intake_id: intakeId, status: input.to, actor, at });
  db.prepare(
    'UPDATE intake_events SET status = ?, reason_code = ?, updated_at = ? WHERE intake_id = ?',
  ).run(input.to, input.reasonCode ?? input.reason ?? null, at, intakeId);

  insertAudit(db, {
    intakeId,
    actor,
    action: input.event,
    beforeHash,
    afterHash,
    details: {
      from: input.from,
      to: input.to,
      reason_code: input.reasonCode ?? input.reason ?? null,
    },
    nowMs: input.nowMs,
  });
}
