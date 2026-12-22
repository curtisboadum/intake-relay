// IR-05 operator form gateway over real ephemeral loopback sockets, a fake
// n8n listener and the real relay-core running in the same process.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startGateway } from '../src/gateway.ts';
import type { Gateway, GatewayOptions } from '../src/gateway.ts';

interface CallResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any;
}

function call(
  base: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<CallResult> {
  const target = new URL(base);
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined && headers['content-length'] === undefined) {
    headers['content-length'] = String(Buffer.byteLength(options.body));
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port),
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try { json = JSON.parse(text); } catch { json = undefined; }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(10_000, () => req.destroy(new Error('test request timeout')));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const jsonPost = (base: string, path: string, value: unknown, headers: Record<string, string> = {}) =>
  call(base, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  });

const apiPost = (gateway: Gateway, path: string, value: unknown, headers: Record<string, string> = {}) =>
  jsonPost(gateway.url, path, value, { origin: gateway.url, 'x-relay-demo': '1', ...headers });

let contactSeq = 0;
function uniquePayload(overrides: Record<string, any> = {}): Record<string, any> {
  contactSeq += 1;
  return {
    name: `Jordan Miles ${contactSeq}`,
    company: 'Alder & Pine Home Services',
    email: `jordan.${contactSeq}@example.test`,
    phone: `+4477009${String(contactSeq).padStart(5, '0')}`,
    service_type: 'boiler_repair',
    urgency: 'normal',
    message: 'Our boiler needs a routine service. Please book a visit.',
    source: 'website_form',
    consent: true,
    ...overrides,
  };
}

const quotePayload = () =>
  uniquePayload({
    service_type: 'water_heater_quote',
    urgency: 'high',
    message: 'Our water heater is leaking and we would like a quote for a replacement.',
  });

const enquiryBody = (requestId = randomUUID(), payload = uniquePayload()) => ({ request_id: requestId, payload });

const count = (gateway: Gateway, sql: string): number =>
  Number((gateway.core.relay.db.prepare(sql).get() as any).n);

function send(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readRequestBody(req: IncomingMessage, max = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > max) throw new Error('oversize request');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

interface IntakeCall {
  path: string;
  raw: string;
  wrapper: any;
  executionId: string;
  bridge: string | undefined;
  coreStatus: number;
  coreJson: any;
}

interface WaitingCall {
  executionId: string;
  raw: string;
  body: any;
  bridge: string | undefined;
  signed: boolean;
}

interface FakeN8n {
  waitingConflict?: (id:string)=>string;
  url: string;
  port: number;
  intakeCalls: IntakeCall[];
  waitingCalls: WaitingCall[];
  failNextIntake: boolean;
  redirectNextIntake: boolean;
  omitExecution: boolean;
  waitingStatus: (executionId: string, attempt: number) => number;
  receiptMutation: ((receipt: Record<string, any>, executionId: string, port: number) => void) | null;
  close(): Promise<void>;
}

async function startFakeN8n(bridgeKey: string, coreUrl: () => string): Promise<FakeN8n> {
  let sequence = 0;
  const waitingAttempts = new Map<string, number>();
  const signatureFor = (executionId: string) =>
    createHash('sha256').update(`${bridgeKey}:${executionId}`).digest('hex');
  const fake: FakeN8n = {
    url: '',
    port: 0,
    intakeCalls: [],
    waitingCalls: [],
    failNextIntake: false,
    redirectNextIntake: false,
    omitExecution: false,
    waitingStatus: () => 200,
    receiptMutation: null,
    close: async () => {},
  };

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const raw = await readRequestBody(req);

      if (path === '/webhook/intake') {
        if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        if (req.headers['x-relay-bridge'] !== bridgeKey) return send(res, 401, { error: 'UNAUTHORIZED' });
        let wrapper: any;
        try { wrapper = JSON.parse(raw); } catch { return send(res, 400, { error: 'INVALID_JSON' }); }
        const executionId = fake.omitExecution ? '' : String(5000 + ++sequence);
        const record: IntakeCall = {
          path,
          raw,
          wrapper,
          executionId,
          bridge: req.headers['x-relay-bridge'] as string | undefined,
          coreStatus: 0,
          coreJson: undefined,
        };
        fake.intakeCalls.push(record);
        if (fake.redirectNextIntake) {
          fake.redirectNextIntake = false;
          res.writeHead(302, { location: 'http://127.0.0.1:1/redirected' });
          res.end();
          return;
        }
        const forwarded = await call(coreUrl(), {
          method: 'POST',
          path: '/intake',
          headers: {
            'content-type': 'application/json',
            ...(executionId ? { 'x-n8n-execution': executionId } : {}),
          },
          body: raw,
        });
        record.coreStatus = forwarded.status;
        record.coreJson = forwarded.json;
        if (forwarded.status !== 200) return send(res, forwarded.status, forwarded.json ?? { error: 'UPSTREAM_FAILED' });
        if (fake.failNextIntake) {
          fake.failNextIntake = false;
          return send(res, 500, { error: 'WORKFLOW_ERROR' });
        }
        const receipt: Record<string, unknown> = {};
        for (const key of ['intake_id', 'status', 'duplicate', 'model_mode', 'reason_code']) {
          if (forwarded.json && key in forwarded.json) receipt[key] = forwarded.json[key];
        }
        if (!receipt.duplicate && receipt.status === 'AWAITING_APPROVAL' && executionId) {
          receipt.resumeUrl = `http://127.0.0.1:${fake.port}/webhook-waiting/${executionId}?signature=${signatureFor(executionId)}`;
        }
        fake.receiptMutation?.(receipt, executionId || '5001', fake.port);
        send(res, 200, receipt);
        return;
      }

      const target = new URL(req.url ?? '/', 'http://127.0.0.1');
      const waiting = /^\/webhook-waiting\/(\d{1,32})$/.exec(target.pathname);
      if (waiting) {
        if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        if (req.headers['x-relay-bridge'] !== bridgeKey) return send(res, 401, { error: 'UNAUTHORIZED' });
        let body: any;
        try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'INVALID_JSON' }); }
        const signed = target.search === `?signature=${signatureFor(waiting[1])}`;
        fake.waitingCalls.push({
          executionId: waiting[1],
          raw,
          body,
          bridge: req.headers['x-relay-bridge'] as string | undefined,
          signed,
        });
        if (!signed) return send(res, 400, { error: 'INVALID_SIGNATURE' });
        const attempt = (waitingAttempts.get(waiting[1]) ?? 0) + 1;
        waitingAttempts.set(waiting[1], attempt);
        const status = fake.waitingStatus(waiting[1], attempt);
        send(res, status, status===200 ? {ok:true} : status===409 ? {code:409, message:fake.waitingConflict?.(waiting[1]) ?? 'conflict'} : {error:'NOT_FOUND'});
        return;
      }

      send(res, 404, { error: 'NOT_FOUND' });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL' });
      else res.destroy();
    });
  });

  const port = await listen(server);
  fake.url = `http://127.0.0.1:${port}`;
  fake.port = port;
  fake.close = () => closeServer(server);
  return fake;
}

interface SetupOptions {
  gateway?: Partial<GatewayOptions>;
  omitExecution?: boolean;
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const bridgeKey = randomBytes(32).toString('hex');
  let coreUrl = '';
  const n8n = await startFakeN8n(bridgeKey, () => coreUrl);
  if (options.omitExecution) n8n.omitExecution = true;
  let gateway: Gateway;
  try {
    gateway = await startGateway({ port: 0, corePort: 0, n8nPort: n8n.port, bridgeKey, ...options.gateway });
  } catch (error) {
    await n8n.close();
    throw error;
  }
  coreUrl = gateway.core.url;
  t.after(async () => {
    await gateway.close();
    await n8n.close();
  });
  return { bridgeKey, n8n, gateway };
}

test('startGateway refuses a weak bridge key and non-numeric bridge ports', async () => {
  const key = randomBytes(32).toString('hex');
  await assert.rejects(startGateway({ n8nPort: 3000, bridgeKey: 'short' }), /bridgeKey/);
  await assert.rejects(startGateway({ n8nPort: 3000, bridgeKey: 'x'.repeat(31) }), /bridgeKey/);
  await assert.rejects(startGateway({ n8nPort: 3000, bridgeKey: 42 as any }), /bridgeKey/);
  await assert.rejects(startGateway({ n8nPort: 0, bridgeKey: key }), /n8nPort/);
  await assert.rejects(startGateway({ n8nPort: 65536, bridgeKey: key }), /n8nPort/);
  await assert.rejects(startGateway({ n8nPort: '3000' as any, bridgeKey: key }), /n8nPort/);
  await assert.rejects(startGateway({ n8nPort: 3000, bridgeKey: key, port: -1 }), /port/);
});

test('serves only allowlisted demo assets with a self-only CSP', async (t) => {
  const { gateway } = await setup(t);
  const root = await call(gateway.url, { path: '/' });
  assert.equal(root.status, 200);
  assert.match(String(root.headers['content-type']), /^text\/html/);
  assert.match(root.text, /<form id="enquiry"/);
  const explicit = await call(gateway.url, { path: '/form.html' });
  assert.equal(explicit.status, 200);
  assert.equal(explicit.text, root.text);

  const assets: Array<[string, string]> = [
    ['/style.css', 'text/css'],
    ['/heater.svg', 'image/svg+xml'],
    ['/fonts/fraunces.woff2', 'font/woff2'],
    ['/fonts/public-sans.woff2', 'font/woff2'],
  ];
  for (const [path, type] of assets) {
    const asset = await call(gateway.url, { path });
    assert.equal(asset.status, 200, path);
    assert.equal(String(asset.headers['content-type']).startsWith(type), true, path);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff');
    assert.equal(asset.headers['cache-control'], 'no-store');
  }

  const js = await call(gateway.url, { path: '/form.js' });
  if (existsSync(join(process.cwd(), 'demo', 'form.js'))) {
    assert.equal(js.status, 200);
    assert.equal(String(js.headers['content-type']).startsWith('text/javascript'), true);
  } else {
    assert.equal(js.status, 404);
  }

  const csp = String(root.headers['content-security-policy']);
  for (const rule of [
    "default-src 'self'",
    "script-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ]) {
    assert.equal(csp.includes(rule), true, rule);
  }
  assert.equal(csp.includes("'unsafe-inline'"), false);

  for (const path of [
    '/.git/config',
    '/.env',
    '/fonts/',
    '/fonts/fraunces-OFL.txt',
    '/../AGENTS.md',
    '/%2e%2e/AGENTS.md',
    '/demo/form.html',
    '/src/gateway.ts',
  ]) {
    const missing = await call(gateway.url, { path });
    assert.equal(missing.status, 404, path);
  }
  assert.equal(
    (await call(gateway.url, { method: 'POST', path: '/', headers: { 'content-type': 'text/plain' }, body: 'x' })).status,
    405,
  );
});

test('enforces the literal loopback Host, rejects forwarding and foreign origins, and adds no CORS', async (t) => {
  const { gateway } = await setup(t);
  assert.equal((await call(gateway.url, { path: '/' })).status, 200);
  assert.equal((await call(gateway.url, { path: '/', headers: { host: 'example.test' } })).status, 400);
  assert.equal((await call(gateway.url, { path: '/', headers: { host: '127.0.0.1' } })).status, 400);
  for (const [name, value] of [
    ['x-forwarded-for', '203.0.113.7'],
    ['x-forwarded-host', 'evil.test'],
    ['x-forwarded-proto', 'https'],
    ['forwarded', 'for=203.0.113.7'],
    ['x-real-ip', '203.0.113.7'],
  ]) {
    assert.equal((await call(gateway.url, { path: '/', headers: { [name]: value } })).status, 400, name);
  }
  assert.equal((await call(gateway.url, { path: '/', headers: { origin: 'https://evil.test' } })).status, 403);
  assert.equal((await call(gateway.url, { path: '/', headers: { origin: gateway.url } })).status, 200);

  const preflight = await call(gateway.url, {
    method: 'OPTIONS',
    path: '/api/enquiries',
    headers: { origin: gateway.url, 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
});

test('api posts require the exact origin, JSON content type and demo header', async (t) => {
  const { gateway, n8n } = await setup(t);
  const body = enquiryBody();
  assert.equal((await jsonPost(gateway.url, '/api/enquiries', body)).status, 403);
  assert.equal(
    (await jsonPost(gateway.url, '/api/enquiries', body, { origin: 'https://evil.test', 'x-relay-demo': '1' })).status,
    403,
  );
  assert.equal((await jsonPost(gateway.url, '/api/enquiries', body, { origin: gateway.url })).status, 403);
  assert.equal(
    (await jsonPost(gateway.url, '/api/enquiries', body, { origin: gateway.url, 'x-relay-demo': '0' })).status,
    403,
  );
  assert.equal(
    (await jsonPost(gateway.url, '/api/enquiries', body, {
      origin: gateway.url,
      'x-relay-demo': '1',
      'content-type': 'text/plain',
    })).status,
    415,
  );
  assert.equal(
    (await call(gateway.url, {
      method: 'POST',
      path: '/api/enquiries',
      headers: { origin: gateway.url, 'x-relay-demo': '1', 'content-type': 'application/json' },
      body: '{',
    })).status,
    400,
  );
  assert.equal((await apiPost(gateway, '/api/enquiries', { ...body, extra: 1 })).status, 400);
  assert.equal((await call(gateway.url, { path: '/api/enquiries' })).status, 405);
  assert.equal((await apiPost(gateway, '/api/nope', {})).status, 404);
  assert.equal(n8n.intakeCalls.length, 0);
});

test('builds the canonical envelope server-side and forwards a signed wrapper to n8n', async (t) => {
  const { gateway, n8n, bridgeKey } = await setup(t);
  const requestId = randomUUID();
  const payload = uniquePayload();
  const result = await apiPost(gateway, '/api/enquiries', { request_id: requestId, payload });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.duplicate, false);
  assert.equal(result.json.model_mode, 'rules');
  assert.match(result.json.intake_id, /^int_/);
  assert.equal('approval_token' in result.json, false);
  assert.equal(result.text.includes(bridgeKey), false);

  assert.equal(n8n.intakeCalls.length, 1);
  const sent = n8n.intakeCalls[0];
  assert.equal(sent.path, '/webhook/intake');
  assert.equal(sent.bridge, bridgeKey);
  assert.deepEqual(Object.keys(sent.wrapper).sort(), ['body', 'nonce', 'signature', 'timestamp']);
  assert.match(sent.wrapper.nonce, /^[a-f0-9]{32}$/);
  assert.match(sent.wrapper.signature, /^[a-f0-9]{64}$/);

  const command = JSON.parse(sent.wrapper.body);
  assert.deepEqual(Object.keys(command).sort(), ['envelope', 'kind']);
  assert.equal(command.kind, 'intake');
  const envelope = command.envelope;
  assert.deepEqual(Object.keys(envelope).sort(), [
    'correlation_id', 'event_id', 'event_type', 'idempotency_key', 'occurred_at', 'payload', 'producer', 'schema_version',
  ]);
  assert.equal(envelope.event_id, `evt-${requestId}`);
  assert.equal(envelope.correlation_id, `corr-${requestId}`);
  assert.equal(envelope.idempotency_key, `website_form:${requestId}`);
  assert.equal(envelope.event_type, 'intake.received');
  assert.equal(envelope.schema_version, '1.0');
  assert.equal(envelope.producer, 'website_form');
  assert.match(envelope.occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(envelope.payload.source, 'website_form');
  assert.equal(envelope.payload.consent, true);
  for (const field of ['name', 'email', 'phone', 'company', 'service_type', 'urgency', 'message']) {
    assert.equal(envelope.payload[field], payload[field], field);
  }
  assert.equal(sent.raw.includes('approval_token'), false);
});

test('keeps the required contact slots, omits an empty company and requires one contact', async (t) => {
  const { gateway, n8n } = await setup(t);
  const emailOnly = uniquePayload({ company: '', phone: '' });
  const first = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: emailOnly });
  assert.equal(first.status, 200, first.text);
  let envelope = JSON.parse(n8n.intakeCalls[0].wrapper.body).envelope;
  assert.equal(envelope.payload.email, emailOnly.email);
  assert.equal(envelope.payload.phone, '');
  assert.equal('company' in envelope.payload, false);

  const phoneOnly = uniquePayload({ company: '', email: '' });
  const second = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: phoneOnly });
  assert.equal(second.status, 200, second.text);
  envelope = JSON.parse(n8n.intakeCalls[1].wrapper.body).envelope;
  assert.equal(envelope.payload.email, '');
  assert.equal(envelope.payload.phone, phoneOnly.phone);
  assert.equal('company' in envelope.payload, false);

  const before = n8n.intakeCalls.length;
  assert.equal(
    (await apiPost(gateway, '/api/enquiries', {
      request_id: randomUUID(),
      payload: uniquePayload({ email: '', phone: '' }),
    })).status,
    400,
  );
  assert.equal(
    (await apiPost(gateway, '/api/enquiries', {
      request_id: randomUUID(),
      payload: uniquePayload({ email: 'not-an-email', phone: '' }),
    })).status,
    400,
  );
  assert.equal(
    (await apiPost(gateway, '/api/enquiries', {
      request_id: randomUUID(),
      payload: uniquePayload({ email: '', phone: '12345' }),
    })).status,
    400,
  );
  assert.equal(n8n.intakeCalls.length, before);
});

test('enforces the exact nine-field payload and true consent', async (t) => {
  const { gateway, n8n } = await setup(t);
  const requestId = randomUUID();
  const missingConsent = uniquePayload();
  delete missingConsent.consent;
  const cases: any[] = [
    { request_id: requestId, payload: { ...uniquePayload(), consent: false } },
    { request_id: requestId, payload: { ...uniquePayload(), consent: 'true' } },
    { request_id: requestId, payload: { ...uniquePayload(), source: 'email' } },
    { request_id: requestId, payload: { ...uniquePayload(), urgency: 'urgent' } },
    { request_id: requestId, payload: { ...uniquePayload(), extra: 'x' } },
    { request_id: requestId, payload: missingConsent },
    { request_id: 'not-a-uuid', payload: uniquePayload() },
    { request_id: randomUUID().toUpperCase(), payload: uniquePayload() },
    { request_id: requestId, payload: { ...uniquePayload(), name: '   ' } },
    { request_id: requestId, payload: { ...uniquePayload(), name: 'x'.repeat(201) } },
    { request_id: requestId, payload: { ...uniquePayload(), message: '   ' } },
    { request_id: requestId, payload: { ...uniquePayload(), message: 'x'.repeat(5001) } },
  ];
  for (const [index, value] of cases.entries()) {
    const result = await apiPost(gateway, '/api/enquiries', value);
    assert.equal(result.status, 400, `case ${index}: ${result.text}`);
  }
  assert.equal(n8n.intakeCalls.length, 0);
});

test('bounds API request bodies', async (t) => {
  const { gateway, n8n } = await setup(t);
  const result = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: uniquePayload({ company: 'x'.repeat(20_000) }),
  });
  assert.equal(result.status, 413);
  assert.equal(n8n.intakeCalls.length, 0);
});

test('hands the approval token to one browser response only, never twice or concurrently', async (t) => {
  const { gateway, n8n } = await setup(t);
  const requestId = randomUUID();
  const body = { request_id: requestId, payload: quotePayload() };
  const first = await apiPost(gateway, '/api/enquiries', body);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.status, 'AWAITING_APPROVAL');
  assert.equal(first.json.duplicate, false);
  assert.equal(typeof first.json.approval_token, 'string');
  const token = first.json.approval_token;

  const duplicate = await apiPost(gateway, '/api/enquiries', body);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.duplicate, true);
  assert.equal('approval_token' in duplicate.json, false);
  assert.equal(duplicate.text.includes(token), false);

  const concurrentBody = { request_id: randomUUID(), payload: quotePayload() };
  const results = await Promise.all([
    apiPost(gateway, '/api/enquiries', concurrentBody),
    apiPost(gateway, '/api/enquiries', concurrentBody),
  ]);
  assert.equal(results.every((result) => result.status === 200), true, results.map((result) => result.text).join('\n'));
  const withToken = results.filter((result) => typeof result.json.approval_token === 'string');
  assert.equal(withToken.length, 1);
  assert.equal(results.filter((result) => result.json.duplicate === true).length, 1);
  const concurrentToken = withToken[0].json.approval_token;

  for (const raw of n8n.intakeCalls.map((entry) => entry.raw)) {
    assert.equal(raw.includes(token), false);
    assert.equal(raw.includes(concurrentToken), false);
  }
});

test('an accepted decision resumes the waiting execution and never delivers directly', async (t) => {
  const { gateway, n8n, bridgeKey } = await setup(t);
  const created = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
  assert.equal(created.status, 200, created.text);
  const id = created.json.intake_id;
  const token = created.json.approval_token;
  const executionId = n8n.intakeCalls[0].executionId;
  assert.match(executionId, /^\d+$/);

  const decided = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'approved' });
  assert.equal(decided.status, 200, decided.text);
  assert.deepEqual(decided.json, { intake_id: id, status: 'DELIVERY_QUEUED' });
  assert.equal(n8n.waitingCalls.length, 1);
  const waiting = n8n.waitingCalls[0];
  assert.equal(waiting.executionId, executionId);
  assert.equal(waiting.bridge, bridgeKey);
  assert.equal(waiting.signed, true);
  assert.deepEqual(Object.keys(waiting.body).sort(), ['deliveryCommand', 'intake_id', 'status']);
  assert.equal(waiting.body.intake_id, id);
  assert.equal(waiting.body.status, 'DELIVERY_QUEUED');
  assert.equal(JSON.parse(waiting.body.deliveryCommand.body).kind, 'deliver');
  assert.equal(waiting.raw.includes(token), false);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM outbox'), 1);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);

  const again = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'approved' });
  assert.equal(again.status, 409);
  assert.equal(n8n.waitingCalls.length, 1);

  const unknown = await apiPost(gateway, '/api/decision', {
    intake_id: `int_${randomUUID()}`,
    token,
    decision: 'approved',
  });
  assert.equal(unknown.status, 400);
});

test('a rejected decision resumes with REJECTED and no delivery command', async (t) => {
  const { gateway, n8n } = await setup(t);
  const created = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
  const id = created.json.intake_id;
  const token = created.json.approval_token;

  const decided = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'rejected' });
  assert.equal(decided.status, 200, decided.text);
  assert.deepEqual(decided.json, { intake_id: id, status: 'REJECTED' });
  assert.equal(n8n.waitingCalls.length, 1);
  assert.deepEqual(Object.keys(n8n.waitingCalls[0].body).sort(), ['intake_id', 'status']);
  assert.equal(n8n.waitingCalls[0].body.status, 'REJECTED');
  assert.equal(n8n.waitingCalls[0].raw.includes(token), false);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM outbox'), 0);
});

test('rejects missing, unsigned or altered signed Wait resume URLs from the bridge', async (t) => {
  const signature = (key: string, executionId: string) =>
    createHash('sha256').update(`${key}:${executionId}`).digest('hex');
  const cases: Array<{
    name: string;
    mutate: (receipt: Record<string, any>, executionId: string, port: number, key: string) => void;
  }> = [
    { name: 'missing', mutate: (receipt) => { delete receipt.resumeUrl; } },
    {
      name: 'unsigned',
      mutate: (receipt, executionId, port) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}`;
      },
    },
    {
      name: 'wrong host',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://localhost:${port}/webhook-waiting/${executionId}?signature=${signature(key, executionId)}`;
      },
    },
    {
      name: 'wrong port',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port + 1}/webhook-waiting/${executionId}?signature=${signature(key, executionId)}`;
      },
    },
    {
      name: 'credentials',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://user:pass@127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${signature(key, executionId)}`;
      },
    },
    {
      name: 'hash',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${signature(key, executionId)}#x`;
      },
    },
    {
      name: 'extra query',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${signature(key, executionId)}&x=1`;
      },
    },
    {
      name: 'uppercase signature',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${signature(key, executionId).toUpperCase()}`;
      },
    },
    {
      name: 'wrong execution',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}0?signature=${signature(key, `${executionId}0`)}`;
      },
    },
    {
      name: 'wrong path',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}/extra?signature=${signature(key, executionId)}`;
      },
    },
  ];
  for (const item of cases) {
    const { gateway, n8n, bridgeKey } = await setup(t);
    n8n.receiptMutation = (receipt, executionId, port) => item.mutate(receipt, executionId, port, bridgeKey);
    const result = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
    assert.equal(result.status, 502, item.name);
    assert.deepEqual(result.json, { error: 'UPSTREAM_INVALID' }, item.name);
    assert.equal('approval_token' in result.json, false, item.name);
    assert.equal(n8n.waitingCalls.length, 0, item.name);
  }
});

test('a receipt without an n8n execution id cannot be decided', async (t) => {
  const { gateway, n8n } = await setup(t, { omitExecution: true });
  const created = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
  assert.equal(created.status, 200, created.text);
  assert.equal(typeof created.json.approval_token, 'string');
  const decided = await apiPost(gateway, '/api/decision', {
    intake_id: created.json.intake_id,
    token: created.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decided.status, 400);
  assert.equal(n8n.waitingCalls.length, 0);
});

test('retries only an early Wait 404, then fails explicitly without delivering', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = (_id, attempt) => (attempt <= 2 ? 404 : 200);
  const first = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
  const firstDecision = await apiPost(gateway, '/api/decision', {
    intake_id: first.json.intake_id,
    token: first.json.approval_token,
    decision: 'approved',
  });
  assert.equal(firstDecision.status, 200, firstDecision.text);
  assert.equal(n8n.waitingCalls.length, 3);

  n8n.waitingStatus = () => 404;
  const second = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: quotePayload() });
  const failed = await apiPost(gateway, '/api/decision', {
    intake_id: second.json.intake_id,
    token: second.json.approval_token,
    decision: 'approved',
  });
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.json, { error: 'RESUME_FAILED' });
  assert.equal(n8n.waitingCalls.length, 8);
  const outbox = gateway.core.relay.db
    .prepare('SELECT status FROM outbox WHERE intake_id = ?')
    .get(second.json.intake_id) as any;
  assert.equal(outbox.status, 'QUEUED');
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});

test('bridge errors authenticate, map only a known execution and dead-letter once', async (t) => {
  const { gateway, n8n, bridgeKey } = await setup(t);
  n8n.failNextIntake = true;
  const sent = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: uniquePayload() });
  assert.equal(sent.status, 502);
  const executionId = n8n.intakeCalls[0].executionId;
  const intake = gateway.core.relay.db.prepare('SELECT intake_id FROM intake_events LIMIT 1').get() as any;
  const intakeId = String(intake.intake_id);

  assert.equal((await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId })).status, 401);
  assert.equal(
    (await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId }, {
      'x-relay-bridge': randomBytes(32).toString('hex'),
    })).status,
    401,
  );
  assert.equal(
    (await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId }, {
      'x-relay-bridge': bridgeKey,
      origin: 'https://evil.test',
    })).status,
    403,
  );
  assert.equal(
    (await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId, reason: 'ARBITRARY' }, {
      'x-relay-bridge': bridgeKey,
    })).status,
    400,
  );
  assert.equal(
    (await jsonPost(gateway.url, '/bridge/errors', { execution_id: intakeId }, {
      'x-relay-bridge': bridgeKey,
    })).status,
    400,
  );

  const mapped = await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId }, {
    'x-relay-bridge': bridgeKey,
  });
  assert.equal(mapped.status, 200, mapped.text);
  assert.equal(mapped.json.intake_id, intakeId);
  assert.equal(mapped.json.recorded, true);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM dead_letters'), 1);
  assert.equal(count(gateway, "SELECT count(*) AS n FROM audit_log WHERE action = 'error.dead_lettered'"), 1);
  const letter = gateway.core.relay.db.prepare('SELECT reason_code FROM dead_letters LIMIT 1').get() as any;
  assert.equal(letter.reason_code, 'WORKFLOW_ERROR');

  const repeated = await jsonPost(gateway.url, '/bridge/errors', { execution_id: executionId }, {
    'x-relay-bridge': bridgeKey,
  });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.json.recorded, false);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM dead_letters'), 1);

  assert.equal(
    (await jsonPost(gateway.url, '/bridge/errors', { execution_id: '99999999' }, {
      'x-relay-bridge': bridgeKey,
    })).status,
    404,
  );
});

test('forwards smokeFailureEventId to the core behind the bridge', async (t) => {
  const requestId = randomUUID();
  const { gateway, n8n } = await setup(t, { gateway: { smokeFailureEventId: `evt-${requestId}` } });
  const result = await apiPost(gateway, '/api/enquiries', { request_id: requestId, payload: uniquePayload() });
  assert.equal(result.status, 502);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM intake_events'), 1);
  assert.equal(n8n.intakeCalls.length, 1);
});

test('keeps rules mode under CI even when the real model is enabled', async (t) => {
  const previous = process.env.CI;
  process.env.CI = 'true';
  try {
    const { gateway } = await setup(t, { gateway: { allowRealModel: true } });
    const result = await apiPost(gateway, '/api/enquiries', {
      request_id: randomUUID(),
      payload: uniquePayload(),
    });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.model_mode, 'rules');
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
});

test('status returns the redacted summary plus duplicates, model mode and CRM status without a token', async (t) => {
  const { gateway } = await setup(t);
  const body = { request_id: randomUUID(), payload: quotePayload() };
  const created = await apiPost(gateway, '/api/enquiries', body);
  const id = created.json.intake_id;
  const token = created.json.approval_token;

  const status = await apiPost(gateway, '/api/status', { intake_id: id });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.intake_id, id);
  assert.equal(status.json.status, 'AWAITING_APPROVAL');
  assert.equal(status.json.duplicates, 0);
  assert.equal(status.json.model_mode, 'rules');
  assert.equal(status.json.crm_status, null);
  assert.equal('approval_token' in status.json, false);
  for (const forbidden of [body.payload.email, body.payload.phone, body.payload.message, token]) {
    assert.equal(status.text.includes(forbidden), false);
  }

  gateway.core.relay.db
    .prepare("INSERT INTO crm_sync (intake_id, sink, status) VALUES (?, 'crm_sync', 'SYNCED')")
    .run(id);
  const crm = await apiPost(gateway, '/api/status', { intake_id: id });
  assert.equal(crm.json.crm_status, 'SYNCED');

  await apiPost(gateway, '/api/enquiries', body);
  const after = await apiPost(gateway, '/api/status', { intake_id: id });
  assert.equal(after.json.duplicates, 1);

  assert.equal((await apiPost(gateway, '/api/status', { intake_id: `int_${randomUUID()}` })).status, 404);
  assert.equal((await apiPost(gateway, '/api/status', {})).status, 400);
  assert.equal((await apiPost(gateway, '/api/status', { intake_id: id, extra: 1 })).status, 400);
});

test('does not follow a redirect from the bridge', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.redirectNextIntake = true;
  const result = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: uniquePayload() });
  assert.equal(result.status, 502);
  assert.equal(n8n.intakeCalls.length, 1);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM intake_events'), 0);
});
test('resume retries while the same execution is still running', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = (_id, attempt) => (attempt <= 2 ? 409 : 200);
  n8n.waitingConflict = (id) => 'The execution "' + id + '" is running already.';
  const first = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: quotePayload(),
  });
  const decision = await apiPost(gateway, '/api/decision', {
    intake_id: first.json.intake_id,
    token: first.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decision.status, 200);
  assert.equal(n8n.waitingCalls.length, 3);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});
test('resume does not retry a finished execution', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = (_id, attempt) => (attempt <= 2 ? 409 : 200);
  n8n.waitingConflict = (id) => 'The execution "' + id + '" has finished already.';
  const first = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: quotePayload(),
  });
  const decision = await apiPost(gateway, '/api/decision', {
    intake_id: first.json.intake_id,
    token: first.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decision.status, 502);
  assert.equal(n8n.waitingCalls.length, 1);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});

test('identity conflict on phone change', async (t) => {
  const { gateway } = await setup(t);
  const a = quotePayload();
  const x = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), a));
  assert.equal(x.status, 200);

  const b = quotePayload();
  const y = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), b));
  assert.equal(y.status, 200);

  const z = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), { ...a, phone: b.phone }));
  assert.equal(z.status, 409);
  assert.deepEqual(z.json, { error: 'IDENTITY_CONFLICT' });

  assert.equal(count(gateway, 'SELECT count(*) AS n FROM intake_events'), 2);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);

  const w = await apiPost(
    gateway,
    '/api/enquiries',
    enquiryBody(randomUUID(), { ...a, phone: '+447700900997' }),
  );
  assert.equal(w.status, 409);
  assert.deepEqual(w.json, { error: 'IDENTITY_CONFLICT' });
});

test('status shows timing and counts duplicates for just this enquiry', async (t) => {
  const { gateway } = await setup(t);
  const a = { request_id: randomUUID(), payload: quotePayload() };
  const b = { request_id: randomUUID(), payload: quotePayload() };
  const first = await apiPost(gateway, '/api/enquiries', a);
  const other = await apiPost(gateway, '/api/enquiries', b);
  await apiPost(gateway, '/api/enquiries', a);
  const x = await apiPost(gateway, '/api/status', { intake_id: first.json.intake_id });
  const y = await apiPost(gateway, '/api/status', { intake_id: other.json.intake_id });
  assert.equal(x.json.duplicates, 1);
  assert.equal(y.json.duplicates, 0);
  const db = gateway.core.relay.db;
  const times = db
    .prepare(
      'SELECT i.received_at, d.created_at FROM intake_events i JOIN drafts d ON i.intake_id = d.intake_id WHERE i.intake_id = ?',
    )
    .get(first.json.intake_id) as any;
  assert.equal(x.json.pipeline_ms, Date.parse(times.created_at) - Date.parse(times.received_at));
  assert.equal(x.json.total_ms, null);
  assert.equal(x.json.approval_wait_ms, null);
});

test('wait recovery retains one failed Wait and retries the identical signed payload once', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = () => 503;
  const created = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  assert.equal(created.status, 200, created.text);
  const id = created.json.intake_id;
  const token = created.json.approval_token;
  const intakeCalls = n8n.intakeCalls.length;

  const decided = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'approved' });
  assert.equal(decided.status, 502);
  assert.deepEqual(decided.json, { error: 'RESUME_FAILED' });
  assert.equal(n8n.waitingCalls.length, 1);

  const replay = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'approved' });
  assert.equal(replay.status, 409);
  assert.equal(n8n.waitingCalls.length, 1);

  n8n.waitingStatus = () => 200;
  assert.equal(await gateway.retryWaiting(id), true);
  assert.equal(n8n.waitingCalls.length, 2);
  const first = n8n.waitingCalls[0];
  const second = n8n.waitingCalls[1];
  assert.equal(second.executionId, first.executionId);
  assert.equal(second.signed, true);
  assert.equal(second.bridge, first.bridge);
  assert.equal(second.raw === first.raw, true);
  assert.equal(JSON.stringify(second.body) === JSON.stringify(first.body), true);
  const firstNonce = first.body.deliveryCommand.nonce;
  assert.equal(typeof firstNonce, 'string');
  assert.equal(second.body.deliveryCommand.nonce === firstNonce, true);

  assert.equal(await gateway.retryWaiting(id), false);
  assert.equal(n8n.waitingCalls.length, 2);
  assert.equal(n8n.intakeCalls.length, intakeCalls);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});

test('wait recovery concurrent retries claim only one attempt', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = () => 503;
  const created = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const id = created.json.intake_id;
  const decided = await apiPost(gateway, '/api/decision', {
    intake_id: id,
    token: created.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decided.status, 502);
  assert.equal(n8n.waitingCalls.length, 1);

  n8n.waitingStatus = () => 200;
  const results = await Promise.all([gateway.retryWaiting(id), gateway.retryWaiting(id)]);
  assert.deepEqual([...results].sort(), [false, true]);
  assert.equal(n8n.waitingCalls.length, 2);
});

test('wait recovery discards a failed batch and never retries it again', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = () => 503;
  const created = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const id = created.json.intake_id;
  const decided = await apiPost(gateway, '/api/decision', {
    intake_id: id,
    token: created.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decided.status, 502);
  assert.equal(n8n.waitingCalls.length, 1);

  assert.equal(await gateway.retryWaiting(id), false);
  assert.equal(n8n.waitingCalls.length, 2);
  assert.equal(await gateway.retryWaiting(id), false);
  assert.equal(n8n.waitingCalls.length, 2);
});

test('wait recovery leaves nothing after a successful resume or a rejected decision', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = () => 200;
  const approved = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const approvedDecision = await apiPost(gateway, '/api/decision', {
    intake_id: approved.json.intake_id,
    token: approved.json.approval_token,
    decision: 'approved',
  });
  assert.equal(approvedDecision.status, 200, approvedDecision.text);
  assert.equal(await gateway.retryWaiting(approved.json.intake_id), false);

  n8n.waitingStatus = () => 503;
  const rejected = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const rejectedDecision = await apiPost(gateway, '/api/decision', {
    intake_id: rejected.json.intake_id,
    token: rejected.json.approval_token,
    decision: 'rejected',
  });
  assert.equal(rejectedDecision.status, 502);
  assert.deepEqual(rejectedDecision.json, { error: 'RESUME_FAILED' });
  assert.equal(await gateway.retryWaiting(rejected.json.intake_id), false);
  assert.equal(n8n.waitingCalls.length, 2);
});

test('wait recovery is safe for expired, stale and unknown ids', async (t) => {
  const { gateway, n8n } = await setup(t);
  n8n.waitingStatus = () => 503;
  const created = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const id = created.json.intake_id;
  const decided = await apiPost(gateway, '/api/decision', {
    intake_id: id,
    token: created.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decided.status, 502);
  assert.equal(n8n.waitingCalls.length, 1);

  assert.equal(await gateway.retryWaiting(`int_${randomUUID()}`), false);
  assert.equal(await gateway.retryWaiting('not-an-intake'), false);
  assert.equal(n8n.waitingCalls.length, 1);

  n8n.waitingStatus = () => 200;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    t.mock.timers.tick(120_001);
    assert.equal(await gateway.retryWaiting(id), false);
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(n8n.waitingCalls.length, 1);

  n8n.waitingStatus = () => 503;
  const second = await apiPost(gateway, '/api/enquiries', enquiryBody(randomUUID(), quotePayload()));
  const secondDecision = await apiPost(gateway, '/api/decision', {
    intake_id: second.json.intake_id,
    token: second.json.approval_token,
    decision: 'approved',
  });
  assert.equal(secondDecision.status, 502);
  const before = n8n.waitingCalls.length;
  gateway.core.relay.db
    .prepare("UPDATE intake_events SET status = 'DELIVERED_TEST' WHERE intake_id = ?")
    .run(second.json.intake_id);
  n8n.waitingStatus = () => 200;
  assert.equal(await gateway.retryWaiting(second.json.intake_id), false);
  assert.equal(n8n.waitingCalls.length, before);
  assert.equal(count(gateway, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});
