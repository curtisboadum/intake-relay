// IR-04 durable Intake Relay core: validate, dedupe, extract, score, approve,
// route, draft, queue and deliver in test mode. Node built-ins only.
import type { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  validateEnvelope,
  validateModelOutput,
  loadContract,
} from './contract.ts';
import { openDatabase, transaction, transition, insertAudit, hashHex, digest, nowIso } from './db.ts';
import { issueApproval, decideApproval } from './approval.ts';
import { queueOutbox, deliverOutbox, reconcileOutbox } from './outbox.ts';
import type { OutboxRuntime, QueueInput } from './outbox.ts';
import { createDeliverySimulator } from './adapters/delivery_sim.ts';
import { extractEnquiry, extractWithRules } from './extract.ts';
import type { ExtractEnquiryResult, ExtractOptions, RulesResult } from './extract.ts';
import { pricingIntent } from './adapters/rule_extractor.ts';
import { scoreIntake } from './score.ts';
import { validateBusiness } from './business.ts';
import type { BusinessProfile } from './business.ts';
import { isReservedMailbox } from './mail-policy.ts';

export { scoreIntake } from './score.ts';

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

// Evidence for reconciling the latest delivery attempt. `outcome` is a claim,
// not proof. For an attempt made through the local simulator it is verified
// against simulator_inbox (outbox_id, intake_id and exact reply) before any
// state change, and a missing receipt proves not_delivered only for that
// synchronous local simulator. Injected test transports have no inbox, so
// their evidence is a trusted-operator attestation, never external provider
// evidence. Attempts with no persisted transport provenance fail closed and
// stay DELIVERY_UNKNOWN.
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
  extractOptions?: ExtractOptions;
  transport?: (job: any) => 'success' | 'timeout' | 'retryable' | 'fatal';
  maxAttempts?: number;
  // Trusted admin configuration for a private single-business service. The
  // profile is validated and deep frozen before use; the mail mode selects
  // capture or the SMTP transport supplied by the trusted worker.
  business?: BusinessProfile;
  mailMode?: 'capture' | 'smtp';
}

export interface Relay {
  receive(envelope: unknown): ReceiveResult;
  receiveAsync(envelope: unknown): Promise<ReceiveResult>;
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

const SAFE_CORRELATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function sanitizeCorrelation(value: unknown): string {
  const text = asString(value);
  if (!text) return '';
  return SAFE_CORRELATION.test(text) ? text : `corr_${hashHex(text).slice(0, 16)}`;
}

// Quote, estimate, draft and now cost/pricing wording all require a human.
// Service type alone is enough: a PDF may name water_heater_quote with no body.
function requiresApproval(lead: Record<string, any>, inferredService = ''): boolean {
  const rules = extractWithRules(lead);
  const message = asString(lead.message);
  const text = `${asString(lead.service_type)} ${inferredService} ${message}`;

  // Risk is separate from routing. The same clause-level pricing policy that
  // labels the enquiry decides whether a human must see it first, so a bill
  // already paid can never switch off a new price request.
  if (pricingIntent(message).prospective) return true;

  const workRequest =
    /\b(quote|quotation|estimate|draft)\b/i.test(text) || /\bwater_heater_quote\b/i.test(text);
  if (workRequest) return true;

  // A pure billing question is a routine acknowledgement: billing queue, no
  // quote proposal and no approval.
  if (rules.classification === 'INVOICE_QUERY') return false;
  return /quote|quotation|estimate|draft|cost|pricing|price/i.test(text) || rules.classification === 'QUOTE_REQUEST';
}

export function defaultExtract(payload: Record<string, any>): string {
  // Deterministic rules are the default source of extraction.
  return JSON.stringify(extractWithRules(payload).extraction);
}

function fallbackExtraction(payload: Record<string, any>): Record<string, any> {
  const rules = extractWithRules(payload);
  return {
    ...rules.extraction,
    summary: `${rules.extraction.service_type} enquiry`,
    confidence: 0,
    model_mode: 'fallback',
  };
}

interface ExtractionRecord {
  payload: Record<string, any>;
  classification: string;
  modelMode: string;
  model: string | null;
  schemaOk: boolean;
  fallbackReason: string | null;
  latencyMs: number;
  disagreement: string[];
}

function extractIntake(
  lead: Record<string, any>,
  extract: (payload: any) => string,
): ExtractionRecord {
  const rules = extractWithRules(lead);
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
      classification: rules.classification,
      modelMode: 'fallback',
      model: 'fallback',
      schemaOk: false,
      fallbackReason: check.errors[0]?.code ?? 'invalid_model_output',
      latencyMs,
      disagreement: [],
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      payload: fallbackExtraction(lead),
      classification: rules.classification,
      modelMode: 'fallback',
      model: 'fallback',
      schemaOk: false,
      fallbackReason: 'invalid_model_json',
      latencyMs,
      disagreement: [],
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
  const disagreement: string[] = [];
  if (payload.service_type !== rules.extraction.service_type) disagreement.push('service_type');
  if (payload.urgency !== rules.extraction.urgency) disagreement.push('urgency');
  return {
    payload,
    classification: rules.classification,
    modelMode: payload.model_mode,
    model: payload.model_mode,
    schemaOk: true,
    fallbackReason: null,
    latencyMs,
    disagreement,
  };
}

function normalizeAsyncExtraction(result: ExtractEnquiryResult, rules: RulesResult): ExtractionRecord {
  const disagreement: string[] = [];
  if (result.model_mode === 'ollama') {
    if (result.extraction.service_type !== rules.extraction.service_type) disagreement.push('service_type');
    if (result.extraction.urgency !== rules.extraction.urgency) disagreement.push('urgency');
    if (result.classification !== rules.classification) disagreement.push('classification');
  }
  return {
    payload: { ...result.extraction },
    classification: result.classification,
    modelMode: result.model_mode,
    model: result.model,
    schemaOk: result.fallback_reason === null,
    fallbackReason: result.fallback_reason,
    latencyMs: result.latency_ms,
    disagreement,
  };
}

const SERVICE_LABELS: Readonly<Record<string, string>> = {
  water_heater_quote: 'water heater',
  drain_unblocking: 'drain unblocking',
  boiler_repair: 'boiler repair',
  heating_repair: 'heating repair',
  leak_repair: 'leak repair',
  general_enquiry: 'plumbing and heating',
};

function readableService(service: unknown): string {
  const key = asString(service);
  if (!Object.hasOwn(SERVICE_LABELS, key)) return 'plumbing and heating';
  const label = SERVICE_LABELS[key];
  return typeof label === 'string' ? label : 'plumbing and heating';
}

function safeFirstName(value: unknown): string {
  const token = asString(value).trim().split(/\s+/)[0] ?? '';
  const cleaned = token.normalize('NFKC').replace(/[^A-Za-z'’-]/g, '').slice(0, 40);
  if (!/^[A-Za-z][A-Za-z'’-]*$/.test(cleaned)) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

// A business deployment needs a real on-disk database, not a scratch memory
// store that would lose its identity and dedupe window on restart.
function isPersistentDatabase(filename: string): boolean {
  if (filename === ':memory:') return false;
  if (filename.startsWith('file::memory:')) return false;
  return !/(^|[?&])mode=memory(&|$)/.test(filename);
}

// One bare ASCII mailbox as the SMTP adapter writes it into a header: no
// display name, address list, padding or other whitespace, and no non-ASCII
// lookalike characters. The raw value is checked, never a trimmed copy.
const MAILBOX_LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const MAILBOX_DOMAIN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

function strictMailbox(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254) return '';
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return '';
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !MAILBOX_LOCAL.test(local) || !MAILBOX_DOMAIN.test(domain)) return '';
  return value;
}

function isTestRecipient(mailbox: string): boolean {
  const domain = mailbox.slice(mailbox.lastIndexOf('@') + 1);
  return /\.test$/i.test(domain);
}

// The submitted service field is the only routing input, checked byte for byte
// against the trusted profile. Message text never rewrites it.
function businessPolicyReason(
  lead: Record<string, any>,
  business: BusinessProfile,
  mailMode: 'capture' | 'smtp' | undefined,
): string {
  if (lead.consent !== true) return 'BUSINESS_CONSENT_REQUIRED';
  const replyEmail = strictMailbox(lead.email);
  if (!replyEmail) return 'BUSINESS_REPLY_EMAIL_REQUIRED';
  // Capture is the isolated loopback path: it may only address reserved
  // .test mailboxes, never a real recipient.
  if (mailMode === 'capture' && !isTestRecipient(replyEmail)) return 'BUSINESS_CAPTURE_RECIPIENT_REQUIRED';
  // SMTP is the live path: a reserved domain can never be delivered, so fail
  // closed here instead of queueing a dead letter that live settings reject.
  if (mailMode === 'smtp' && isReservedMailbox(replyEmail)) return 'BUSINESS_SMTP_RECIPIENT_RESERVED';
  const service = lead.service_type;
  if (typeof service !== 'string' || !Object.hasOwn(business.services, service)) return 'BUSINESS_SERVICE_UNKNOWN';
  return '';
}

function configuredService(
  business: BusinessProfile | undefined,
  serviceType: unknown,
): { label: string; queue: string; review: boolean } | undefined {
  if (!business || typeof serviceType !== 'string' || !Object.hasOwn(business.services, serviceType)) return undefined;
  return business.services[serviceType];
}

// A configured review flag and an explicitly approval-only queue are both
// mandatory gates. They add to, and never replace, the deterministic safety
// gate in requiresApproval.
function businessNeedsApproval(service: { review: boolean; queue: string } | undefined): boolean {
  return service !== undefined && (service.review === true || service.queue === 'quote_approval');
}

function routeBusinessQueue(service: { queue: string }, needsApproval: boolean): string {
  return needsApproval ? 'quote_approval' : service.queue;
}

// Template-only acknowledgement: a concise receipt with the configured
// business name and service label, a sanitised first name, and never any
// untrusted message text, price or promised time.
function buildBusinessDraft(
  lead: Record<string, any>,
  business: BusinessProfile,
  serviceLabel: string,
  classification: string,
): string {
  const firstName = safeFirstName(lead.name);
  const greeting = firstName ? `Dear ${firstName},` : 'Hello,';
  const label = serviceLabel || 'enquiry';
  const closing =
    classification === 'QUOTE_REQUEST'
      ? "We'll review your request and get back to you."
      : 'Our team will get back to you.';
  return [
    greeting,
    '',
    `Thanks for getting in touch with ${business.name}. We've received your request.`,
    '',
    `Service: ${label}`,
    '',
    closing,
  ].join('\n');
}

function normalizedContent(value: unknown): string {
  return asString(value).replace(/\s+/g, ' ').trim().toLowerCase();
}

// Keyed digest of the request content, never a raw contact. The stable business
// signing key is the salt, so keys are comparable across restarts but opaque
// outside this deployment. Effective urgency is part of the identity: the same
// words with a genuinely different urgency are a different request, while an
// omitted field and an explicit equivalent value still dedupe.
function businessContentDigest(signingKey: Buffer, lead: Record<string, any>): string {
  const encoded = JSON.stringify([
    normalizedContent(lead.email),
    normalizedContent(lead.phone),
    normalizedContent(lead.service_type),
    normalizedContent(lead.message),
    normalizedContent(extractWithRules(lead).extraction.urgency),
  ]);
  return createHmac('sha256', signingKey).update(encoded).digest('hex');
}

function storedPayload(rawJson: unknown): Record<string, any> {
  try {
    const parsed = JSON.parse(String(rawJson ?? '{}'));
    return isObject(parsed) && isObject(parsed.payload) ? parsed.payload : {};
  } catch {
    return {};
  }
}

const IDENTITY_TABLE = 'relay_identity';

// Only a keyed fingerprint is persisted. The fingerprint is stable for one key
// and useless for recovering it, so a database can prove which key owns its
// dedupe rows without storing the key itself.
function signingKeyIdentity(signingKey: Buffer): string {
  return createHmac('sha256', signingKey).update('intake-relay:signing-key-identity').digest('hex');
}

function hasIdentityTable(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(IDENTITY_TABLE) !== undefined;
}

function readIdentity(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare(`SELECT key, value FROM ${IDENTITY_TABLE}`).all() as Array<{ key: string; value: string }>;
  return new Map(rows.map((row) => [String(row.key), String(row.value)]));
}

// A nonempty database belongs to exactly one deployment identity. The check
// and the first binding run in one write transaction, so two processes cannot
// both claim an empty file, and a simulator can never quietly adopt a business
// database (or the reverse).
function bindDatabaseIdentity(
  db: DatabaseSync,
  business: BusinessProfile | undefined,
  mailMode: 'capture' | 'smtp' | undefined,
  signingKey: Buffer,
): void {
  if (!business) {
    if (hasIdentityTable(db) && readIdentity(db).get('deployment') !== 'simulator') {
      throw new Error('business_database_requires_business_mode');
    }
    return;
  }
  transaction(db, () => {
    if (!hasIdentityTable(db)) {
      const intakes = db.prepare('SELECT count(*) AS n FROM intake_events').get() as any;
      const outbox = db.prepare('SELECT count(*) AS n FROM outbox').get() as any;
      if (Number(intakes.n) > 0 || Number(outbox.n) > 0) throw new Error('database_not_business');
      db.exec(`CREATE TABLE ${IDENTITY_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      const insert = db.prepare(`INSERT INTO ${IDENTITY_TABLE} (key, value) VALUES (?, ?)`);
      insert.run('deployment', 'business');
      insert.run('business_id', business.id);
      insert.run('mail_mode', String(mailMode));
      insert.run('signing_key_id', signingKeyIdentity(signingKey));
      return;
    }
    const identity = readIdentity(db);
    if (identity.get('deployment') !== 'business') throw new Error('database_not_business');
    if (identity.get('business_id') !== business.id) throw new Error('business_profile_mismatch');
    if (identity.get('mail_mode') !== mailMode) throw new Error('business_mail_mode_mismatch');
    if (identity.get('signing_key_id') !== signingKeyIdentity(signingKey)) {
      throw new Error('business_signing_key_mismatch');
    }
  });
}

// Template-only, UK English, allowlisted service wording. It never copies the
// untrusted message and never promises an amount or a timeline.
function buildDraft(lead: Record<string, any>, rules: RulesResult): string {
  const firstName = safeFirstName(lead.name);
  const greeting = firstName ? `Dear ${firstName},` : 'Hello,';
  const service = readableService(rules.extraction.service_type);
  let detail = 'Our team will review your enquiry and contact you to discuss the next steps.';
  if (rules.classification === 'QUOTE_REQUEST') {
    detail = 'We have received your quote request and our team will review it and contact you to discuss the next steps.';
  } else if (rules.classification === 'SUPPORT') {
    detail = 'We have received your support request and our team will review it and contact you.';
  } else if (rules.classification === 'INVOICE_QUERY') {
    detail = 'We have received your billing enquiry and our team will review it and contact you.';
  } else if (rules.classification === 'PARTNER') {
    detail = 'We have received your partnership enquiry and our team will review it and contact you.';
  }
  return [
    greeting,
    '',
    `Thank you for contacting Alder & Pine Home Services about your ${service} enquiry.`,
    detail,
    '',
    'Kind regards,',
    'Alder & Pine Home Services',
  ].join('\n');
}

function serviceFamily(service: string): 'heating' | 'plumbing' | null {
  if (['boiler_repair', 'heating_repair', 'water_heater_quote'].includes(service)) return 'heating';
  if (['leak_repair', 'drain_unblocking'].includes(service)) return 'plumbing';
  return null;
}

function routeQueue(
  classification: string,
  service: string,
  score: ReturnType<typeof scoreIntake>,
  needsApproval: boolean,
): string {
  // Deterministic class, service family and score only. Model output is
  // advisory and never selects a queue.
  if (needsApproval) return 'quote_approval';
  if (classification === 'SPAM') return 'blocked';
  if (classification === 'INVOICE_QUERY') return 'billing';
  if (classification === 'PARTNER') return 'partners';
  const family = serviceFamily(service);
  if (family) return family;
  if (classification === 'SUPPORT' || score.label === 'HIGH_INTENT') return 'priority_inbox';
  return 'inbox';
}

function intakeAttempts(db: DatabaseSync, intakeId: string): number {
  const row = db.prepare('SELECT attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  return row ? Number(row.attempt_count) : 0;
}

interface IngestOutcome {
  result?: ReceiveResult;
  intakeId?: string;
}

export function createRelay(options: RelayOptions = {}): Relay {
  // Business mode is admin configuration only. It needs an explicit mail
  // mode, transport, persistent database and stable signing key before any
  // database is opened or any enquiry is read.
  const business = options.business === undefined ? undefined : validateBusiness(options.business);
  const mailMode = options.mailMode;
  if (business) {
    if (mailMode !== 'capture' && mailMode !== 'smtp') throw new Error('business_mail_mode_required');
    if (!options.filename || !isPersistentDatabase(options.filename)) throw new Error('business_database_required');
    if (!options.transport) throw new Error('business_transport_required');
    if (!options.signingKey || options.signingKey.length < 32) throw new Error('business_signing_key_required');
  } else if (mailMode !== undefined) {
    throw new Error('mail_mode_requires_business');
  }
  const signingKey = options.signingKey ?? randomBytes(32);
  const db = openDatabase(options.filename ?? ':memory:');
  try {
    bindDatabaseIdentity(db, business, mailMode, signingKey);
  } catch (error) {
    db.close();
    throw error;
  }
  const now = options.now ?? (() => Date.now());
  const contentWindowMs = business
    ? Math.max(0, Number(business.dedupeWindowMinutes) * 60_000)
    : 0;
  const extract = options.extract ?? defaultExtract;
  const extractOptions: ExtractOptions = options.extractOptions ?? {};
  // A prior simulator attempt means simulator_inbox was authoritative for it.
  // If the table is gone, an empty inbox is store loss, not proof of absence.
  // Refuse to start before the simulator silently recreates the table.
  if (!options.transport) {
    const inbox = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulator_inbox'")
      .get();
    const priorSimulatorAttempt = inbox
      ? undefined
      : db.prepare("SELECT 1 FROM delivery_attempts WHERE transport_kind = 'simulator' LIMIT 1").get();
    if (priorSimulatorAttempt) {
      db.close();
      throw new Error('simulator_inbox_missing');
    }
  }
  const transport = options.transport ?? createDeliverySimulator(db);
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && (options.maxAttempts as number) > 0 ? (options.maxAttempts as number) : 3;
  // Attempt provenance is persisted at claim time. The default transport is
  // the local simulator; a caller-supplied transport is an injected test one,
  // except in business mode where the trusted worker supplies the synchronous
  // SMTP bridge. The runtime mail mode must match the queued row, or delivery
  // fails closed instead of crossing a capture row with a send worker.
  const transportKind: OutboxRuntime['transportKind'] = business
    ? 'smtp'
    : options.transport
      ? 'injected'
      : 'simulator';
  const runtime: OutboxRuntime = {
    db,
    now,
    transport,
    maxAttempts,
    transportKind,
    mailMode: business ? mailMode : undefined,
  };

  function blockInvalid(
    envelope: unknown,
    rawHash: string,
    nowMs: number,
    reasonCode = 'VALIDATION_FAILED',
  ): ReceiveResult {
    const env = isObject(envelope) ? envelope : {};
    const payload = isObject(env.payload) ? env.payload : {};
    const intakeId = `int_${randomUUID()}`;
    const at = nowIso(nowMs);
    const rawSource = asString(payload.source);
    const source = loadContract().allowed_sources.includes(rawSource) ? rawSource : 'invalid';
    const correlationId = 'blocked_' + hashHex(intakeId).slice(0, 16);
    const storedJson = safeJson({source, reason_code: reasonCode});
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
        'blocked_' + hashHex('event:' + intakeId).slice(0, 32),
        storedIdemKey,
        at,
        source,
        storedJson,
        rawHash,
        loadContract().version,
        correlationId,
        at,
      );
      insertAudit(db, {
        intakeId,
        actor: 'system:ingest',
        action: 'intake.received',
        beforeHash: digest({ intake_id: intakeId, status: 'NONE' }),
        afterHash: digest({ intake_id: intakeId, status: 'RECEIVED', at }),
        details: { source, reason_code: reasonCode, raw_hash: rawHash.slice(0, 16) },
        nowMs,
      });
      transition(db, intakeId, {
        from: 'RECEIVED',
        to: 'BLOCKED',
        event: 'validation.failed',
        reason: reasonCode,
        reasonCode,
        actor: 'system:ingest',
        nowMs,
      });
    });
    return { intake_id: intakeId, status: 'BLOCKED', duplicate: false, reason_code: reasonCode };
  }

  // The mail mode is trusted admin configuration. The outbox uses it to record
  // the smtp destination and capture/transport mode for a confirmed 250.
  function queueDelivery(txDb: DatabaseSync, intakeId: string, nowMs: number, reply: string): void {
    const input: QueueInput = {
      intakeId,
      nowMs,
      payload: { reply },
    };
    if (business && (mailMode === 'capture' || mailMode === 'smtp')) input.mailMode = mailMode;
    queueOutbox(txDb, input);
  }

  // The single identity lookup used by both the pre-extraction short path and
  // the authoritative ingest transaction.
  function matchIdentities(
    envelope: Record<string, any>,
    email: string,
    phone: string,
  ): { identifiers: { scope: string; key: string }[]; matched: Set<string> } {
    const identifiers: { scope: string; key: string }[] = [
      { scope: 'event_id', key: hashHex(`event_id:${asString(envelope.event_id)}`) },
      { scope: 'idempotency_key', key: hashHex(`idempotency_key:${asString(envelope.idempotency_key)}`) },
    ];
    if (email) identifiers.push({ scope: 'email', key: hashHex(`email:${email}`) });
    if (phone) identifiers.push({ scope: 'phone', key: hashHex(`phone:${phone}`) });

    const matched = new Set<string>();
    for (const id of identifiers) {
      const row = db.prepare('SELECT intake_id FROM idempotency_keys WHERE scope = ? AND key = ?')
        .get(id.scope, id.key) as any;
      if (row) matched.add(String(row.intake_id));
    }
    return { identifiers, matched };
  }

  // Read-only pre-check for the async path: exact keys never expire, content
  // keys only suppress inside the configured window. The authoritative
  // decision is always re-made inside the ingest transaction.
  function businessIdentityPending(
    envelope: Record<string, any>,
    lead: Record<string, any>,
    nowMs: number,
  ): boolean {
    const exactKeys = [
      { scope: 'event_id', key: hashHex(`event_id:${asString(envelope.event_id)}`) },
      { scope: 'idempotency_key', key: hashHex(`idempotency_key:${asString(envelope.idempotency_key)}`) },
    ];
    for (const id of exactKeys) {
      if (db.prepare('SELECT 1 FROM idempotency_keys WHERE scope = ? AND key = ?').get(id.scope, id.key)) return true;
    }
    const content = db
      .prepare("SELECT created_at FROM idempotency_keys WHERE scope = 'content' AND key = ?")
      .get(businessContentDigest(signingKey, lead)) as any;
    if (!content) return false;
    const age = nowMs - Date.parse(String(content.created_at));
    return Number.isFinite(age) && age >= 0 && age < contentWindowMs;
  }

  // Dedupe and ingest inside an existing transaction. Returns a final result
  // for duplicates, identity conflicts and spam, or the accepted intake id.
  function ingestValidated(
    envelope: Record<string, any>,
    lead: Record<string, any>,
    nowMs: number,
    spam: boolean,
    needsApproval: boolean,
  ): IngestOutcome {
    if (business) return ingestBusiness(envelope, lead, nowMs, spam, needsApproval);
    const email = normalizeEmail(lead.email);
    const phone = normalizePhone(lead.phone);
    const { identifiers, matched } = matchIdentities(envelope, email, phone);
    const at = nowIso(nowMs);

    if (matched.size > 1) {
      for (const id of matched) {
        const original = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any;
        if (!original) continue;
        insertAudit(db, {
          intakeId: id,
          actor: 'system:ingest',
          action: 'identity.conflict',
          beforeHash: digest({ intake_id: id, status: original.status }),
          afterHash: digest({ intake_id: id, status: original.status, conflict: true }),
          details: { reason_code: 'IDENTITY_CONFLICT', matched_count: matched.size },
          nowMs,
        });
      }
      return {
        result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' },
      };
    }
    if (matched.size === 1) {
      const originalId = [...matched][0];
      const original = db.prepare('SELECT status, correlation_id, raw_json FROM intake_events WHERE intake_id = ?')
        .get(originalId) as any;
      if (!original) {
        return { result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' } };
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
        return { result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' } };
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
      return { result: { intake_id: originalId, status: String(original.status), duplicate: true } };
    }

    const intakeId = `int_${randomUUID()}`;
    db.prepare(
      `INSERT INTO intake_events
       (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
        correlation_id, requires_approval, reason_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?, ?, NULL, ?)`,
    ).run(
      intakeId,
      asString(envelope.event_id),
      hashHex(`idempotency_key:${asString(envelope.idempotency_key)}`),
      at,
      asString(lead.source),
      safeJson(envelope),
      hashHex(safeJson(envelope)),
      asString(envelope.schema_version) || loadContract().version,
      sanitizeCorrelation(envelope.correlation_id),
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

    if (spam) {
      // Deterministic spam wins over any quote wording; never drafted or sent.
      transition(db, intakeId, {
        from: 'RECEIVED',
        to: 'BLOCKED',
        event: 'validation.failed',
        reason: 'SPAM',
        reasonCode: 'SPAM',
        actor: 'system:ingest',
        nowMs,
      });
      return {
        result: { intake_id: intakeId, status: 'BLOCKED', duplicate: false, reason_code: 'SPAM' },
      };
    }

    transition(db, intakeId, {
      from: 'RECEIVED',
      to: 'VALIDATED',
      event: 'validation.passed',
      actor: 'system:ingest',
      nowMs,
    });
    return { intakeId };
  }

  // Business identity: event id and idempotency key are permanent exact keys,
  // while contact content is only suppressed inside the configured window.
  // Every read and write here runs inside the caller's write transaction.
  function ingestBusiness(
    envelope: Record<string, any>,
    lead: Record<string, any>,
    nowMs: number,
    spam: boolean,
    needsApproval: boolean,
  ): IngestOutcome {
    const at = nowIso(nowMs);
    const contentKey = businessContentDigest(signingKey, lead);
    const exactKeys = [
      { scope: 'event_id', key: hashHex(`event_id:${asString(envelope.event_id)}`) },
      { scope: 'idempotency_key', key: hashHex(`idempotency_key:${asString(envelope.idempotency_key)}`) },
    ];
    const exact = new Map<string, string>();
    for (const id of exactKeys) {
      const row = db
        .prepare('SELECT intake_id FROM idempotency_keys WHERE scope = ? AND key = ?')
        .get(id.scope, id.key) as any;
      if (row) exact.set(id.scope, String(row.intake_id));
    }
    const exactIds = new Set(exact.values());

    if (exactIds.size > 1) {
      for (const id of exactIds) {
        insertAudit(db, {
          intakeId: id,
          actor: 'system:ingest',
          action: 'identity.conflict',
          beforeHash: digest({ intake_id: id, conflict: false }),
          afterHash: digest({ intake_id: id, conflict: true }),
          details: { reason_code: 'IDENTITY_CONFLICT', reused_keys: true },
          nowMs,
        });
      }
      return { result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' } };
    }

    if (exactIds.size === 1) {
      const originalId = [...exactIds][0];
      const original = db
        .prepare('SELECT status, raw_json FROM intake_events WHERE intake_id = ?')
        .get(originalId) as any;
      if (!original) {
        return { result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' } };
      }
      if (businessContentDigest(signingKey, storedPayload(original.raw_json)) !== contentKey) {
        insertAudit(db, {
          intakeId: originalId,
          actor: 'system:ingest',
          action: 'identity.conflict',
          beforeHash: digest({ intake_id: originalId, status: original.status }),
          afterHash: digest({ intake_id: originalId, status: original.status, conflict: true }),
          details: { reason_code: 'IDENTITY_CONFLICT', reused_keys: true },
          nowMs,
        });
        return { result: { intake_id: '', status: 'BLOCKED', duplicate: false, reason_code: 'IDENTITY_CONFLICT' } };
      }
      // An exact key is a duplicate forever; bind any missing companion key.
      for (const id of exactKeys) {
        if (exact.has(id.scope)) continue;
        db.prepare('INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, ?, ?, ?)')
          .run(id.key, id.scope, originalId, at);
      }
      insertAudit(db, {
        intakeId: originalId,
        actor: 'system:ingest',
        action: 'duplicate.detected',
        beforeHash: digest({ intake_id: originalId, status: original.status }),
        afterHash: digest({ intake_id: originalId, status: original.status }),
        details: { scopes: exactKeys.map((id) => id.scope), window: false },
        nowMs,
      });
      return { result: { intake_id: originalId, status: String(original.status), duplicate: true } };
    }

    const content = db
      .prepare("SELECT intake_id, created_at FROM idempotency_keys WHERE scope = 'content' AND key = ?")
      .get(contentKey) as any;
    if (content) {
      const age = nowMs - Date.parse(String(content.created_at));
      if (Number.isFinite(age) && age >= 0 && age < contentWindowMs) {
        const originalId = String(content.intake_id);
        const original = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(originalId) as any;
        if (original) {
          for (const id of exactKeys) {
            const existing = db
              .prepare('SELECT 1 FROM idempotency_keys WHERE scope = ? AND key = ?')
              .get(id.scope, id.key);
            if (!existing) {
              db.prepare('INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, ?, ?, ?)')
                .run(id.key, id.scope, originalId, at);
            }
          }
          insertAudit(db, {
            intakeId: originalId,
            actor: 'system:ingest',
            action: 'duplicate.detected',
            beforeHash: digest({ intake_id: originalId, status: original.status }),
            afterHash: digest({ intake_id: originalId, status: original.status }),
            details: { scopes: [...exactKeys.map((id) => id.scope), 'content'], window: true },
            nowMs,
          });
          return { result: { intake_id: originalId, status: String(original.status), duplicate: true } };
        }
      }
    }

    const intakeId = `int_${randomUUID()}`;
    db.prepare(
      `INSERT INTO intake_events
       (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
        correlation_id, requires_approval, reason_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?, ?, NULL, ?)`,
    ).run(
      intakeId,
      asString(envelope.event_id),
      hashHex(`idempotency_key:${asString(envelope.idempotency_key)}`),
      at,
      asString(lead.source),
      safeJson(envelope),
      hashHex(safeJson(envelope)),
      asString(envelope.schema_version) || loadContract().version,
      sanitizeCorrelation(envelope.correlation_id),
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
    for (const id of exactKeys) {
      db.prepare('INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, ?, ?, ?)')
        .run(id.key, id.scope, intakeId, at);
    }
    // Only the content match expires; re-binding it keeps one row per request
    // shape instead of growing a row for every submission.
    if (content) {
      db.prepare("UPDATE idempotency_keys SET intake_id = ?, created_at = ? WHERE scope = 'content' AND key = ?")
        .run(intakeId, at, contentKey);
    } else {
      db.prepare("INSERT INTO idempotency_keys (key, scope, intake_id, created_at) VALUES (?, 'content', ?, ?)")
        .run(contentKey, intakeId, at);
    }

    if (spam) {
      transition(db, intakeId, {
        from: 'RECEIVED',
        to: 'BLOCKED',
        event: 'validation.failed',
        reason: 'SPAM',
        reasonCode: 'SPAM',
        actor: 'system:ingest',
        nowMs,
      });
      return { result: { intake_id: intakeId, status: 'BLOCKED', duplicate: false, reason_code: 'SPAM' } };
    }

    transition(db, intakeId, {
      from: 'RECEIVED',
      to: 'VALIDATED',
      event: 'validation.passed',
      actor: 'system:ingest',
      nowMs,
    });
    return { intakeId };
  }

  // Post-validation pipeline inside a transaction: persist extraction, score
  // from rules only, route once, store the draft, then approve or queue.
  function completeIntake(
    intakeId: string,
    lead: Record<string, any>,
    extraction: ExtractionRecord,
    nowMs: number,
    needsApproval: boolean,
  ): ReceiveResult {
    if (lead.consent !== true) throw new Error('consent_required');
    const at = nowIso(nowMs);
    const rules = extractWithRules(lead);
    // The profile is indexed by the submitted service only. Message text can
    // neither select a queue nor hide an unconfigured service.
    const service = configuredService(business, lead.service_type);
    if (business && !service) throw new Error('business_service_missing');

    db.prepare(
      `INSERT INTO extractions
       (intake_id, model_mode, model, payload_json, confidence, schema_ok, latency_ms, fallback_reason, classification, reported_classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      intakeId,
      extraction.modelMode,
      extraction.model ?? extraction.modelMode,
      JSON.stringify(extraction.payload),
      Number(extraction.payload.confidence),
      extraction.schemaOk ? 1 : 0,
      extraction.latencyMs,
      extraction.fallbackReason,
      rules.classification,
      extraction.classification,
      at,
    );
    if (extraction.disagreement.length > 0) {
      insertAudit(db, {
        intakeId,
        actor: 'system:extract',
        action: 'model.disagreement',
        beforeHash: digest({ intake_id: intakeId, rules: true }),
        afterHash: digest({ intake_id: intakeId, disagreement: extraction.disagreement }),
        details: { fields: extraction.disagreement, model_mode: extraction.modelMode },
        nowMs,
      });
    }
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

    // Scoring sees the validated lead plus rule-inferred urgency. In business
    // mode the submitted service stays authoritative; the trusted profile is
    // the allowlist. Model output never moves the score, gate or routing.
    const scoringLead: Record<string, any> = {
      ...lead,
      service_type: business ? lead.service_type : rules.extraction.service_type,
      urgency: rules.extraction.urgency,
    };
    const score = business
      ? scoreIntake(scoringLead, { services: Object.keys(business.services) })
      : scoreIntake(scoringLead);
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

    let queue: string;
    if (business && service) {
      queue = routeBusinessQueue(service, needsApproval);
    } else {
      queue = routeQueue(rules.classification, rules.extraction.service_type, score, needsApproval);
    }
    db.prepare(
      `INSERT INTO tasks (task_id, intake_id, owner_queue, status, due_at, created_at)
       VALUES (?, ?, ?, 'OPEN', ?, ?)
       ON CONFLICT(intake_id) DO NOTHING`,
    ).run(
      `task_${randomUUID()}`,
      intakeId,
      queue,
      nowMs + (queue === 'quote_approval' ? 60 * 60 * 1000 : 4 * 60 * 60 * 1000),
      at,
    );
    db.prepare(
      `INSERT INTO staff_notifications (notification_id, intake_id, queue, reason, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(intake_id) DO NOTHING`,
    ).run(
      `ntf_${randomUUID()}`,
      intakeId,
      queue,
      `${rules.classification}:${score.label}`,
      at,
    );
    insertAudit(db, {
      intakeId,
      actor: 'system:routing',
      action: 'routing.assigned',
      beforeHash: digest({ intake_id: intakeId, routed: false }),
      afterHash: digest({ intake_id: intakeId, queue, classification: rules.classification, label: score.label }),
      details: {
        queue,
        classification: rules.classification,
        reported_classification: extraction.classification,
        score_label: score.label,
      },
      nowMs,
    });

    // The deterministic template is persisted before any approval is issued.
    const template =
      business && service
        ? buildBusinessDraft(lead, business, service.label, rules.classification)
        : buildDraft(lead, rules);
    db.prepare(
      'INSERT INTO drafts (intake_id, template, created_at) VALUES (?, ?, ?) ON CONFLICT(intake_id) DO NOTHING',
    ).run(intakeId, template, at);
    const draftRow = db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(intakeId) as any;
    const draft = String(draftRow.template);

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
        model_mode: extraction.modelMode,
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
    queueDelivery(db, intakeId, nowMs, draft);
    return {
      intake_id: intakeId,
      status: 'DELIVERY_QUEUED',
      duplicate: false,
      model_mode: extraction.modelMode,
    };
  }

  function validateIncoming(envelope: unknown): { ok: true; lead: Record<string, any> } | { ok: false; result: ReceiveResult } {
    const nowMs = now();
    const rawHash = hashHex(safeJson(envelope));
    let validation;
    try {
      validation = validateEnvelope(envelope, loadContract());
    } catch {
      validation = { ok: false, errors: [{ code: 'invalid_input', path: '$' }] };
    }
    if (!validation.ok) return { ok: false, result: blockInvalid(envelope, rawHash, nowMs) };
    return { ok: true, lead: (envelope as Record<string, any>).payload as Record<string, any> };
  }

  return {
    db,

    receive(envelope: unknown): ReceiveResult {
      const nowMs = now();
      const checked = validateIncoming(envelope);
      if (!checked.ok) return checked.result;
      const lead = checked.lead;
      const rules = extractWithRules(lead);
      if (business) {
        const reason = businessPolicyReason(lead, business, mailMode);
        if (reason) return blockInvalid(envelope, hashHex(safeJson(envelope)), nowMs, reason);
      }
      const needsApproval =
        requiresApproval(lead, rules.extraction.service_type) ||
        businessNeedsApproval(configuredService(business, lead.service_type));

      return transaction(db, (): ReceiveResult => {
        const ingest = ingestValidated(envelope as Record<string, any>, lead, nowMs, rules.classification === 'SPAM', needsApproval);
        if (ingest.result) return ingest.result;
        const extraction = extractIntake(lead, extract);
        return completeIntake(ingest.intakeId as string, lead, extraction, nowMs, needsApproval);
      });
    },

    async receiveAsync(envelope: unknown): Promise<ReceiveResult> {
      // Validation and the spam gate finish before any await. The received
      // timestamp is fixed first, the whole validated envelope is snapshotted,
      // and the model call runs outside SQLite. Ingest and completion then
      // commit in one transaction, so an interruption leaves no half record.
      const receivedAt = now();
      const checked = validateIncoming(envelope);
      if (!checked.ok) return checked.result;
      const snapshot = structuredClone(envelope) as Record<string, any>;
      const lead = snapshot.payload as Record<string, any>;
      const rules = extractWithRules(lead);
      if (business) {
        const reason = businessPolicyReason(lead, business, mailMode);
        if (reason) return blockInvalid(snapshot, hashHex(safeJson(snapshot)), receivedAt, reason);
      }
      const needsApproval =
        requiresApproval(lead, rules.extraction.service_type) ||
        businessNeedsApproval(configuredService(business, lead.service_type));

      if (rules.classification === 'SPAM') {
        const rejected = await transaction(db, () => {
          const result = ingestValidated(snapshot, lead, receivedAt, true, needsApproval);
          if (!result.result) throw new Error('spam_state_missing');
          return result.result;
        });
        return rejected;
      }

      // A committed duplicate or identity conflict is final before any model
      // work. The same ingest helper produces the audit rows and return value;
      // the commit transaction below still rechecks for concurrent races.
      const identityPending = business
        ? businessIdentityPending(snapshot, lead, receivedAt)
        : matchIdentities(snapshot, normalizeEmail(lead.email), normalizePhone(lead.phone)).matched.size > 0;
      if (identityPending) {
        return transaction(db, () => {
          const ingest = ingestValidated(snapshot, lead, receivedAt, false, needsApproval);
          if (!ingest.result) throw new Error('duplicate_state_missing');
          return ingest.result;
        });
      }

      const extracted = await extractEnquiry(lead, extractOptions);
      const extraction = normalizeAsyncExtraction(extracted, rules);
      const completedAt = now();
      return transaction(db, () => {
        const ingest = ingestValidated(snapshot, lead, receivedAt, rules.classification === 'SPAM', needsApproval);
        if (ingest.result) return ingest.result;
        return completeIntake(ingest.intakeId as string, lead, extraction, completedAt, needsApproval);
      });
    },

    decide(id: string, token: string, decision: 'approved' | 'rejected'): RelayResult {
      const nowMs = now();
      let result;
      try {
        result = decideApproval(db, {
          intakeId: id,
          token,
          decision,
          nowMs,
          signingKey,
          actor: 'operator:approval',
          onApproved: (txDb, intakeId) => {
            const draftRow = txDb.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(intakeId) as any;
            if (!draftRow) throw new Error('draft_missing');
            transition(txDb, intakeId, {
              from: 'APPROVED',
              to: 'DELIVERY_QUEUED',
              event: 'delivery.requested',
              actor: 'operator:approval',
              nowMs,
            });
            queueDelivery(txDb, intakeId, nowMs, String(draftRow.template));
          },
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'draft_missing') {
          return {
            ok: false,
            status: 'AWAITING_APPROVAL',
            attempts: intakeAttempts(db, id),
            reason_code: 'DRAFT_MISSING',
          };
        }
        throw error;
      }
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
