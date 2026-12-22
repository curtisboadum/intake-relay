// IR-05 local relay-core HTTP API. Loopback only, signed commands only,
// durable nonce replay protection, redacted internal summaries.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRelay } from './state.ts';
import type { ReceiveResult, Relay, RelayOptions } from './state.ts';
import { validateBusiness } from './business.ts';
import type { BusinessProfile } from './business.ts';
import { signPost, verifyPost } from './adapters/signed_post.ts';
import type { SignedPost } from './adapters/signed_post.ts';
import { adaptEmail } from './adapters/email.ts';
import { syncCrm } from './adapters/crm_sync.ts';
import { recordDeadLetter } from './dead_letter.ts';
import { issueApproval } from './approval.ts';
import { digest, insertAudit, nowIso, transaction } from './db.ts';
import { loadContract } from './contract.ts';
import { buildMetrics } from './metrics.ts';

const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_MAIL_BODY_CHARS = 65536;
const MAX_MAIL_FIELD_CHARS = 512;
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 10_000;
const SIGNATURE_WINDOW_MS = 300_000;
const EXECUTION_ID = /^\d{1,32}$/;
const HEX_64 = /^[a-f0-9]{64}$/;

export interface RelayServerOptions {
  port?: number;
  filename?: string;
  secret: Buffer;
  signingKey?: Buffer;
  readKey?: Buffer;
  allowRealModel?: boolean;
  smokeFailureEventId?: string;
  // Private single-business deployment. Supplied from trusted admin
  // configuration, never from a request body.
  business?: BusinessProfile;
  mailMode?: 'smtp' | 'capture';
  transport?: RelayOptions['transport'];
  // Signed server deployments can keep dispatch in the worker: the HTTP
  // surface then never returns or accepts a delivery command.
  dispatchOnlyInWorker?: boolean;
  onApproval?: (intakeId: string, token: string) => void;
  onReplayApproval?: (intakeId: string, token: string) => void;
  onReceipt?: (eventId: string, intakeId: string, executionId?: string) => void;
}

export interface RelayServer {
  url: string;
  close(): Promise<void>;
  relay: Relay;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

function exactKeys(value: Record<string, any>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(value));
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow });
}

function ensureServerTables(db: Relay['db']): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_nonces (
      nonce TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_nonces_expiry ON auth_nonces(expires_at);

    CREATE TABLE IF NOT EXISTS email_provenance (
      intake_id TEXT PRIMARY KEY,
      body_type TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(intake_id) REFERENCES intake_events(intake_id)
    );
  `);
}

async function readBoundedBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) throw new HttpError(400, 'INVALID_LENGTH');
    if (Number(declared) > max) throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > max) throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function parseJsonObject(text: string): Record<string, any> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'INVALID_JSON');
  }
  if (!isRecord(value)) throw new HttpError(400, 'INVALID_JSON');
  return value;
}

function mediaType(req: IncomingMessage): string {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
  return value.split(';')[0].trim().toLowerCase();
}

function requireJson(req: IncomingMessage): void {
  if (mediaType(req) !== 'application/json') throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
}

export async function startRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  if (!Buffer.isBuffer(options.secret) || options.secret.length < 32) {
    throw new TypeError('secret must be a Buffer of at least 32 bytes');
  }
  const hasBusinessOptions =
    options.business !== undefined || options.mailMode !== undefined || options.transport !== undefined;
  let business: BusinessProfile | undefined;
  let businessMailMode: 'capture' | 'smtp' | undefined;
  if (hasBusinessOptions) {
    if (options.business === undefined || options.mailMode === undefined || options.transport === undefined) {
      throw new TypeError('business, mailMode and transport must be provided together');
    }
    if (options.mailMode !== 'capture' && options.mailMode !== 'smtp') {
      throw new TypeError('mailMode must be capture or smtp');
    }
    if (typeof options.transport !== 'function') {
      throw new TypeError('transport must be a function in business mode');
    }
    if (
      typeof options.filename !== 'string' ||
      options.filename.trim() === '' ||
      options.filename === ':memory:' ||
      options.filename.startsWith('file::memory:')
    ) {
      throw new TypeError('business mode requires a persistent filename');
    }
    if (options.smokeFailureEventId !== undefined) {
      throw new TypeError('smokeFailureEventId is not available in business mode');
    }
    if (options.signingKey === undefined || options.readKey === undefined) {
      throw new TypeError('business mode requires an explicit signingKey and readKey');
    }
    business = validateBusiness(options.business);
    businessMailMode = options.mailMode;
  }
  if (
    options.dispatchOnlyInWorker !== undefined &&
    typeof options.dispatchOnlyInWorker !== 'boolean'
  ) {
    throw new TypeError('dispatchOnlyInWorker must be a boolean');
  }
  if (options.dispatchOnlyInWorker === true && business === undefined) {
    throw new TypeError('dispatchOnlyInWorker requires a full business configuration');
  }
  const dispatchOnlyInWorker = options.dispatchOnlyInWorker === true;
  if (options.signingKey !== undefined && (!Buffer.isBuffer(options.signingKey) || options.signingKey.length < 32)) {
    throw new TypeError('signingKey must be a Buffer of at least 32 bytes');
  }
  const secret = options.secret;
  const signingKey = options.signingKey ?? randomBytes(32);
  const readKey = options.readKey ?? randomBytes(32);
  if (!Buffer.isBuffer(readKey)) throw new TypeError('readKey must be a Buffer');
  if (readKey.length < 32) throw new TypeError('readKey must be at least 32 bytes');
  if (readKey.equals(secret)) throw new TypeError('readKey cannot be equal to secret');
  if (readKey.equals(signingKey)) throw new TypeError('readKey cannot be equal to signingKey');
  if (business && signingKey.equals(secret)) throw new TypeError('signingKey must be unique');
  type BusinessRelayOptions = RelayOptions & {
    business?: BusinessProfile;
    mailMode?: 'capture' | 'smtp';
  };
  const relayOptions: BusinessRelayOptions = {
    filename: options.filename,
    signingKey,
    extractOptions: { allowRealModel: options.allowRealModel === true && !process.env.CI },
    ...(business ? { business, mailMode: businessMailMode, transport: options.transport } : {}),
  };
  const relay = createRelay(relayOptions);
  ensureServerTables(relay.db);

  let port = 0;
  const expectedHost = (): string => `${LOOPBACK}:${port}`;
  const expectedOrigin = (): string => `http://${LOOPBACK}:${port}`;
  const expectedBearer = readKey.toString('hex');

  const unauthorized = (): never => {
    throw new HttpError(401, 'UNAUTHORIZED');
  };

  function consumeNonce(wrapper: SignedPost, nowMs: number): void {
    const accepted = transaction(relay.db, () => {
      relay.db.prepare('DELETE FROM auth_nonces WHERE expires_at < ?').run(nowMs);
      const info = relay.db
        .prepare('INSERT INTO auth_nonces (nonce, expires_at) VALUES (?, ?) ON CONFLICT(nonce) DO NOTHING')
        .run(wrapper.nonce, wrapper.timestamp + SIGNATURE_WINDOW_MS);
      return Number(info.changes) === 1;
    });
    if (!accepted) unauthorized();
  }

  function verifyWrapper(input: unknown, nowMs: number): SignedPost {
    if (!verifyPost(input, secret, nowMs, new Set())) unauthorized();
    return input as SignedPost;
  }

  function parseCommand(wrapper: SignedPost): Record<string, any> {
    return parseJsonObject(wrapper.body);
  }

  function internalAuthorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const match = /^Bearer ([a-f0-9]+)$/.exec(header);
    if (!match) return false;
    const provided = Buffer.from(match[1], 'utf8');
    const expected = Buffer.from(expectedBearer, 'utf8');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  function requireInternal(req: IncomingMessage): void {
    if (!internalAuthorized(req)) unauthorized();
  }

  const signDeliver = (intakeId: string): SignedPost =>
    signPost(JSON.stringify({ kind: 'deliver', intake_id: intakeId }), secret, Date.now());
  const signCrm = (intakeId: string): SignedPost =>
    signPost(JSON.stringify({ kind: 'crm-sync', intake_id: intakeId }), secret, Date.now());

  function receiptPayload(result: ReceiveResult): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      intake_id: result.intake_id,
      status: result.status,
      duplicate: result.duplicate,
    };
    if (result.model_mode !== undefined) payload.model_mode = result.model_mode;
    if (result.reason_code !== undefined) payload.reason_code = result.reason_code;
    // Server-owned marker: a real business profile is waiting for staff review.
    // It is computed from the trusted relay result, never from the request body.
    if (business && result.status === 'AWAITING_APPROVAL') payload.staffReview = true;
    return payload;
  }

  function afterReceipt(result: ReceiveResult): Record<string, unknown> {
    const payload = receiptPayload(result);
    if (result.duplicate) return payload;
    if (result.status === 'AWAITING_APPROVAL' && result.approval_token && options.onApproval) {
      options.onApproval(result.intake_id, result.approval_token);
    }
    if (result.status === 'DELIVERY_QUEUED' && result.intake_id && !dispatchOnlyInWorker) {
      payload.deliveryCommand = signDeliver(result.intake_id);
    }
    return payload;
  }

  function assertMailBounds(email: unknown): asserts email is Record<string, any> {
    if (!isRecord(email)) throw new HttpError(400, 'INVALID_EMAIL');
    for (const field of ['text', 'html']) {
      const value = email[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') throw new HttpError(400, 'INVALID_EMAIL');
      if (value.length > MAX_MAIL_BODY_CHARS) throw new HttpError(413, 'OVERSIZE_MESSAGE');
    }
    for (const field of [
      'event_id', 'correlation_id', 'idempotency_key', 'occurred_at', 'name', 'email', 'phone', 'subject',
    ]) {
      const value = email[field];
      if (value !== undefined && (typeof value !== 'string' || value.length > MAX_MAIL_FIELD_CHARS)) {
        throw new HttpError(400, 'INVALID_EMAIL');
      }
    }
    if (email.attachments === undefined) return;
    if (!Array.isArray(email.attachments) || email.attachments.length > 1) {
      throw new HttpError(400, 'INVALID_ATTACHMENT');
    }
    const attachment = email.attachments[0];
    if (!isRecord(attachment) || typeof attachment.base64 !== 'string') {
      throw new HttpError(400, 'INVALID_ATTACHMENT');
    }
    const maxEncoded = Math.ceil(loadContract().limits.max_attachment_bytes / 3) * 4;
    if (attachment.base64.length > maxEncoded) throw new HttpError(413, 'OVERSIZE_ATTACHMENT');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy());
    if (req.headers.host !== expectedHost()) {
      sendJson(res, 400, { error: 'INVALID_HOST' });
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== expectedOrigin()) {
      sendJson(res, 403, { error: 'UNTRUSTED_ORIGIN' });
      return;
    }
    for (const header of [
      'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip',
    ]) {
      if (req.headers[header] !== undefined) {
        sendJson(res, 400, { error: 'UNTRUSTED_FORWARDING' });
        return;
      }
    }

    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const method = req.method ?? 'GET';
    const nowMs = Date.now();

    if (path === '/health') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      if (business) requireInternal(req);
      sendJson(res, 200, { ok: true, mode: 'test' });
      return;
    }

    if (path === '/metrics') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      requireInternal(req);
      const intakes = Number((relay.db.prepare('SELECT count(*) AS n FROM intake_events').get() as any).n);
      const statuses: Record<string, number> = {};
      for (const row of relay.db.prepare('SELECT status, count(*) AS n FROM intake_events GROUP BY status').all() as any[]) {
        statuses[String(row.status)] = Number(row.n);
      }
      sendJson(res, 200, {
        mode: 'test',
        intakes,
        statuses,
        ...buildMetrics(relay.db),
      });
      return;
    }

    if (path.startsWith('/intakes/')) {
      const id = path.slice('/intakes/'.length);
      if (!id || id.includes('/')) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      requireInternal(req);
      const intake = relay.db.prepare('SELECT status, received_at FROM intake_events WHERE intake_id = ?').get(id) as any;
      if (!intake) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any;
      const draft = relay.db.prepare('SELECT template, created_at FROM drafts WHERE intake_id = ?').get(id) as any;
      const score = relay.db.prepare('SELECT score, label, breakdown_json FROM scores WHERE intake_id = ?').get(id) as any;
      const extraction = relay.db.prepare(
        'SELECT classification, reported_classification FROM extractions WHERE intake_id = ? ORDER BY extraction_id DESC LIMIT 1',
      ).get(id) as any;
      const audits = relay.db.prepare(
        'SELECT action, created_at FROM audit_log WHERE intake_id = ? ORDER BY audit_id',
      ).all(id) as any[];
      const firstAt = (action: string) => audits.find((e) => e.action === action)?.created_at;
      const elapsed = (start: unknown, end: unknown) => {
        if (typeof start !== 'string' || typeof end !== 'string') return null;
        const ms = Date.parse(end) - Date.parse(start);
        return Number.isFinite(ms) && ms >= 0 ? ms : null;
      };
      let breakdown: unknown = {};
      try {
        breakdown = JSON.parse(score?.breakdown_json ?? '{}');
      } catch {
        breakdown = {};
      }
      sendJson(res, 200, {
        intake_id: id,
        status: String(intake.status),
        mode: 'test',
        pipeline_ms: elapsed(intake.received_at, draft?.created_at),
        approval_wait_ms: elapsed(firstAt('approval.requested'), firstAt('approval.approved')),
        total_ms: elapsed(intake.received_at, firstAt('delivery.succeeded')),
        duplicates: audits.filter((e) => e.action === 'duplicate.detected').length,
        owner: task ? String(task.owner_queue) : null,
        draft: draft ? String(draft.template) : null,
        score: score ? { score: Number(score.score), label: String(score.label), breakdown } : null,
        intent: {
          deterministic: extraction?.classification ?? null,
          advisory: extraction?.reported_classification ?? null,
        },
        audit: audits.map((row) => ({ action: String(row.action), at: String(row.created_at) })),
      });
      return;
    }

    // In business mode the only command surfaces are signed intake and signed
    // deliver. Mail ingest, replay, workflow errors, approval and CRM sync are
    // not part of this private deployment.
    if (business && (path === '/email' || path === '/errors' || path === '/replay')) {
      sendJson(res, 404, { error: 'NOT_FOUND' });
      return;
    }

    if (path === '/intake' || path === '/email' || path === '/errors' || path === '/replay') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
    }

    if (path === '/intake') {
      requireJson(req);
      const execution = req.headers['x-n8n-execution'];
      let executionId: string | undefined;
      if (execution !== undefined) {
        const value = Array.isArray(execution) ? execution[0] : execution;
        if (typeof value !== 'string' || !EXECUTION_ID.test(value)) throw new HttpError(400, 'INVALID_EXECUTION');
        executionId = value;
      }
      const body = parseJsonObject((await readBoundedBody(req, MAX_BODY_BYTES)).toString('utf8'));
      const wrapper = verifyWrapper(body, nowMs);
      const command = parseCommand(wrapper);
      if (!exactKeys(command, ['kind', 'envelope']) || command.kind !== 'intake' || !isRecord(command.envelope)) {
        throw new HttpError(400, 'INVALID_COMMAND');
      }
      consumeNonce(wrapper, nowMs);
      const result = await relay.receiveAsync(command.envelope);
      if (!result.duplicate && result.intake_id) {
        options.onReceipt?.(asString(command.envelope.event_id), result.intake_id, executionId);
      }
      if (
        !business &&
        !result.duplicate &&
        result.status !== 'BLOCKED' &&
        asString(command.envelope.event_id) !== '' &&
        asString(command.envelope.event_id) === options.smokeFailureEventId
      ) {
        throw new HttpError(500, 'SMOKE_FAILURE');
      }
      const receipt = afterReceipt(result);
      if (business) {
        // The private deployment never hands an approval token or a resume
        // URL back over a webhook response.
        delete receipt.approval_token;
        delete receipt.resumeUrl;
      }
      sendJson(res, 200, receipt);
      return;
    }

    if (path === '/email') {
      requireJson(req);
      const outer = parseJsonObject((await readBoundedBody(req, MAX_BODY_BYTES)).toString('utf8'));
      if (!exactKeys(outer, ['command', 'email'])) throw new HttpError(400, 'INVALID_COMMAND');
      const wrapper = verifyWrapper(outer.command, nowMs);
      const command = parseCommand(wrapper);
      if (
        !exactKeys(command, ['kind', 'sha256']) ||
        command.kind !== 'email' ||
        typeof command.sha256 !== 'string' ||
        !HEX_64.test(command.sha256)
      ) {
        throw new HttpError(400, 'INVALID_COMMAND');
      }
      assertMailBounds(outer.email);
      const computed = createHash('sha256').update(JSON.stringify(outer.email)).digest('hex');
      const provided = Buffer.from(command.sha256, 'utf8');
      const expected = Buffer.from(computed, 'utf8');
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        throw new HttpError(400, 'DIGEST_MISMATCH');
      }
      const adapted = adaptEmail(outer.email);
      if (!adapted.ok || !adapted.envelope) {
        const status = adapted.code === 'OVERSIZE_ATTACHMENT' || adapted.code === 'OVERSIZE_MESSAGE' ? 413 : 400;
        throw new HttpError(status, adapted.code);
      }
      consumeNonce(wrapper, nowMs);
      const result = await relay.receiveAsync(adapted.envelope);
      if (result.intake_id) {
        const provenance = adapted.provenance ?? {};
        relay.db.prepare(
          `INSERT INTO email_provenance (intake_id, body_type, filename, sha256, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(intake_id) DO NOTHING`,
        ).run(
          result.intake_id,
          asString(provenance.body_type),
          asString(provenance.name),
          asString(provenance.hash),
          asString(provenance.source) || 'email',
          nowIso(nowMs),
        );
      }
      sendJson(res, 200, afterReceipt(result));
      return;
    }

    const action = /^\/intake\/([^/]+)\/(approval|deliver|crm-sync)$/.exec(path);
    if (action) {
      const id = action[1];
      const name = action[2];
      // Worker-owned dispatch closes deliver at the same point as the other
      // business-only actions: before the method, body or signature are read.
      if (business && (name === 'approval' || name === 'crm-sync' || (name === 'deliver' && dispatchOnlyInWorker))) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      requireJson(req);
      const body = parseJsonObject((await readBoundedBody(req, MAX_BODY_BYTES)).toString('utf8'));
      const wrapper = verifyWrapper(body, nowMs);
      const command = parseCommand(wrapper);

      if (name === 'approval') {
        if (
          !exactKeys(command, ['kind', 'intake_id', 'token', 'decision']) ||
          command.kind !== 'approval' ||
          command.intake_id !== id ||
          typeof command.token !== 'string' ||
          command.token.length === 0 ||
          command.token.length > 1024 ||
          (command.decision !== 'approved' && command.decision !== 'rejected')
        ) {
          throw new HttpError(400, 'INVALID_COMMAND');
        }
        consumeNonce(wrapper, nowMs);
        const result = relay.decide(id, command.token, command.decision);
        const payload: Record<string, unknown> = {
          intake_id: id,
          ok: result.ok,
          status: result.status,
          attempts: result.attempts,
        };
        if (result.reason_code !== undefined) payload.reason_code = result.reason_code;
        if (result.ok && result.status === 'DELIVERY_QUEUED') payload.deliveryCommand = signDeliver(id);
        sendJson(res, result.status === 'NOT_FOUND' ? 404 : 200, payload);
        return;
      }

      if (name === 'deliver') {
        if (!exactKeys(command, ['kind', 'intake_id']) || command.kind !== 'deliver' || command.intake_id !== id) {
          throw new HttpError(400, 'INVALID_COMMAND');
        }
        consumeNonce(wrapper, nowMs);
        const result = relay.deliver(id);
        const payload: Record<string, unknown> = {
          intake_id: id,
          ok: result.ok,
          status: result.status,
          attempts: result.attempts,
        };
        if (result.reason_code !== undefined) payload.reason_code = result.reason_code;
        if (!business && result.ok && result.status === 'DELIVERED_TEST') payload.crmCommand = signCrm(id);
        sendJson(res, result.status === 'NOT_FOUND' ? 404 : 200, payload);
        return;
      }

      if (!exactKeys(command, ['kind', 'intake_id']) || command.kind !== 'crm-sync' || command.intake_id !== id) {
        throw new HttpError(400, 'INVALID_COMMAND');
      }
      consumeNonce(wrapper, nowMs);
      const result = await syncCrm(relay.db, id, { mode: 'dry_run' });
      sendJson(res, 200, {
        intake_id: id,
        ok: result.ok,
        status: result.status,
        event_types: result.events.map((event) => event.event_type),
      });
      return;
    }

    if (path === '/errors') {
      requireJson(req);
      const body = parseJsonObject((await readBoundedBody(req, MAX_BODY_BYTES)).toString('utf8'));
      const wrapper = verifyWrapper(body, nowMs);
      const command = parseCommand(wrapper);
      if (
        !exactKeys(command, ['kind', 'intake_id', 'reason']) ||
        command.kind !== 'error' ||
        typeof command.intake_id !== 'string' ||
        command.intake_id.length === 0 ||
        command.reason !== 'WORKFLOW_ERROR'
      ) {
        throw new HttpError(400, 'INVALID_COMMAND');
      }
      consumeNonce(wrapper, nowMs);
      if (relay.get(command.intake_id).status === 'NOT_FOUND') throw new HttpError(404, 'NOT_FOUND');
      const outcome = transaction(relay.db, () => {
        const existing = relay.db.prepare(
          "SELECT id FROM dead_letters WHERE intake_id = ? AND stage = 'workflow' AND reason_code = 'WORKFLOW_ERROR' AND resolved_at IS NULL",
        ).get(command.intake_id) as any;
        if (existing) return { recorded: false, deadLetterId: Number(existing.id) };
        const deadLetterId = recordDeadLetter(relay.db, {
          intakeId: command.intake_id,
          stage: 'workflow',
          reasonCode: 'WORKFLOW_ERROR',
          payload: { intake_id: command.intake_id, reason_code: 'WORKFLOW_ERROR' },
          nowMs,
        });
        insertAudit(relay.db, {
          intakeId: command.intake_id,
          actor: 'system:error',
          action: 'error.dead_lettered',
          beforeHash: digest({ intake_id: command.intake_id, stage: 'workflow', dead_lettered: false }),
          afterHash: digest({ intake_id: command.intake_id, stage: 'workflow', dead_lettered: true }),
          details: { stage: 'workflow', reason_code: 'WORKFLOW_ERROR' },
          nowMs,
        });
        return { recorded: true, deadLetterId };
      });
      sendJson(res, 200, {
        intake_id: command.intake_id,
        recorded: outcome.recorded,
        dead_letter_id: outcome.deadLetterId,
      });
      return;
    }

    if (path === '/replay') {
      requireJson(req);
      const body = parseJsonObject((await readBoundedBody(req, MAX_BODY_BYTES)).toString('utf8'));
      const wrapper = verifyWrapper(body, nowMs);
      const command = parseCommand(wrapper);
      if (
        !exactKeys(command, ['kind', 'intake_id', 'dead_letter_id', 'decision']) ||
        command.kind !== 'replay' ||
        typeof command.intake_id !== 'string' ||
        command.intake_id.length === 0 ||
        command.intake_id.length > 128 ||
        !Number.isSafeInteger(command.dead_letter_id) ||
        command.dead_letter_id <= 0 ||
        command.decision !== 'approved'
      ) {
        throw new HttpError(400, 'INVALID_COMMAND');
      }
      consumeNonce(wrapper, nowMs);
      if (relay.get(command.intake_id).status === 'NOT_FOUND') throw new HttpError(404, 'NOT_FOUND');

      const onReplayApproval = options.onReplayApproval;
      const outcome = transaction(relay.db, () => {
        const intake = relay.db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(command.intake_id) as any;
        if (!intake) throw new HttpError(404, 'NOT_FOUND');
        const status = String(intake.status);
        const letter = relay.db.prepare(
          'SELECT id, intake_id, stage, reason_code, resolved_at FROM dead_letters WHERE id = ?',
        ).get(command.dead_letter_id) as any;
        if (!letter) return { ok: false, status, reason_code: 'DEAD_LETTER_NOT_FOUND' };
        if (String(letter.intake_id) !== command.intake_id) {
          return { ok: false, status, reason_code: 'INTAKE_MISMATCH' };
        }
        if (letter.stage !== 'workflow' || letter.reason_code !== 'WORKFLOW_ERROR') {
          return { ok: false, status, reason_code: 'WRONG_STAGE' };
        }
        if (letter.resolved_at !== null) return { ok: false, status, reason_code: 'ALREADY_RESOLVED' };
        if (status !== 'AWAITING_APPROVAL') return { ok: false, status, reason_code: 'INVALID_STATE' };
        const pending = relay.db.prepare(
          "SELECT approval_id FROM approvals WHERE intake_id = ? AND status = 'pending'",
        ).get(command.intake_id) as any;
        if (!pending) return { ok: false, status, reason_code: 'NO_PENDING_APPROVAL' };
        const draft = relay.db.prepare('SELECT intake_id FROM drafts WHERE intake_id = ?').get(command.intake_id) as any;
        if (!draft) return { ok: false, status, reason_code: 'DRAFT_MISSING' };
        const queued = relay.db.prepare('SELECT intake_id FROM outbox WHERE intake_id = ?').get(command.intake_id) as any;
        if (queued) return { ok: false, status, reason_code: 'OUTBOX_PRESENT' };
        if (!onReplayApproval) return { ok: false, status, reason_code: 'REPLAY_UNAVAILABLE' };

        const issued = issueApproval(relay.db, {
          intakeId: command.intake_id,
          nowMs,
          signingKey,
          replacePending: true,
        });
        const resolved = relay.db.prepare(
          'UPDATE dead_letters SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL',
        ).run(nowIso(nowMs), command.dead_letter_id);
        if (Number(resolved.changes) !== 1) throw new Error('replay_resolve_conflict');

        insertAudit(relay.db, {
          intakeId: command.intake_id,
          actor: 'operator:replay',
          action: 'workflow.replayed',
          beforeHash: digest({ intake_id: command.intake_id, dead_letter_id: command.dead_letter_id, resolved: false }),
          afterHash: digest({ intake_id: command.intake_id, dead_letter_id: command.dead_letter_id, resolved: true }),
          details: { dead_letter_id: command.dead_letter_id, stage: 'workflow', reason_code: 'WORKFLOW_ERROR' },
          nowMs,
        });

        // The private operator callback is the final step. A throw rolls the
        // rotation, resolution and audit back together.
        onReplayApproval(command.intake_id, issued.token);
        return { ok: true, status: 'AWAITING_APPROVAL', dead_letter_id: command.dead_letter_id };
      });

      sendJson(res, 200, { intake_id: command.intake_id, ...outcome });
      return;
    }

    sendJson(res, 404, { error: 'NOT_FOUND' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        req.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.code }, error.status === 413 ? { connection: 'close' } : {});
        if (error.status === 413) res.on('finish', () => req.destroy());
        return;
      }
      sendJson(res, 500, { error: 'INTERNAL' });
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = 5_000;

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(options.port ?? 0, LOOPBACK, () => {
        server.off('error', onError);
        resolve();
      });
    });
  } catch (error) {
    relay.close();
    throw error;
  }
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;

  let closed = false;
  return {
    url: `http://${LOOPBACK}:${port}`,
    relay,
    async close() {
      if (closed) return;
      closed = true;
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
      relay.close();
    },
  };
}
