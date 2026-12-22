// Critical review finding: in a signed server serve deployment (no n8n) the
// dispatcher stays in the worker. Every case uses a real ephemeral loopback
// socket, a temporary SQLite file and an inert in-process transport. No mail
// server, n8n instance or recipient is contacted.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startRelayServer } from '../src/server.ts';
import type { RelayServer } from '../src/server.ts';
import { validateBusiness } from '../src/business.ts';
import type { BusinessProfile } from '../src/business.ts';
import { signPost } from '../src/adapters/signed_post.ts';
import { submitEnquiry } from '../src/adapters/website.ts';
import { dispatchDue } from '../src/operator.ts';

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

const bearer = (key: Buffer) => ({ authorization: `Bearer ${key.toString('hex')}` });

let seq = 0;
function envelope(): Record<string, any> {
  seq += 1;
  const value = JSON.parse(
    readFileSync(new URL('../fixtures/valid/website-water-heater-quote.json', import.meta.url), 'utf8'),
  );
  value.event_id = `evt-dispatch-${seq}`;
  value.correlation_id = `corr-dispatch-${seq}`;
  value.idempotency_key = `website_form:dispatch-${seq}`;
  value.payload.email = `jordan.dispatch.${seq}@example.test`;
  value.payload.phone = `+4477009${String(seq).padStart(5, '0')}`;
  value.payload.service_type = 'boiler_repair';
  value.payload.message = 'The boiler is knocking and needs a repair visit.';
  value.payload.urgency = 'normal';
  return value;
}

const signedIntake = (value: unknown) =>
  signPost(JSON.stringify({ kind: 'intake', envelope: value }), KEYS.secret, Date.now());

const signedDeliver = (intakeId: string) =>
  signPost(JSON.stringify({ kind: 'deliver', intake_id: intakeId }), KEYS.secret, Date.now());

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ir-business-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function businessServer(
  t: TestContext,
  options: { dispatchOnlyInWorker?: boolean } = {},
): Promise<{ server: RelayServer; filename: string; delivered: string[] }> {
  const dir = workspace(t);
  const filename = join(dir, 'relay.sqlite');
  const delivered: string[] = [];
  const server = await startRelayServer({
    port: 0,
    secret: KEYS.secret,
    signingKey: KEYS.signingKey,
    readKey: KEYS.readKey,
    filename,
    business: PROFILE,
    mailMode: 'capture',
    transport: (job: any) => {
      delivered.push(String(job?.to ?? 'transport'));
      return 'success';
    },
    ...(options.dispatchOnlyInWorker === undefined
      ? {}
      : { dispatchOnlyInWorker: options.dispatchOnlyInWorker }),
  });
  t.after(async () => { await server.close(); });
  return { server, filename, delivered };
}

test('worker-only dispatch omits the delivery command and the worker delivers from SQLite', async (t) => {
  const { server, filename, delivered } = await businessServer(t, { dispatchOnlyInWorker: true });
  const created = await jsonPost(server.url, '/intake', signedIntake(envelope()));
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.status, 'DELIVERY_QUEUED');
  assert.equal(created.json.duplicate, false);
  assert.equal('deliveryCommand' in created.json, false);
  assert.equal(created.text.includes('deliveryCommand'), false);
  assert.equal(created.text.includes('signature'), false);

  const id = created.json.intake_id;
  const summary = await call(server.url, { path: `/intakes/${id}`, headers: bearer(KEYS.readKey) });
  assert.equal(summary.status, 200, summary.text);
  assert.equal('deliveryCommand' in summary.json, false);
  assert.equal(summary.text.includes('deliveryCommand'), false);

  const db = server.relay.db;
  assert.equal((db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any).status, 'DELIVERY_QUEUED');
  assert.equal((db.prepare('SELECT status FROM outbox WHERE intake_id = ?').get(id) as any).status, 'QUEUED');
  assert.equal(delivered.length, 0, 'no transport call over HTTP');

  assert.deepEqual(dispatchDue(server.relay), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(delivered.length, 1);
  assert.equal((db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any).status, 'SMTP_ACCEPTED');

  await server.close();
  const reopened = new DatabaseSync(filename);
  try {
    assert.equal(
      (reopened.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any).status,
      'SMTP_ACCEPTED',
    );
  } finally {
    reopened.close();
  }
});

test('a signed deliver command is rejected while the worker owns dispatch', async (t) => {
  const { server, delivered } = await businessServer(t, { dispatchOnlyInWorker: true });
  const created = await jsonPost(server.url, '/intake', signedIntake(envelope()));
  assert.equal(created.status, 200, created.text);
  const id = created.json.intake_id;

  const deliver = await jsonPost(server.url, `/intake/${id}/deliver`, signedDeliver(id));
  assert.equal(deliver.status, 404, deliver.text);
  assert.deepEqual(deliver.json, { error: 'NOT_FOUND' });

  // Rejected at the route, before the body is parsed or its signature checked.
  const unsigned = await jsonPost(server.url, `/intake/${id}/deliver`, {});
  assert.equal(unsigned.status, 404, unsigned.text);

  assert.equal(delivered.length, 0);
  assert.equal(
    (server.relay.db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any).status,
    'DELIVERY_QUEUED',
  );
});

test('without the option the signed deliver command still dispatches', async (t) => {
  const { server, delivered } = await businessServer(t);
  const created = await jsonPost(server.url, '/intake', signedIntake(envelope()));
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.status, 'DELIVERY_QUEUED');
  assert.equal(typeof created.json.deliveryCommand, 'object');

  const deliveredResponse = await jsonPost(
    server.url,
    `/intake/${created.json.intake_id}/deliver`,
    created.json.deliveryCommand,
  );
  assert.equal(deliveredResponse.status, 200, deliveredResponse.text);
  assert.equal(deliveredResponse.json.status, 'SMTP_ACCEPTED');
  assert.equal(delivered.length, 1);
});

test('the website adapter still gets a usable receipt with worker-only dispatch', async (t) => {
  const { server, delivered } = await businessServer(t, { dispatchOnlyInWorker: true });
  const result = await submitEnquiry(
    { port: Number(new URL(server.url).port), secret: KEYS.secret },
    randomUUID(),
    {
      name: 'Jordan Miles',
      company: '',
      email: 'jordan.adapter@example.test',
      phone: '+447700900202',
      source: 'website_form',
      service_type: 'boiler_repair',
      message: 'The boiler is knocking and needs a repair visit.',
      urgency: 'normal',
      consent: true,
    },
  );
  assert.equal(result.status, 'DELIVERY_QUEUED');
  assert.equal(result.duplicate, false);
  assert.match(result.intake_id, /^int_/);
  assert.equal(JSON.stringify(result).includes('deliveryCommand'), false);

  assert.equal(dispatchDue(server.relay).accepted, 1);
  assert.equal(delivered.length, 1);
});

test('worker-only dispatch requires the full business configuration', async () => {
  let server: RelayServer | undefined;
  try {
    server = await startRelayServer({ port: 0, secret: KEYS.secret, dispatchOnlyInWorker: true });
  } catch (error) {
    assert.match(String(error), /dispatchOnlyInWorker/);
    return;
  }
  await server.close();
  assert.fail('expected startRelayServer to reject worker-only dispatch without business');
});
