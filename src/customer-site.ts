// Customer-only website for the signed private connector. One business, one
// loopback HTTP server and an injected submit callback. Node built-ins only:
// no framework, npm package, secret, staff surface or live mail path here.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebsiteAdapterError } from './adapters/website.ts';

const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_MESSAGE_CHARS = 5000;
const MAX_OUTSTANDING = 8;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SERVICE_ID = /^[a-z][a-z0-9_]{0,63}$/;
const PHONE = /^\+[1-9]\d{6,14}$/;
const PAYLOAD_KEYS = ['name', 'email', 'phone', 'service_type', 'urgency', 'message', 'consent'] as const;
const FORWARDING_HEADERS = [
  'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip',
] as const;
const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
};

export interface CustomerBrand {
  name: string;
  services: Array<{ id: string; label: string }>;
}

export interface CustomerSiteOptions {
  port: number;
  brand: CustomerBrand;
  submit: (requestId: string, payload: Record<string, unknown>) => Promise<unknown>;
  publicOrigin?: string;
}

export interface CustomerSite {
  url: string;
  close: () => Promise<void>;
}

const SITE = new URL('../site/', import.meta.url);
const FONTS = new URL('../demo/fonts/', import.meta.url);
const ASSETS = new Map<string, { url: URL; type: string }>([
  ['/', { url: new URL('index.html', SITE), type: 'text/html; charset=utf-8' }],
  ['/form.js', { url: new URL('form.js', SITE), type: 'text/javascript; charset=utf-8' }],
  ['/style.css', { url: new URL('style.css', SITE), type: 'text/css; charset=utf-8' }],
  ['/fraunces.woff2', { url: new URL('fraunces.woff2', FONTS), type: 'font/woff2' }],
  ['/public-sans.woff2', { url: new URL('public-sans.woff2', FONTS), type: 'font/woff2' }],
]);

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

class Rejected extends Error {
  readonly status: number;

  constructor(status: number) {
    super('REJECTED');
    this.status = status;
  }
}

function readBrand(input: unknown): CustomerBrand {
  if (!isRecord(input)) throw new TypeError('brand must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 200) throw new TypeError('brand.name is invalid');
  if (!Array.isArray(input.services) || input.services.length < 1 || input.services.length > 100) {
    throw new TypeError('brand.services is invalid');
  }
  const seen = new Set<string>();
  const services = input.services.map((service: unknown) => {
    if (!isRecord(service)) throw new TypeError('brand service is invalid');
    const id = typeof service.id === 'string' ? service.id : '';
    const label = typeof service.label === 'string' ? service.label.trim() : '';
    if (!SERVICE_ID.test(id) || seen.has(id)) throw new TypeError('brand service id is invalid');
    if (label === '' || label.length > 200) throw new TypeError('brand service label is invalid');
    seen.add(id);
    return { id, label };
  });
  return { name, services };
}

function readPublicOrigin(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 255) throw new TypeError('publicOrigin is invalid');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError('publicOrigin is invalid');
  }
  const canonical =
    parsed.protocol === 'https:' && parsed.origin === value && parsed.pathname === '/' &&
    parsed.search === '' && parsed.hash === '' && parsed.username === '' && parsed.password === '';
  if (!canonical) throw new TypeError('publicOrigin must be a canonical https origin');
  if (parsed.port !== '' && (Number(parsed.port) < 1 || Number(parsed.port) > 65535)) {
    throw new TypeError('publicOrigin port is invalid');
  }
  return value;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new Rejected(400);
  return value.trim();
}

function readEnquiry(
  body: unknown,
  services: Map<string, string>,
): { requestId: string; payload: Record<string, unknown> } {
  if (!isRecord(body) || !exactKeys(body, ['requestId', 'payload'])) throw new Rejected(400);
  const requestId = body.requestId;
  if (typeof requestId !== 'string' || !UUID_V4.test(requestId)) throw new Rejected(400);
  const input = body.payload;
  if (!isRecord(input) || !exactKeys(input, PAYLOAD_KEYS)) throw new Rejected(400);

  const name = text(input.name, 200);
  const email = text(input.email, 254);
  const formattedPhone = text(input.phone, 32);
  const { service_type: serviceType, urgency, message } = input;
  if (name === '' || email === '') throw new Rejected(400);
  // The browser accepts international numbers with spaces, dots, parentheses
  // and dashes but sends the formatted text. Strip only those conventional
  // separators here, then require the same E.164 shape as before. Control
  // characters, letters, a missing country code and bad lengths still fail.
  let phone = '';
  if (formattedPhone !== '') {
    if (/\p{Cc}/u.test(formattedPhone)) throw new Rejected(400);
    phone = formattedPhone.replace(/[ .()-]/g, '');
    if (!PHONE.test(phone)) throw new Rejected(400);
  }
  if (typeof serviceType !== 'string' || !services.has(serviceType)) throw new Rejected(400);
  if (urgency !== 'normal' && urgency !== 'high') throw new Rejected(400);
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS || message.trim() === '') {
    throw new Rejected(400);
  }
  if (input.consent !== true) throw new Rejected(400);
  return {
    requestId,
    payload: {
      name, email, phone, source: 'website_form', service_type: serviceType,
      urgency, message, consent: true,
    },
  };
}

function requireJson(req: IncomingMessage): void {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
  if (value.split(';')[0].trim().toLowerCase() !== 'application/json') throw new Rejected(400);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    req.resume();
    throw new Rejected(400);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_BODY_BYTES) throw new Rejected(400);
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Rejected(400);
  }
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type: string,
  extra: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': type, ...extra });
  res.end(body);
}

const sendJson = (res: ServerResponse, status: number, value: unknown): void =>
  send(res, status, JSON.stringify(value), 'application/json');

const methodNotAllowed = (res: ServerResponse, allow: string): void =>
  send(res, 405, JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), 'application/json', { allow });

function adapterStatus(error: unknown): number {
  if (error instanceof WebsiteAdapterError) {
    if (error.code === 'VALIDATION_FAILED') return 400;
    if (error.code === 'IDENTITY_CONFLICT') return 409;
  }
  return 503;
}

export async function startCustomerSite(options: CustomerSiteOptions): Promise<CustomerSite> {
  if (!isRecord(options)) throw new TypeError('options are required');
  const { port } = options;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('port is invalid');
  }
  if (typeof options.submit !== 'function') throw new TypeError('submit must be a function');
  const brand = readBrand(options.brand);
  const publicOrigin = readPublicOrigin(options.publicOrigin);
  const services = new Map(brand.services.map((service) => [service.id, service.label]));
  let actualPort = 0;
  let attempts = 0;
  let windowStart = 0;
  let outstanding = 0;

  const allowedHosts = (): Set<string> =>
    new Set([`${LOOPBACK}:${actualPort}`, ...(publicOrigin ? [new URL(publicOrigin).host] : [])]);
  const allowedOrigins = (): Set<string> =>
    new Set([`http://${LOOPBACK}:${actualPort}`, ...(publicOrigin ? [publicOrigin] : [])]);

  async function serveAsset(res: ServerResponse, asset: { url: URL; type: string }): Promise<void> {
    try {
      send(res, 200, await readFile(asset.url), asset.type);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      sendJson(res, code === 'ENOENT' ? 404 : 500, { error: code === 'ENOENT' ? 'NOT_FOUND' : 'REJECTED' });
    }
  }

  async function handleEnquiry(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = Date.now();
    if (now - windowStart >= RATE_WINDOW_MS) {
      windowStart = now;
      attempts = 0;
    }
    if (attempts >= RATE_LIMIT) return sendJson(res, 429, { received: false });
    attempts += 1;
    if (outstanding >= MAX_OUTSTANDING) return sendJson(res, 429, { received: false });
    outstanding += 1;
    try {
      requireJson(req);
      const { requestId, payload } = readEnquiry(await readJson(req), services);
      await options.submit(requestId, payload);
      sendJson(res, 202, { received: true });
    } catch (error) {
      sendJson(res, error instanceof Rejected ? error.status : adapterStatus(error), { received: false });
    } finally {
      outstanding -= 1;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy());
    const method = req.method ?? 'GET';
    let pathname = '';
    try {
      const parsed = new URL(req.url ?? '/', `http://${LOOPBACK}`);
      if (parsed.search === '') pathname = parsed.pathname;
    } catch {
      pathname = '';
    }
    const isEnquiry = pathname === '/enquiry';
    const reject = (status: number): void => {
      if (isEnquiry) sendJson(res, status, { received: false });
      else sendJson(res, status, { error: 'REJECTED' });
    };

    const host = req.headers.host;
    if (typeof host !== 'string' || !allowedHosts().has(host)) return reject(400);
    for (const header of FORWARDING_HEADERS) if (req.headers[header] !== undefined) return reject(400);

    if (isEnquiry) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || !allowedOrigins().has(origin)) return reject(400);
      return handleEnquiry(req, res);
    }
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    if (pathname === '/brand') return sendJson(res, 200, brand);
    const asset = ASSETS.get(pathname);
    if (asset) return serveAsset(res, asset);
    return reject(404);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'REJECTED' });
      else res.destroy();
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.timeout = REQUEST_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    url: `http://${LOOPBACK}:${actualPort}/`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
