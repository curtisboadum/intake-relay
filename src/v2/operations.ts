// Operational evidence for the v2 pilot: aggregate metrics, encrypted backup,
// restore verification and dry-run-first retention. No function here logs or
// returns customer message bodies or contact fields.
import {
  createCipheriv, createDecipheriv, randomBytes, randomUUID,
} from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAGIC = Buffer.from('IRB2');

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function duration(from: unknown, to: unknown): number | null {
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  const a = Date.parse(from);
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
}

export interface PilotMetrics {
  generatedAt: string;
  counts: {
    jobs: number;
    awaitingReview: number;
    approved: number;
    rejected: number;
    closed: number;
    migrated: number;
    duplicateBlocks: number;
    deliveryQueued: number;
    deliveryInFlight: number;
    deliveryAccepted: number;
    deliveryUncertain: number;
    deliveryFailed: number;
  };
  timings: {
    intakeToFirstStaffActionMs: { count: number; p50: number | null; p95: number | null };
    approvalWaitMs: { count: number; p50: number | null; p95: number | null; samples: number[] };
    deliveryAfterApprovalMs: { count: number; p50: number | null; p95: number | null; samples: number[] };
    intakeToClosedMs: { count: number; p50: number | null; p95: number | null };
  };
}

export function summarizePilotMetrics(db: DatabaseSync, nowMs = Date.now()): PilotMetrics {
  const count = (sql: string) => Number((db.prepare(sql).get() as any)?.n ?? 0);
  const jobs = db.prepare('SELECT created_at, first_staff_action_at, approved_at, closed_at, status FROM jobs ORDER BY created_at').all() as any[];
  const firstAction: number[] = [];
  const approvalWait: number[] = [];
  const closeTime: number[] = [];
  for (const job of jobs) {
    const first = duration(job.created_at, job.first_staff_action_at);
    if (first !== null) firstAction.push(first);
    const approved = duration(job.created_at, job.approved_at);
    if (approved !== null) approvalWait.push(approved);
    const closed = duration(job.created_at, job.closed_at);
    if (closed !== null) closeTime.push(closed);
  }
  const deliveryRows = db.prepare(
    `SELECT d.accepted_at, j.approved_at FROM deliveries d JOIN jobs j ON j.id = d.job_id
     WHERE d.accepted_at IS NOT NULL ORDER BY d.accepted_at`,
  ).all() as any[];
  const deliveryTime = deliveryRows.map((row) => duration(row.approved_at, row.accepted_at)).filter((v): v is number => v !== null);
  const summarize = (values: number[]) => ({
    count: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95),
  });
  return {
    generatedAt: new Date(nowMs).toISOString(),
    counts: {
      jobs: count('SELECT COUNT(*) AS n FROM jobs'),
      awaitingReview: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'awaiting_review'"),
      approved: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'approved'"),
      rejected: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'rejected'"),
      closed: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'closed'"),
      migrated: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'migrated'"),
      duplicateBlocks: count("SELECT COUNT(*) AS n FROM intake_attempts WHERE kind = 'duplicate'"),
      deliveryQueued: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'queued'"),
      deliveryInFlight: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'in_flight'"),
      deliveryAccepted: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'accepted'"),
      deliveryUncertain: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'uncertain'"),
      deliveryFailed: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'failed'"),
    },
    timings: {
      intakeToFirstStaffActionMs: summarize(firstAction),
      approvalWaitMs: { ...summarize(approvalWait), samples: approvalWait },
      deliveryAfterApprovalMs: { ...summarize(deliveryTime), samples: deliveryTime },
      intakeToClosedMs: summarize(closeTime),
    },
  };
}

export function parseBackupKey(value: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value.trim())) {
    throw new Error('backup key must be 32 bytes encoded as base64');
  }
  const key = Buffer.from(value.trim(), 'base64');
  if (key.length !== 32) throw new Error('backup key must be 32 bytes encoded as base64');
  return key;
}

export function encryptBackup(input: { db: DatabaseSync; outPath: string; key: Buffer }): { bytes: number; outPath: string } {
  const key = input.key;
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('backup key must be 32 bytes');
  if (existsSync(input.outPath)) throw new Error('backup output already exists');
  const parent = dirname(input.outPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  // A fresh 0700 directory means an existing 0755 backup folder cannot expose
  // the plaintext SQLite snapshot to another local user.
  const tempDir = mkdtempSync(join(parent, '.ir-backup-'));
  try {
    const temporary = join(tempDir, 'snapshot.sqlite');
    const escaped = temporary.replace(/'/g, "''");
    input.db.exec(`VACUUM INTO '${escaped}'`);
    chmodSync(temporary, 0o600);
    const plain = readFileSync(temporary);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const output = Buffer.concat([MAGIC, iv, tag, encrypted]);
    const fd = openSync(input.outPath, 'wx', 0o600);
    try {
      writeFileSync(fd, output);
      fsyncSync(fd);
    } catch (error) {
      try { closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(input.outPath); } catch { /* no partial output */ }
      throw error;
    }
    closeSync(fd);
    return { bytes: output.length, outPath: input.outPath };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function restoreBackup(input: { inPath: string; outPath: string; key: Buffer }): { integrity: string; bytes: number } {
  if (!Buffer.isBuffer(input.key) || input.key.length !== 32) throw new Error('backup key must be 32 bytes');
  if (existsSync(input.outPath)) throw new Error('restore output already exists');
  const payload = readFileSync(input.inPath);
  if (payload.length < 4 + 12 + 16 + 100 || !payload.subarray(0, 4).equals(MAGIC)) {
    throw new Error('backup header is invalid');
  }
  let plain: Buffer;
  try {
    const iv = payload.subarray(4, 16);
    const tag = payload.subarray(16, 32);
    const decipher = createDecipheriv('aes-256-gcm', input.key, iv);
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(payload.subarray(32)), decipher.final()]);
  } catch {
    throw new Error('backup authentication failed');
  }
  mkdirSync(dirname(input.outPath), { recursive: true, mode: 0o700 });
  let created = false;
  try {
    // Set created only after our exclusive open succeeds. A racing EEXIST must
    // never delete a file another process owns.
    const fd = openSync(input.outPath, 'wx', 0o600);
    created = true;
    try { writeFileSync(fd, plain); } finally { closeSync(fd); }
    const db = new DatabaseSync(input.outPath);
    try {
      const row = db.prepare('PRAGMA integrity_check').get() as any;
      const integrity = String(row?.integrity_check ?? 'unknown');
      if (integrity !== 'ok') throw new Error('restored database integrity check failed');
      const fk = db.prepare('PRAGMA foreign_key_check').all();
      if (fk.length !== 0) throw new Error('restored database foreign key check failed');
      return { integrity, bytes: plain.length };
    } finally { db.close(); }
  } catch (error) {
    if (created) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try { unlinkSync(input.outPath + suffix); } catch { /* sidecar may not exist */ }
      }
    }
    throw error;
  }
}

export interface RetentionOptions {
  nowMs?: number;
  apply?: boolean;
  closedDays?: number;
  rejectedDays?: number;
  captureDir?: string;
}

export interface RetentionReport {
  apply: boolean;
  jobs: number;
  contacts: number;
  expiredSessions: number;
  expiredChallenges: number;
  oldRateLimits: number;
  captureFiles: number;
}

// Dry run by default. Applying deletes a whole job aggregate in one transaction
// and keeps contacts that still own another request. No worker is started.
export function runRetention(db: DatabaseSync, options: RetentionOptions = {}): RetentionReport {
  const apply = options.apply === true;
  const nowMs = options.nowMs ?? Date.now();
  const closedDays = options.closedDays ?? 365;
  const rejectedDays = options.rejectedDays ?? 180;
  if (!Number.isFinite(closedDays) || closedDays < 1 || !Number.isFinite(rejectedDays) || rejectedDays < 1) {
    throw new Error('retention days must be at least 1');
  }
  const closedCutoff = new Date(nowMs - closedDays * 86_400_000).toISOString();
  const rejectedCutoff = new Date(nowMs - rejectedDays * 86_400_000).toISOString();
  const jobs = db.prepare(
    `SELECT id, contact_id, request_id FROM jobs
     WHERE (status = 'closed' AND closed_at IS NOT NULL AND closed_at <= ?)
        OR (status = 'rejected' AND updated_at <= ?)`,
  ).all(closedCutoff, rejectedCutoff) as any[];
  const contactIds = [...new Set(jobs.map((job) => String(job.contact_id)))];
  const orphanContacts = contactIds.filter((contactId) => {
    const remaining = Number((db.prepare(
      `SELECT COUNT(*) AS n FROM jobs WHERE contact_id = ? AND id NOT IN (${jobs.map(() => '?').join(',') || "''"})`,
    ).get(contactId, ...jobs.map((job) => String(job.id))) as any)?.n ?? 0);
    return remaining === 0;
  });
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const expiredSessions = tableExists('staff_sessions')
    ? Number((db.prepare('SELECT COUNT(*) AS n FROM staff_sessions WHERE expires_at_ms <= ?').get(nowMs) as any)?.n ?? 0) : 0;
  const expiredChallenges = tableExists('staff_login_challenges')
    ? Number((db.prepare('SELECT COUNT(*) AS n FROM staff_login_challenges WHERE expires_at_ms <= ?').get(nowMs) as any)?.n ?? 0) : 0;
  const oldRateLimits = tableExists('request_rate_limits')
    ? Number((db.prepare('SELECT COUNT(*) AS n FROM request_rate_limits WHERE window_started_ms < ?').get(nowMs - 86_400_000) as any)?.n ?? 0) : 0;
  const deliveries = jobs.length === 0 ? [] : db.prepare(
    `SELECT id FROM deliveries WHERE job_id IN (${jobs.map(() => '?').join(',')})`,
  ).all(...jobs.map((job) => String(job.id))) as any[];
  if (apply && deliveries.length > 0 && !options.captureDir) {
    throw new Error('capture directory required when deleting deliveries');
  }
  const report: RetentionReport = {
    apply, jobs: jobs.length, contacts: orphanContacts.length,
    expiredSessions, expiredChallenges, oldRateLimits, captureFiles: deliveries.length,
  };
  if (!apply) return report;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const job of jobs) {
      const jobId = String(job.id);
      db.prepare('DELETE FROM migration_map WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM request_aliases WHERE job_id = ? OR request_id = ?').run(jobId, String(job.request_id));
      db.prepare('DELETE FROM job_events WHERE job_id = ? OR request_id = ?').run(jobId, String(job.request_id));
      db.prepare('DELETE FROM appointments WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM deliveries WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
      db.prepare('DELETE FROM requests WHERE id = ?').run(String(job.request_id));
    }
    for (const contactId of orphanContacts) {
      db.prepare('DELETE FROM contact_identifiers WHERE contact_id = ?').run(contactId);
      db.prepare(
        `DELETE FROM contacts WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM jobs WHERE contact_id = contacts.id)
         AND NOT EXISTS (SELECT 1 FROM requests WHERE contact_id = contacts.id)`,
      ).run(contactId);
    }
    if (tableExists('staff_sessions')) db.prepare('DELETE FROM staff_sessions WHERE expires_at_ms <= ?').run(nowMs);
    if (tableExists('staff_login_challenges')) db.prepare('DELETE FROM staff_login_challenges WHERE expires_at_ms <= ?').run(nowMs);
    if (tableExists('request_rate_limits')) db.prepare('DELETE FROM request_rate_limits WHERE window_started_ms < ?').run(nowMs - 86_400_000);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Capture files are removed only after the database commit, so a failed
  // transaction cannot leave evidence missing for rows that still exist.
  if (options.captureDir) {
    for (const delivery of deliveries) {
      const file = `${options.captureDir}/${String(delivery.id)}.eml`;
      try { unlinkSync(file); } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  return report;
}
