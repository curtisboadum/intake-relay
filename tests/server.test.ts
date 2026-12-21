// IR-05 local relay-core HTTP API over real ephemeral loopback sockets.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { startRelayServer } from '../src/server.ts';
import type { RelayServerOptions } from '../src/server.ts';
import { signPost } from '../src/adapters/signed_post.ts';

const secret = Buffer.alloc(32, 0x5a);
const signingKey = Buffer.alloc(32, 0x3c);
const wrongSecret = Buffer.alloc(32, 0x77);
const bearer = `Bearer ${secret.toString('hex')}`;

const readJson = (path: string) => JSON.parse(readFileSync(join(process.cwd(), path), 'utf8'));
const fixture = () => structuredClone(readJson('fixtures/valid/website-water-heater-quote.json'));
const inbox = () => structuredClone(readJson('fixtures/synthetic-inbox/inbox.json'));
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

let seq = 0;
function envelope(kind: 'quote' | 'plain' | 'spam' = 'plain'): any {
  const n = ++seq;
  const e = fixture();
  e.event_id = `evt-srv-${n}`;
  e.correlation_id = `corr-srv-${n}`;
  e.idempotency_key = `website_form:srv-${n}`;
  e.payload.email = `jordan.${n}@example.test`;
  e.payload.phone = `+4477009${String(n).padStart(5, '0')}`;
  if (kind === 'plain') {
    e.payload.service_type = 'boiler_repair';
    e.payload.urgency = 'normal';
    e.payload.message = 'Our boiler needs a routine service. Please book a visit.';
  }
  if (kind === 'spam') {
    e.payload.message = 'Congratulations winner! Click here for free money and a prize.';
  }
  return e;
}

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
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port),
        method: options.method ?? 'GET',
        path: options.path ?? '/',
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
    req.setTimeout(5000, () => req.destroy(new Error('test request timeout')));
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

function wrapper(command: unknown, options: { at?: number; key?: Buffer } = {}) {
  return signPost(JSON.stringify(command), options.key ?? secret, options.at ?? Date.now());
}

async function start(t: TestContext, overrides: Partial<RelayServerOptions> = {}) {
  const server = await startRelayServer({ port: 0, secret, signingKey, ...overrides });
  t.after(async () => { await server.close(); });
  return server;
}

const count = (server: { relay: { db: any } }, sql: string): number =>
  Number((server.relay.db.prepare(sql).get() as any).n);

test('health is unauthenticated and reports test mode', async (t) => {
  const server = await start(t);
  const health = await call(server.url, { path: '/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, mode: 'test' });
});

test('signed intake reaches approval, delivery and dry-run CRM', async (t) => {
  const approvals: Array<{ id: string; token: string }> = [];
  const server = await start(t, { onApproval: (id, token) => approvals.push({ id, token }) });
  const lead = envelope('quote');
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }));
  assert.equal(received.status, 200);
  assert.equal(received.json.status, 'AWAITING_APPROVAL');
  assert.equal(received.json.duplicate, false);
  assert.equal('approval_token' in received.json, false);
  const id = received.json.intake_id as string;
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].id, id);
  assert.equal(received.text.includes(approvals[0].token), false);

  const guarded = await jsonPost(server.url, `/intake/${id}/deliver`, wrapper({ kind: 'deliver', intake_id: id }));
  assert.equal(guarded.status, 200);
  assert.equal(guarded.json.status, 'AWAITING_APPROVAL');
  assert.equal('crmCommand' in guarded.json, false);

  const approved = await jsonPost(
    server.url,
    `/intake/${id}/approval`,
    wrapper({ kind: 'approval', intake_id: id, token: approvals[0].token, decision: 'approved' }),
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.json.status, 'DELIVERY_QUEUED');
  const delivery = approved.json.deliveryCommand;
  assert.equal(JSON.parse(delivery.body).kind, 'deliver');
  assert.equal(JSON.parse(delivery.body).intake_id, id);

  const delivered = await jsonPost(server.url, `/intake/${id}/deliver`, delivery);
  assert.equal(delivered.status, 200);
  assert.equal(delivered.json.status, 'DELIVERED_TEST');
  const crm = delivered.json.crmCommand;
  assert.equal(JSON.parse(crm.body).kind, 'crm-sync');
  assert.equal(JSON.parse(crm.body).intake_id, id);

  const synced = await jsonPost(server.url, `/intake/${id}/crm-sync`, crm);
  assert.equal(synced.status, 200);
  assert.equal(synced.json.status, 'DRY_RUN');
  assert.deepEqual(synced.json.event_types, ['lead.created', 'lead.qualified']);
  const crmEvents = count(server, 'SELECT count(*) AS n FROM crm_events');
  const repeated = await jsonPost(server.url, `/intake/${id}/crm-sync`, wrapper({ kind: 'crm-sync', intake_id: id }));
  assert.equal(repeated.json.status, 'DRY_RUN');
  assert.equal(count(server, 'SELECT count(*) AS n FROM crm_events'), crmEvents);

  const replayed = await jsonPost(server.url, `/intake/${id}/deliver`, delivery);
  assert.equal(replayed.status, 401);
});

test('rejection returns no delivery command and delivery stays guarded', async (t) => {
  const approvals: Array<{ id: string; token: string }> = [];
  const server = await start(t, { onApproval: (id, token) => approvals.push({ id, token }) });
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('quote') }));
  const id = received.json.intake_id as string;
  const rejected = await jsonPost(
    server.url,
    `/intake/${id}/approval`,
    wrapper({ kind: 'approval', intake_id: id, token: approvals[0].token, decision: 'rejected' }),
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.status, 'REJECTED');
  assert.equal('deliveryCommand' in rejected.json, false);
  assert.equal(count(server, 'SELECT count(*) AS n FROM outbox'), 0);

  const deliver = await jsonPost(server.url, `/intake/${id}/deliver`, wrapper({ kind: 'deliver', intake_id: id }));
  assert.equal(deliver.status, 200);
  assert.equal(deliver.json.status, 'REJECTED');
  assert.equal('crmCommand' in deliver.json, false);
});

test('duplicate intake returns the original id and no delivery command', async (t) => {
  const server = await start(t);
  const lead = envelope('plain');
  const first = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }));
  assert.equal(first.json.status, 'DELIVERY_QUEUED');
  assert.equal(typeof first.json.deliveryCommand, 'object');

  const second = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }));
  assert.equal(second.status, 200);
  assert.equal(second.json.duplicate, true);
  assert.equal(second.json.intake_id, first.json.intake_id);
  assert.equal('deliveryCommand' in second.json, false);

  const spam = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('spam') }));
  assert.equal(spam.status, 200);
  assert.equal(spam.json.status, 'BLOCKED');
  assert.equal(spam.json.reason_code, 'SPAM');
  assert.equal('deliveryCommand' in spam.json, false);

  const invalid = envelope('plain');
  delete invalid.payload.message;
  const blocked = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: invalid }));
  assert.equal(blocked.status, 200);
  assert.equal(blocked.json.status, 'BLOCKED');
  assert.equal(blocked.json.reason_code, 'VALIDATION_FAILED');
  assert.equal('deliveryCommand' in blocked.json, false);
});

test('concurrent duplicate intake is idempotent', async (t) => {
  const server = await start(t);
  const lead = envelope('plain');
  const results = await Promise.all(
    Array.from({ length: 6 }, () => jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }))),
  );
  assert.equal(results.every((result) => result.status === 200), true);
  assert.equal(new Set(results.map((result) => result.json.intake_id)).size, 1);
  assert.equal(results.filter((result) => result.json.duplicate === false).length, 1);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 1);
  assert.equal(count(server, 'SELECT count(*) AS n FROM outbox'), 1);
});

test('tampered, malformed and wrongly keyed wrappers are rejected before mutation', async (t) => {
  const server = await start(t);
  const lead = envelope('plain');
  const good = wrapper({ kind: 'intake', envelope: lead });
  const before = count(server, 'SELECT count(*) AS n FROM intake_events');

  const tampered = await jsonPost(server.url, '/intake', { ...good, body: good.body.replace('"intake"', '"intake "') });
  assert.equal(tampered.status, 401);
  const extra = await jsonPost(server.url, '/intake', { ...good, extra: true });
  assert.equal(extra.status, 401);
  const wrongKey = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }, { key: wrongSecret }));
  assert.equal(wrongKey.status, 401);
  const notJson = await jsonPost(server.url, '/intake', wrapper('not json'));
  assert.equal(notJson.status, 400);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), before);
});

test('expired and future-dated wrappers are rejected', async (t) => {
  const server = await start(t);
  const lead = envelope('plain');
  const before = count(server, 'SELECT count(*) AS n FROM intake_events');
  const stale = await jsonPost(
    server.url,
    '/intake',
    wrapper({ kind: 'intake', envelope: lead }, { at: Date.now() - 310_000 }),
  );
  assert.equal(stale.status, 401);
  const future = await jsonPost(
    server.url,
    '/intake',
    wrapper({ kind: 'intake', envelope: lead }, { at: Date.now() + 310_000 }),
  );
  assert.equal(future.status, 401);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), before);
});

test('replayed nonce is rejected and survives a server restart', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'relay.sqlite');
  const first = await startRelayServer({ port: 0, filename, secret, signingKey });
  t.after(async () => { await first.close(); });
  const sent = wrapper({ kind: 'intake', envelope: envelope('plain') });
  assert.equal((await jsonPost(first.url, '/intake', sent)).status, 200);
  assert.equal(count(first, 'SELECT count(*) AS n FROM auth_nonces'), 1);
  await first.close();

  const second = await startRelayServer({ port: 0, filename, secret, signingKey });
  t.after(async () => { await second.close(); });
  const replay = await jsonPost(second.url, '/intake', sent);
  assert.equal(replay.status, 401);
});

test('real model stays off without explicit opt-in', async (t) => {
  const server = await start(t);
  const rules = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('plain') }));
  assert.equal(rules.json.model_mode, 'rules');

  const previous = process.env.CI;
  process.env.CI = 'true';
  try {
    const ciServer = await start(t, { allowRealModel: true });
    const ci = await jsonPost(ciServer.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('plain') }));
    assert.equal(ci.json.model_mode, 'rules');
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
});

test('host, origin, forwarded headers, method and path are enforced', async (t) => {
  const server = await start(t);
  assert.equal((await call(server.url, { path: '/health' })).status, 200);
  assert.equal((await call(server.url, { path: '/health', headers: { host: 'example.com' } })).status, 400);
  assert.equal((await call(server.url, { path: '/health', headers: { host: '127.0.0.1' } })).status, 400);
  assert.equal(
    (await call(server.url, { path: '/health', headers: { origin: 'https://evil.example' } })).status,
    403,
  );
  assert.equal((await call(server.url, { path: '/health', headers: { origin: server.url } })).status, 200);
  for (const [name, value] of [
    ['x-forwarded-for', '203.0.113.9'],
    ['x-forwarded-host', 'evil.example'],
    ['x-forwarded-proto', 'https'],
    ['forwarded', 'for=203.0.113.9'],
  ]) {
    assert.equal((await call(server.url, { path: '/health', headers: { [name]: value } })).status, 400);
  }

  assert.equal((await call(server.url, { path: '/intake' })).status, 405);
  assert.equal(
    (await call(server.url, { method: 'POST', path: '/health', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
    405,
  );
  assert.equal((await call(server.url, { path: '/nope' })).status, 404);
  const signed = JSON.stringify(wrapper({ kind: 'intake', envelope: envelope('plain') }));
  assert.equal((await call(server.url, { method: 'POST', path: '/intake', body: signed })).status, 415);
  assert.equal(
    (await call(server.url, { method: 'POST', path: '/intake', headers: { 'content-type': 'text/plain' }, body: signed })).status,
    415,
  );
});

test('command schemas are exact and bound to the path', async (t) => {
  const server = await start(t);
  const lead = envelope('plain');
  const cases: Array<[string, unknown]> = [
    ['/intake', { kind: 'intake', envelope: lead, extra: true }],
    ['/intake', { kind: 'intake' }],
    ['/intake', { kind: 'email', sha256: 'a'.repeat(64) }],
    ['/intake/int_x/approval', { kind: 'approval', intake_id: 'int_y', token: 't', decision: 'approved' }],
    ['/intake/int_x/approval', { kind: 'approval', intake_id: 'int_x', token: 't', decision: 'maybe' }],
    ['/intake/int_x/approval', { kind: 'approval', intake_id: 'int_x', token: 't', decision: 'approved', extra: 1 }],
    ['/intake/int_x/deliver', { kind: 'approval', intake_id: 'int_x', token: 't', decision: 'approved' }],
    ['/errors', { kind: 'error', intake_id: 'int_x', reason: 'OTHER' }],
  ];
  const before = count(server, 'SELECT count(*) AS n FROM intake_events');
  for (const [path, command] of cases) {
    const result = await jsonPost(server.url, path, wrapper(command));
    assert.equal(result.status, 400, `${path} ${JSON.stringify(command)} -> ${result.status}`);
  }

  const mail = inbox().messages[1];
  const emailCommand = { kind: 'email', sha256: sha256(JSON.stringify(mail)) };
  assert.equal(
    (await jsonPost(server.url, '/email', { command: wrapper(emailCommand), email: mail, extra: 1 })).status,
    400,
  );
  assert.equal(
    (await jsonPost(server.url, '/email', { command: wrapper({ ...emailCommand, extra: 1 }), email: mail })).status,
    400,
  );
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), before);
});

test('internal summaries are authenticated and redacted', async (t) => {
  const approvals: Array<{ id: string; token: string }> = [];
  const server = await start(t, { onApproval: (id, token) => approvals.push({ id, token }) });
  const lead = envelope('quote');
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }));
  const id = received.json.intake_id as string;

  assert.equal((await call(server.url, { path: `/intakes/${id}` })).status, 401);
  assert.equal(
    (await call(server.url, { path: `/intakes/${id}`, headers: { authorization: `Bearer ${'0'.repeat(64)}` } })).status,
    401,
  );
  assert.equal(
    (await call(server.url, { path: `/intakes/${id}`, headers: { authorization: bearer.slice(0, -1) } })).status,
    401,
  );
  const summary = await call(server.url, { path: `/intakes/${id}`, headers: { authorization: bearer } });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.intake_id, id);
  assert.equal(summary.json.mode, 'test');
  assert.equal(summary.json.status, 'AWAITING_APPROVAL');
  assert.equal(summary.json.owner, 'quote_approval');
  assert.equal(typeof summary.json.draft, 'string');
  assert.equal(typeof summary.json.score.score, 'number');
  assert.equal(typeof summary.json.score.label, 'string');
  assert.equal(typeof summary.json.score.breakdown, 'object');
  assert.equal(summary.json.intent.deterministic, 'QUOTE_REQUEST');
  assert.equal(summary.json.intent.advisory, 'QUOTE_REQUEST');
  for (const entry of summary.json.audit) assert.deepEqual(Object.keys(entry).sort(), ['action', 'at']);
  for (const forbidden of [lead.payload.email, lead.payload.phone, lead.payload.message, approvals[0].token]) {
    assert.equal(summary.text.includes(forbidden), false);
  }
  assert.equal((await call(server.url, { path: '/intakes/int_missing', headers: { authorization: bearer } })).status, 404);
});

test('metrics count intakes, statuses, duplicates and dead letters', async (t) => {
  const server = await start(t);
  const plain = envelope('plain');
  const first = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: plain }));
  await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: plain }));
  await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('quote') }));
  await jsonPost(
    server.url,
    '/errors',
    wrapper({ kind: 'error', intake_id: first.json.intake_id, reason: 'WORKFLOW_ERROR' }),
  );

  assert.equal((await call(server.url, { path: '/metrics' })).status, 401);
  const metrics = await call(server.url, { path: '/metrics', headers: { authorization: bearer } });
  assert.equal(metrics.status, 200);
  assert.equal(metrics.json.mode, 'test');
  assert.equal(metrics.json.intakes, 2);
  assert.deepEqual(metrics.json.statuses, { AWAITING_APPROVAL: 1, DELIVERY_QUEUED: 1 });
  assert.equal(metrics.json.duplicates, 1);
  assert.equal(metrics.json.dead_letters, 1);
});

test('error trigger dead-letters and audits once', async (t) => {
  const server = await start(t);
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('plain') }));
  const id = received.json.intake_id as string;
  const first = await jsonPost(server.url, '/errors', wrapper({ kind: 'error', intake_id: id, reason: 'WORKFLOW_ERROR' }));
  assert.equal(first.status, 200);
  assert.equal(first.json.recorded, true);
  const second = await jsonPost(server.url, '/errors', wrapper({ kind: 'error', intake_id: id, reason: 'WORKFLOW_ERROR' }));
  assert.equal(second.status, 200);
  assert.equal(second.json.recorded, false);
  assert.equal(second.json.dead_letter_id, first.json.dead_letter_id);
  assert.equal(count(server, 'SELECT count(*) AS n FROM dead_letters'), 1);
  assert.equal(count(server, "SELECT count(*) AS n FROM audit_log WHERE action = 'error.dead_lettered'"), 1);
  const status = await call(server.url, { path: `/intakes/${id}`, headers: { authorization: bearer } });
  assert.equal(status.json.status, 'DELIVERY_QUEUED');
  assert.equal((await jsonPost(server.url, '/errors', wrapper({ kind: 'error', intake_id: 'int_missing', reason: 'WORKFLOW_ERROR' }))).status, 404);
});

test('smoke failure stores the intake, returns 500 and reports the receipt mapping', async (t) => {
  const receipts: Array<{ eventId: string; intakeId: string; executionId?: string }> = [];
  const lead = envelope('plain');
  const server = await start(t, {
    smokeFailureEventId: lead.event_id,
    onReceipt: (eventId, intakeId, executionId) => receipts.push({ eventId, intakeId, executionId }),
  });
  const failed = await jsonPost(
    server.url,
    '/intake',
    wrapper({ kind: 'intake', envelope: lead }),
    { 'x-n8n-execution': '12345' },
  );
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { error: 'SMOKE_FAILURE' });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].eventId, lead.event_id);
  assert.equal(receipts[0].executionId, '12345');
  assert.equal(server.relay.get(receipts[0].intakeId).status, 'DELIVERY_QUEUED');

  const retry = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: lead }));
  assert.equal(retry.status, 200);
  assert.equal(retry.json.duplicate, true);
  assert.equal(receipts.length, 1);

  const badHeader = await jsonPost(
    server.url,
    '/intake',
    wrapper({ kind: 'intake', envelope: envelope('plain') }),
    { 'x-n8n-execution': 'http://evil.example' },
  );
  assert.equal(badHeader.status, 400);
});

test('email accepts a signed detached body and persists provenance once', async (t) => {
  const server = await start(t);
  const mail = inbox().messages[0];
  const command = { kind: 'email', sha256: sha256(JSON.stringify(mail)) };
  const sent = await jsonPost(server.url, '/email', { command: wrapper(command), email: mail });
  assert.equal(sent.status, 200);
  const id = sent.json.intake_id as string;
  assert.equal(sent.text.includes('approval_token'), false);
  const provenance = server.relay.db
    .prepare('SELECT * FROM email_provenance WHERE intake_id = ?')
    .get(id) as any;
  assert.equal(provenance.body_type, 'text');
  assert.equal(provenance.filename, 'quote.pdf');
  assert.match(provenance.sha256, /^[a-f0-9]{64}$/);
  assert.equal(provenance.source, 'email');

  const repeated = await jsonPost(server.url, '/email', { command: wrapper(command), email: mail });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.json.duplicate, true);
  assert.equal(repeated.json.intake_id, id);
  assert.equal(count(server, 'SELECT count(*) AS n FROM email_provenance'), 1);
  const after = server.relay.db
    .prepare('SELECT sha256 FROM email_provenance WHERE intake_id = ?')
    .get(id) as any;
  assert.equal(after.sha256, provenance.sha256);
});

test('email rejects bad digest, bad signature and unsupported attachments before ingestion', async (t) => {
  const server = await start(t);
  const before = count(server, 'SELECT count(*) AS n FROM intake_events');
  const mail = inbox().messages[0];
  const command = { kind: 'email', sha256: sha256(JSON.stringify(mail)) };

  const badDigest = await jsonPost(server.url, '/email', {
    command: wrapper({ ...command, sha256: sha256(JSON.stringify({ ...mail, subject: 'changed' })) }),
    email: mail,
  });
  assert.equal(badDigest.status, 400);
  const badSignature = await jsonPost(server.url, '/email', {
    command: wrapper(command, { key: wrongSecret }),
    email: mail,
  });
  assert.equal(badSignature.status, 401);

  const unsupported = { ...mail, attachments: [{ filename: 'note.txt', content_type: 'text/plain', base64: Buffer.from('hello').toString('base64') }] };
  const unsupportedResult = await jsonPost(server.url, '/email', {
    command: wrapper({ kind: 'email', sha256: sha256(JSON.stringify(unsupported)) }),
    email: unsupported,
  });
  assert.equal(unsupportedResult.status, 400);

  const extra = { ...mail, bcc: 'someone@example.test' };
  const extraResult = await jsonPost(server.url, '/email', {
    command: wrapper({ kind: 'email', sha256: sha256(JSON.stringify(extra)) }),
    email: extra,
  });
  assert.equal(extraResult.status, 400);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), before);
});

test('oversized requests are bounded', async (t) => {
  const server = await start(t);
  const mail = inbox().messages[1];
  const oversizeMail = { ...mail, html: `<p>${'x'.repeat(70_000)}</p>` };
  const result = await jsonPost(server.url, '/email', {
    command: wrapper({ kind: 'email', sha256: sha256(JSON.stringify(oversizeMail)) }),
    email: oversizeMail,
  });
  assert.equal(result.status, 413);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 0);

  const declared = await call(server.url, {
    method: 'POST',
    path: '/intake',
    headers: { 'content-type': 'application/json', 'content-length': String(20 * 1024 * 1024) },
    body: JSON.stringify(wrapper({ kind: 'intake', envelope: envelope('plain') })),
  });
  assert.equal(declared.status, 413);
});

test('approval and outbox are idempotent', async (t) => {
  const approvals: Array<{ id: string; token: string }> = [];
  const server = await start(t, { onApproval: (id, token) => approvals.push({ id, token }) });
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('quote') }));
  const id = received.json.intake_id as string;
  const approved = await jsonPost(
    server.url,
    `/intake/${id}/approval`,
    wrapper({ kind: 'approval', intake_id: id, token: approvals[0].token, decision: 'approved' }),
  );
  assert.equal(approved.json.status, 'DELIVERY_QUEUED');
  const repeated = await jsonPost(
    server.url,
    `/intake/${id}/approval`,
    wrapper({ kind: 'approval', intake_id: id, token: approvals[0].token, decision: 'approved' }),
  );
  assert.equal(repeated.status, 200);
  assert.equal(repeated.json.ok, false);
  assert.equal(repeated.json.reason_code, 'TOKEN_USED');
  assert.equal('deliveryCommand' in repeated.json, false);
  assert.equal(count(server, 'SELECT count(*) AS n FROM outbox'), 1);
});

test('deliver never bypasses state guards', async (t) => {
  const server = await start(t);
  const received = await jsonPost(server.url, '/intake', wrapper({ kind: 'intake', envelope: envelope('quote') }));
  const id = received.json.intake_id as string;
  const sync = await jsonPost(server.url, `/intake/${id}/crm-sync`, wrapper({ kind: 'crm-sync', intake_id: id }));
  assert.equal(sync.status, 200);
  assert.equal(sync.json.status, 'BLOCKED');
  assert.deepEqual(sync.json.event_types, []);
  const deliver = await jsonPost(server.url, `/intake/${id}/deliver`, wrapper({ kind: 'deliver', intake_id: id }));
  assert.equal(deliver.json.status, 'AWAITING_APPROVAL');
  assert.equal('crmCommand' in deliver.json, false);
  const missing = await jsonPost(server.url, '/intake/int_missing/deliver', wrapper({ kind: 'deliver', intake_id: 'int_missing' }));
  assert.equal(missing.status, 404);
});

test('concurrent nonce replay is rejected', async (t) => {
  const server = await start(t);
  const sent = wrapper({ kind: 'intake', envelope: envelope('plain') });
  const results = await Promise.all([
    jsonPost(server.url, '/intake', sent),
    jsonPost(server.url, '/intake', sent),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 401]);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 1);
});
