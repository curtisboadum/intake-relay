// Portable private business-website adapter. Server-to-server over loopback:
// one signed intake command to the relay core, a bounded reply, no retries.
// Node built-ins only. The caller owns the port, key and timeout; nothing is
// read from the environment, a form, a proxy, a browser or n8n.
import { request as httpRequest } from 'node:http';
import { loadContract, validateEnvelope } from '../contract.ts';
import { signPost } from './signed_post.ts';

const LOOPBACK = '127.0.0.1';
const INTAKE_PATH = '/intake';
const MAX_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const MIN_PORT = 1024;
const MAX_PORT = 65535;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INTAKE_ID = /^int_[A-Za-z0-9_-]{1,128}$/;
const SERVICE_TYPE = /^[a-z][a-z0-9_]{0,63}$/;

const PAYLOAD_KEYS = [
  'name', 'email', 'phone', 'source', 'service_type', 'message', 'consent', 'urgency', 'company',
] as const;
const REQUIRED_KEYS = ['name', 'email', 'phone', 'source', 'service_type', 'message', 'consent'] as const;

export type WebsiteAdapterErrorCode =
  | 'VALIDATION_FAILED'
  | 'IDENTITY_CONFLICT'
  | 'UNCERTAIN'
  | 'UNAVAILABLE';

export class WebsiteAdapterError extends Error {
  readonly code: WebsiteAdapterErrorCode;

  constructor(code: WebsiteAdapterErrorCode) {
    super(code);
    this.name = 'WebsiteAdapterError';
    this.code = code;
  }
}

export interface SubmitEnquiryOptions {
  port: number;
  secret: Buffer;
  timeoutMs?: number;
}

export interface SubmitEnquiryResult {
  intake_id: string;
  status: string;
  duplicate: boolean;
}

interface Config {
  port: number;
  secret: Buffer;
  timeoutMs: number;
}

interface RawReply {
  status: number;
  contentType: string;
  text: string;
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fail(): never {
  throw new WebsiteAdapterError('VALIDATION_FAILED');
}

function readOptions(options: unknown): Config {
  if (!isRecord(options)) fail();
  const { port, secret, timeoutMs } = options;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) fail();
  if (!Buffer.isBuffer(secret) || secret.length < 32) fail();
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
  ) {
    fail();
  }
  return { port, secret, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS };
}

function readRequestId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_V4.test(value)) fail();
  return value;
}

function readText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) fail();
  return value.trim();
}

// Exact allowlist, mirroring the gateway payload shape. Email is required here
// even though the contract would accept a phone alone.
function readPayload(input: unknown, contract: any): Record<string, any> {
  if (!isRecord(input)) fail();
  if (Object.keys(input).some((key) => !(PAYLOAD_KEYS as readonly string[]).includes(key))) fail();
  for (const key of REQUIRED_KEYS) if (!Object.hasOwn(input, key)) fail();

  const name = readText(input.name, 200);
  const email = readText(input.email, 254);
  const phone = readText(input.phone, 32);
  const source = readText(input.source, 32);
  const serviceType = readText(input.service_type, 64);
  const message = typeof input.message === 'string' ? input.message : fail();
  const company = input.company === undefined ? '' : readText(input.company, 200);
  const urgency = input.urgency === undefined ? '' : readText(input.urgency, 16);

  if (name === '' || email === '' || source !== 'website_form') fail();
  if (message.trim() === '' || message.length > contract.limits.max_message_chars) fail();
  if (!SERVICE_TYPE.test(serviceType)) fail();
  if (input.consent !== true) fail();
  if (urgency !== '' && urgency !== 'normal' && urgency !== 'high') fail();

  return {
    name,
    email,
    phone,
    ...(company ? { company } : {}),
    source,
    service_type: serviceType,
    message,
    ...(urgency ? { urgency } : {}),
    consent: true,
  };
}

function buildEnvelope(requestId: string, payload: Record<string, any>, contract: any): Record<string, any> {
  const envelope = {
    event_id: `evt-${requestId}`,
    event_type: 'intake.received',
    schema_version: contract.version,
    occurred_at: new Date().toISOString(),
    correlation_id: `corr-${requestId}`,
    idempotency_key: `website_form:${requestId}`,
    producer: 'website_form',
    payload,
  };
  if (!validateEnvelope(envelope, contract).ok) fail();
  return envelope;
}

function postIntake(port: number, body: string, timeoutMs: number): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const succeed = (reply: RawReply): void => {
      if (settled) return;
      settled = true;
      resolve(reply);
    };
    const abort = (code: WebsiteAdapterErrorCode): void => {
      if (settled) return;
      settled = true;
      reject(new WebsiteAdapterError(code));
    };

    const req = httpRequest(
      {
        host: LOOPBACK,
        port,
        path: INTAKE_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bytes.length;
          if (total > MAX_RESPONSE_BYTES) {
            abort('UNCERTAIN');
            res.destroy();
            return;
          }
          chunks.push(bytes);
        });
        res.on('end', () => succeed({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          text: Buffer.concat(chunks).toString('utf8'),
        }));
        res.on('error', () => abort('UNCERTAIN'));
        res.on('aborted', () => abort('UNCERTAIN'));
      },
    );

    req.setTimeout(timeoutMs, () => {
      timedOut = true;
      req.destroy();
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (timedOut) return abort('UNCERTAIN');
      if (error && (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH')) {
        return abort('UNAVAILABLE');
      }
      abort('UNCERTAIN');
    });
    req.on('close', () => {
      if (!settled && timedOut) abort('UNCERTAIN');
    });
    req.end(body);
  });
}

function parseReceipt(reply: RawReply, contract: any): SubmitEnquiryResult {
  if (reply.status !== 200) throw new WebsiteAdapterError('UNAVAILABLE');
  if (reply.contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new WebsiteAdapterError('UNCERTAIN');
  }
  let receipt: unknown;
  try {
    receipt = JSON.parse(reply.text);
  } catch {
    throw new WebsiteAdapterError('UNCERTAIN');
  }
  if (!isRecord(receipt)) throw new WebsiteAdapterError('UNCERTAIN');

  const { intake_id, status, duplicate, reason_code } = receipt;
  if (intake_id === '' && status === 'BLOCKED' && duplicate === false && reason_code === 'IDENTITY_CONFLICT') {
    throw new WebsiteAdapterError('IDENTITY_CONFLICT');
  }
  if (typeof intake_id !== 'string' || !INTAKE_ID.test(intake_id)) {
    throw new WebsiteAdapterError('UNCERTAIN');
  }
  if (typeof status !== 'string' || !Array.isArray(contract.states) || !contract.states.includes(status)) {
    throw new WebsiteAdapterError('UNCERTAIN');
  }
  if (typeof duplicate !== 'boolean') throw new WebsiteAdapterError('UNCERTAIN');
  if (status === 'BLOCKED') throw new WebsiteAdapterError('VALIDATION_FAILED');

  // Only these three fields cross the boundary. Delivery commands, approval
  // tokens and model details stay inside the relay.
  return { intake_id, status, duplicate };
}

export async function submitEnquiry(
  options: SubmitEnquiryOptions,
  requestId: string,
  payload: unknown,
): Promise<SubmitEnquiryResult> {
  const config = readOptions(options);
  const request = readRequestId(requestId);
  const contract = loadContract();
  const envelope = buildEnvelope(request, readPayload(payload, contract), contract);
  const body = JSON.stringify(
    signPost(JSON.stringify({ kind: 'intake', envelope }), config.secret, Date.now()),
  );
  const reply = await postIntake(config.port, body, config.timeoutMs);
  return parseReceipt(reply, contract);
}
