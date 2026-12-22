// Capture-mode desk projection for the private single-business deployment.
// It reads only persisted SQLite rows and the injected mailbox reader, and it
// returns an allowlisted view: no keys, secrets, raw envelopes or transport
// internals. Node built-ins only.
import type { DatabaseSync } from 'node:sqlite';
import type { BusinessProfile, BusinessService } from './business.ts';

export const DESK_JOB_STATUSES = Object.freeze([
  'SMTP_ACCEPTED',
  'DELIVERY_QUEUED',
  'AWAITING_APPROVAL',
  'DEAD_LETTER',
  'DELIVERY_UNKNOWN',
  'RETRY_WAIT',
  'BLOCKED',
]);

const MAX_JOBS = 25;
const MAX_INBOX = 25;
const MAX_INBOX_BODY = 20_000;
const EXECUTION_ID = /^\d{1,32}$/;

export interface DeskJob {
  intake_id: string;
  service_type: string;
  queue: string;
  status: string;
  score: number;
  classification: string;
  advisory: string | null;
  model: string | null;
  model_mode: string;
  created_at: string;
  name: string;
  message: string;
  draft: string;
  execution_id: string | null;
}

export interface CapturedInboxMessage {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId: string;
}

export interface DeskSnapshot {
  business: { name: string; services: Record<string, BusinessService> };
  jobs: DeskJob[];
  inbox: CapturedInboxMessage[];
  duplicates: number;
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown, max = 512): string => {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
};

function parseRecord(value: unknown): Record<string, any> {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// The execution id is written by the capture gateway after a signed n8n
// receipt. Keeping it in SQL is what makes it survive a restart.
export function ensureCaptureTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS capture_executions (
      intake_id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
  `);
}

export function recordExecution(
  db: DatabaseSync,
  intakeId: string,
  executionId: string,
  nowMs = Date.now(),
): void {
  if (typeof intakeId !== 'string' || intakeId.length === 0) return;
  if (typeof executionId !== 'string' || !EXECUTION_ID.test(executionId)) return;
  db.prepare(
    `INSERT INTO capture_executions (intake_id, execution_id, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT(intake_id) DO UPDATE SET execution_id = excluded.execution_id`,
  ).run(intakeId, executionId, new Date(nowMs).toISOString());
}

function serviceView(services: Record<string, BusinessService>): Record<string, BusinessService> {
  const view: Record<string, BusinessService> = {};
  for (const key of Object.keys(services).sort()) {
    const service = services[key];
    view[key] = { label: service.label, queue: service.queue, review: service.review };
  }
  return view;
}

function jobFromRow(row: Record<string, any>): DeskJob {
  const envelope = parseRecord(row.raw_json);
  const payload = isRecord(envelope.payload) ? envelope.payload : {};
  const extraction = parseRecord(row.extraction_payload_json);
  const serviceType = text(payload.service_type, 64) || text(extraction.service_type, 64);
  return {
    intake_id: text(row.intake_id, 128),
    service_type: serviceType,
    queue: text(row.owner_queue, 64),
    status: text(row.status, 32),
    score: Number.isFinite(Number(row.score)) ? Number(row.score) : 0,
    classification: text(row.classification, 64),
    advisory: row.reported_classification == null ? null : text(row.reported_classification, 64),
    model: row.model == null ? null : text(row.model, 64),
    model_mode: text(row.model_mode, 32),
    created_at: text(row.received_at, 64),
    name: text(payload.name, 200),
    message: text(payload.message, 5000),
    draft: text(row.draft_template, 10_000),
    execution_id: row.execution_id == null ? null : text(row.execution_id, 32),
  };
}

function readJobs(db: DatabaseSync): DeskJob[] {
  const placeholders = DESK_JOB_STATUSES.map(() => '?').join(', ');
  const rows = db.prepare(
    `SELECT i.intake_id, i.status, i.received_at, i.raw_json,
            s.score,
            t.owner_queue,
            d.template AS draft_template,
            e.classification, e.reported_classification, e.model, e.model_mode,
            e.payload_json AS extraction_payload_json,
            c.execution_id
     FROM intake_events i
     LEFT JOIN scores s ON s.intake_id = i.intake_id
     LEFT JOIN tasks t ON t.intake_id = i.intake_id
     LEFT JOIN drafts d ON d.intake_id = i.intake_id
     LEFT JOIN extractions e ON e.extraction_id =
       (SELECT max(extraction_id) FROM extractions WHERE intake_id = i.intake_id)
     LEFT JOIN capture_executions c ON c.intake_id = i.intake_id
     WHERE i.status IN (${placeholders})
     ORDER BY i.received_at DESC, i.rowid DESC
     LIMIT ?`,
  ).all(...DESK_JOB_STATUSES, MAX_JOBS) as Record<string, any>[];
  return rows.map(jobFromRow);
}

function inboxTimestamp(value: Record<string, any>): number | null {
  for (const key of ['date', 'receivedAt', 'received_at', 'internalDate', 'timestamp']) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

// The inbox reader is a mailbox: it yields newest first. When messages carry
// a date we select the newest 25 by date; otherwise we trust that order. The
// selected window is then reversed so the desk shows oldest first.
function readInboxWindow(raw: unknown): CapturedInboxMessage[] {
  if (!Array.isArray(raw)) return [];
  const entries = raw
    .map((value, index) => {
      if (!isRecord(value)) return null;
      return {
        index,
        at: inboxTimestamp(value),
        message: {
          from: text(value.from),
          to: text(value.to),
          subject: text(value.subject),
          body: text(value.body ?? value.text, MAX_INBOX_BODY),
          messageId: text(value.messageId ?? value.message_id),
        } satisfies CapturedInboxMessage,
      };
    })
    .filter((entry): entry is { index: number; at: number | null; message: CapturedInboxMessage } => entry !== null);

  const dated = entries.some((entry) => entry.at !== null);
  const newest = dated
    ? [...entries].sort((left, right) => (right.at ?? -Infinity) - (left.at ?? -Infinity))
    : entries;
  const kept = newest.slice(0, MAX_INBOX);
  kept.sort((left, right) => {
    if (dated) return (left.at ?? 0) - (right.at ?? 0);
    return right.index - left.index;
  });
  return kept.map((entry) => entry.message);
}

export async function deskSnapshot(
  db: DatabaseSync,
  business: BusinessProfile,
  readInbox: () => Promise<any[]>,
): Promise<DeskSnapshot> {
  const jobs = readJobs(db);
  const inbox = readInboxWindow(await readInbox());
  const duplicates = Number(
    (db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'duplicate.detected'").get() as any).n,
  );
  return {
    business: { name: business.name, services: serviceView(business.services) },
    jobs,
    inbox,
    duplicates,
  };
}
