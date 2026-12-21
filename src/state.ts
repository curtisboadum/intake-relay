// IR-03 durable Intake Relay core: validate, dedupe, extract, score, approve,
// queue and deliver in test mode. Node built-ins only.
import type { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  validateEnvelope,
  validateModelOutput,
  loadContract,
} from './contract.ts';
import { openDatabase, transaction, transition, insertAudit, hashHex, digest, nowIso } from './db.ts';
import { issueApproval, decideApproval } from './approval.ts';
import { queueOutbox, deliverOutbox, reconcileOutbox } from './outbox.ts';
import type { OutboxRuntime } from './outbox.ts';

export interface ReceiveResult {
  intake_id: string;
  status: string;
  duplicate: boolean;
  approval_token?: string;
  model_mode?: string;
  reason_code?: string;
}

export interface RelayResult {
  ok: boolean;
  status: string;
  attempts: number;
  next_attempt_at?: number;
  reason_code?: string;
}

export interface ReconcileEvidence {
  attempt: number;
  outcome: 'delivered' | 'not_delivered';
  observed_at: number;
}

export interface RelayOptions {
  filename?: string;
  now?: () => number;
  signingKey?: Buffer;
  extract?: (payload: any) => string;
  transport?: (job: any) => 'success' | 'timeout' | 'retryable' | 'fatal';
  maxAttempts?: number;
}

export interface Relay {
  receive(envelope: unknown): ReceiveResult;
  decide(id: string, token: string, decision: 'approved' | 'rejected'): RelayResult;
  deliver(id: string): RelayResult;
  reconcile(id: string, evidence: ReconcileEvidence): RelayResult;
  get(id: string): RelayResult;
  db: DatabaseSync;
  close(): void;
}

const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  } catch {
    return '"[unserializable]"';
  }
}

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normalizePhone(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const MAX_STORED_TEXT = 256;
const SAFE_CORRELATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function boundedText(value: unknown): string {
  const text = asString(value);
  const capped = text.length > MAX_STORED_TEXT ? `${text.slice(0, MAX_STORED_TEXT)}...` : text;
  return capped.replace(EMAIL_PATTERN, '[redacted-email]');
}

function digestToken(scope: string, value: unknown): string {
  const text = asString(value);
  return text ? `${scope}:${hashHex(`${scope}:${text}`).slice(0, 16)}` : '';
}

function sanitizeCorrelation(value: unknown): string {
  const text = asString(value);
  if (!text) return '';
  return SAFE_CORRELATION.test(text) ? text : `corr_${hashHex(text).slice(0, 16)}`;
}

function sanitizeEnvelopeForStorage(envelope: unknown, source: string, correlationId: string): string {
  const env = isObject(envelope) ? envelope : {};
  const payload = isObject(env.payload) ? env.payload : {};
  return safeJson({
    event_id: boundedText(env.event_id),
    event_type: boundedText(env.event_type),
    schema_version: boundedText(env.schema_version),
    occurred_at: boundedText(env.occurred_at),
    correlation_id: correlationId,
    idempotency_key: digestToken('idempotency_key', env.idempotency_key),
    producer: boundedText(env.producer),
    payload: {
      name: boundedText(payload.name),
      email: digestToken('email', normalizeEmail(payload.email)),
      phone: digestToken('phone', normalizePhone(payload.phone)),
      company: boundedText(payload.company),
      source,
      service_type: boundedText(payload.service_type),
      message: boundedText(payload.message),
      urgency: boundedText(payload.urgency),
      consent: payload.consent === true,
    },
  });
}

function requiresApproval(lead: Record<string, any>): boolean {
  // Policy is derived from the validated enquiry, never from caller flags.
  const text = `${asString(lead.service_type)} ${asString(lead.message)}`;
  return /quote|quotation|estimate|draft/i.test(text);
}

export function defaultExtract(payload: Record<string, any>): string {
  const serviceType = asString(payload.service_type) || 'general_enquiry';
  const message = asString(payload.message).trim();
  return JSON.stringify({
    service_type: serviceType,
    urgency: asString(payload.urgency) || 'normal',
    location: null,
    summary: message.slice(0, 160) || `${serviceType} enquiry`,
    confidence: 0.6,
    model_mode: 'rules',
  });
}

function fallbackExtraction(payload: Record<string, any>): Record<string, any> {
  const serviceType = asString(payload.service_type) || 'general_enquiry';
  const message = asString(payload.message).trim();
  return {
    service_type: serviceType,
    urgency: asString(payload.urgency) || 'normal',
    location: null,
    summary: message.slice(0, 160) || `${serviceType} enquiry`,
    confidence: 0,
    model_mode: 'fallback',
  };
}

function extractIntake(
  lead: Record<string, any>,
  extract: (payload: any) => string,
): { payload: Record<string, any>; schemaOk: boolean; fallbackReason: string | null; latencyMs: number } {
  const started = process.hrtime.bigint();
  let raw: unknown;
  try {
    raw = extract(structuredClone(lead));
  } catch {
    raw = undefined;
  }
  const check = validateModelOutput(raw, loadContract());
  const latencyMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - started) / 1_000_000));

  if (!check.ok || typeof raw !== 'string') {
    return {
      payload: fallbackExtraction(lead),
      schemaOk: false,
      fallbackReason: check.errors[0]?.code ?? 'invalid_model_output',
      latencyMs,
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      payload: fallbackExtraction(lead),
      schemaOk: false,
      fallbackReason: 'invalid_model_json',
      latencyMs,
    };
  }
  // Keep only contract-validated extraction fields; strip anything else.
  const payload = {
    service_type: parsed.service_type,
    urgency: parsed.urgency,
    location: parsed.location,
    summary: parsed.summary,
    confidence: parsed.confidence,
    model_mode: parsed.model_mode,
  };
  return { payload, schemaOk: true, fallbackReason: null, latencyMs };
}

export interface ScoreResult {
  score: number;
  label: string;
  breakdown: Record<string, unknown>;
}

export function scoreIntake(payload: Record<string, any>): ScoreResult {
  // Deterministic lead-based scoring; model extraction never changes thresholds.
  let score = 0;
  const factors: Record<string, number> = {};
  const service = asString(payload.service_type).toLowerCase();
  const message = asString(payload.message);
  const urgency = asString(payload.urgency).toLowerCase();
  const source = asString(payload.source);

  if (urgency === 'high' || urgency === 'urgent' || urgency === 'emergency') {
    score += 30;
    factors.urgency = 30;
  }
  if (/emergency|leak|burst|flood|no heating|not working/.test(service) || /leak|burst|flood|emergency/.test(message.toLowerCase())) {
    score += 25;
    factors.risk = 25;
  }
  if (/quote|quotation|estimate|replacement/.test(`${service} ${message.toLowerCase()}`)) {
    score += 20;
    factors.quote_intent = 20;
  }
  if (message.trim().length >= 40) {
    score += 10;
    factors.detail = 10;
  }
  if (source === 'website_form' || source === 'partner_webhook') {
    score += 5;
    factors.source = 5;
  }
  score = Math.min(100, score);
  const label = score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
  return { score, label, breakdown: { factors, deterministic: true } };
}

function draftPayload(db: DatabaseSync, intakeId: string, nowMs: number): Record<string, unknown> {
  const intake = db.prepare('SELECT raw_json FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
  const extraction = db.prepare(
    'SELECT payload_json FROM extractions WHERE intake_id = ? ORDER BY extraction_id DESC LIMIT 1',
  ).get(intakeId) as any;
  const scoreRow = db.prepare('SELECT score, label FROM scores WHERE intake_id = ?').get(intakeId) as any;
  let lead: Record<string, any> = {};
  try { lead = JSON.parse(intake?.raw_json ?? '{}')?.payload ?? {}; } catch { lead = {}; }
  let extracted: Record<string, any> = {};
  try { extracted = JSON.parse(extraction?.payload_json ?? '{}'); } catch { extracted = {}; }
  return {
    intake_id: intakeId,
    service_type: asString(lead.service_type),
    urgency: asString(extracted.urgency) || asString(lead.urgency) || 'normal',
    summary: asString(extracted.summary),
    score: scoreRow ? Number(scoreRow.score) : 0,
    label: scoreRow ? String(scoreRow.label) : 'low',
    generated_at: nowIso(nowMs),
  };
}

function intakeAttempts(db: DatabaseSync, intakeId: string): number {
  const row = db.prepare('SELECT attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  return row ? Number(row.attempt_count) : 0;
}

export function createRelay(options: RelayOptions = {}): Relay {
  const db = openDatabase(options.filename ?? ':memory:');
  const now = options.now ?? (() => Date.now());
  const signingKey = options.signingKey ?? randomBytes(32);
  const extract = options.extract ?? defaultExtract;
  const transport = options.transport ?? (() => 'success' as const);
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && (options.maxAttempts as number) > 0 ? (options.maxAttempts as number) : 3;
  const runtime: OutboxRuntime = { db, now, transport, maxAttempts };

  function blockInvalid(envelope: unknown, rawHash: string, nowMs: number): ReceiveResult {
    const env = isObject(envelope) ? envelope : {};
    const payload = isObject(env.payload) ? env.payload : {};
    const intakeId = `int_${randomUUID()}`;
    const at = nowIso(nowMs);
    const rawSource = asString(payload.source);
    const source = loadContract().allowed_sources.includes(rawSource) ? rawSource : 'invalid';
    const correlationId = sanitizeCorrelation(env.correlation_id);
    const storedJson = sanitizeEnvelopeForStorage(envelope, source, correlationId);
    const rawIdemKey = asString(env.idempotency_key);
    const storedIdemKey = rawIdemKey ? hashHex(`idempotency_key:${rawIdemKey}`) : '';
    transaction(db, () => {
      db.prepare(
        `INSERT INTO intake_events
         (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
          correlation_id, requires_approval, reason_code, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?, 1, NULL, ?)`,
      ).run(
        intakeId,
        boundedText(env.event_id),
        storedIdemKey,
        at,
        source,
        storedJson,
        rawHash,
        /^[0-9A-Za-z.]{1,32}$/.test(asString(env.schema_version)) ? asString(env.schema_version) : loadContract().version,
        correlationId,
        at,
      );
      insertAudit(db, {
        intakeId,
        actor: 'system:ingest',
        action: 'intake.received',
        beforeHash: digest({ intake_id: intakeId, status: 'NONE' }),
        afterHash: digest({ intake_id: intakeId, status: 'RECEIVED', at }),
        details: { source, reason_code: 'VALIDATION_FAILED', raw_hash: rawHash.slice(0, 16) },
        nowMs,
      });
      transition(db, intakeId, {
        from: 'RECEIVED',
        to: 'BLOCKED',
        event: 'validation.failed',
        reason: 'VALIDATION_FAILED',
        reasonCode: 'VALIDATION_FAILED',
        actor: 'system:ingest',
        nowMs,
      });
    });
    return { intake_id: intakeId, status: 'BLOCKED', duplicate: false, reason_code: 'VALIDATION_FAILED' };
  }

  return {
    db,

    receive(envelope: unknown): ReceiveResult {
      const nowMs = now();
      const rawJson = safeJson(envelope);
      const rawHash = hashHex(rawJson);
      let validation;
      try {
        validation = validateEnvelope(envelope, loadContract());
      } catch {
        validation = { ok: false, errors: [{ code: 'invalid_input', path: '$' }] };
      }
      if (!validation.ok) {
        return blockInvalid(envelope, rawHash, nowMs);
      }

      const env = envelope as Record<string, any>;
      const lead = env.payload as Record<string, any>;
      const email = normalizeEmail(lead.email);
      const phone = normalizePhone(lead.phone);
      const identifiers: { scope: string; key: string }[] = [
        { scope: 'event_id', key: hashHex(`event_id:${asString(env.event_id)}`) },
        { scope: 'idempotency_key', key: hashHex(`idempotency_key:${asString(env.idempotency_key)}`) },
      ];
      if (email) identifiers.push({ scope: 'email', key: hashHex(`email:${email}`) });
      if (phone) identifiers.push({ scope: 'phone', key: hashHex(`phone:${phone}`) });
      const needsApproval = requiresApproval(lead);
      const at = nowIso(nowMs);

      return transaction(db, (): ReceiveResult => {
        const matched = new Set<string>();
        for (const id of identifiers) {
          const row = db.prepare('SELECT intake_id FROM idempotency_keys WHERE scope = ? AND key = ?')
            .get(id.scope, id.key) as any;
          if (row) matched.add(String(row.intake_id));
        }
        if (matched.size > 1) {
          return { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' };
        }
        if (matched.size === 1) {
          const originalId = [...matched][0];
          const original = db.prepare('SELECT status, correlation_id, raw_json FROM intake_events WHERE intake_id = ?')
            .get(originalId) as any;
          if (!original) {
            return { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' };
          }
          let originalLead: Record<string, any> = {};
          try { originalLead = JSON.parse(original.raw_json ?? '{}')?.payload ?? {}; } catch { originalLead = {}; }
          const supplied = [
            { scope: 'email', value: email, original: normalizeEmail(originalLead.email) },
            { scope: 'phone', value: phone, original: normalizePhone(originalLead.phone) },
          ].filter((c) => c.value !== '');
          const conflicts = supplied.filter((c) => c.original && c.value !== c.original).map((c) => c.scope);
          if (conflicts.length > 0) {
            insertAudit(db, {
              intakeId: originalId,
              actor: 'system:ingest',
              action: 'identity.conflict',
              beforeHash: digest({ intake_id: originalId, status: original.status }),
              afterHash: digest({ intake_id: originalId, status: original.status, conflict: true }),
              details: { reason_code: 'IDENTITY_CONFLICT', conflicting_scopes: conflicts },
              nowMs,
            });
            return { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' };
          }
          const positiveContact = supplied.some((c) => c.original && c.value === c.original);
          for (const id of identifiers) {
            const existing = db.prepare('SELECT intake_id FROM idempotency_keys WHERE scope = ? AND key = ?')
              .get(id.scope, id.key) as any;
            if (existing) continue;
            if (id.scope === 'email' || id.scope === 'phone') {
              const contact = supplied.find((c) => c.scope === id.scope);
              if (!contact?.original || contact.value !== contact.original) continue;
            } else if (!positiveContact) {
              continue;
            }
            db.prepare(
              'INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, ?, ?, ?)',
            ).run(id.key, id.scope, originalId, at);
          }
          insertAudit(db, {
            intakeId: originalId,
            actor: 'system:ingest',
            action: 'duplicate.detected',
            beforeHash: digest({ intake_id: originalId, status: original.status }),
            afterHash: digest({ intake_id: originalId, status: original.status }),
            details: { scopes: identifiers.map((i) => i.scope) },
            nowMs,
          });
          return {
            intake_id: originalId,
            status: String(original.status),
            duplicate: true,
          };
        }

        const intakeId = `int_${randomUUID()}`;
        db.prepare(
          `INSERT INTO intake_events
           (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
            correlation_id, requires_approval, reason_code, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?, ?, NULL, ?)`,
        ).run(
          intakeId,
          asString(env.event_id),
          hashHex(`idempotency_key:${asString(env.idempotency_key)}`),
          at,
          asString(lead.source),
          rawJson,
          rawHash,
          asString(env.schema_version) || loadContract().version,
          sanitizeCorrelation(env.correlation_id),
          needsApproval ? 1 : 0,
          at,
        );
        insertAudit(db, {
          intakeId,
          actor: 'system:ingest',
          action: 'intake.received',
          beforeHash: digest({ intake_id: intakeId, status: 'NONE' }),
          afterHash: digest({ intake_id: intakeId, status: 'RECEIVED', at }),
          details: { source: asString(lead.source) },
          nowMs,
        });
        for (const id of identifiers) {
          db.prepare(
            'INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, ?, ?, ?)',
          ).run(id.key, id.scope, intakeId, at);
        }

        transition(db, intakeId, {
          from: 'RECEIVED',
          to: 'VALIDATED',
          event: 'validation.passed',
          actor: 'system:ingest',
          nowMs,
        });

        const extraction = extractIntake(lead, extract);
        db.prepare(
          `INSERT INTO extractions
           (intake_id, model_mode, model, payload_json, confidence, schema_ok, latency_ms, fallback_reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          intakeId,
          String(extraction.payload.model_mode),
          String(extraction.payload.model_mode),
          JSON.stringify(extraction.payload),
          Number(extraction.payload.confidence),
          extraction.schemaOk ? 1 : 0,
          extraction.latencyMs,
          extraction.fallbackReason,
          at,
        );
        transition(db, intakeId, {
          from: 'VALIDATED',
          to: 'EXTRACTED',
          event: 'extraction.completed',
          actor: 'system:ingest',
          nowMs,
        });
        transition(db, intakeId, {
          from: 'EXTRACTED',
          to: 'CLASSIFIED',
          event: 'classification.completed',
          actor: 'system:ingest',
          nowMs,
        });

        const score = scoreIntake(lead);
        db.prepare(
          'INSERT INTO scores (intake_id, score, label, breakdown_json, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(intakeId, score.score, score.label, JSON.stringify(score.breakdown), at);
        transition(db, intakeId, {
          from: 'CLASSIFIED',
          to: 'SCORED',
          event: 'scoring.completed',
          actor: 'system:ingest',
          nowMs,
        });

        db.prepare(
          `INSERT INTO tasks (task_id, intake_id, owner_queue, status, due_at, created_at)
           VALUES (?, ?, ?, 'OPEN', ?, ?)`,
        ).run(
          `task_${randomUUID()}`,
          intakeId,
          needsApproval ? 'quote_approval' : 'inbox',
          nowMs + 60 * 60 * 1000,
          at,
        );

        if (needsApproval) {
          transition(db, intakeId, {
            from: 'SCORED',
            to: 'AWAITING_APPROVAL',
            event: 'approval.requested',
            requiresApproval: true,
            actor: 'system:ingest',
            nowMs,
          });
          const issued = issueApproval(db, { intakeId, nowMs, signingKey });
          return {
            intake_id: intakeId,
            status: 'AWAITING_APPROVAL',
            duplicate: false,
            approval_token: issued.token,
            model_mode: String(extraction.payload.model_mode),
          };
        }

        transition(db, intakeId, {
          from: 'SCORED',
          to: 'DELIVERY_QUEUED',
          event: 'delivery.requested',
          requiresApproval: false,
          actor: 'system:ingest',
          nowMs,
        });
        queueOutbox(db, { intakeId, nowMs, payload: draftPayload(db, intakeId, nowMs) });
        return {
          intake_id: intakeId,
          status: 'DELIVERY_QUEUED',
          duplicate: false,
          model_mode: String(extraction.payload.model_mode),
        };
      });
    },

    decide(id: string, token: string, decision: 'approved' | 'rejected'): RelayResult {
      const nowMs = now();
      const result = decideApproval(db, {
        intakeId: id,
        token,
        decision,
        nowMs,
        signingKey,
        actor: 'operator:approval',
        onApproved: (txDb, intakeId) => {
          transition(txDb, intakeId, {
            from: 'APPROVED',
            to: 'DELIVERY_QUEUED',
            event: 'delivery.requested',
            actor: 'operator:approval',
            nowMs,
          });
          queueOutbox(txDb, { intakeId, nowMs, payload: draftPayload(txDb, intakeId, nowMs) });
        },
      });
      return {
        ok: result.ok,
        status: result.status,
        attempts: intakeAttempts(db, id),
        ...(result.reason_code ? { reason_code: result.reason_code } : {}),
      };
    },

    deliver(id: string): RelayResult {
      return deliverOutbox(runtime, id);
    },

    reconcile(id: string, evidence: ReconcileEvidence): RelayResult {
      return reconcileOutbox(runtime, id, evidence);
    },

    get(id: string): RelayResult {
      const intake = db.prepare('SELECT status, reason_code FROM intake_events WHERE intake_id = ?').get(id) as any;
      if (!intake) return { ok: false, status: 'NOT_FOUND', attempts: 0, reason_code: 'NOT_FOUND' };
      const outbox = db.prepare('SELECT attempt_count, next_attempt_at FROM outbox WHERE intake_id = ?').get(id) as any;
      const result: RelayResult = {
        ok: intake.status !== 'BLOCKED',
        status: String(intake.status),
        attempts: outbox ? Number(outbox.attempt_count) : 0,
      };
      if (outbox && outbox.next_attempt_at != null) result.next_attempt_at = Number(outbox.next_attempt_at);
      if (intake.reason_code) result.reason_code = String(intake.reason_code);
      return result;
    },

    close(): void {
      db.close();
    },
  };
}
