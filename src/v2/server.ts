// v2 pilot HTTP surface: public customer form and JSON intake, protected
// server-rendered staff inbox. Node built-ins only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { isReservedEmail, normalizeEmail } from './public/validation.js';
import type { StaffAuth, StaffIdentity } from './auth.ts';
import type { PilotBusiness } from './domain.ts';
import {
  renderCustomerForm, renderJob, renderJobs, renderLogin, renderSimple,
} from './ui.ts';

const SESSION_COOKIE = 'ir_staff_session';
const LOGIN_COOKIE = 'ir_staff_login';
const SESSION_COOKIE_MAX_AGE = 8 * 60 * 60;
const LOGIN_COOKIE_MAX_AGE = 10 * 60;
const MAX_JSON_BYTES = 65_536;
const MAX_FORM_BYTES = 16_384;
const MAX_LOGIN_BYTES = 4_096;
const ASSETS: Record<string, { type: string; body: Buffer }> = {
  '/assets/pilot.css': { type: 'text/css; charset=utf-8', body: readFileSync(new URL('./public/pilot.css', import.meta.url)) },
  '/assets/form.js': { type: 'text/javascript; charset=utf-8', body: readFileSync(new URL('./public/form.js', import.meta.url)) },
  '/assets/validation.js': { type: 'text/javascript; charset=utf-8', body: readFileSync(new URL('./public/validation.js', import.meta.url)) },
};

export interface PilotServerOptions {
  service: any;
  auth: StaffAuth;
  business: PilotBusiness;
  mode: 'local-capture' | 'staging';
  host?: string;
  port?: number;
  cookieSecure?: boolean;
  trustProxy?: boolean;
  acceptTestEmailsOnly?: boolean;
  intakeLimit?: number;
  intakeWindowMs?: number;
  log?: (line: string) => void;
}

function safeRoute(raw: string | undefined): string {
  let path = '/';
  try { path = new URL(raw ?? '/', 'http://localhost').pathname; } catch { return 'invalid'; }
  if (path === '/healthz' || path === '/' || path === '/staff/login' || path === '/staff/logout' || path === '/api/enquiries' || path === '/staff' || path === '/staff/jobs') return path;
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+$/.test(path)) return '/staff/jobs/:job';
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+\/approve$/.test(path)) return '/staff/jobs/:job/approve';
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+\/reject$/.test(path)) return '/staff/jobs/:job/reject';
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+\/close$/.test(path)) return '/staff/jobs/:job/close';
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+\/appointments$/.test(path)) return '/staff/jobs/:job/appointments';
  if (/^\/staff\/jobs\/[A-Za-z0-9_-]+\/delivery\/[A-Za-z0-9_-]+\/resolve$/.test(path)) return '/staff/jobs/:job/resolve';
  if (path.startsWith('/assets/')) return '/assets/:name';
  return '/not-found';
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key) || !/^[A-Za-z0-9_.-]+$/.test(value)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function cookie(name: string, value: string, options: { secure: boolean; maxAge: number; path?: string }): string {
  const bits = [`${name}=${value}`, `Path=${options.path ?? '/'}`, 'HttpOnly', 'SameSite=Strict', `Max-Age=${options.maxAge}`];
  if (options.secure) bits.push('Secure');
  return bits.join('; ');
}

function boundedMethod(value: unknown): string {
  return ['GET', 'POST', 'HEAD', 'OPTIONS'].includes(String(value)) ? String(value) : 'OTHER';
}

function baseHeaders(html = false): Record<string, string> {
  return {
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cache-Control': html ? 'no-store' : 'public, max-age=300',
  };
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...baseHeaders(type.startsWith('text/html')), ...extra });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), { 'Cache-Control': 'no-store', ...extra });
}

class BodyError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const length = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(length) && length > limit) throw new BodyError(413, 'BODY_TOO_LARGE');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw new BodyError(413, 'BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formBody(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function clientKey(req: IncomingMessage, trustProxy: boolean): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (trustProxy && (socket === '127.0.0.1' || socket === '::1' || socket === '::ffff:127.0.0.1')) {
    // Trust the rightmost hop appended by the loopback proxy, never the
    // client-controlled leftmost value.
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() ?? '';
    if (forwarded && forwarded.length <= 64 && /^[0-9a-fA-F:.]+$/.test(forwarded)) return forwarded;
  }
  return socket;
}

export async function startPilotServer(options: PilotServerOptions): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  if (!options?.service || !options.auth) throw new Error('pilot server requires service and staff auth');
  if (options.mode !== 'local-capture' && options.mode !== 'staging') throw new Error('pilot server mode invalid');
  const db = options.service.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS request_rate_limits (
      key_hash TEXT PRIMARY KEY,
      window_started_ms INTEGER NOT NULL,
      count INTEGER NOT NULL
    );
  `);
  const host = options.host ?? '127.0.0.1';
  if (options.mode === 'local-capture' && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('local-capture server must bind to loopback');
  }
  const port = options.port ?? 0;
  const trustProxy = options.trustProxy === true;
  const cookieSecure = options.cookieSecure ?? options.mode !== 'local-capture';
  const acceptTestEmailsOnly = options.acceptTestEmailsOnly ?? options.mode === 'local-capture';
  const intakeLimit = Number.isInteger(options.intakeLimit) ? options.intakeLimit! : 30;
  const intakeWindowMs = Number.isInteger(options.intakeWindowMs) ? options.intakeWindowMs! : 5 * 60_000;

  function rateLimit(key: string, limit: number, windowMs: number, nowMs = Date.now()): { allowed: boolean; retryAfter: number } {
    const hash = sha(key);
    const row = db.prepare('SELECT * FROM request_rate_limits WHERE key_hash = ?').get(hash) as any;
    if (!row || nowMs - Number(row.window_started_ms) >= windowMs) {
      db.prepare(
        `INSERT INTO request_rate_limits(key_hash, window_started_ms, count) VALUES (?, ?, 1)
         ON CONFLICT(key_hash) DO UPDATE SET window_started_ms = excluded.window_started_ms, count = 1`,
      ).run(hash, nowMs);
      return { allowed: true, retryAfter: 0 };
    }
    if (Number(row.count) >= limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((Number(row.window_started_ms) + windowMs - nowMs) / 1000)) };
    }
    db.prepare('UPDATE request_rate_limits SET count = count + 1 WHERE key_hash = ?').run(hash);
    return { allowed: true, retryAfter: 0 };
  }

  function loginPage(res: ServerResponse, status = 200, error?: string, locked = false): void {
    const challenge = options.auth.issueLoginChallenge();
    send(res, status, 'text/html; charset=utf-8', renderLogin({ csrfToken: challenge.csrfToken, error, locked }), {
      'Set-Cookie': cookie(LOGIN_COOKIE, challenge.challengeToken, { secure: cookieSecure, maxAge: LOGIN_COOKIE_MAX_AGE }),
    });
  }

  function authenticated(req: IncomingMessage): { identity: StaffIdentity; cookies: Record<string, string>; token: string } | undefined {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    const identity = options.auth.authenticate(token);
    return identity ? { identity, cookies, token } : undefined;
  }

  const server = createServer(async (req, res) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      if (!options.log) return;
      try {
        options.log(JSON.stringify({
          ts: new Date().toISOString(), event: 'http.request', method: boundedMethod(req.method),
          route: safeRoute(req.url), status: res.statusCode,
          durationMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e4) / 100,
        }));
      } catch { /* logging never affects the response */ }
    });
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const ip = clientKey(req, trustProxy);

      if (method === 'GET' && path === '/healthz') {
        json(res, 200, { ok: true, service: 'intake-relay-v2' });
        return;
      }
      if (method === 'GET' && ASSETS[path]) {
        const asset = ASSETS[path];
        send(res, 200, asset.type, asset.body, { 'Cache-Control': 'public, max-age=300' });
        return;
      }
      if (method === 'GET' && path === '/') {
        send(res, 200, 'text/html; charset=utf-8', renderCustomerForm({ business: options.business, mode: options.mode }));
        return;
      }
      if (method === 'POST' && path === '/api/enquiries') {
        const origin = req.headers.origin;
        if (origin) {
          let originHost = '';
          try { originHost = new URL(origin).host; } catch { originHost = ''; }
          if (!originHost || originHost !== req.headers.host) { json(res, 403, { error: 'ORIGIN_REJECTED' }); return; }
        }
        const mediaType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (mediaType !== 'application/json') {
          json(res, 415, { error: 'CONTENT_TYPE_REQUIRED' }); return;
        }
        const limited = rateLimit(`intake:${ip}`, intakeLimit, intakeWindowMs);
        if (!limited.allowed) {
          json(res, 429, { error: 'RATE_LIMITED', retryAfter: limited.retryAfter }, { 'Retry-After': String(limited.retryAfter) });
          return;
        }
        let input: any;
        let raw: string;
        try { raw = await readBody(req, MAX_JSON_BYTES); } catch (error) {
          if (error instanceof BodyError) throw error;
          json(res, 400, { error: 'VALIDATION_FAILED', fields: { form: 'Send the form as valid JSON.' } }); return;
        }
        try { input = JSON.parse(raw); } catch {
          json(res, 400, { error: 'VALIDATION_FAILED', fields: { form: 'Send the form as valid JSON.' } }); return;
        }
        if (acceptTestEmailsOnly && input && typeof input.email === 'string' && normalizeEmail(input.email) && !isReservedEmail(input.email)) {
          json(res, 400, { error: 'VALIDATION_FAILED', fields: { email: 'Capture mode accepts test addresses ending in .test only.' } }); return;
        }
        try {
          const result = options.service.submit(input);
          if (result.kind === 'created') {
            json(res, 201, { status: 'received', requestId: result.requestId }); return;
          }
          if (result.kind === 'replay' || result.kind === 'duplicate') {
            json(res, 200, { status: 'received', requestId: result.requestId }); return;
          }
          if (result.kind === 'conflict') {
            json(res, 409, {
              error: result.code,
              message: result.code === 'REQUEST_ID_REUSED'
                ? 'This request reference was already used for different details. Start a new request.'
                : 'We could not safely match these contact details. Check them or contact the business directly.',
            });
            return;
          }
          json(res, 503, { error: 'SERVICE_UNAVAILABLE' });
        } catch (error: any) {
          if (error?.code === 'VALIDATION_FAILED') {
            json(res, 400, { error: 'VALIDATION_FAILED', fields: error.errors ?? { form: 'Check the form.' } });
            return;
          }
          json(res, 503, { error: 'SERVICE_UNAVAILABLE' });
        }
        return;
      }

      if (path === '/staff/login' && method === 'GET') {
        const limited = rateLimit(`login-page:${ip}`, 60, 10 * 60_000);
        if (!limited.allowed) { send(res, 429, 'text/html; charset=utf-8', renderSimple('Sign-in temporarily limited', 'Reload after a few minutes.'), { 'Retry-After': String(limited.retryAfter) }); return; }
        loginPage(res); return;
      }
      if (path === '/staff/login' && method === 'POST') {
        let form: Record<string, string>;
        try { form = formBody(await readBody(req, MAX_LOGIN_BYTES)); } catch { loginPage(res, 400, 'The sign-in request could not be read.'); return; }
        const challenge = parseCookies(req.headers.cookie)[LOGIN_COOKIE];
        if (!options.auth.verifyLoginChallenge(challenge, form.csrf)) {
          send(res, 403, 'text/html; charset=utf-8', renderSimple('Sign-in page expired', 'Reload the staff sign-in page and try again.'));
          return;
        }
        // A CSRF-valid sign-in attempt consumes its challenge even when the
        // password is wrong, so one challenge cannot be replayed.
        options.auth.consumeLoginChallenge(challenge!);
        const result = options.auth.login(form.password ?? '', ip);
        if (!result.ok) {
          loginPage(res, result.reason === 'locked' ? 429 : 401,
            result.reason === 'locked' ? 'Too many failed attempts. Try again in 15 minutes.' : 'The password was not recognised.',
            result.reason === 'locked');
          return;
        }
        const headers: string[] = [];
        headers.push(cookie(SESSION_COOKIE, result.sessionToken, { secure: cookieSecure, maxAge: SESSION_COOKIE_MAX_AGE }));
        headers.push(cookie(LOGIN_COOKIE, '', { secure: cookieSecure, maxAge: 0 }));
        res.writeHead(303, { Location: '/staff/jobs', 'Set-Cookie': headers, ...baseHeaders() });
        res.end();
        return;
      }

      if (path === '/' || path.startsWith('/assets/')) { send(res, 404, 'text/html; charset=utf-8', renderSimple('Not found', 'That page does not exist.')); return; }

      // Everything under /staff from here is authenticated and no-store.
      if (path === '/staff' || path.startsWith('/staff/')) {
        const current = authenticated(req);
        if (!current) {
          if (method === 'POST') {
            res.writeHead(303, { Location: '/staff/login', ...baseHeaders() });
            res.end();
          } else {
            res.writeHead(303, { Location: '/staff/login', ...baseHeaders() });
            res.end();
          }
          return;
        }
        if (method === 'POST' && path === '/staff/logout') {
          let form: Record<string, string>;
          try { form = formBody(await readBody(req, MAX_FORM_BYTES)); } catch { send(res, 400, 'text/plain; charset=utf-8', 'Bad request'); return; }
          if (!options.auth.verifyCsrf(current.identity, form.csrf)) { send(res, 403, 'text/html; charset=utf-8', renderSimple('Request rejected', 'The security token was missing or invalid.')); return; }
          options.auth.logout(current.token);
          res.writeHead(303, {
            Location: '/staff/login',
            'Set-Cookie': cookie(SESSION_COOKIE, '', { secure: cookieSecure, maxAge: 0 }),
            ...baseHeaders(),
          });
          res.end();
          return;
        }
        if (method === 'GET' && path === '/staff') {
          res.writeHead(303, { Location: '/staff/jobs', ...baseHeaders() }); res.end(); return;
        }
        if (method === 'GET' && path === '/staff/jobs') {
          send(res, 200, 'text/html; charset=utf-8', renderJobs({
            business: options.business, jobs: options.service.listJobs(), csrfToken: current.identity.csrfToken,
          }));
          return;
        }
        const detailMatch = path.match(/^\/staff\/jobs\/([A-Za-z0-9_-]+)$/);
        if (method === 'GET' && detailMatch) {
          const job = options.service.getJob(detailMatch[1]);
          if (!job) { send(res, 404, 'text/html; charset=utf-8', renderSimple('Job not found', 'That job does not exist.')); return; }
          send(res, 200, 'text/html; charset=utf-8', renderJob({ business: options.business, job, csrfToken: current.identity.csrfToken }));
          return;
        }
        const actionMatch = path.match(/^\/staff\/jobs\/([A-Za-z0-9_-]+)\/(approve|reject|close|appointments)$/);
        const resolveMatch = path.match(/^\/staff\/jobs\/([A-Za-z0-9_-]+)\/delivery\/([A-Za-z0-9_-]+)\/resolve$/);
        if (method === 'POST' && (actionMatch || resolveMatch)) {
          let form: Record<string, string>;
          try { form = formBody(await readBody(req, MAX_FORM_BYTES)); } catch { send(res, 400, 'text/plain; charset=utf-8', 'Bad request'); return; }
          if (!options.auth.verifyCsrf(current.identity, form.csrf)) {
            send(res, 403, 'text/html; charset=utf-8', renderSimple('Request rejected', 'The security token was missing or invalid. Reload the job and try again.'));
            return;
          }
          const jobId = actionMatch ? actionMatch[1] : resolveMatch![1];
          const actor = 'operator:staff';
          let result: any;
          try {
            if (actionMatch) {
              if (actionMatch[2] === 'approve') result = options.service.approve(jobId, actor);
              if (actionMatch[2] === 'reject') result = options.service.reject(jobId, form.reason ?? '', actor);
              if (actionMatch[2] === 'close') result = options.service.closeJob(jobId, form.reason ?? '', actor);
              if (actionMatch[2] === 'appointments') {
                const normaliseDate = (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? `${value}:00Z` : value;
                result = options.service.addAppointment(jobId, {
                  startsAt: normaliseDate(form.startsAt ?? ''), endsAt: normaliseDate(form.endsAt ?? ''), note: form.note ?? '',
                }, actor);
              }
            } else if (resolveMatch) {
              const deliveryId = resolveMatch[2];
              const delivery = options.service.listDeliveries(jobId).find((item: any) => item.id === deliveryId);
              if (!delivery) result = { kind: 'conflict', reason: 'NOT_FOUND' };
              else if (form.decision !== 'accepted' && form.decision !== 'failed') result = { kind: 'conflict', reason: 'INVALID_DECISION' };
              else result = options.service.resolveDelivery(deliveryId, form.decision, form.note ?? '', actor);
            }
          } catch (error: any) {
            if (['REASON_REQUIRED', 'APPOINTMENT_TIME_INVALID'].includes(error?.code)) {
              send(res, 400, 'text/html; charset=utf-8', renderSimple('Check the form', 'A reason or valid appointment time is required.')); return;
            }
            send(res, 503, 'text/html; charset=utf-8', renderSimple('Action not completed', 'The action could not be completed. Reload the job and check its state.')); return;
          }
          if (result?.kind === 'conflict') {
            const job = options.service.getJob(jobId);
            if (!job) { send(res, 404, 'text/html; charset=utf-8', renderSimple('Job not found', 'That job does not exist.')); return; }
            send(res, 409, 'text/html; charset=utf-8', renderJob({
              business: options.business, job, csrfToken: current.identity.csrfToken,
              message: 'That action conflicts with the job’s current state. Nothing further was queued or sent.',
            }));
            return;
          }
          res.writeHead(303, { Location: `/staff/jobs/${jobId}`, ...baseHeaders() });
          res.end();
          return;
        }
        send(res, 404, 'text/html; charset=utf-8', renderSimple('Not found', 'That staff page does not exist.'));
        return;
      }

      send(res, 404, 'text/html; charset=utf-8', renderSimple('Not found', 'That page does not exist.'));
    } catch (error) {
      if (error instanceof BodyError) {
        json(res, error.status, { error: error.message });
        return;
      }
      // Never reflect raw exception text or enquiry data to a browser.
      json(res, 500, { error: 'INTERNAL_ERROR' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('pilot server did not bind a TCP port'); }
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`,
    server,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
