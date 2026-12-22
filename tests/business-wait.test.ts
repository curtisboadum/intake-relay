// Business wait boundary: a staff-review receipt must never enter the legacy
// n8n approval Wait or receive a resume URL. Every case uses the generated
// workflow, a real signed loopback relay core on an ephemeral port, synthetic
// fixtures and a temporary SQLite file. No mail server, n8n instance or
// recipient is contacted.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startRelayServer } from '../src/server.ts';
import type { RelayServer } from '../src/server.ts';
import { validateBusiness } from '../src/business.ts';
import type { BusinessProfile } from '../src/business.ts';
import { signPost } from '../src/adapters/signed_post.ts';

const root = process.cwd();
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const PROFILE: BusinessProfile = validateBusiness(
  JSON.parse(readFileSync(new URL('../config/alder-pine.json', import.meta.url), 'utf8')),
);

const KEYS = {
  secret: Buffer.alloc(32, 0x21),
  signingKey: Buffer.alloc(32, 0x42),
  readKey: Buffer.alloc(32, 0x63),
};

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

const jsonPost = (base: string, path: string, value: unknown) =>
  call(base, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });

let seq = 0;
function envelope(service: string, tag: string): Record<string, any> {
  seq += 1;
  const value = JSON.parse(
    readFileSync(new URL('../fixtures/valid/website-water-heater-quote.json', import.meta.url), 'utf8'),
  );
  value.event_id = `evt-wait-${tag}-${seq}`;
  value.correlation_id = `corr-wait-${tag}-${seq}`;
  value.idempotency_key = `website_form:wait-${tag}-${seq}`;
  value.payload.email = `jordan.${tag}.${seq}@example.test`;
  value.payload.phone = `+4477009${String(seq).padStart(5, '0')}`;
  value.payload.service_type = service;
  return value;
}

const signedIntake = (value: unknown) =>
  signPost(JSON.stringify({ kind: 'intake', envelope: value }), KEYS.secret, Date.now());

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ir-business-wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function businessServer(
  t: TestContext,
  delivered: string[] = [],
): Promise<{ server: RelayServer; filename: string }> {
  const dir = workspace(t);
  const filename = join(dir, 'relay.sqlite');
  const server = await startRelayServer({
    port: 0,
    secret: KEYS.secret,
    signingKey: KEYS.signingKey,
    readKey: KEYS.readKey,
    filename,
    business: PROFILE,
    mailMode: 'capture',
    transport: () => {
      delivered.push('transport');
      return 'success';
    },
  });
  t.after(async () => { await server.close(); });
  return { server, filename };
}

// --- generated workflow semantics -------------------------------------------

function nodeByName(workflow: any, name: string): any {
  const node = workflow.nodes.find((item: any) => item.name === name);
  assert.ok(node, `workflow node ${name}`);
  return node;
}

function evalExpression(expression: unknown, context: { json: any; execution?: any }): any {
  const text = String(expression);
  const match = /^=\{\{([\s\S]*)\}\}$/.exec(text);
  assert.ok(match, `n8n expression: ${text.slice(0, 48)}`);
  const evaluate = new Function('$json', '$execution', `return (${match[1]});`);
  return evaluate(context.json, context.execution ?? {});
}

function ifAccepts(node: any, json: any): boolean {
  const conditions = node.parameters.conditions;
  assert.equal(conditions.combinator, 'and');
  return conditions.conditions.every((condition: any) => {
    const resolve = (value: unknown) =>
      typeof value === 'string' && value.startsWith('={{')
        ? evalExpression(value, { json })
        : value;
    const left = resolve(condition.leftValue);
    const right = resolve(condition.rightValue);
    const operator = condition.operator;
    if (operator.type === 'string' && operator.operation === 'equals') return left === right;
    if (operator.type === 'string' && operator.operation === 'regex') return new RegExp(String(right)).test(String(left));
    if (operator.type === 'boolean' && operator.operation === 'false') return left === false;
    if (operator.type === 'boolean' && operator.operation === 'true') return left === true;
    throw new Error(`unsupported n8n operator ${operator.type}/${operator.operation}`);
  });
}

const RESUME_URL = `http://127.0.0.1:9/webhook-waiting/7001?signature=${'a'.repeat(64)}`;

test('generated branching denies the legacy Wait and resume URL for staff review', () => {
  const workflow = readJson('workflows/intake-relay.json');
  const awaiting = nodeByName(workflow, 'If - fresh awaiting approval');
  const conditions = awaiting.parameters.conditions.conditions;
  assert.equal(conditions.length, 3);
  const staff = conditions.find((condition: any) => String(condition.leftValue).includes('staffReview'));
  assert.ok(staff, 'staffReview guard condition');
  assert.equal(staff.operator.type, 'boolean');
  assert.equal(staff.operator.operation, 'false');

  const business = { intake_id: 'int_wait1', status: 'AWAITING_APPROVAL', duplicate: false, staffReview: true };
  const legacy = { intake_id: 'int_wait2', status: 'AWAITING_APPROVAL', duplicate: false };
  assert.equal(ifAccepts(awaiting, business), false);
  assert.equal(ifAccepts(awaiting, legacy), true);
  assert.equal(ifAccepts(awaiting, { ...legacy, duplicate: true }), false);

  const respond = nodeByName(workflow, 'Respond receipt (no secrets)');
  const mapped = (json: any) =>
    evalExpression(respond.parameters.responseBody, { json, execution: { resumeUrl: RESUME_URL } });
  const mappedBusiness = mapped(business);
  assert.equal('resumeUrl' in mappedBusiness, false);
  assert.equal('staffReview' in mappedBusiness, false);
  assert.equal(mapped(legacy).resumeUrl, RESUME_URL);
  assert.equal('resumeUrl' in mapped({ ...legacy, duplicate: true }), false);
  assert.equal('resumeUrl' in mapped({ intake_id: 'int_wait3', status: 'DELIVERY_QUEUED', duplicate: false }), false);
});

// --- real signed core service ----------------------------------------------

test('a business intake awaiting staff review is durable, undelivered and secret-free', async (t) => {
  const delivered: string[] = [];
  const { server, filename } = await businessServer(t, delivered);
  const response = await jsonPost(server.url, '/intake', signedIntake(envelope('water_heater_quote', 'review')));
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.status, 'AWAITING_APPROVAL');
  assert.equal(response.json.duplicate, false);
  assert.equal(response.json.staffReview, true);

  for (const key of ['approval_token', 'resumeUrl', 'deliveryCommand']) {
    assert.equal(key in response.json, false, key);
  }
  for (const marker of ['approval_token', 'resumeUrl', 'signature', 'deliveryCommand']) {
    assert.equal(response.text.includes(marker), false, marker);
  }
  for (const key of [KEYS.secret, KEYS.signingKey, KEYS.readKey]) {
    assert.equal(response.text.includes(key.toString('hex')), false, 'key material');
  }
  assert.equal(delivered.length, 0, 'no transport call');

  const id = response.json.intake_id;
  const db = server.relay.db;
  assert.equal(Number((db.prepare('SELECT count(*) AS n FROM outbox').get() as any).n), 0);
  assert.equal((db.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(id) as any).status, 'pending');
  assert.equal((db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any).status, 'AWAITING_APPROVAL');

  const awaiting = nodeByName(readJson('workflows/intake-relay.json'), 'If - fresh awaiting approval');
  assert.equal(ifAccepts(awaiting, response.json), false, 'wait branch denied');

  await server.close();
  const reopened = new DatabaseSync(filename);
  try {
    assert.equal((reopened.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(id) as any).status, 'pending');
    assert.equal(Number((reopened.prepare('SELECT count(*) AS n FROM outbox').get() as any).n), 0);
  } finally {
    reopened.close();
  }
});

test('a user-supplied staffReview field cannot mark a business receipt', async (t) => {
  const { server } = await businessServer(t);
  const injected = { ...envelope('boiler_repair', 'inject'), staffReview: true };
  const blocked = await jsonPost(server.url, '/intake', signedIntake(injected));
  assert.equal(blocked.status, 200, blocked.text);
  assert.equal(blocked.json.status, 'BLOCKED');
  assert.notEqual(blocked.json.staffReview, true);
});

test('the legacy intake still reaches the approval Wait and its resume URL', async (t) => {
  const server = await startRelayServer({ port: 0, secret: KEYS.secret });
  t.after(async () => { await server.close(); });
  const response = await jsonPost(server.url, '/intake', signedIntake(envelope('water_heater_quote', 'legacy')));
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.status, 'AWAITING_APPROVAL');
  assert.equal(response.json.duplicate, false);
  assert.notEqual(response.json.staffReview, true);

  const workflow = readJson('workflows/intake-relay.json');
  assert.equal(ifAccepts(nodeByName(workflow, 'If - fresh awaiting approval'), response.json), true);
  const respond = nodeByName(workflow, 'Respond receipt (no secrets)');
  const mapped = evalExpression(respond.parameters.responseBody, {
    json: response.json,
    execution: { resumeUrl: RESUME_URL },
  });
  assert.equal(mapped.resumeUrl, RESUME_URL);
  assert.equal('staffReview' in mapped, false);
});
