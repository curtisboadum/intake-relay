// IR-05 local operator form gateway. Loopback only: allowlisted demo assets,
// a same-origin JSON API, and a signed bridge to a numeric loopback n8n port.
// No packages, no external network, no user data in logs.
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelayServer } from './server.ts';
import type { RelayServer } from './server.ts';
import { signPost } from './adapters/signed_post.ts';
import { loadContract, validateEnvelope } from './contract.ts';
import type { BusinessRuntime } from './business-runtime.ts';
import { mailbox, validateBusiness } from './business.ts';
import type { BusinessProfile } from './business.ts';
import { deskSnapshot, ensureCaptureTables, recordExecution } from './capture.ts';

const LOOPBACK = '127.0.0.1';
const DEMO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'demo');
const MAX_API_BODY_BYTES = 16 * 1024;
const MAX_UPSTREAM_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 90_000;
const HEADERS_TIMEOUT_MS = 10_000;
const BRIDGE_TIMEOUT_MS = 15_000;
const BRIDGE_TIMEOUT_LOCAL_MODEL_MS = 60_000;
const RESUME_ATTEMPTS = 5;
const RESUME_DELAY_MS = 25;
const WAIT_RECOVERY_TTL_MS = 120_000;
const EXECUTION_ID = /^\d{1,32}$/;
const RESUME_SIGNATURE = /^[a-f0-9]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INTAKE_ID = /^int_[A-Za-z0-9_-]{1,128}$/;
const MODEL_MODES = ['ollama', 'rules', 'fallback'];
const PAYLOAD_KEYS = [
  'name', 'company', 'email', 'phone', 'service_type', 'urgency', 'message', 'source', 'consent',
];

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export interface GatewayOptions {
  port?: number;
  corePort?: number;
  n8nPort: number;
  bridgeKey: string;
  filename?: string;
  allowRealModel?: boolean;
  smokeFailureEventId?: string;
  // Capture mode for the private business deployment. When present the
  // legacy form, decisions and simulator assets are not served.
  capture?: {
    runtime: BusinessRuntime;
    readInbox: () => Promise<any[]>;
  };
}

export interface Gateway {
  url: string;
  core: RelayServer;
  /** In-process recovery only. Never routed over HTTP or exposed in the UI. */
  retryWaiting(intakeId: string): Promise<boolean>;
  close(): Promise<void>;
}

interface StaticAsset {
  file: string;
  type: string;
}

const STATIC_ASSETS: Record<string, StaticAsset> = {
  '/': { file: 'form.html', type: 'text/html; charset=utf-8' },
  '/form.html': { file: 'form.html', type: 'text/html; charset=utf-8' },
  '/form.js': { file: 'form.js', type: 'text/javascript; charset=utf-8' },
  '/heater.svg': { file: 'heater.svg', type: 'image/svg+xml' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/fonts/fraunces.woff2': { file: 'fonts/fraunces.woff2', type: 'font/woff2' },
  '/fonts/public-sans.woff2': { file: 'fonts/public-sans.woff2', type: 'font/woff2' },
};

// Capture mode serves only the desk. The board files are separate assets; a
// missing file is a 404, never a fallback to the legacy form.
const CAPTURE_ASSETS: Record<string, StaticAsset> = {
  '/': { file: 'desk.html', type: 'text/html; charset=utf-8' },
  '/desk.html': { file: 'desk.html', type: 'text/html; charset=utf-8' },
  '/desk.css': { file: 'desk.css', type: 'text/css; charset=utf-8' },
  '/desk.js': { file: 'desk.js', type: 'text/javascript; charset=utf-8' },
  '/fonts/fraunces.woff2': { file: 'fonts/fraunces.woff2', type: 'font/woff2' },
  '/fonts/public-sans.woff2': { file: 'fonts/public-sans.woff2', type: 'font/woff2' },
};

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

interface UpstreamResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

interface PendingWait {
  executionId: string;
  resumePath: string;
  value: Record<string, unknown>;
  signedAt: number;
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

function exactKeys(value: Record<string, any>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function headerString(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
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

function mediaType(req: IncomingMessage): string {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
  return value.split(';')[0].trim().toLowerCase();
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

function requestLoopback(input: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      connection: 'close',
      ...(input.body !== undefined ? { 'content-length': String(Buffer.byteLength(input.body)) } : {}),
      ...(input.headers ?? {}),
    };
    const req = httpRequest(
      {
        host: LOOPBACK,
        port: input.port,
        path: input.path,
        method: input.method ?? 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk) => {
          const bytes = Buffer.from(chunk);
          total += bytes.length;
          if (total > MAX_UPSTREAM_BODY_BYTES) {
            res.destroy(new Error('UPSTREAM_OVERSIZE'));
            return;
          }
          chunks.push(bytes);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(input.timeoutMs, () => req.destroy(new Error('UPSTREAM_TIMEOUT')));
    req.on('error', reject);
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validPort(value: unknown, allowZero: boolean): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= (allowZero ? 0 : 1) &&
    value <= 65535
  );
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  if (!options || typeof options !== 'object') throw new TypeError('options are required');
  const bridgeKey = options.bridgeKey;
  if (
    typeof bridgeKey !== 'string' ||
    bridgeKey.length < 32 ||
    !/^[\x21-\x7e]+$/.test(bridgeKey)
  ) {
    throw new TypeError('bridgeKey must be at least 32 printable random characters');
  }
  if (!validPort(options.n8nPort, false)) throw new TypeError('n8nPort must be a numeric loopback port');
  const listenPort = options.port ?? 0;
  const corePort = options.corePort ?? 0;
  if (!validPort(listenPort, true)) throw new TypeError('port must be a valid TCP port');
  if (!validPort(corePort, true)) throw new TypeError('corePort must be a valid TCP port');

  const capture = options.capture;
  let captureRuntime: BusinessRuntime | undefined;
  let captureBusiness: BusinessProfile | undefined;
  let readInbox: (() => Promise<any[]>) | undefined;
  if (capture !== undefined) {
    if (!capture || typeof capture !== 'object') throw new TypeError('capture options are required');
    const runtime = capture.runtime;
    if (!runtime || typeof runtime !== 'object') throw new TypeError('capture runtime is required');
    if (runtime.mailMode !== 'capture') {
      throw new TypeError('capture gateway requires mailMode capture: no public gateway in smtp mode');
    }
    for (const name of ['secret', 'signingKey', 'readKey'] as const) {
      const key = runtime[name];
      if (!Buffer.isBuffer(key) || key.length < 32) {
        throw new TypeError(`capture ${name} must be a Buffer of at least 32 bytes`);
      }
    }
    if (
      typeof runtime.filename !== 'string' ||
      runtime.filename.trim() === '' ||
      runtime.filename === ':memory:' ||
      runtime.filename.startsWith('file::memory:')
    ) {
      throw new TypeError('capture runtime requires a persistent filename');
    }
    if (typeof runtime.transport !== 'function') {
      throw new TypeError('capture runtime transport must be a function');
    }
    if (typeof capture.readInbox !== 'function') throw new TypeError('readInbox must be a function');
    if (options.smokeFailureEventId !== undefined) {
      throw new TypeError('smokeFailureEventId is not available in capture mode');
    }
    captureBusiness = validateBusiness(runtime.business);
    const domain = captureBusiness.from.slice(captureBusiness.from.lastIndexOf('@') + 1).toLowerCase();
    if (!domain.endsWith('.test')) {
      throw new TypeError('capture sender must be a trusted .test mailbox');
    }
    captureRuntime = runtime;
    readInbox = capture.readInbox;
  }

  const secret = captureRuntime ? captureRuntime.secret : randomBytes(32);
  const readKey = captureRuntime ? captureRuntime.readKey : randomBytes(32);
  const contractVersion = loadContract().version;
  const bridgeTimeoutMs =
    options.allowRealModel === true ? BRIDGE_TIMEOUT_LOCAL_MODEL_MS : BRIDGE_TIMEOUT_MS;

  const receiptsByEvent = new Map<string, { intakeId: string; executionId?: string }>();
  const executionToIntake = new Map<string, { intakeId: string; eventId: string }>();
  const intakeToExecution = new Map<string, string>();
  const pendingTokens = new Map<string, string>();
  const deliveredTokens = new Set<string>();
  const resumePaths = new Map<string, string>();
  const pendingWait = new Map<string, PendingWait>();
  let closed = false;

  function purgePendingWait(nowMs = Date.now()): void {
    for (const [intakeId, pending] of pendingWait) {
      if (nowMs - pending.signedAt > WAIT_RECOVERY_TTL_MS) pendingWait.delete(intakeId);
    }
  }

  function onReceipt(eventId: string, intakeId: string, executionId?: string): void {
    if (typeof eventId !== 'string' || !eventId.startsWith('evt-')) return;
    if (typeof intakeId !== 'string' || !INTAKE_ID.test(intakeId)) return;
    const prior = receiptsByEvent.get(eventId);
    const execution =
      executionId && EXECUTION_ID.test(executionId) ? executionId : prior?.executionId;
    receiptsByEvent.set(eventId, { intakeId, ...(execution ? { executionId: execution } : {}) });
    if (execution) {
      executionToIntake.set(execution, { intakeId, eventId });
      if (!intakeToExecution.has(intakeId)) intakeToExecution.set(intakeId, execution);
      if (captureRuntime) recordExecution(core.relay.db, intakeId, execution);
    }
  }

  function onApproval(intakeId: string, token: string): void {
    if (typeof intakeId !== 'string' || !INTAKE_ID.test(intakeId)) return;
    if (typeof token !== 'string' || token.length === 0 || token.length > 1024) return;
    if (deliveredTokens.has(intakeId)) return;
    if (!pendingTokens.has(intakeId)) pendingTokens.set(intakeId, token);
  }

  function claimToken(intakeId: string): string | undefined {
    if (deliveredTokens.has(intakeId)) return undefined;
    const token = pendingTokens.get(intakeId);
    if (token === undefined) return undefined;
    pendingTokens.delete(intakeId);
    deliveredTokens.add(intakeId);
    return token;
  }

  function clearPendingForEvent(eventId: string): void {
    const mapped = receiptsByEvent.get(eventId);
    if (mapped) pendingTokens.delete(mapped.intakeId);
  }

  const core = await startRelayServer({
    port: corePort,
    filename: captureRuntime ? captureRuntime.filename : options.filename,
    secret,
    ...(captureRuntime ? { signingKey: captureRuntime.signingKey } : {}),
    readKey,
    allowRealModel: options.allowRealModel === true,
    ...(captureRuntime && captureBusiness
      ? {
          business: captureBusiness,
          mailMode: captureRuntime.mailMode,
          transport: captureRuntime.transport,
        }
      : {
          smokeFailureEventId: options.smokeFailureEventId,
          onApproval,
        }),
    onReceipt,
  });
  if (captureRuntime) ensureCaptureTables(core.relay.db);
  const corePortActual = Number(new URL(core.url).port);
  const bearer = `Bearer ${readKey.toString('hex')}`;

  const signCommand = (command: unknown) => signPost(JSON.stringify(command), secret, Date.now());

  function normalizeEnquiryPayload(input: unknown): Record<string, any> {
    if (!isRecord(input) || !exactKeys(input, PAYLOAD_KEYS)) {
      throw new HttpError(400, 'INVALID_ENQUIRY');
    }
    const text = (value: unknown, max: number): string => {
      if (typeof value !== 'string' || value.length > max) throw new HttpError(400, 'INVALID_ENQUIRY');
      return value;
    };
    const name = text(input.name, 200).trim();
    const company = text(input.company, 200).trim();
    const email = text(input.email, 254).trim();
    const phone = text(input.phone, 32).trim();
    const serviceType = text(input.service_type, 64).trim();
    const urgency = text(input.urgency, 16);
    const message = text(input.message, 5000);
    const source = text(input.source, 32);

    if (source !== 'website_form') throw new HttpError(400, 'INVALID_ENQUIRY');
    if (input.consent !== true) throw new HttpError(400, 'INVALID_ENQUIRY');
    if (name === '') throw new HttpError(400, 'INVALID_ENQUIRY');
    if (message.trim() === '') throw new HttpError(400, 'INVALID_ENQUIRY');
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(serviceType)) throw new HttpError(400, 'INVALID_ENQUIRY');
    if (urgency !== 'normal' && urgency !== 'high') throw new HttpError(400, 'INVALID_ENQUIRY');
    if (email === '' && phone === '') throw new HttpError(400, 'INVALID_ENQUIRY');

    return {
      name,
      email,
      phone,
      ...(company ? { company } : {}),
      source,
      service_type: serviceType,
      message,
      urgency,
      consent: true,
    };
  }

  function validReceipt(value: Record<string, any>): boolean {
    const allowed = ['intake_id', 'status', 'duplicate', 'model_mode', 'reason_code', 'resumeUrl'];
    if (!Object.keys(value).every((key) => allowed.includes(key))) return false;
    if (typeof value.intake_id !== 'string' || !INTAKE_ID.test(value.intake_id)) return false;
    if (typeof value.status !== 'string' || value.status.length === 0 || value.status.length > 64) return false;
    if (typeof value.duplicate !== 'boolean') return false;
    if (value.resumeUrl !== undefined && (typeof value.resumeUrl !== 'string' || value.resumeUrl.length > 2048)) {
      return false;
    }
    if (value.model_mode !== undefined && !MODEL_MODES.includes(value.model_mode)) return false;
    if (
      value.reason_code !== undefined &&
      (typeof value.reason_code !== 'string' || value.reason_code.length === 0 || value.reason_code.length > 64)
    ) {
      return false;
    }
    return true;
  }

  async function handleEnquiry(body: Record<string, any>, res: ServerResponse): Promise<void> {
    if (!exactKeys(body, ['request_id', 'payload'])) throw new HttpError(400, 'INVALID_REQUEST');
    const requestId = body.request_id;
    if (typeof requestId !== 'string' || !UUID_V4.test(requestId)) {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    const payload = normalizeEnquiryPayload(body.payload);
    if (captureBusiness) {
      // Admin configuration defines the service catalogue; an unknown key is
      // rejected here, before any bridge call or relay record.
      if (!Object.hasOwn(captureBusiness.services, payload.service_type)) {
        throw new HttpError(400, 'UNKNOWN_SERVICE');
      }
      let email: string;
      try {
        email = mailbox(body.payload.email, 'email');
      } catch {
        throw new HttpError(400, 'INVALID_RECIPIENT');
      }
      if (!email.toLowerCase().endsWith('.test')) throw new HttpError(400, 'INVALID_RECIPIENT');
    }
    const envelope: Record<string, any> = {
      event_id: `evt-${requestId}`,
      event_type: 'intake.received',
      schema_version: contractVersion,
      occurred_at: new Date().toISOString(),
      correlation_id: `corr-${requestId}`,
      idempotency_key: `website_form:${requestId}`,
      producer: 'website_form',
      payload,
    };
    const validated = validateEnvelope(envelope);
    if (!validated.ok) throw new HttpError(400, 'INVALID_ENQUIRY');

    const wrapper = signCommand({ kind: 'intake', envelope });
    let upstream: UpstreamResponse;
    try {
      upstream = await requestLoopback({
        port: options.n8nPort,
        path: '/webhook/intake',
        headers: { 'content-type': 'application/json', 'x-relay-bridge': bridgeKey },
        body: JSON.stringify(wrapper),
        timeoutMs: bridgeTimeoutMs,
      });
    } catch {
      clearPendingForEvent(envelope.event_id);
      throw new HttpError(502, 'BRIDGE_FAILED');
    }
    if (upstream.status !== 200) {
      clearPendingForEvent(envelope.event_id);
      throw new HttpError(502, 'BRIDGE_FAILED');
    }
    const receipt = (() => {
      try { return JSON.parse(upstream.text); } catch { return null; }
    })();
    if (
      isRecord(receipt) &&
      receipt.intake_id === '' &&
      receipt.status === 'BLOCKED' &&
      receipt.duplicate === false &&
      receipt.reason_code === 'IDENTITY_CONFLICT' &&
      Object.keys(receipt).every((key) =>
        ['intake_id', 'status', 'duplicate', 'reason_code', 'resumeUrl'].includes(key),
      ) &&
      (receipt.resumeUrl === undefined ||
        (typeof receipt.resumeUrl === 'string' && receipt.resumeUrl.length <= 2048))
    ) {
      clearPendingForEvent(envelope.event_id);
      throw new HttpError(409, 'IDENTITY_CONFLICT');
    }
    if (!isRecord(receipt) || !validReceipt(receipt)) {
      clearPendingForEvent(envelope.event_id);
      throw new HttpError(502, 'UPSTREAM_INVALID');
    }

    const mapped = receiptsByEvent.get(envelope.event_id);
    let token: string | undefined;
    if (receipt.duplicate === false) {
      if (!mapped || mapped.intakeId !== receipt.intake_id) {
        clearPendingForEvent(envelope.event_id);
        throw new HttpError(502, 'UPSTREAM_INVALID');
      }
      if (!captureRuntime && receipt.status === 'AWAITING_APPROVAL' && mapped.executionId) {
        const expectedPrefix = `http://${LOOPBACK}:${options.n8nPort}/webhook-waiting/${mapped.executionId}?signature=`;
        const resumeUrl = receipt.resumeUrl;
        if (
          typeof resumeUrl !== 'string' ||
          !resumeUrl.startsWith(expectedPrefix) ||
          !RESUME_SIGNATURE.test(resumeUrl.slice(expectedPrefix.length))
        ) {
          clearPendingForEvent(envelope.event_id);
          throw new HttpError(502, 'UPSTREAM_INVALID');
        }
        resumePaths.set(
          receipt.intake_id,
          `/webhook-waiting/${mapped.executionId}?signature=${resumeUrl.slice(expectedPrefix.length)}`,
        );
      }
      if (!captureRuntime) token = claimToken(receipt.intake_id);
    } else if (mapped && mapped.intakeId !== receipt.intake_id) {
      throw new HttpError(502, 'UPSTREAM_INVALID');
    }

    const response: Record<string, unknown> = {
      intake_id: receipt.intake_id,
      status: receipt.status,
      duplicate: receipt.duplicate,
    };
    if (receipt.model_mode !== undefined) response.model_mode = receipt.model_mode;
    if (!captureRuntime && token !== undefined) response.approval_token = token;
    sendJson(res, 200, response);
  }

  async function handleDesk(body: Record<string, any>, res: ServerResponse): Promise<void> {
    if (!exactKeys(body, [])) throw new HttpError(400, 'INVALID_REQUEST');
    if (!captureBusiness || !readInbox) throw new HttpError(404, 'NOT_FOUND');
    let snapshot;
    try {
      snapshot = await deskSnapshot(core.relay.db, captureBusiness, readInbox);
    } catch {
      throw new HttpError(502, 'INBOX_UNAVAILABLE');
    }
    sendJson(res, 200, snapshot);
  }

  async function coreCall(
    method: string,
    path: string,
    body?: string,
  ): Promise<UpstreamResponse> {
    return requestLoopback({
      port: corePortActual,
      path,
      method,
      headers: {
        authorization: bearer,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      timeoutMs: bridgeTimeoutMs,
    });
  }

  async function handleStatus(body: Record<string, any>, res: ServerResponse): Promise<void> {
    if (!exactKeys(body, ['intake_id'])) throw new HttpError(400, 'INVALID_REQUEST');
    const intakeId = body.intake_id;
    if (typeof intakeId !== 'string' || !INTAKE_ID.test(intakeId)) {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    const summary = await coreCall('GET', `/intakes/${intakeId}`);
    if (summary.status === 404) throw new HttpError(404, 'NOT_FOUND');
    if (summary.status !== 200) throw new HttpError(502, 'CORE_FAILED');
    const summaryJson = parseJsonObject(summary.text);
    const extraction = core.relay.db
      .prepare('SELECT model_mode FROM extractions WHERE intake_id = ? ORDER BY extraction_id DESC LIMIT 1')
      .get(intakeId) as any;
    const crm = core.relay.db
      .prepare(
        "SELECT status FROM crm_sync WHERE intake_id = ? ORDER BY CASE sink WHEN 'crm_sync' THEN 0 ELSE 1 END, sink LIMIT 1",
      )
      .get(intakeId) as any;
    sendJson(res, 200, {
      ...summaryJson,
      model_mode: extraction ? String(extraction.model_mode) : null,
      crm_status: crm ? String(crm.status) : null,
    });
  }

  async function resumeWaiting(executionId: string, resumePath: string, value: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify(value);
    for (let attempt = 1; attempt <= RESUME_ATTEMPTS; attempt += 1) {
      let response: UpstreamResponse;
      try {
        response = await requestLoopback({
          port: options.n8nPort,
          path: resumePath,
          headers: { 'content-type': 'application/json', 'x-relay-bridge': bridgeKey },
          body,
          timeoutMs: bridgeTimeoutMs,
        });
      } catch {
        throw new HttpError(502, 'RESUME_FAILED');
      }
      if (response.status === 200) return;
      let starting = false;
      if (response.status === 409) {
        try {
          const data = JSON.parse(response.text);
          if (data.message === 'The execution "' + executionId + '" is running already.') {
            starting = true;
          }
        } catch {
          // leave starting false
        }
      }
      if (response.status !== 404 && !starting) throw new HttpError(502, 'RESUME_FAILED');
      if (attempt < RESUME_ATTEMPTS) await delay(RESUME_DELAY_MS * 2 ** (attempt - 1));
    }
    throw new HttpError(502, 'RESUME_FAILED');
  }

  async function retryWaiting(intakeId: string): Promise<boolean> {
    purgePendingWait();
    if (closed) return false;
    if (typeof intakeId !== 'string' || !INTAKE_ID.test(intakeId)) return false;
    const pending = pendingWait.get(intakeId);
    if (!pending) return false;
    // Claim atomically before the first await so concurrent callers cannot repeat it.
    pendingWait.delete(intakeId);
    if (Date.now() - pending.signedAt > WAIT_RECOVERY_TTL_MS) return false;
    if (intakeToExecution.get(intakeId) !== pending.executionId) return false;
    const mapped = executionToIntake.get(pending.executionId);
    if (!mapped || mapped.intakeId !== intakeId) return false;
    if (resumePaths.get(intakeId) !== pending.resumePath) return false;

    let summary: UpstreamResponse;
    try {
      summary = await coreCall('GET', `/intakes/${intakeId}`);
    } catch {
      return false;
    }
    if (summary.status !== 200) return false;
    let state: Record<string, any>;
    try {
      state = parseJsonObject(summary.text);
    } catch {
      return false;
    }
    if (state.status !== 'DELIVERY_QUEUED') return false;

    try {
      await resumeWaiting(pending.executionId, pending.resumePath, pending.value);
      return true;
    } catch {
      return false;
    }
  }

  async function handleDecision(body: Record<string, any>, res: ServerResponse): Promise<void> {
    if (!exactKeys(body, ['intake_id', 'token', 'decision'])) throw new HttpError(400, 'INVALID_REQUEST');
    const intakeId = body.intake_id;
    const token = body.token;
    const decision = body.decision;
    if (typeof intakeId !== 'string' || !INTAKE_ID.test(intakeId)) {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > 1024) {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    const executionId = intakeToExecution.get(intakeId);
    if (!executionId) throw new HttpError(400, 'UNKNOWN_EXECUTION');

    const wrapper = signCommand({ kind: 'approval', intake_id: intakeId, token, decision });
    let response: UpstreamResponse;
    try {
      response = await requestLoopback({
        port: corePortActual,
        path: `/intake/${intakeId}/approval`,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(wrapper),
        timeoutMs: bridgeTimeoutMs,
      });
    } catch {
      throw new HttpError(502, 'CORE_FAILED');
    }
    if (response.status === 404) throw new HttpError(404, 'NOT_FOUND');
    if (response.status !== 200) throw new HttpError(502, 'CORE_FAILED');
    const result = parseJsonObject(response.text);
    if (result.intake_id !== intakeId || typeof result.status !== 'string') {
      throw new HttpError(502, 'CORE_FAILED');
    }
    if (result.ok !== true) throw new HttpError(409, 'DECISION_REJECTED');

    const waiting: Record<string, unknown> = { intake_id: intakeId, status: result.status };
    if (isRecord(result.deliveryCommand)) waiting.deliveryCommand = result.deliveryCommand;
    const resumePath = resumePaths.get(intakeId);
    if (!resumePath) throw new HttpError(502, 'RESUME_FAILED');
    try {
      await resumeWaiting(executionId, resumePath, waiting);
    } catch (error) {
      const command = waiting.deliveryCommand;
      if (
        decision === 'approved' &&
        error instanceof HttpError &&
        error.code === 'RESUME_FAILED' &&
        isRecord(command) &&
        Number.isSafeInteger(command.timestamp) &&
        command.timestamp > 0
      ) {
        purgePendingWait();
        pendingWait.set(intakeId, {
          executionId,
          resumePath,
          value: waiting,
          signedAt: command.timestamp,
        });
      }
      throw error;
    }
    sendJson(res, 200, { intake_id: intakeId, status: result.status });
  }

  async function handleBridgeError(
    req: IncomingMessage,
    body: Record<string, any>,
    res: ServerResponse,
  ): Promise<void> {
    const provided = headerString(req.headers['x-relay-bridge']);
    if (!provided || !safeEqual(provided, bridgeKey)) throw new HttpError(401, 'UNAUTHORIZED');
    if (!exactKeys(body, ['execution_id'])) throw new HttpError(400, 'INVALID_REQUEST');
    const executionId = body.execution_id;
    if (typeof executionId !== 'string' || !EXECUTION_ID.test(executionId)) {
      throw new HttpError(400, 'INVALID_REQUEST');
    }
    const known = executionToIntake.get(executionId);
    if (!known) throw new HttpError(404, 'UNKNOWN_EXECUTION');

    const wrapper = signCommand({ kind: 'error', intake_id: known.intakeId, reason: 'WORKFLOW_ERROR' });
    let response: UpstreamResponse;
    try {
      response = await requestLoopback({
        port: corePortActual,
        path: '/errors',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(wrapper),
        timeoutMs: bridgeTimeoutMs,
      });
    } catch {
      throw new HttpError(502, 'CORE_FAILED');
    }
    if (response.status !== 200) throw new HttpError(502, 'CORE_FAILED');
    const result = parseJsonObject(response.text);
    sendJson(res, 200, {
      intake_id: known.intakeId,
      recorded: result.recorded === true,
      ...(result.dead_letter_id !== undefined ? { dead_letter_id: result.dead_letter_id } : {}),
    });
  }

  async function serveAsset(res: ServerResponse, asset: StaticAsset, headOnly: boolean): Promise<void> {
    let data: Buffer;
    try {
      data = await readFile(join(DEMO_ROOT, asset.file));
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      sendJson(res, 500, { error: 'INTERNAL' });
      return;
    }
    res.writeHead(200, {
      'content-type': asset.type,
      'content-length': String(data.length),
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    if (headOnly) res.end();
    else res.end(data);
  }

  let port = 0;
  const expectedHost = (): string => `${LOOPBACK}:${port}`;
  const expectedOrigin = (): string => `http://${LOOPBACK}:${port}`;

  function requireDemoApi(req: IncomingMessage): void {
    if (headerString(req.headers.origin) !== expectedOrigin()) {
      throw new HttpError(403, 'UNTRUSTED_ORIGIN');
    }
    if (mediaType(req) !== 'application/json') throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
    if (headerString(req.headers['x-relay-demo']) !== '1') {
      throw new HttpError(403, 'DEMO_HEADER_REQUIRED');
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy());
    if (headerString(req.headers.host) !== expectedHost()) {
      sendJson(res, 400, { error: 'INVALID_HOST' });
      return;
    }
    for (const name of Object.keys(req.headers)) {
      if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) {
        sendJson(res, 400, { error: 'UNTRUSTED_FORWARDING' });
        return;
      }
    }
    const origin = req.headers.origin;
    if (origin !== undefined && headerString(origin) !== expectedOrigin()) {
      sendJson(res, 403, { error: 'UNTRUSTED_ORIGIN' });
      return;
    }

    let path: string;
    try {
      path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 400, { error: 'INVALID_PATH' });
      return;
    }
    const method = req.method ?? 'GET';

    if (path === '/api/desk') {
      // The desk exists only in capture mode; the simulator has no mailbox.
      if (!captureRuntime) {
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      requireDemoApi(req);
      const body = parseJsonObject((await readBoundedBody(req, MAX_API_BODY_BYTES)).toString('utf8'));
      return handleDesk(body, res);
    }

    if (path === '/api/enquiries' || path === '/api/status' || path === '/api/decision') {
      if (captureRuntime && path !== '/api/enquiries') {
        // No browser decisions are offered in capture mode.
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      requireDemoApi(req);
      const body = parseJsonObject((await readBoundedBody(req, MAX_API_BODY_BYTES)).toString('utf8'));
      if (path === '/api/enquiries') return handleEnquiry(body, res);
      if (path === '/api/status') return handleStatus(body, res);
      return handleDecision(body, res);
    }

    if (path === '/bridge/errors') {
      if (captureRuntime) {
        // Business mode has no workflow-error webhook.
        sendJson(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      if (mediaType(req) !== 'application/json') throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
      const body = parseJsonObject((await readBoundedBody(req, MAX_API_BODY_BYTES)).toString('utf8'));
      return handleBridgeError(req, body, res);
    }

    const asset = (captureRuntime ? CAPTURE_ASSETS : STATIC_ASSETS)[path];
    if (!asset) {
      sendJson(res, 404, { error: 'NOT_FOUND' });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    await serveAsset(res, asset, method === 'HEAD');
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
      server.listen(listenPort, LOOPBACK, () => {
        server.off('error', onError);
        resolve();
      });
    });
  } catch (error) {
    await core.close();
    throw error;
  }
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://${LOOPBACK}:${port}`,
    core,
    retryWaiting,
    async close() {
      if (closed) return;
      closed = true;
      pendingWait.clear();
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
      await core.close();
    },
  };
}
