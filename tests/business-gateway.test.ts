// Portable business deployment: capture gateway and business-mode relay server.
// Every case uses a real ephemeral loopback socket, a temporary SQLite file and
// a synthetic in-process transport. No mail server, n8n instance or recipient
// is contacted; the fake bridge only forwards to the relay in this process.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from '../src/gateway.ts';
import type { Gateway } from '../src/gateway.ts';
import { startRelayServer } from '../src/server.ts';
import type { RelayServer, RelayServerOptions } from '../src/server.ts';
import { validateBusiness } from '../src/business.ts';
import type { BusinessProfile } from '../src/business.ts';
import { signPost } from '../src/adapters/signed_post.ts';

const PROFILE: BusinessProfile = validateBusiness(
  JSON.parse(readFileSync(new URL('../config/alder-pine.json', import.meta.url), 'utf8')),
);

const KEYS = {
  secret: Buffer.alloc(32, 0x21),
  signingKey: Buffer.alloc(32, 0x42),
  readKey: Buffer.alloc(32, 0x63),
};

const ALLOWED_STATUSES = [
  'SMTP_ACCEPTED',
  'DELIVERY_QUEUED',
  'AWAITING_APPROVAL',
  'DEAD_LETTER',
  'DELIVERY_UNKNOWN',
  'RETRY_WAIT',
  'BLOCKED',
];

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

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ir-business-gateway-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runtime(dir: string, overrides: Record<string, any> = {}): any {
  return {
    business: PROFILE,
    mailMode: 'capture',
    filename: join(dir, 'relay.sqlite'),
    signingKey: KEYS.signingKey,
    secret: KEYS.secret,
    readKey: KEYS.readKey,
    transport: () => 'success',
    ...overrides,
  };
}

const INBOX: () => Promise<any[]> = async () => [];
const bridgeKey = () => randomBytes(32).toString('hex');

async function startCapture(
  t: TestContext,
  options: { runtime?: any; readInbox?: () => Promise<any[]>; n8nPort?: number; smokeFailureEventId?: string } = {},
): Promise<{ gateway: Gateway; dir: string; rt: any }> {
  const dir = workspace(t);
  const rt = options.runtime ?? runtime(dir);
  const gateway = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: options.n8nPort ?? 1,
    bridgeKey: bridgeKey(),
    capture: { runtime: rt, readInbox: options.readInbox ?? INBOX },
    ...(options.smokeFailureEventId ? { smokeFailureEventId: options.smokeFailureEventId } : {}),
  });
  t.after(async () => { await gateway.close(); });
  return { gateway, dir, rt };
}

// A startup that unexpectedly resolves is closed before the assertion fails, so
// the red run reports the missing rejection instead of leaking open sockets.
async function rejectsGateway(options: Record<string, any>, pattern: RegExp): Promise<void> {
  let gateway: Gateway | undefined;
  try {
    gateway = await startGateway(options as any);
  } catch (error) {
    assert.match(String(error), pattern);
    return;
  }
  await gateway.close();
  assert.fail(`expected startGateway to reject with ${pattern}`);
}

async function rejectsServer(options: Record<string, any>, pattern: RegExp): Promise<void> {
  let server: RelayServer | undefined;
  try {
    server = await startRelayServer(options as any);
  } catch (error) {
    assert.match(String(error), pattern);
    return;
  }
  await server.close();
  assert.fail(`expected startRelayServer to reject with ${pattern}`);
}

function config(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    port: 0,
    bridgeKey: bridgeKey(),
    n8nPort: 1,
    ...overrides,
  };
}

let seq = 0;
function envelope(service = 'water_heater_quote'): Record<string, any> {
  seq += 1;
  const value = JSON.parse(
    readFileSync(new URL('../fixtures/valid/website-water-heater-quote.json', import.meta.url), 'utf8'),
  );
  value.event_id = `evt-biz-${seq}`;
  value.correlation_id = `corr-biz-${seq}`;
  value.idempotency_key = `website_form:biz-${seq}`;
  value.payload.email = `jordan.${seq}@example.test`;
  value.payload.phone = `+4477009${String(seq).padStart(5, '0')}`;
  value.payload.service_type = service;
  return value;
}

const signed = (command: unknown, key = KEYS.secret) =>
  signPost(JSON.stringify(command), key, Date.now());

const bearer = (key: Buffer) => ({ authorization: `Bearer ${key.toString('hex')}` });

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Minimal bridge: it records the signed wrapper, forwards it to the relay core
// and returns only the receipt fields a workflow would see.
interface FakeBridge {
  port: number;
  calls: Array<{ wrapper: any; executionId: string }>;
  close(): Promise<void>;
}

async function startFakeBridge(coreUrl: () => string): Promise<FakeBridge> {
  const calls: FakeBridge['calls'] = [];
  let port = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (path !== '/webhook/intake' || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
        return;
      }
      const wrapper = JSON.parse(raw);
      const executionId = String(4100 + calls.length);
      calls.push({ wrapper, executionId });
      const forwarded = await call(coreUrl(), {
        method: 'POST',
        path: '/intake',
        headers: { 'content-type': 'application/json', 'x-n8n-execution': executionId },
        body: raw,
      });
      const receipt: Record<string, any> = {};
      for (const key of ['intake_id', 'status', 'duplicate', 'model_mode', 'reason_code']) {
        if (forwarded.json && key in forwarded.json) receipt[key] = forwarded.json[key];
      }
      if (!receipt.duplicate && receipt.status === 'AWAITING_APPROVAL') {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${'a'.repeat(64)}`;
      }
      res.writeHead(forwarded.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(receipt));
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'INTERNAL' }));
      } else {
        res.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    calls,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function captureTable(db: any): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capture_executions'").get(),
  );
}

function executionRow(db: any, intakeId: string): any {
  if (!captureTable(db)) return undefined;
  return db.prepare('SELECT execution_id FROM capture_executions WHERE intake_id = ?').get(intakeId);
}

test('capture startup fails closed on mail mode, sender, keys and smoke hooks', async (t) => {
  const dir = workspace(t);
  const base = config();
  await rejectsGateway({ ...base, capture: { runtime: runtime(dir, { mailMode: 'smtp' }), readInbox: INBOX } }, /mailMode|capture/);
  await rejectsGateway(
    { ...base, capture: { runtime: runtime(dir, { business: { ...PROFILE, from: 'desk@alder.example.com' } }), readInbox: INBOX } },
    /\.test|sender/,
  );
  await rejectsGateway({ ...base, capture: { runtime: runtime(dir, { secret: 'short' }), readInbox: INBOX } }, /secret/);
  await rejectsGateway({ ...base, capture: { runtime: runtime(dir), readInbox: 'nope' as any } }, /readInbox/);
  await rejectsGateway(
    { ...base, smokeFailureEventId: 'evt-biz-smoke', capture: { runtime: runtime(dir), readInbox: INBOX } },
    /smokeFailureEventId/,
  );
});

test('capture uses the supplied runtime keys and keeps the legacy browser surface out', async (t) => {
  const { gateway, dir, rt } = await startCapture(t);

  const created = await jsonPost(
    gateway.core.url,
    '/intake',
    signed({ kind: 'intake', envelope: envelope('water_heater_quote') }),
  );
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.status, 'AWAITING_APPROVAL');
  assert.equal('approval_token' in created.json, false);
  assert.equal(created.text.includes('resumeUrl'), false);

  assert.equal((await call(gateway.core.url, { path: '/health' })).status, 401);
  assert.equal((await call(gateway.core.url, { path: '/health', headers: bearer(KEYS.readKey) })).status, 200);
  assert.equal((await call(gateway.core.url, { path: '/intakes/nope', headers: bearer(KEYS.readKey) })).status, 404);
  assert.equal((await call(gateway.core.url, { path: '/intakes/nope' })).status, 401);

  for (const path of ['/form.html', '/form.js', '/style.css', '/api/status', '/api/decision', '/bridge/errors']) {
    const result = path.startsWith('/api/') || path === '/bridge/errors'
      ? await jsonPost(gateway.url, path, {}, { origin: gateway.url, 'x-relay-demo': '1' })
      : await call(gateway.url, { path });
    assert.equal(result.status, 404, `${path}: ${result.text}`);
  }

  const root = await call(gateway.url, { path: '/' });
  if (existsSync(join(process.cwd(), 'demo', 'desk.html'))) {
    assert.equal(root.status, 200);
    assert.match(String(root.headers['content-type']), /^text\/html/);
    const csp = String(root.headers['content-security-policy']);
    assert.equal(csp.includes("'unsafe-inline'"), false);
    assert.equal((await call(gateway.url, { path: '/fonts/public-sans.woff2' })).status, 200);
    assert.equal((await call(gateway.url, { path: '/fonts/fraunces.woff2' })).status, 200);
  } else {
    assert.equal(root.status, 404);
  }

  // The persistent file is the one supplied by the runtime, not a memory db.
  assert.equal(existsSync(rt.filename), true, dir);
});

test('business server options must arrive together and stay unique and persistent', async (t) => {
  const dir = workspace(t);
  const base = {
    port: 0,
    secret: KEYS.secret,
    signingKey: KEYS.signingKey,
    readKey: KEYS.readKey,
    filename: join(dir, 'relay.sqlite'),
    business: PROFILE,
    mailMode: 'capture',
    transport: () => 'success',
  };
  await rejectsServer({ ...base, transport: undefined }, /together|transport/);
  await rejectsServer({ ...base, business: undefined }, /together|business/);
  await rejectsServer({ ...base, mailMode: undefined }, /together|mailMode/);
  await rejectsServer({ ...base, filename: ':memory:' }, /filename|persistent/);
  await rejectsServer({ ...base, filename: '' }, /filename|persistent/);
  await rejectsServer({ ...base, signingKey: KEYS.secret }, /signingKey|unique/);
  await rejectsServer({ ...base, readKey: KEYS.signingKey }, /readKey|unique/);
  await rejectsServer({ ...base, mailMode: 'live' }, /mailMode/);
  await rejectsServer({ ...base, smokeFailureEventId: 'evt-smoke' }, /smokeFailureEventId/);
});

test('business mode exposes only signed intake and deliver plus read-key health and summary', async (t) => {
  const dir = workspace(t);
  const server = await startRelayServer({
    port: 0,
    secret: KEYS.secret,
    signingKey: KEYS.signingKey,
    readKey: KEYS.readKey,
    filename: join(dir, 'relay.sqlite'),
    business: PROFILE,
    mailMode: 'capture',
    transport: () => 'success',
  });
  t.after(async () => { await server.close(); });

  assert.equal((await call(server.url, { path: '/health' })).status, 401);
  assert.equal((await call(server.url, { path: '/health', headers: bearer(KEYS.readKey) })).status, 200);
  assert.equal((await call(server.url, { path: '/metrics' })).status, 401);
  assert.equal((await call(server.url, { path: '/metrics', headers: bearer(KEYS.readKey) })).status, 200);

  const unsigned = await jsonPost(server.url, '/intake', { kind: 'intake', envelope: envelope() });
  assert.equal(unsigned.status, 401);
  const wrongKey = await jsonPost(
    server.url,
    '/intake',
    signed({ kind: 'intake', envelope: envelope() }, Buffer.alloc(32, 0x7f)),
  );
  assert.equal(wrongKey.status, 401);

  const created = await jsonPost(server.url, '/intake', signed({ kind: 'intake', envelope: envelope() }));
  assert.equal(created.status, 200, created.text);
  const id = created.json.intake_id;
  assert.equal('approval_token' in created.json, false);

  const summary = await call(server.url, { path: `/intakes/${id}`, headers: bearer(KEYS.readKey) });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.intake_id, id);
  assert.equal((await call(server.url, { path: `/intakes/${id}` })).status, 401);

  for (const path of [
    '/email',
    '/errors',
    '/replay',
    `/intake/${id}/approval`,
    `/intake/${id}/crm-sync`,
  ]) {
    const result = await jsonPost(server.url, path, signed({ kind: 'error', intake_id: id, reason: 'WORKFLOW_ERROR' }));
    assert.equal(result.status, 404, `${path}: ${result.text}`);
  }
});

test('a duplicate terminal SMTP_ACCEPTED deliver is accepted once and never issues a CRM command', async (t) => {
  const dir = workspace(t);
  const server = await startRelayServer({
    port: 0,
    secret: KEYS.secret,
    signingKey: KEYS.signingKey,
    readKey: KEYS.readKey,
    filename: join(dir, 'relay.sqlite'),
    business: PROFILE,
    mailMode: 'capture',
    transport: () => 'success',
  });
  t.after(async () => { await server.close(); });

  const id = 'int_terminal_accept';
  const at = new Date().toISOString();
  server.relay.db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, 'evt_terminal', 'idem_terminal', ?, 'website_form', '{}', 'hash', 'SMTP_ACCEPTED', '1.0',
      'corr_terminal', 0, NULL, ?)`,
  ).run(id, at, at);

  const first = await jsonPost(server.url, `/intake/${id}/deliver`, signed({ kind: 'deliver', intake_id: id }));
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json, { intake_id: id, ok: true, status: 'SMTP_ACCEPTED', attempts: 0 });
  assert.equal('crmCommand' in first.json, false);

  const second = await jsonPost(server.url, `/intake/${id}/deliver`, signed({ kind: 'deliver', intake_id: id }));
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.status, 'SMTP_ACCEPTED');
  assert.equal('crmCommand' in second.json, false);
  assert.equal(Number((server.relay.db.prepare('SELECT count(*) AS n FROM delivery_attempts').get() as any).n), 0);
});

test('desk is capture-only and returns the empty business view from injected inbox', async (t) => {
  const { gateway } = await startCapture(t);
  const empty = await apiPost(gateway, '/api/desk', {});
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json, {
    business: { name: PROFILE.name, services: PROFILE.services },
    jobs: [],
    inbox: [],
    duplicates: 0,
  });
  assert.equal(empty.text.includes(PROFILE.from), false);
  assert.equal(empty.text.includes(KEYS.readKey.toString('hex')), false);
  assert.match(String(empty.headers['content-type']), /^application\/json/);
  assert.equal(empty.text.includes('<'), false);

  assert.equal((await apiPost(gateway, '/api/desk', { extra: true })).status, 400);
  assert.equal((await call(gateway.url, { path: '/api/desk' })).status, 405);
  assert.equal((await jsonPost(gateway.url, '/api/desk', {}, { origin: gateway.url })).status, 403);
  assert.equal((await jsonPost(gateway.url, '/api/desk', {}, { 'x-relay-demo': '1' })).status, 403);
  assert.equal(
    (await jsonPost(gateway.url, '/api/desk', {}, { origin: 'https://evil.test', 'x-relay-demo': '1' })).status,
    403,
  );
  assert.equal(
    (await call(gateway.url, {
      method: 'POST',
      path: '/api/desk',
      headers: { origin: gateway.url, 'x-relay-demo': '1', 'content-type': 'text/plain' },
      body: '{}',
    })).status,
    415,
  );

  const legacy = await startGateway({ port: 0, corePort: 0, n8nPort: 1, bridgeKey: bridgeKey() });
  t.after(async () => { await legacy.close(); });
  assert.equal((await apiPost(legacy, '/api/desk', {})).status, 404);
});

test('enquiry rejects a non-.test recipient and an unknown service before the bridge', async (t) => {
  const { gateway } = await startCapture(t);
  const payload = {
    name: 'Jordan Miles',
    company: '',
    email: 'jordan.miles@example.test',
    phone: '+447700900101',
    source: 'website_form',
    service_type: 'leak_repair',
    message: 'There is a leak under my kitchen sink.',
    urgency: 'normal',
    consent: true,
  };

  const variants = ['', '  ', 'foo.test', 'a@x.test,other@x.test', 'jor\ndan@example.test', 'a..b@example.test', 'name@-office.test'];
  for (const email of variants) {
    const result = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload: { ...payload, email } });
    assert.equal(result.status, 400, result.text);
  }

  const foreign = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: { ...payload, email: 'jordan.miles@example.com' },
  });
  assert.equal(foreign.status, 400, foreign.text);
  assert.equal(foreign.json.error, 'INVALID_RECIPIENT');

  const unknown = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: { ...payload, service_type: 'garage_door_repair' },
  });
  assert.equal(unknown.status, 400, unknown.text);
  assert.equal(unknown.json.error, 'UNKNOWN_SERVICE');

  const bad = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: { ...payload, email: 'not-an-email' },
  });
  assert.equal(bad.status, 400, bad.text);

  // The closed bridge port proves no accepted enquiry was forwarded.
  const forwarded = await apiPost(gateway, '/api/enquiries', { request_id: randomUUID(), payload });
  assert.equal(forwarded.status, 502, forwarded.text);
  assert.equal(forwarded.json.error, 'BRIDGE_FAILED');
});

test('capture intake keeps no approval token and persists the numeric execution id across restart', async (t) => {
  const dir = workspace(t);
  const rt = runtime(dir);
  const bridge = await startFakeBridge(() => first.core.url);
  t.after(async () => { await bridge.close(); });

  const first = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: bridge.port,
    bridgeKey: bridgeKey(),
    capture: { runtime: rt, readInbox: INBOX },
  });
  let firstId = '';
  try {
    const payload = {
      name: 'Jordan Miles',
      company: '',
      email: 'jordan.miles@example.test',
      phone: '+447700900101',
      source: 'website_form',
      service_type: 'water_heater_quote',
      message: 'Please quote for a replacement water heater.',
      urgency: 'high',
      consent: true,
    };
    const created = await apiPost(first, '/api/enquiries', { request_id: randomUUID(), payload });
    assert.equal(created.status, 200, created.text);
    assert.deepEqual(Object.keys(created.json).sort(), ['duplicate', 'intake_id', 'model_mode', 'status']);
    assert.equal(created.json.status, 'AWAITING_APPROVAL');
    assert.equal('approval_token' in created.json, false);
    assert.equal(created.text.includes('resumeUrl'), false);
    firstId = created.json.intake_id;
    assert.equal(bridge.calls.length, 1);
    assert.equal(String(executionRow(first.core.relay.db, firstId)?.execution_id), '4100');

    const duplicate = await apiPost(first, '/api/enquiries', {
      request_id: randomUUID(),
      payload,
    });
    assert.equal(duplicate.status, 200, duplicate.text);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.intake_id, firstId);
    assert.equal('approval_token' in duplicate.json, false);
  } finally {
    await first.close();
  }

  // A second process-like start on the same file must still show the execution.
  const second = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: bridge.port,
    bridgeKey: bridgeKey(),
    capture: { runtime: rt, readInbox: INBOX },
  });
  t.after(async () => { await second.close(); });
  const desk = await apiPost(second, '/api/desk', {});
  assert.equal(desk.status, 200, desk.text);
  const job = desk.json.jobs.find((entry: any) => entry.intake_id === firstId);
  assert.ok(job, desk.text);
  assert.equal(job.execution_id, '4100');
});

function seedIntake(db: any, index: number, status: string, atMs: number): void {
  const at = new Date(atMs).toISOString();
  const id = `int_capture_${index}`;
  const service = index % 2 === 0 ? 'boiler_repair' : 'leak_repair';
  db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, ?, ?, ?, 'website_form', ?, 'hash', ?, '1.0', ?, 0, NULL, ?)`,
  ).run(
    id,
    `evt_capture_${index}`,
    `idem_capture_${index}`,
    at,
    JSON.stringify({ payload: { name: `Synthetic ${index}`, message: `Synthetic message ${index}`, service_type: service } }),
    status,
    `corr_capture_${index}`,
    at,
  );
  db.prepare('INSERT INTO scores (intake_id, score, label, breakdown_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, index, index >= 20 ? 'HIGH_INTENT' : 'NORMAL', '{}', at);
  db.prepare(
    `INSERT INTO tasks (task_id, intake_id, owner_queue, status, due_at, created_at)
     VALUES (?, ?, ?, 'OPEN', ?, ?)`,
  ).run(`task_capture_${index}`, id, index % 2 === 0 ? 'service' : 'priority_inbox', atMs + 1000, at);
  db.prepare('INSERT INTO drafts (intake_id, template, created_at) VALUES (?, ?, ?)')
    .run(id, `Draft ${index}`, at);
  db.prepare(
    `INSERT INTO extractions
     (intake_id, model_mode, model, payload_json, confidence, schema_ok, latency_ms, fallback_reason,
      classification, reported_classification, created_at)
     VALUES (?, 'rules', 'rules', ?, 0.8, 1, 1, NULL, 'SUPPORT', 'QUOTE_REQUEST', ?)`,
  ).run(id, JSON.stringify({ service_type: service }), at);
  if (captureTable(db)) {
    db.prepare('INSERT INTO capture_executions (intake_id, execution_id, created_at) VALUES (?, ?, ?)')
      .run(id, String(9000 + index), at);
  }
}

test('desk jobs come only from SQL, newest first, capped at 25 with allowlisted fields', async (t) => {
  const dir = workspace(t);
  const rt = runtime(dir);
  const gateway = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: 1,
    bridgeKey: bridgeKey(),
    capture: { runtime: rt, readInbox: INBOX },
  });
  t.after(async () => { await gateway.close(); });
  const db = gateway.core.relay.db;
  const base = Date.parse('2026-12-21T10:00:00Z');

  for (let index = 0; index < 30; index += 1) {
    seedIntake(db, index, ALLOWED_STATUSES[index % ALLOWED_STATUSES.length], base + index * 1000);
  }
  for (let index = 30; index < 33; index += 1) {
    seedIntake(db, index, 'RECEIVED', base + index * 1000);
  }
  for (const intake of ['int_capture_5', 'int_capture_6']) {
    db.prepare(
      `INSERT INTO audit_log
       (intake_id, actor, action, before_hash, after_hash, details_json, created_at, correlation_id)
       VALUES (?, 'system:ingest', 'duplicate.detected', 'before', 'after', '{}', ?, 'corr')`,
    ).run(intake, new Date(base).toISOString());
  }

  const desk = await apiPost(gateway, '/api/desk', {});
  assert.equal(desk.status, 200, desk.text);
  assert.equal(desk.json.jobs.length, 25);
  assert.equal(desk.json.duplicates, 2);
  assert.deepEqual(Object.keys(desk.json.jobs[0]).sort(), [
    'advisory', 'classification', 'created_at', 'draft', 'execution_id', 'intake_id', 'message',
    'model', 'model_mode', 'name', 'queue', 'score', 'service_type', 'status',
  ]);
  assert.equal(desk.json.jobs[0].intake_id, 'int_capture_29');
  assert.equal(desk.json.jobs[0].score, 29);
  assert.equal(desk.json.jobs[0].classification, 'SUPPORT');
  assert.equal(desk.json.jobs[0].advisory, 'QUOTE_REQUEST');
  assert.equal(desk.json.jobs[0].model, 'rules');
  assert.equal(desk.json.jobs[0].model_mode, 'rules');
  assert.equal(desk.json.jobs[0].queue, 'priority_inbox');
  assert.equal(desk.json.jobs[0].draft, 'Draft 29');
  assert.equal(desk.json.jobs[0].name, 'Synthetic 29');
  assert.equal(desk.json.jobs[0].message, 'Synthetic message 29');
  assert.equal(desk.json.jobs[0].execution_id, '9029');
  for (const status of desk.json.jobs.map((entry: any) => entry.status)) {
    assert.ok(ALLOWED_STATUSES.includes(status), status);
  }
  assert.equal(desk.json.jobs.some((entry: any) => entry.intake_id.startsWith('int_capture_3')), false);
  for (let index = 1; index < desk.json.jobs.length; index += 1) {
    assert.ok(desk.json.jobs[index - 1].created_at >= desk.json.jobs[index].created_at);
  }
});

test('desk inbox keeps 25 newest messages, presents them oldest first and drops extra fields', async (t) => {
  // The inbox adapter is documented as newest-first; without a date field the
  // order is trusted, the newest 25 are kept and reversed for display.
  const messages = Array.from({ length: 30 }, (_, index) => ({
    from: `sender${30 - index}@example.test`,
    to: 'desk@alder.example.test',
    subject: `Subject ${30 - index}`,
    body: `Body ${30 - index}`,
    messageId: `<${30 - index}@example.test>`,
    smtpPassword: 'do-not-leak',
    raw: 'do-not-leak',
  }));
  const dir = workspace(t);
  const gateway = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: 1,
    bridgeKey: bridgeKey(),
    capture: { runtime: runtime(dir), readInbox: async () => messages },
  });
  t.after(async () => { await gateway.close(); });

  const desk = await apiPost(gateway, '/api/desk', {});
  assert.equal(desk.status, 200, desk.text);
  assert.equal(desk.json.inbox.length, 25);
  assert.equal(desk.json.inbox[0].messageId, '<6@example.test>');
  assert.equal(desk.json.inbox[24].messageId, '<30@example.test>');
  for (const message of desk.json.inbox) {
    assert.deepEqual(Object.keys(message).sort(), ['body', 'from', 'messageId', 'subject', 'to']);
  }
  assert.equal(desk.text.includes('do-not-leak'), false);
});

test('an injected transport is used and a confirmed send is shown as SMTP_ACCEPTED', async (t) => {
  const dir = workspace(t);
  const calls: any[] = [];
  const rt = runtime(dir, {
    transport: (job: any) => {
      calls.push(job);
      return 'success';
    },
  });
  const gateway = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: 1,
    bridgeKey: bridgeKey(),
    capture: { runtime: rt, readInbox: INBOX },
  });
  t.after(async () => { await gateway.close(); });

  const db = gateway.core.relay.db;
  const id = 'int_transport_capture';
  const at = new Date().toISOString();
  db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, 'evt_transport', 'idem_transport', ?, 'website_form', ?, 'hash', 'DELIVERY_QUEUED', '1.0',
      'corr_transport', 0, NULL, ?)`,
  ).run(
    id,
    at,
    JSON.stringify({ payload: { name: 'Synthetic', message: 'Synthetic', service_type: 'leak_repair' } }),
    at,
  );
  // The outbox route is created through the supported queue helper, so this is
  // a real smtp/capture row rather than a hand-built one.
  const { queueOutbox } = await import('../src/outbox.ts');
  queueOutbox(db, { intakeId: id, nowMs: Date.now(), payload: { reply: 'Draft' }, mailMode: 'capture' });

  const delivered = await jsonPost(gateway.core.url, `/intake/${id}/deliver`, signed({ kind: 'deliver', intake_id: id }));
  assert.equal(delivered.status, 200, delivered.text);
  assert.equal(delivered.json.status, 'SMTP_ACCEPTED');
  assert.equal('crmCommand' in delivered.json, false);
  assert.equal(calls.length, 1);
  const row = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any;
  assert.equal(row.status, 'SMTP_ACCEPTED');
  const desk = await apiPost(gateway, '/api/desk', {});
  assert.equal(desk.json.jobs[0].status, 'SMTP_ACCEPTED');
});

test('desk never returns HTML or cross-origin payloads and the API is bounded', async (t) => {
  const dir = workspace(t);
  const gateway = await startGateway({
    port: 0,
    corePort: 0,
    n8nPort: 1,
    bridgeKey: bridgeKey(),
    capture: {
      runtime: runtime(dir),
      readInbox: async () => [
        {
          from: '<img src=x onerror=alert(1)>',
          to: '<b>desk</b>',
          subject: '<script>alert(1)</script>',
          body: '<h1>hello</h1>',
          messageId: '<1@example.test>',
        },
      ],
    },
  });
  t.after(async () => { await gateway.close(); });

  const desk = await apiPost(gateway, '/api/desk', {});
  assert.equal(desk.status, 200);
  assert.match(String(desk.headers['content-type']), /^application\/json/);
  assert.equal(desk.json.inbox[0].body, '<h1>hello</h1>');
  assert.equal(desk.text.includes('<!doctype html'), false);

  const oversized = await apiPost(gateway, '/api/enquiries', {
    request_id: randomUUID(),
    payload: { name: 'x'.repeat(20_000) },
  });
  assert.equal(oversized.status, 413);
});
