// Intake Relay v2 pilot domain.
//
// This module is deliberately separate from the legacy intake_events core.
// The legacy path keeps its published contact-wide guarantees. The v2 path
// models Contact, Request, Job and Appointment explicitly and is the only path
// used by the v2 customer route and staff inbox.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  normalizeEmail,
  normalizePhone,
  isReservedEmail,
  validateEnquiry,
} from './public/validation.js';

const SCHEMA_VERSION = '2';
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,79}$/;
const TEXT_FIELDS = {
  serviceType: 48,
  message: 4000,
  name: 120,
  contactPreference: 16,
  appointmentPreference: 500,
};
const ACTIVE_MIGRATED = new Set(['migrated']);

export interface PilotBusiness {
  name: string;
  replyTo: string;
  staffRecipient: string;
  timezone?: string;
  currency?: string;
  services: Record<string, { label: string; queue: string; review: boolean }>;
  dedupeWindowMinutes?: number;
  deliveryRecipientOverride?: string;
}

export interface SubmitInput {
  requestId: string;
  name: string;
  email: string;
  phone: string;
  serviceType: string;
  message: string;
  contactPreference?: string;
  appointmentPreference?: string;
}

export type SubmitResult =
  | { kind: 'created'; jobId: string; requestId: string; contactId: string }
  | { kind: 'replay'; jobId: string; requestId: string; contactId: string }
  | { kind: 'duplicate'; jobId: string; requestId: string; contactId: string; originalRequestId: string }
  | { kind: 'conflict'; code: string };

export interface ActionResult {
  kind: 'approved' | 'rejected' | 'closed' | 'unchanged' | 'conflict' | 'delivery_resolved';
  reason?: string;
}

export interface DeliveryTransportResult {
  outcome: 'accepted' | 'timeout' | 'retryable' | 'fatal';
  providerMessageId?: string;
}

export type DeliveryTransport = (message: {
  deliveryId: string;
  idempotencyKey: string;
  recipient: string;
  replyTo: string;
  subject: string;
  body: string;
}) => DeliveryTransportResult;

export interface PilotServiceOptions {
  db: DatabaseSync;
  business: PilotBusiness;
  now?: () => number;
  captureDir?: string;
  transport?: DeliveryTransport;
  maxAttempts?: number;
}

interface NormalizedInput extends SubmitInput {
  email: string;
  phone: string;
  contactPreference: string;
  appointmentPreference: string;
}

function iso(ms: number): string { return new Date(ms).toISOString(); }

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value as Record<string, unknown>).sort()
    .map((key) => JSON.stringify(key) + ':' + stable((value as Record<string, unknown>)[key]))
    .join(',') + '}';
}

function sha(value: unknown): string { return createHash('sha256').update(stable(value)).digest('hex'); }

function collapse(value: string): string { return value.trim().replace(/\s+/g, ' '); }

function bounded(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pilot_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  email_norm TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_norm TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_email_norm
  ON contacts(email_norm) WHERE email_norm <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_phone_norm
  ON contacts(phone_norm) WHERE phone_norm <> '';
CREATE TABLE IF NOT EXISTS contact_identifiers (
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  kind TEXT NOT NULL CHECK(kind IN ('email','phone')),
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(kind, value)
);
CREATE INDEX IF NOT EXISTS idx_contact_identifiers_contact ON contact_identifiers(contact_id);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  job_id TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  dedupe_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  service_type TEXT NOT NULL,
  intent TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'v2',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_contact_content
  ON requests(contact_id, content_hash, created_at);
CREATE TABLE IF NOT EXISTS request_aliases (
  alias_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_aliases_job ON request_aliases(job_id);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
  status TEXT NOT NULL CHECK(status IN ('awaiting_review','approved','rejected','closed','migrated')),
  version INTEGER NOT NULL DEFAULT 1,
  service_type TEXT NOT NULL,
  title TEXT NOT NULL,
  recipient TEXT NOT NULL,
  draft_subject TEXT NOT NULL,
  draft_body TEXT NOT NULL,
  rejection_reason TEXT,
  close_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  first_staff_action_at TEXT,
  approved_at TEXT,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC);
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('scheduled','completed','cancelled','no_show')),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_appointments_job ON appointments(job_id, starts_at);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','in_flight','accepted','uncertain','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  claim_token TEXT,
  claimed_at TEXT,
  provider_message_id TEXT,
  accepted_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_state ON deliveries(state, created_at);
CREATE TABLE IF NOT EXISTS job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT,
  request_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events_job ON job_events(job_id, id);
CREATE TABLE IF NOT EXISTS intake_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplied_request_id_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('duplicate','conflict')),
  job_id TEXT,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS migration_map (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  request_id TEXT NOT NULL REFERENCES requests(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  migrated_at TEXT NOT NULL,
  PRIMARY KEY(source, source_id)
);
`;

export function openPilotDatabase(filename = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys = ON');
  if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  db.prepare(
    'INSERT INTO pilot_schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run('schema_version', SCHEMA_VERSION);
  return db;
}


function backfillContactIdentifiers(db: DatabaseSync): void {
  const insert = db.prepare('INSERT OR IGNORE INTO contact_identifiers(contact_id, kind, value, created_at) VALUES (?, ?, ?, ?)');
  const contacts = db.prepare('SELECT id, email_norm, phone_norm, created_at FROM contacts').all() as any[];
  for (const contact of contacts) {
    if (contact.email_norm) insert.run(String(contact.id), 'email', String(contact.email_norm), String(contact.created_at));
    if (contact.phone_norm) insert.run(String(contact.id), 'phone', String(contact.phone_norm), String(contact.created_at));
  }
  const requests = db.prepare('SELECT contact_id, payload_json, created_at FROM requests').all() as any[];
  for (const row of requests) {
    let payload: any;
    try { payload = JSON.parse(String(row.payload_json)); } catch { continue; }
    const email = normalizeEmail(payload?.email); const phone = normalizePhone(payload?.phone);
    if (email) insert.run(String(row.contact_id), 'email', email, String(row.created_at));
    if (phone) insert.run(String(row.contact_id), 'phone', phone, String(row.created_at));
  }
}

function addEvent(
  db: DatabaseSync,
  at: string,
  actor: string,
  action: string,
  details: Record<string, unknown>,
  jobId?: string,
  requestId?: string,
): void {
  db.prepare(
    'INSERT INTO job_events(job_id, request_id, actor, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(jobId ?? null, requestId ?? null, bounded(actor, 80) || 'system', action, JSON.stringify(details), at);
}

function readContact(db: DatabaseSync, id: string): any {
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as any;
}

function normalizeInput(input: any, service: PilotBusiness): { value?: NormalizedInput; errors?: Record<string, string> } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { errors: { form: 'Enter your enquiry details.' } };
  }
  const allowed = new Set(['requestId', 'name', 'email', 'phone', 'serviceType', 'message', 'contactPreference', 'appointmentPreference']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { errors: { form: 'The enquiry contains an unsupported field.' } };
  }
  const errors: Record<string, string> = {};
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) {
    errors.requestId = 'The request reference is not valid.';
  }
  const shared = validateEnquiry({
    name: input.name,
    email: input.email,
    phone: input.phone,
    serviceType: input.serviceType,
    message: input.message,
    contactPreference: input.contactPreference,
    appointmentPreference: input.appointmentPreference,
  }, { services: Object.keys(service.services), capture: false });
  for (const [key, message] of Object.entries(shared.errors ?? {})) errors[key] = String(message);
  if (Object.keys(errors).length > 0) return { errors };
  const normalized = shared.value!;
  return {
    value: {
      requestId: input.requestId,
      name: normalized.name,
      email: normalized.email,
      phone: normalized.phone,
      serviceType: normalized.serviceType,
      message: normalized.message,
      contactPreference: normalized.contactPreference,
      appointmentPreference: normalized.appointmentPreference,
    },
  };
}

function contentHash(input: NormalizedInput): string {
  return sha({
    name: collapse(input.name).toLocaleLowerCase('en-GB'),
    email: input.email,
    phone: input.phone,
    serviceType: input.serviceType,
    message: collapse(input.message).toLocaleLowerCase('en-GB'),
    contactPreference: input.contactPreference,
    appointmentPreference: collapse(input.appointmentPreference).toLocaleLowerCase('en-GB'),
  });
}

function dedupeHash(input: NormalizedInput): string {
  return sha({
    email: input.email,
    phone: input.phone,
    serviceType: input.serviceType,
    message: collapse(input.message).toLocaleLowerCase('en-GB'),
    appointmentPreference: collapse(input.appointmentPreference).toLocaleLowerCase('en-GB'),
  });
}

function draftFor(input: NormalizedInput, service: PilotBusiness) {
  const first = collapse(input.name).split(' ')[0] || 'there';
  const label = service.services[input.serviceType]?.label ?? input.serviceType;
  return {
    subject: `Your ${label.toLowerCase()} request`,
    body: `Hello ${first},\n\nThank you for contacting ${service.name}. We have received your request about ${label.toLowerCase()} and a member of the team will review it before replying.\n\nReference: ${input.requestId}\n\nRegards,\n${service.name}`,
  };
}

export function validatePilotBusiness(service: PilotBusiness): PilotBusiness {
  if (!service || typeof service !== 'object') throw new Error('pilot_business_required');
  if (typeof service.name !== 'string' || !service.name.trim()) throw new Error('pilot_business_name_required');
  if (!service.services || Object.keys(service.services).length === 0) throw new Error('pilot_services_required');
  for (const [key, item] of Object.entries(service.services)) {
    if (!/^[a-z0-9_-]{1,48}$/.test(key)) throw new Error('pilot_service_key_invalid');
    if (!item || typeof item.label !== 'string' || typeof item.review !== 'boolean' || typeof item.queue !== 'string') {
      throw new Error('pilot_service_invalid');
    }
  }
  const window = service.dedupeWindowMinutes ?? 30;
  if (!Number.isFinite(window) || window < 0 || window > 7 * 24 * 60) throw new Error('pilot_dedupe_window_invalid');
  return Object.freeze({
    ...service,
    dedupeWindowMinutes: window,
    services: Object.freeze(Object.fromEntries(Object.entries(service.services).map(([k, v]) => [k, Object.freeze({ ...v })]))),
  }) as PilotBusiness;
}

export function createPilotService(options: PilotServiceOptions) {
  if (!options?.db) throw new Error('pilot_database_required');
  const db = options.db;
  backfillContactIdentifiers(db);
  const business = validatePilotBusiness(options.business);
  const now = options.now ?? (() => Date.now());
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts! > 0 ? options.maxAttempts! : 3;
  if (!options.transport && !options.captureDir) throw new Error('pilot_capture_directory_required');
  let captureDir = options.captureDir;
  if (captureDir && !options.transport && business.deliveryRecipientOverride && !isReservedEmail(business.deliveryRecipientOverride)) {
    throw new Error('capture delivery override must use a .test address');
  }
  if (captureDir) mkdirSync(captureDir, { recursive: true, mode: 0o700 });
  const capturePath = (id: string) => join(captureDir!, `${id}.eml`);

  const transport: DeliveryTransport = options.transport ?? ((message) => {
    const file = capturePath(message.deliveryId);
    const body = [
      `X-Intake-Relay-Delivery: ${message.deliveryId}`,
      `X-Intake-Relay-Idempotency-Key: ${message.idempotencyKey}`,
      `From: ${business.replyTo}`,
      `To: ${message.recipient}`,
      `Reply-To: ${business.replyTo}`,
      `Subject: ${message.subject}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      message.body,
      '',
    ].join('\r\n');
    // Exclusive creation means a second attempt for the same delivery cannot
    // overwrite or add a second captured message.
    try {
      writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return { outcome: 'accepted', providerMessageId: `capture:${message.deliveryId}` };
  });

  function recordAttempt(requestId: string, kind: 'duplicate' | 'conflict', jobId: string | null, detail: string, at: string): void {
    db.prepare(
      'INSERT INTO intake_attempts(supplied_request_id_hash, kind, job_id, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(sha(`request:${requestId}`), kind, jobId, detail, at);
  }

  function submit(rawInput: SubmitInput): SubmitResult {
    const normalized = normalizeInput(rawInput, business);
    if (!normalized.value) throw Object.assign(new Error('validation_failed'), { code: 'VALIDATION_FAILED', errors: normalized.errors });
    const input = normalized.value;
    const atMs = now();
    const at = iso(atMs);
    const hash = contentHash(input);
    const fingerprint = dedupeHash(input);

    return transaction(db, () => {
      const old = db.prepare('SELECT * FROM requests WHERE id = ?').get(input.requestId) as any;
      if (old) {
        if (String(old.content_hash) === hash) {
          addEvent(db, at, 'system:intake', 'request.replayed', { request_id: old.id }, String(old.job_id), String(old.id));
          return { kind: 'replay', jobId: String(old.job_id), requestId: String(old.id), contactId: String(old.contact_id) };
        }
        recordAttempt(input.requestId, 'conflict', String(old.job_id), 'REQUEST_ID_REUSED', at);
        return { kind: 'conflict', code: 'REQUEST_ID_REUSED' };
      }
      const alias = db.prepare('SELECT * FROM request_aliases WHERE alias_id = ?').get(input.requestId) as any;
      if (alias) {
        if (String(alias.content_hash) === hash) {
          const owner = db.prepare('SELECT contact_id FROM requests WHERE id = ?').get(String(alias.request_id)) as any;
          return { kind: 'replay', jobId: String(alias.job_id), requestId: String(alias.request_id), contactId: String(owner?.contact_id ?? '') };
        }
        recordAttempt(input.requestId, 'conflict', String(alias.job_id), 'REQUEST_ID_REUSED', at);
        return { kind: 'conflict', code: 'REQUEST_ID_REUSED' };
      }

      const emailOwner = input.email ? db.prepare("SELECT contact_id FROM contact_identifiers WHERE kind = 'email' AND value = ?").get(input.email) as any : undefined;
      const phoneOwner = input.phone ? db.prepare("SELECT contact_id FROM contact_identifiers WHERE kind = 'phone' AND value = ?").get(input.phone) as any : undefined;
      const byEmail = emailOwner ? { id: String(emailOwner.contact_id) } : undefined;
      const byPhone = phoneOwner ? { id: String(phoneOwner.contact_id) } : undefined;
      if (byEmail && byPhone && byEmail.id !== byPhone.id) {
        recordAttempt(input.requestId, 'conflict', null, 'CONTACT_AMBIGUOUS', at);
        return { kind: 'conflict', code: 'CONTACT_AMBIGUOUS' };
      }
      let contact = byEmail ?? byPhone;
      let contactId: string;
      if (!contact) {
        contactId = `con_${randomUUID()}`;
        db.prepare(
          `INSERT INTO contacts(id, name, email, email_norm, phone, phone_norm, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(contactId, input.name, input.email, input.email, input.phone, input.phone, at, at);
        addEvent(db, at, 'system:intake', 'contact.created', { contact_id: contactId }, undefined, input.requestId);
      } else {
        contactId = String(contact.id);
      }
      db.prepare("INSERT OR IGNORE INTO contact_identifiers(contact_id, kind, value, created_at) VALUES (?, 'email', ?, ?)").run(contactId, input.email, at);
      db.prepare("INSERT OR IGNORE INTO contact_identifiers(contact_id, kind, value, created_at) VALUES (?, 'phone', ?, ?)").run(contactId, input.phone, at);

      const windowStart = iso(atMs - Number(business.dedupeWindowMinutes) * 60_000);
      const original = db.prepare(
        `SELECT r.id AS request_id, r.job_id AS job_id
         FROM requests r JOIN jobs j ON j.id = r.job_id
         WHERE r.contact_id = ? AND r.dedupe_hash = ? AND r.origin = 'v2'
           AND r.created_at > ? AND r.created_at <= ?
         ORDER BY r.created_at ASC LIMIT 1`,
      ).get(contactId, fingerprint, windowStart, at) as any;
      if (original) {
        recordAttempt(input.requestId, 'duplicate', String(original.job_id), 'SAME_REQUEST_IN_WINDOW', at);
        db.prepare('INSERT INTO request_aliases(alias_id, request_id, job_id, content_hash, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(input.requestId, String(original.request_id), String(original.job_id), hash, at);
        addEvent(db, at, 'system:intake', 'request.duplicate_blocked', {
          original_request_id: String(original.request_id),
        }, String(original.job_id), input.requestId);
        return {
          kind: 'duplicate', jobId: String(original.job_id), requestId: String(original.request_id),
          contactId, originalRequestId: String(original.request_id),
        };
      }

      const requestId = input.requestId;
      const jobId = `job_${randomUUID()}`;
      const draft = draftFor(input, business);
      const stored = {
        name: input.name, email: input.email, phone: input.phone,
        serviceType: input.serviceType, message: input.message,
        contactPreference: input.contactPreference, appointmentPreference: input.appointmentPreference,
      };
      db.prepare(
        `INSERT INTO requests(id, contact_id, job_id, content_hash, dedupe_hash, payload_json, service_type, intent, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'v2', ?)`,
      ).run(requestId, contactId, jobId, hash, fingerprint, JSON.stringify(stored), input.serviceType,
        business.services[input.serviceType]?.review ? 'review' : 'standard', at);
      const recipient = business.deliveryRecipientOverride || input.email;
      db.prepare(
        `INSERT INTO jobs(id, contact_id, request_id, status, version, service_type, title, recipient,
           draft_subject, draft_body, created_at, updated_at)
         VALUES (?, ?, ?, 'awaiting_review', 1, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(jobId, contactId, requestId, input.serviceType,
        business.services[input.serviceType]?.label ?? input.serviceType, recipient,
        draft.subject, draft.body, at, at);
      addEvent(db, at, 'system:intake', 'request.created', {
        request_id: requestId, contact_id: contactId, service_type: input.serviceType,
      }, jobId, requestId);
      return { kind: 'created', jobId, requestId, contactId };
    });
  }

  function getJob(jobId: string): any {
    const row = db.prepare(
      `SELECT j.*, c.name AS contact_name, c.email AS contact_email, c.phone AS contact_phone,
              c.id AS contact_id, r.payload_json
       FROM jobs j JOIN contacts c ON c.id = j.contact_id
       JOIN requests r ON r.id = j.request_id WHERE j.id = ?`,
    ).get(jobId) as any;
    if (!row) return undefined;
    const payload = JSON.parse(String(row.payload_json));
    const appointments = db.prepare(
      'SELECT id, starts_at, ends_at, status, note FROM appointments WHERE job_id = ? ORDER BY starts_at',
    ).all(jobId).map((a: any) => ({ ...a }));
    const deliveries = listDeliveries(jobId);
    const events = db.prepare(
      'SELECT id, actor, action, details_json, created_at FROM job_events WHERE job_id = ? ORDER BY id',
    ).all(jobId).map((e: any) => ({ ...e, details: JSON.parse(String(e.details_json)) }));
    return {
      id: String(row.id), requestId: String(row.request_id), serviceType: String(row.service_type),
      title: String(row.title), status: String(row.status), version: Number(row.version),
      contact: { id: String(row.contact_id), name: String(payload.name ?? row.contact_name), email: String(payload.email ?? row.contact_email), phone: String(payload.phone ?? row.contact_phone) },
      message: String(payload.message ?? ''), contactPreference: String(payload.contactPreference ?? ''),
      appointmentPreference: String(payload.appointmentPreference ?? ''),
      draft: { recipient: String(row.recipient), subject: String(row.draft_subject), body: String(row.draft_body) },
      rejectionReason: row.rejection_reason ?? null, closeReason: row.close_reason ?? null,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      firstStaffActionAt: row.first_staff_action_at ?? null, approvedAt: row.approved_at ?? null,
      closedAt: row.closed_at ?? null, appointments, deliveries, events,
    };
  }

  function listJobs(status?: string): any[] {
    const rows = status
      ? db.prepare(
          `SELECT j.id, j.contact_id, j.request_id, j.status, j.service_type, j.title, j.created_at, j.updated_at,
                  c.name AS contact_name, r.payload_json, d.state AS delivery_state
           FROM jobs j JOIN contacts c ON c.id = j.contact_id JOIN requests r ON r.id = j.request_id
           LEFT JOIN deliveries d ON d.job_id = j.id
           WHERE j.status = ? ORDER BY j.created_at DESC, j.id DESC`,
        ).all(status)
      : db.prepare(
          `SELECT j.id, j.contact_id, j.request_id, j.status, j.service_type, j.title, j.created_at, j.updated_at,
                  c.name AS contact_name, r.payload_json, d.state AS delivery_state
           FROM jobs j JOIN contacts c ON c.id = j.contact_id JOIN requests r ON r.id = j.request_id
           LEFT JOIN deliveries d ON d.job_id = j.id
           ORDER BY j.created_at DESC, j.id DESC`,
        ).all();
    return rows.map((r: any) => ({
      id: String(r.id), contactId: String(r.contact_id), requestId: String(r.request_id),
      status: String(r.status), serviceType: String(r.service_type), title: String(r.title),
      contactName: String((() => { try { return JSON.parse(String(r.payload_json)).name || r.contact_name; } catch { return r.contact_name; } })()), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      deliveryState: r.delivery_state ?? null,
    }));
  }

  function listDeliveries(jobId: string): any[] {
    return db.prepare('SELECT * FROM deliveries WHERE job_id = ? ORDER BY created_at').all(jobId).map((r: any) => ({
      id: String(r.id), state: String(r.state), recipient: String(r.recipient), subject: String(r.subject),
      attemptCount: Number(r.attempt_count), idempotencyKey: String(r.idempotency_key),
      providerMessageId: r.provider_message_id ?? null, acceptedAt: r.accepted_at ?? null,
      lastErrorCode: r.last_error_code ?? null,
    }));
  }

  function approve(jobId: string, actor: string): ActionResult {
    const at = iso(now());
    return transaction(db, () => {
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as any;
      if (!job) return { kind: 'conflict', reason: 'NOT_FOUND' };
      if (job.status === 'approved' || job.status === 'closed') return { kind: 'unchanged' };
      if (job.status !== 'awaiting_review') return { kind: 'conflict', reason: 'INVALID_STATE' };
      db.prepare(
        `UPDATE jobs SET status = 'approved', version = version + 1, updated_at = ?,
           first_staff_action_at = COALESCE(first_staff_action_at, ?), approved_at = ? WHERE id = ?`,
      ).run(at, at, at, jobId);
      const deliveryId = `del_${randomUUID()}`;
      db.prepare(
        `INSERT INTO deliveries(id, job_id, idempotency_key, recipient, subject, body, state, max_attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      ).run(deliveryId, jobId, `job:${jobId}:reply:1`, String(job.recipient),
        String(job.draft_subject), String(job.draft_body), maxAttempts, at, at);
      addEvent(db, at, actor, 'job.approved', { delivery_id: deliveryId }, jobId, String(job.request_id));
      addEvent(db, at, actor, 'delivery.queued', { delivery_id: deliveryId }, jobId, String(job.request_id));
      return { kind: 'approved' };
    });
  }

  function reject(jobId: string, reason: string, actor: string): ActionResult {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) {
      throw Object.assign(new Error('reason_required'), { code: 'REASON_REQUIRED' });
    }
    const at = iso(now());
    return transaction(db, () => {
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as any;
      if (!job) return { kind: 'conflict', reason: 'NOT_FOUND' };
      if (job.status === 'rejected') return { kind: 'unchanged' };
      if (job.status !== 'awaiting_review') return { kind: 'conflict', reason: 'INVALID_STATE' };
      db.prepare(
        `UPDATE jobs SET status = 'rejected', version = version + 1, updated_at = ?,
           first_staff_action_at = COALESCE(first_staff_action_at, ?), rejection_reason = ? WHERE id = ?`,
      ).run(at, at, reason.trim(), jobId);
      addEvent(db, at, actor, 'job.rejected', { reason: reason.trim() }, jobId, String(job.request_id));
      return { kind: 'rejected' };
    });
  }

  function closeJob(jobId: string, reason: string, actor: string): ActionResult {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) {
      throw Object.assign(new Error('reason_required'), { code: 'REASON_REQUIRED' });
    }
    const at = iso(now());
    return transaction(db, () => {
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as any;
      if (!job) return { kind: 'conflict', reason: 'NOT_FOUND' };
      if (job.status === 'closed') return { kind: 'unchanged' };
      if (job.status === 'migrated') return { kind: 'conflict', reason: 'MIGRATED_READ_ONLY' };
      if (job.status === 'awaiting_review') return { kind: 'conflict', reason: 'DECISION_REQUIRED' };
      if (job.status === 'approved') {
        const delivery = db.prepare('SELECT state FROM deliveries WHERE job_id = ?').get(jobId) as any;
        if (!delivery || !['accepted', 'failed'].includes(String(delivery.state))) return { kind: 'conflict', reason: 'DELIVERY_NOT_TERMINAL' };
      }
      db.prepare(
        `UPDATE jobs SET status = 'closed', version = version + 1, close_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?`,
      ).run(reason.trim(), at, at, jobId);
      addEvent(db, at, actor, 'job.closed', { reason: reason.trim() }, jobId, String(job.request_id));
      return { kind: 'closed' };
    });
  }

  function addAppointment(jobId: string, input: any, actor: string): ActionResult & { id?: string } {
    const startsAt = typeof input?.startsAt === 'string' ? new Date(input.startsAt) : new Date(NaN);
    const endsAt = typeof input?.endsAt === 'string' ? new Date(input.endsAt) : new Date(NaN);
    if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(endsAt.getTime()) || endsAt <= startsAt || endsAt.getTime() - startsAt.getTime() > 24 * 3600_000) {
      throw Object.assign(new Error('appointment_time_invalid'), { code: 'APPOINTMENT_TIME_INVALID' });
    }
    const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 500) : '';
    const at = iso(now());
    return transaction(db, () => {
      const job = db.prepare('SELECT status, request_id FROM jobs WHERE id = ?').get(jobId) as any;
      if (!job) return { kind: 'conflict', reason: 'NOT_FOUND' };
      if (job.status === 'closed' || job.status === 'migrated' || job.status === 'rejected') return { kind: 'conflict', reason: 'INVALID_STATE' };
      const id = `apt_${randomUUID()}`;
      db.prepare(
        `INSERT INTO appointments(id, job_id, starts_at, ends_at, status, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?)`,
      ).run(id, jobId, startsAt.toISOString(), endsAt.toISOString(), note, at, at);
      addEvent(db, at, actor, 'appointment.created', { appointment_id: id, starts_at: startsAt.toISOString() }, jobId, String(job.request_id));
      return { kind: 'created', id };
    });
  }

  function claimAndDeliver(deliveryId: string): any {
    const claimToken = randomUUID();
    const claimed = transaction(db, () => {
      const at = iso(now());
      const row = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId) as any;
      if (!row) return undefined;
      if (row.state !== 'queued') return undefined;
      db.prepare(
        `UPDATE deliveries SET state = 'in_flight', attempt_count = attempt_count + 1, claim_token = ?, claimed_at = ?, updated_at = ?
         WHERE id = ? AND state = 'queued'`,
      ).run(claimToken, at, at, deliveryId);
      return { ...row, attempt_count: Number(row.attempt_count) + 1 };
    });
    if (!claimed) return undefined;
    let result: DeliveryTransportResult;
    try {
      result = transport({
        deliveryId, idempotencyKey: String(claimed.idempotency_key), recipient: String(claimed.recipient),
        replyTo: business.replyTo, subject: String(claimed.subject), body: String(claimed.body),
      });
    } catch {
      // A thrown transport may have crossed the send boundary. It is uncertain,
      // not safe to retry, until an operator reconciles it.
      result = { outcome: 'timeout' };
    }
    const at = iso(now());
    transaction(db, () => {
      if (result.outcome === 'accepted') {
        db.prepare(
          `UPDATE deliveries SET state = 'accepted', provider_message_id = ?, accepted_at = ?, last_error_code = NULL, updated_at = ?
           WHERE id = ? AND state = 'in_flight' AND claim_token = ?`,
        ).run(result.providerMessageId ?? null, at, at, deliveryId, claimToken);
        db.prepare('INSERT INTO job_events(job_id, request_id, actor, action, details_json, created_at) SELECT job_id, NULL, ?, ?, ?, ? FROM deliveries WHERE id = ?')
          .run('worker:delivery', 'delivery.accepted', JSON.stringify({ delivery_id: deliveryId }), at, deliveryId);
        return 'accepted';
      }
      if (result.outcome === 'timeout') {
        db.prepare(
          `UPDATE deliveries SET state = 'uncertain', last_error_code = 'TRANSPORT_TIMEOUT', updated_at = ?
           WHERE id = ? AND state = 'in_flight' AND claim_token = ?`,
        ).run(at, deliveryId, claimToken);
        return 'uncertain';
      }
      if (result.outcome === 'retryable' && claimed.attempt_count < claimed.max_attempts) {
        db.prepare(
          `UPDATE deliveries SET state = 'queued', claim_token = NULL, claimed_at = NULL, last_error_code = 'RETRYABLE', updated_at = ?
           WHERE id = ? AND state = 'in_flight' AND claim_token = ?`,
        ).run(at, deliveryId, claimToken);
        return 'retryable';
      }
      const state = result.outcome === 'retryable' ? 'failed' : 'failed';
      db.prepare(
        `UPDATE deliveries SET state = ?, last_error_code = ?, updated_at = ? WHERE id = ? AND state = 'in_flight' AND claim_token = ?`,
      ).run(state, result.outcome === 'fatal' ? 'TRANSPORT_FATAL' : 'RETRY_EXHAUSTED', at, deliveryId, claimToken);
      return 'failed';
    });
    return result.outcome === 'accepted' ? 'accepted' : result.outcome === 'timeout' ? 'uncertain' : 'failed';
  }

  function recoverInFlight(): void {
    const at = iso(now());
    const rows = db.prepare("SELECT id, idempotency_key FROM deliveries WHERE state = 'in_flight'").all() as any[];
    for (const row of rows) {
      if (captureDir && existsSync(capturePath(String(row.id)))) {
        db.prepare(
          `UPDATE deliveries SET state = 'accepted', provider_message_id = ?, accepted_at = ?, claim_token = NULL, updated_at = ?
           WHERE id = ? AND state = 'in_flight'`,
        ).run(`capture:${row.id}`, at, at, String(row.id));
      } else {
        db.prepare(
          `UPDATE deliveries SET state = 'uncertain', last_error_code = 'PROCESS_INTERRUPTED', updated_at = ? WHERE id = ? AND state = 'in_flight'`,
        ).run(at, String(row.id));
      }
    }
  }

  function runDueDeliveries(limit = 25): { checked: number; accepted: number; uncertain: number; failed: number; retryable: number } {
    recoverInFlight();
    const rows = db.prepare("SELECT id FROM deliveries WHERE state = 'queued' ORDER BY created_at LIMIT ?").all(limit) as any[];
    const summary = { checked: 0, accepted: 0, uncertain: 0, failed: 0, retryable: 0 };
    for (const row of rows) {
      const outcome = claimAndDeliver(String(row.id));
      if (!outcome) continue;
      summary.checked += 1;
      if (outcome in summary) (summary as any)[outcome] += 1;
    }
    return summary;
  }

  function resolveDelivery(deliveryId: string, decision: 'accepted' | 'failed', note: string, actor: string): ActionResult {
    if (!note || !note.trim()) throw Object.assign(new Error('reason_required'), { code: 'REASON_REQUIRED' });
    const at = iso(now());
    return transaction(db, () => {
      const row = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId) as any;
      if (!row) return { kind: 'conflict', reason: 'NOT_FOUND' };
      if (row.state !== 'uncertain') return { kind: 'conflict', reason: 'NOT_UNCERTAIN' };
      db.prepare(
        `UPDATE deliveries SET state = ?, accepted_at = CASE WHEN ? = 'accepted' THEN ? ELSE accepted_at END,
           provider_message_id = CASE WHEN ? = 'accepted' THEN provider_message_id ELSE provider_message_id END,
           last_error_code = ?, updated_at = ? WHERE id = ?`,
      ).run(decision, decision, at, decision, `OPERATOR_${decision.toUpperCase()}`, at, deliveryId);
      addEvent(db, at, actor, 'delivery.resolved', { delivery_id: deliveryId, decision, note: note.trim().slice(0, 500) }, String(row.job_id));
      return { kind: 'delivery_resolved' };
    });
  }

  function stats(_atMs = now()): { duplicateBlocks: number; jobs: number; awaitingReview: number; deliveryAccepted: number; deliveryUncertain: number; deliveryFailed: number } {
    const count = (sql: string) => Number((db.prepare(sql).get() as any)?.n ?? 0);
    return {
      duplicateBlocks: count("SELECT COUNT(*) AS n FROM intake_attempts WHERE kind = 'duplicate'"),
      jobs: count('SELECT COUNT(*) AS n FROM jobs'),
      awaitingReview: count("SELECT COUNT(*) AS n FROM jobs WHERE status = 'awaiting_review'"),
      deliveryAccepted: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'accepted'"),
      deliveryUncertain: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'uncertain'"),
      deliveryFailed: count("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'failed'"),
    };
  }

  return {
    submit, getJob, listJobs, listDeliveries, approve, reject, closeJob,
    addAppointment, runDueDeliveries, resolveDelivery, recoverInFlight, stats,
    db, business,
  };
}

export interface MigrationReport {
  migrated: number;
  skippedBlocked: number;
  alreadyMigrated: number;
}

// Additive, in-place migration from a v1 SQLite database. Existing v1 tables
// are read only. Migrated work is archived as read-only and creates no outbox,
// delivery or approval work, so an upgrade cannot resend an old reply.
export function migrateV1Database(db: DatabaseSync): MigrationReport {
  db.exec(SCHEMA);
  backfillContactIdentifiers(db);
  const hasV1 = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intake_events'").get();
  const report: MigrationReport = { migrated: 0, skippedBlocked: 0, alreadyMigrated: 0 };
  if (!hasV1) return report;
  const rows = db.prepare('SELECT intake_id, status, raw_json, COALESCE(updated_at, received_at) AS at FROM intake_events ORDER BY received_at, intake_id').all() as any[];
  transaction(db, () => {
  for (const row of rows) {
    const sourceId = String(row.intake_id);
    if (String(row.status) === 'BLOCKED') { report.skippedBlocked += 1; continue; }
    const mapped = db.prepare("SELECT 1 FROM migration_map WHERE source = 'v1_intake' AND source_id = ?").get(sourceId);
    if (mapped) { report.alreadyMigrated += 1; continue; }
    let payload: any;
    try { payload = JSON.parse(String(row.raw_json))?.payload; } catch { payload = undefined; }
    if (!payload || typeof payload !== 'object') throw new Error(`MIGRATION_UNREPRESENTABLE:${sourceId}`);
    const name = collapse(typeof payload.name === 'string' ? payload.name : 'Legacy contact').slice(0, TEXT_FIELDS.name) || 'Legacy contact';
    const email = normalizeEmail(payload.email);
    const phone = normalizePhone(payload.phone);
    if (!email && !phone) throw new Error(`MIGRATION_UNREPRESENTABLE:${sourceId}`);
    const serviceType = 'legacy';
    const message = collapse(typeof payload.message === 'string' ? payload.message : '').slice(0, TEXT_FIELDS.message);
    const at = new Date(String(row.at ?? '')).toISOString();
      const emailOwner = email ? db.prepare("SELECT contact_id FROM contact_identifiers WHERE kind = 'email' AND value = ?").get(email) as any : undefined;
      const phoneOwner = phone ? db.prepare("SELECT contact_id FROM contact_identifiers WHERE kind = 'phone' AND value = ?").get(phone) as any : undefined;
      if (emailOwner && phoneOwner && String(emailOwner.contact_id) !== String(phoneOwner.contact_id)) throw new Error(`MIGRATION_UNREPRESENTABLE:${sourceId}`);
      const contact = (emailOwner && { id: String(emailOwner.contact_id) }) || (phoneOwner && { id: String(phoneOwner.contact_id) });
      let contactId: string;
      if (!contact) {
        contactId = `con_${randomUUID()}`;
        db.prepare(
          `INSERT INTO contacts(id, name, email, email_norm, phone, phone_norm, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(contactId, name, email, email, phone, phone, at, at);
      } else contactId = String(contact.id);
      if (email) db.prepare("INSERT OR IGNORE INTO contact_identifiers(contact_id, kind, value, created_at) VALUES (?, 'email', ?, ?)").run(contactId, email, at);
      if (phone) db.prepare("INSERT OR IGNORE INTO contact_identifiers(contact_id, kind, value, created_at) VALUES (?, 'phone', ?, ?)").run(contactId, phone, at);
      const requestId = `v1:${sourceId}`;
      const jobId = `job_v1_${sha(sourceId).slice(0, 24)}`;
      const stored = { name, email, phone, serviceType, message, contactPreference: '', appointmentPreference: '' };
      db.prepare(
        `INSERT INTO requests(id, contact_id, job_id, content_hash, dedupe_hash, payload_json, service_type, intent, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'legacy_migrated', 'v1', ?)`,
      ).run(requestId, contactId, jobId, sha(stored), sha(stored), JSON.stringify(stored), serviceType, at);
      db.prepare(
        `INSERT INTO jobs(id, contact_id, request_id, status, version, service_type, title, recipient,
           draft_subject, draft_body, created_at, updated_at)
         VALUES (?, ?, ?, 'migrated', 1, ?, 'Legacy v1 request', ?, '', '', ?, ?)`,
      ).run(jobId, contactId, requestId, serviceType, email || phone, at, at);
      db.prepare(
        `INSERT INTO migration_map(source, source_id, contact_id, request_id, job_id, migrated_at)
         VALUES ('v1_intake', ?, ?, ?, ?, ?)`,
      ).run(sourceId, contactId, requestId, jobId, iso(Date.now()));
      addEvent(db, iso(Date.now()), 'system:migration', 'v1.migrated', { source_id: sourceId }, jobId, requestId);
    report.migrated += 1;
  }
  });
  return report;
}
