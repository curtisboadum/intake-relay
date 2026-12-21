// Deterministic CRM sync: durable local events first, optional signed localhost handoff.
import type { DatabaseSync } from 'node:sqlite';
import { signPost } from './signed_post.ts';
import { digest, hashHex, insertAudit, nowIso, transaction } from '../db.ts';

export interface EventEnvelope {
  event_id: string;
  event_type: 'lead.created' | 'lead.qualified' | 'quote.requested';
  schema_version: '1.0';
  occurred_at: string;
  correlation_id: string;
  idempotency_key: string;
  producer: 'intake-relay';
  payload: {
    lead_id: string;
    name: string;
    email: string;
    phone: string;
    company: string;
    source: string;
    service_type: string;
    score: number;
    label: string;
  };
}

export interface CrmSyncOptions {
  mode?: 'dry_run' | 'signed_webhook';
  url?: string;
  secret?: Buffer;
  allowSigned?: boolean;
  nowMs?: number;
  timeoutMs?: number;
}

export interface CrmSyncResult {
  ok: boolean;
  status: string;
  events: EventEnvelope[];
}

interface LeadContext {
  intakeId: string;
  status: string;
  correlationId: string;
  occurredAt: string;
  consent: boolean;
  lead: {
    name: string;
    email: string;
    phone: string;
    company: string;
    source: string;
    service_type: string;
  };
  score: number;
  label: string;
}

interface Claim {
  status: string;
  externalId: string | null;
  payloadHash: string | null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function normalizeEmail(value: unknown): string {
  return text(value).toLowerCase();
}

function normalizePhone(value: unknown): string {
  const raw = text(value);
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const international = raw.startsWith('+') || raw.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return international ? `+${digits}` : digits;
}

function identityKey(value: {
  name?: unknown;
  company?: unknown;
  service_type?: unknown;
  email?: unknown;
  phone?: unknown;
}): string {
  return JSON.stringify([
    text(value.name).toLowerCase().replace(/\s+/g, ' '),
    text(value.company).toLowerCase().replace(/\s+/g, ' '),
    text(value.service_type).toLowerCase().replace(/\s+/g, ' '),
    normalizeEmail(value.email),
    normalizePhone(value.phone),
  ]);
}

function ensureTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS crm_leads (
      lead_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      company TEXT NOT NULL,
      source TEXT NOT NULL,
      service_type TEXT NOT NULL,
      score REAL NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('created','qualified')),
      updated_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_leads_email ON crm_leads(email);
    CREATE INDEX IF NOT EXISTS idx_crm_leads_phone ON crm_leads(phone);
    CREATE TABLE IF NOT EXISTS crm_events (
      event_id TEXT PRIMARY KEY,
      intake_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(intake_id, event_type),
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
  `);
}

function readContext(db: DatabaseSync, intakeId: string): LeadContext | null {
  const row = db.prepare(
    'SELECT status, raw_json, correlation_id, received_at FROM intake_events WHERE intake_id = ?',
  ).get(intakeId) as any;
  if (!row) return null;
  let envelope: any = {};
  try { envelope = JSON.parse(String(row.raw_json ?? '{}')); } catch { envelope = {}; }
  const payload = envelope && typeof envelope.payload === 'object' && envelope.payload ? envelope.payload : {};
  const scoreRow = db.prepare('SELECT score, label FROM scores WHERE intake_id = ?').get(intakeId) as any;
  const occurred = new Date(String(row.received_at));
  const correlationId = text(row.correlation_id) || `corr_${hashHex(intakeId).slice(0, 16)}`;
  return {
    intakeId,
    status: text(row.status),
    correlationId,
    occurredAt: Number.isNaN(occurred.getTime()) ? new Date(0).toISOString() : occurred.toISOString(),
    consent: payload.consent === true,
    lead: {
      name: text(payload.name),
      email: normalizeEmail(payload.email),
      phone: normalizePhone(payload.phone),
      company: text(payload.company),
      source: text(payload.source),
      service_type: text(payload.service_type),
    },
    score: scoreRow ? Number(scoreRow.score) : 0,
    label: scoreRow ? text(scoreRow.label) : 'unknown',
  };
}

function buildEvent(ctx: LeadContext, eventType: EventEnvelope['event_type']): EventEnvelope {
  return {
    event_id: `evt_${hashHex(`crm:event:${eventType}:${ctx.intakeId}`).slice(0, 32)}`,
    event_type: eventType,
    schema_version: '1.0',
    occurred_at: ctx.occurredAt,
    correlation_id: ctx.correlationId,
    idempotency_key: `idem_${hashHex(`crm:idempotency:${eventType}:${ctx.intakeId}`).slice(0, 32)}`,
    producer: 'intake-relay',
    payload: {
      lead_id: `lead_${hashHex(`crm:lead:${ctx.intakeId}`).slice(0, 16)}`,
      name: ctx.lead.name,
      email: ctx.lead.email,
      phone: ctx.lead.phone,
      company: ctx.lead.company,
      source: ctx.lead.source,
      service_type: ctx.lead.service_type,
      score: ctx.score,
      label: ctx.label,
    },
  };
}

function storedEvents(db: DatabaseSync, intakeId: string): EventEnvelope[] {
  const rows = db.prepare(
    'SELECT payload_json FROM crm_events WHERE intake_id = ? ORDER BY rowid',
  ).all(intakeId) as any[];
  return rows.map((row) => JSON.parse(String(row.payload_json)));
}

function persistEvents(
  db: DatabaseSync,
  intakeId: string,
  events: EventEnvelope[],
  nowMs: number,
): EventEnvelope[] {
  const insert = db.prepare(
    `INSERT INTO crm_events (event_id, intake_id, event_type, payload_json, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(intake_id, event_type) DO NOTHING`,
  );
  for (const event of events) {
    insert.run(event.event_id, intakeId, event.event_type, JSON.stringify(event), event.idempotency_key, nowIso(nowMs));
  }
  return storedEvents(db, intakeId);
}

function createLead(db: DatabaseSync, ctx: LeadContext, nowMs: number): void {
  db.prepare(
    `INSERT INTO crm_leads
     (lead_id, intake_id, name, email, phone, company, source, service_type, score, label, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?)
     ON CONFLICT(intake_id) DO NOTHING`,
  ).run(
    `lead_${hashHex(`crm:lead:${ctx.intakeId}`).slice(0, 16)}`,
    ctx.intakeId,
    ctx.lead.name,
    ctx.lead.email,
    ctx.lead.phone,
    ctx.lead.company,
    ctx.lead.source,
    ctx.lead.service_type,
    ctx.score,
    ctx.label,
    nowIso(nowMs),
  );
}

function qualifyLead(db: DatabaseSync, intakeId: string, nowMs: number): void {
  db.prepare("UPDATE crm_leads SET status = 'qualified', updated_at = ? WHERE intake_id = ?")
    .run(nowIso(nowMs), intakeId);
}

function audit(
  db: DatabaseSync,
  intakeId: string,
  action: string,
  details: Record<string, unknown>,
  nowMs: number,
): void {
  insertAudit(db, {
    intakeId,
    actor: 'system:crm',
    action,
    beforeHash: digest({ intake_id: intakeId, action }),
    afterHash: digest({ intake_id: intakeId, action, details }),
    details,
    nowMs,
  });
}

function blockedResult(
  db: DatabaseSync,
  intakeId: string,
  reason: string,
  mode: string,
  nowMs: number,
): CrmSyncResult {
  if (db.prepare('SELECT 1 AS found FROM intake_events WHERE intake_id = ?').get(intakeId)) {
    audit(db, intakeId, 'crm.sync.blocked', { mode, reason_code: reason }, nowMs);
  }
  return { ok: false, status: 'BLOCKED', events: [] };
}

function readClaim(db: DatabaseSync, intakeId: string, sink: string): Claim | null {
  const row = db.prepare(
    'SELECT status, external_id, last_payload_hash FROM crm_sync WHERE intake_id = ? AND sink = ?',
  ).get(intakeId, sink) as any;
  if (!row) return null;
  return {
    status: text(row.status),
    externalId: row.external_id == null ? null : String(row.external_id),
    payloadHash: row.last_payload_hash == null ? null : String(row.last_payload_hash),
  };
}

function claimResult(db: DatabaseSync, intakeId: string, claim: Claim, payloadHash: string): CrmSyncResult {
  const events = storedEvents(db, intakeId);
  if (claim.payloadHash && claim.payloadHash !== payloadHash) {
    return { ok: false, status: 'UNKNOWN', events };
  }
  if (claim.status === 'SYNCED') return { ok: true, status: 'SYNCED', events };
  if (claim.status === 'DRY_RUN') return { ok: true, status: 'DRY_RUN', events };
  if (claim.status === 'CONFLICT') return { ok: false, status: 'CONFLICT', events };
  return { ok: false, status: 'UNKNOWN', events };
}

function findConflict(
  db: DatabaseSync,
  intakeId: string,
  lead: LeadContext['lead'],
): { scopes: string[] } | null {
  const rows = db.prepare(
    `SELECT name, company, service_type, email, phone FROM crm_leads
     WHERE intake_id <> ? AND ((email <> '' AND email = ?) OR (phone <> '' AND phone = ?))`,
  ).all(intakeId, lead.email, lead.phone) as any[];
  const identity = identityKey(lead);
  const differing = rows.filter((row) => identityKey(row) !== identity);
  if (differing.length === 0) return null;
  const scopes: string[] = [];
  if (lead.email && differing.some((row) => text(row.email) === lead.email)) scopes.push('email');
  if (lead.phone && differing.some((row) => text(row.phone) === lead.phone)) scopes.push('phone');
  return { scopes };
}

function conflictResult(
  db: DatabaseSync,
  ctx: LeadContext,
  sink: string,
  scopes: string[],
  payloadHash: string,
  nowMs: number,
): CrmSyncResult {
  transaction(db, () => {
    db.prepare(
      `INSERT INTO crm_sync (intake_id, sink, status, external_id, last_payload_hash)
       VALUES (?, ?, 'CONFLICT', NULL, ?)
       ON CONFLICT(intake_id, sink) DO UPDATE SET status = 'CONFLICT', external_id = NULL`,
    ).run(ctx.intakeId, sink, payloadHash);
    db.prepare(
      `INSERT INTO dead_letters (intake_id, stage, reason_code, payload_json, created_at)
       VALUES (?, 'crm_sync', 'CRM_IDENTITY_CONFLICT', ?, ?)`,
    ).run(
      ctx.intakeId,
      JSON.stringify({
        email_hash: hashHex(ctx.lead.email).slice(0, 16),
        phone_hash: hashHex(ctx.lead.phone).slice(0, 16),
        matching_scopes: scopes,
      }),
      nowIso(nowMs),
    );
    audit(db, ctx.intakeId, 'crm.sync.conflict', {
      mode: sink,
      reason_code: 'IDENTITY_CONFLICT',
      matching_scopes: scopes,
      payload_hash: payloadHash.slice(0, 16),
    }, nowMs);
  });
  return { ok: false, status: 'CONFLICT', events: [] };
}

function runDryRun(
  db: DatabaseSync,
  ctx: LeadContext,
  events: EventEnvelope[],
  payloadHash: string,
  nowMs: number,
): CrmSyncResult {
  transaction(db, () => {
    const stored = persistEvents(db, ctx.intakeId, events, nowMs);
    createLead(db, ctx, nowMs);
    qualifyLead(db, ctx.intakeId, nowMs);
    db.prepare(
      `INSERT INTO crm_sync (intake_id, sink, status, external_id, last_payload_hash)
       VALUES (?, 'dry_run', 'DRY_RUN', NULL, ?)`,
    ).run(ctx.intakeId, payloadHash);
    audit(db, ctx.intakeId, 'crm.sync.dry_run', {
      mode: 'dry_run',
      event_count: stored.length,
      payload_hash: payloadHash.slice(0, 16),
    }, nowMs);
  });
  return { ok: true, status: 'DRY_RUN', events: storedEvents(db, ctx.intakeId) };
}

function loopbackUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/doPost$/.exec(value);
  if (!match) return null;
  const port = Number(match[1]);
  if (match[1] !== String(port) || port < 1024 || port > 65535) return null;
  return value;
}

type PostOutcome =
  | { kind: 'ok'; externalId: string }
  | { kind: 'conflict' }
  | { kind: 'unknown' };

const MAX_ACK_BYTES = 4096;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function discardBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* already consumed or closed */ }
}

async function readBoundedBody(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_ACK_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    try { await reader.cancel(); } catch { /* stream already closed */ }
    return null;
  }
}

async function postEvent(
  url: string,
  secret: Buffer,
  event: EventEnvelope,
  nowMs: number,
  timeoutMs: number,
): Promise<PostOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const signed = signPost(JSON.stringify(event), secret, nowMs);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status === 409) {
      await discardBody(response);
      return { kind: 'conflict' };
    }
    if (response.status < 200 || response.status >= 300) {
      await discardBody(response);
      return { kind: 'unknown' };
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.split(';')[0].trim() !== 'application/json') {
      await discardBody(response);
      return { kind: 'unknown' };
    }
    const bodyText = await readBoundedBody(response);
    if (bodyText === null) return { kind: 'unknown' };
    let acknowledgement: any;
    try { acknowledgement = JSON.parse(bodyText); } catch { return { kind: 'unknown' }; }
    if (!acknowledgement || typeof acknowledgement !== 'object' || Array.isArray(acknowledgement)) {
      return { kind: 'unknown' };
    }
    const keys = Object.keys(acknowledgement);
    if (keys.length !== 3 || !keys.every((key) => key === 'ok' || key === 'event_id' || key === 'external_id')) {
      return { kind: 'unknown' };
    }
    if (acknowledgement.ok !== true) return { kind: 'unknown' };
    if (acknowledgement.event_id !== event.event_id) return { kind: 'unknown' };
    const externalId = acknowledgement.external_id;
    if (typeof externalId !== 'string' || !OPAQUE_ID.test(externalId)) return { kind: 'unknown' };
    return { kind: 'ok', externalId };
  } catch {
    return { kind: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

export async function syncCrm(
  db: DatabaseSync,
  intakeId: string,
  options: CrmSyncOptions = {},
): Promise<CrmSyncResult> {
  const nowMs = Number.isSafeInteger(options.nowMs) && (options.nowMs as number) > 0
    ? (options.nowMs as number)
    : Date.now();
  const mode = options.mode === 'signed_webhook' ? 'signed_webhook' : 'dry_run';
  ensureTables(db);
  const ctx = readContext(db, intakeId);
  if (!ctx) return blockedResult(db, intakeId, 'INTAKE_NOT_FOUND', mode, nowMs);
  if (ctx.status !== 'DELIVERED_TEST') {
    return blockedResult(db, intakeId, 'INTAKE_NOT_DELIVERED_TEST', mode, nowMs);
  }
  if (!ctx.consent) return blockedResult(db, intakeId, 'CONSENT_REQUIRED', mode, nowMs);

  const events = [buildEvent(ctx, 'lead.created'), buildEvent(ctx, 'lead.qualified')];
  const payloadHash = hashHex(JSON.stringify(events));
  const existing = readClaim(db, intakeId, mode);
  if (existing) return claimResult(db, intakeId, existing, payloadHash);

  const conflict = findConflict(db, intakeId, ctx.lead);
  if (conflict) return conflictResult(db, ctx, mode, conflict.scopes, payloadHash, nowMs);

  if (mode === 'dry_run') return runDryRun(db, ctx, events, payloadHash, nowMs);

  if (options.allowSigned !== true) {
    return blockedResult(db, intakeId, 'SIGNED_NOT_ALLOWED', mode, nowMs);
  }
  const secret = options.secret;
  if (!Buffer.isBuffer(secret) || secret.length < 32) {
    return blockedResult(db, intakeId, 'INVALID_SECRET', mode, nowMs);
  }
  const endpoint = loopbackUrl(options.url);
  if (!endpoint) return blockedResult(db, intakeId, 'INVALID_URL', mode, nowMs);

  transaction(db, () => {
    db.prepare(
      `INSERT INTO crm_sync (intake_id, sink, status, external_id, last_payload_hash)
       VALUES (?, 'signed_webhook', 'PENDING', NULL, ?)`,
    ).run(intakeId, payloadHash);
    persistEvents(db, intakeId, events, nowMs);
    audit(db, intakeId, 'crm.sync.claimed', {
      mode,
      event_count: events.length,
      payload_hash: payloadHash.slice(0, 16),
    }, nowMs);
  });

  const timeoutMs = Number.isInteger(options.timeoutMs) && (options.timeoutMs as number) > 0
    ? Math.min(options.timeoutMs as number, 30000)
    : 5000;
  const markUnknown = (): CrmSyncResult => {
    transaction(db, () => {
      db.prepare("UPDATE crm_sync SET status = 'UNKNOWN' WHERE intake_id = ? AND sink = 'signed_webhook'")
        .run(intakeId);
      audit(db, intakeId, 'crm.sync.unknown', {
        mode,
        outcome: 'UNCONFIRMED',
        payload_hash: payloadHash.slice(0, 16),
      }, nowMs);
    });
    return { ok: false, status: 'UNKNOWN', events: storedEvents(db, intakeId) };
  };
  let externalId = '';
  for (const event of events) {
    const outcome = await postEvent(endpoint, secret, event, nowMs, timeoutMs);
    if (outcome.kind === 'conflict') {
      transaction(db, () => {
        db.prepare("UPDATE crm_sync SET status = 'CONFLICT' WHERE intake_id = ? AND sink = 'signed_webhook'")
          .run(intakeId);
        audit(db, intakeId, 'crm.sync.conflict', {
          mode,
          reason_code: 'ENDPOINT_CONFLICT',
          payload_hash: payloadHash.slice(0, 16),
        }, nowMs);
      });
      return { ok: false, status: 'CONFLICT', events: storedEvents(db, intakeId) };
    }
    if (outcome.kind === 'unknown') return markUnknown();
    if (externalId !== '' && outcome.externalId !== externalId) return markUnknown();
    externalId = outcome.externalId;
  }

  transaction(db, () => {
    db.prepare(
      "UPDATE crm_sync SET status = 'SYNCED', external_id = ? WHERE intake_id = ? AND sink = 'signed_webhook'",
    ).run(externalId, intakeId);
    createLead(db, ctx, nowMs);
    qualifyLead(db, intakeId, nowMs);
    audit(db, intakeId, 'crm.sync.synced', {
      mode,
      event_count: events.length,
      payload_hash: payloadHash.slice(0, 16),
      external_id_present: true,
    }, nowMs);
  });
  return { ok: true, status: 'SYNCED', events: storedEvents(db, intakeId) };
}

// Deterministic outbound quote event for an approved handoff. A quote needs
// consent, an allowed delivery status, the persisted rules classification,
// and a human approval together. Model-reported classification is never read.
export function buildQuoteRequestedEvent(db: DatabaseSync, intakeId: string): EventEnvelope | null {
  const ctx = readContext(db, intakeId);
  if (!ctx || !ctx.consent) return null;
  if (ctx.status !== 'DELIVERY_QUEUED' && ctx.status !== 'DELIVERED_TEST') return null;
  const extraction = db.prepare(
    'SELECT classification FROM extractions WHERE intake_id = ? ORDER BY extraction_id DESC LIMIT 1',
  ).get(intakeId) as any;
  if (!extraction || text(extraction.classification) !== 'QUOTE_REQUEST') return null;
  const approval = db.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(intakeId) as any;
  if (!approval || text(approval.status) !== 'approved') return null;
  return buildEvent(ctx, 'quote.requested');
}
