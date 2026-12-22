// Customer-only website over real loopback sockets with an injected submit
// callback. No adapter, provider, recipient, secret or live network is used.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { startCustomerSite } from '../src/customer-site.ts';
import { WebsiteAdapterError } from '../src/adapters/website.ts';

const BRAND = {
  name: 'Alder & Pine Home Services',
  services: [
    { id: 'boiler_repair', label: 'Boiler repair' },
    { id: 'heating_service', label: 'Heating service' },
  ],
};

const BASE_PAYLOAD = {
  name: 'Jordan Miles',
  email: 'jordan.miles@example.test',
  phone: '+447700900101',
  service_type: 'boiler_repair',
  urgency: 'normal',
  message: 'Our boiler is losing pressure. Please arrange a visit.',
  consent: true,
};

function enquiry(payload: Record<string, unknown> = {}, requestId = randomUUID()) {
  return { requestId, payload: { ...BASE_PAYLOAD, ...payload } };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any;
}

function call(
  base: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  const target = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port),
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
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
    req.setTimeout(2000, () => req.destroy(new Error('test request timeout')));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

type Submit = (requestId: string, payload: Record<string, unknown>) => Promise<unknown>;

interface StartOverrides {
  brand?: any;
  submit?: Submit;
  publicOrigin?: string;
}

async function start(t: TestContext, overrides: StartOverrides = {}) {
  const submitted: Array<{ requestId: string; payload: Record<string, unknown> }> = [];
  const site = await startCustomerSite({
    port: 0,
    brand: overrides.brand ?? BRAND,
    submit: overrides.submit ?? (async (requestId, payload) => {
      submitted.push({ requestId, payload });
      return 'opaque-receipt';
    }),
    ...(overrides.publicOrigin === undefined ? {} : { publicOrigin: overrides.publicOrigin }),
  });
  t.after(async () => { await site.close(); });
  const origin = new URL(site.url).origin;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    call(site.url, '/enquiry', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { site, origin, submitted, post };
}

test('serves the brand object on loopback with safe headers', async (t) => {
  const { site } = await start(t);
  assert.match(site.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const reply = await call(site.url, '/brand');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, BRAND);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.match(String(reply.headers['content-security-policy']), /default-src 'self'/);
  assert.match(String(reply.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.equal(reply.headers['access-control-allow-origin'], undefined);
});

test('whitelists brand output even when runtime props are supplied', async (t) => {
  const { site } = await start(t, {
    brand: { ...BRAND, queue: 'staff-review', sender: { secret: 'hidden' }, secret: 'hidden' },
  });
  const reply = await call(site.url, '/brand');
  assert.deepEqual(reply.json, BRAND);
  assert.equal(reply.text.includes('staff-review'), false);
  assert.equal(reply.text.includes('hidden'), false);
});

test('allows only the declared routes and methods', async (t) => {
  const { site } = await start(t);
  assert.equal((await call(site.url, '/nope')).status, 404);
  assert.equal((await call(site.url, '/brand?x=1')).status, 404);
  const wrong = await call(site.url, '/brand', { method: 'POST' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.allow, 'GET');
  assert.equal((await call(site.url, '/enquiry')).status, 405);
  const options = await call(site.url, '/enquiry', { method: 'OPTIONS' });
  assert.equal(options.status, 405);
  assert.equal(options.headers['access-control-allow-origin'], undefined);
});

test('accepts a valid enquiry, adds the server source and hides the receipt', async (t) => {
  const { submitted, post } = await start(t);
  const request = enquiry({ phone: '' });
  const reply = await post(request);
  assert.equal(reply.status, 202);
  assert.deepEqual(reply.json, { received: true });
  assert.equal(reply.text.includes('opaque-receipt'), false);
  assert.equal(reply.headers['access-control-allow-origin'], undefined);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].requestId, request.requestId);
  assert.deepEqual(submitted[0].payload, {
    name: BASE_PAYLOAD.name,
    email: BASE_PAYLOAD.email,
    phone: '',
    source: 'website_form',
    service_type: BASE_PAYLOAD.service_type,
    urgency: 'normal',
    message: BASE_PAYLOAD.message,
    consent: true,
  });
});

test('accepts a browser-formatted phone and delivers the canonical E.164 number exactly', async (t) => {
  const { submitted, post } = await start(t);
  const accepted: Array<[string, string]> = [
    ['+44 7700 900101', '+447700900101'],
    ['+44.7700.900101', '+447700900101'],
    ['+44 (7700) 900-101', '+447700900101'],
    ['+44-7700-900101', '+447700900101'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [formatted, canonical] of accepted) {
    const reply = await post(enquiry({ phone: formatted }));
    assert.equal(reply.status, 202, JSON.stringify(formatted));
    assert.deepEqual(reply.json, { received: true }, JSON.stringify(formatted));
    assert.equal(submitted.at(-1)?.payload.phone, canonical, JSON.stringify(formatted));
  }
  assert.equal(submitted.length, accepted.length);
});

test('rejects phone values that are not E.164 after conventional punctuation', async (t) => {
  const { submitted, post } = await start(t);
  const rejected = [
    'letters',
    '+44 7700 90010a',
    '+44 7700 900101 ext 9',
    '().-',
    '+',
    '44 7700 900101',
    '07700 900101',
    '+0 7700 900101',
    '+44 770',
    '+1234567890123456',
    '+44\t7700 900101',
    '+44 7700\u0000900101',
  ];
  for (const phone of rejected) {
    const reply = await post(enquiry({ phone }));
    assert.equal(reply.status, 400, JSON.stringify(phone));
    assert.deepEqual(reply.json, { received: false }, JSON.stringify(phone));
  }
  assert.equal(submitted.length, 0);
});

test('keeps one request id across retries and a new id for a changed request', async (t) => {
  const { submitted, post } = await start(t);
  const id = randomUUID();
  assert.equal((await post(enquiry({}, id))).status, 202);
  assert.equal((await post(enquiry({}, id))).status, 202);
  const changed = randomUUID();
  assert.equal((await post(enquiry({ message: 'A different message.' }, changed))).status, 202);
  assert.deepEqual(submitted.map((entry) => entry.requestId), [id, id, changed]);
});

test('rejects invalid enquiries with a safe 400', async (t) => {
  const { submitted, post } = await start(t);
  const bad: Array<[string, unknown]> = [
    ['request id is not a v4 uuid', { requestId: 'not-a-uuid', payload: { ...BASE_PAYLOAD } }],
    ['request id is uppercase', { requestId: randomUUID().toUpperCase(), payload: { ...BASE_PAYLOAD } }],
    ['extra top-level field', { ...enquiry(), company: 'Alder & Pine' }],
    ['missing payload', { requestId: randomUUID() }],
    ['payload is an array', { requestId: randomUUID(), payload: [] }],
    ['extra payload field', enquiry({ source: 'website_form' })],
    ['company field', enquiry({ company: 'Alder & Pine' })],
    ['unknown service', enquiry({ service_type: 'window_cleaning' })],
    ['consent false', enquiry({ consent: false })],
    ['consent string', enquiry({ consent: 'true' })],
    ['missing name', enquiry({ name: undefined })],
    ['empty name', enquiry({ name: '  ' })],
    ['invalid urgency', enquiry({ urgency: 'urgent' })],
    ['missing urgency', enquiry({ urgency: undefined })],
    ['message too long', enquiry({ message: 'x'.repeat(5001) })],
    ['empty message', enquiry({ message: ' ' })],
    ['invalid phone', enquiry({ phone: '07700 900101' })],
    ['missing phone', enquiry({ phone: undefined })],
    ['non-string email', enquiry({ email: 42 })],
  ];
  for (const [label, body] of bad) {
    const reply = await post(body);
    assert.equal(reply.status, 400, label);
    assert.deepEqual(reply.json, { received: false }, label);
    assert.equal(reply.text.includes('VALIDATION'), false, label);
  }
  assert.equal(submitted.length, 0);
});

test('rejects malformed, oversized and non-JSON bodies', async (t) => {
  const { site, origin, post } = await start(t);
  const malformed = await post('{not json');
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.json, { received: false });
  const oversized = await post(enquiry({ message: 'x'.repeat(40000) }));
  assert.equal(oversized.status, 400);
  const wrongType = await call(site.url, '/enquiry', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin },
    body: JSON.stringify(enquiry()),
  });
  assert.equal(wrongType.status, 400);
  assert.deepEqual(wrongType.json, { received: false });
});

test('maps submit failures to safe statuses without leaking details', async (t) => {
  const cases: Array<[string, number, Submit]> = [
    ['adapter validation', 400, async () => { throw new WebsiteAdapterError('VALIDATION_FAILED'); }],
    ['identity conflict', 409, async () => { throw new WebsiteAdapterError('IDENTITY_CONFLICT'); }],
    ['uncertain', 503, async () => { throw new WebsiteAdapterError('UNCERTAIN'); }],
    ['unavailable', 503, async () => { throw new WebsiteAdapterError('UNAVAILABLE'); }],
    ['unexpected', 503, async () => { throw new Error('internal detail'); }],
  ];
  for (const [label, status, submit] of cases) {
    const { post } = await start(t, { submit });
    const reply = await post(enquiry());
    assert.equal(reply.status, status, label);
    assert.deepEqual(reply.json, { received: false }, label);
    assert.equal(reply.text.includes('internal detail'), false, label);
    assert.equal(reply.text.includes('IDENTITY'), false, label);
  }
});

test('requires an exact Host and a same-origin POST', async (t) => {
  const { site, origin, post } = await start(t);
  const wrongHost = await call(site.url, '/brand', { headers: { host: 'attacker.test' } });
  assert.equal(wrongHost.status, 400);
  assert.equal((await post(enquiry(), { origin: '' })).status, 400);
  assert.equal((await post(enquiry(), { origin: 'https://attacker.test' })).status, 400);
  assert.equal((await post(enquiry(), { 'x-forwarded-host': 'attacker.test' })).status, 400);
  assert.equal((await post(enquiry(), { origin })).status, 202);
});

test('accepts a canonical public origin only when configured', async (t) => {
  const submit = async () => 'receipt';
  for (const bad of [
    'http://intake.example.test',
    'https://intake.example.test/',
    'https://intake.example.test/path',
    'https://user@intake.example.test',
    'https://INTAKE.example.test',
  ]) {
    await assert.rejects(startCustomerSite({ port: 0, brand: BRAND, submit, publicOrigin: bad }));
  }
  const { post } = await start(t, { publicOrigin: 'https://intake.example.test' });
  const reply = await post(enquiry(), { origin: 'https://intake.example.test', host: 'intake.example.test' });
  assert.equal(reply.status, 202);
  const foreign = await post(enquiry(), { origin: 'https://attacker.test', host: 'intake.example.test' });
  assert.equal(foreign.status, 400);
});

test('throttles a fixed number of attempts per window', async (t) => {
  const { post } = await start(t);
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await post(enquiry())).status, 202, `attempt ${i + 1}`);
  }
  const blocked = await post(enquiry());
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.json, { received: false });
});

test('caps outstanding submissions', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const { post } = await start(t, {
    submit: async () => { calls += 1; await gate; return 'receipt'; },
  });
  const pending = Array.from({ length: 8 }, () => post(enquiry()));
  for (let i = 0; i < 200 && calls < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 8);
  const blocked = await post(enquiry());
  assert.equal(blocked.status, 429);
  release();
  const replies = await Promise.all(pending);
  assert.ok(replies.every((reply) => reply.status === 202));
});

test('validates startup options', async () => {
  const submit = async () => 'receipt';
  await assert.rejects(startCustomerSite({ port: 70000, brand: BRAND, submit }));
  await assert.rejects(startCustomerSite({ port: 0, brand: { name: '', services: BRAND.services }, submit }));
  await assert.rejects(startCustomerSite({
    port: 0,
    brand: { name: 'Example', services: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] },
    submit,
  }));
  await assert.rejects(startCustomerSite({ port: 0, brand: BRAND, submit: null as any }));
});

test('serves the bundled fonts from the existing demo directory', async (t) => {
  const { site } = await start(t);
  const reply = await call(site.url, '/fraunces.woff2');
  assert.equal(reply.status, 200);
  assert.match(String(reply.headers['content-type']), /^font\/woff2/);
  assert.equal(reply.text.startsWith('wOF2'), true);
});
