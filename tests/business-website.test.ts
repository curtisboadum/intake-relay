// Portable private business-website adapter: loopback relay only, synthetic
// data, no provider, recipient, credential or live network access. Real signed
// requests go to a relay core bound on 127.0.0.1.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startRelayServer } from '../src/server.ts';
import { loadContract } from '../src/contract.ts';
import { verifyPost } from '../src/adapters/signed_post.ts';
import { submitEnquiry, WebsiteAdapterError } from '../src/adapters/website.ts';
import type { SubmitEnquiryOptions } from '../src/adapters/website.ts';

const LOOPBACK = '127.0.0.1';
const SECRET = Buffer.alloc(32, 0x2a);
const INTAKE_ID = /^int_[A-Za-z0-9_-]{1,128}$/;
const RECEIPT_ID = `int_${randomUUID()}`;

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+447700900101',
    source: 'website_form',
    service_type: 'boiler_repair',
    message: 'Our boiler is losing pressure. Please arrange a visit.',
    consent: true,
    ...overrides,
  };
}

function validReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { intake_id: RECEIPT_ID, status: 'DELIVERY_QUEUED', duplicate: false, ...overrides };
}

async function rejectsWithCode(work: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof WebsiteAdapterError, `expected WebsiteAdapterError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

async function startRelay(t: TestContext, secret = SECRET) {
  const server = await startRelayServer({ port: 0, secret });
  t.after(() => server.close());
  return { server, port: Number(new URL(server.url).port) };
}

function count(server: { relay: { db: any } }, sql: string): number {
  return Number((server.relay.db.prepare(sql).get() as any).n);
}

interface StubRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

interface Stub {
  port: number;
  requests: StubRequest[];
}

async function startStub(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, index: number) => void,
): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res, requests.length - 1);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, requests };
}

function jsonStub(t: TestContext, value: unknown, contentType = 'application/json'): Promise<Stub> {
  return startStub(t, (_req, res) => {
    res.writeHead(200, { 'content-type': contentType });
    res.end(typeof value === 'string' ? value : JSON.stringify(value));
  });
}

test('validates options, request id and payload before any network call', async (t) => {
  const stub = await startStub(t, (_req, res) => res.end('{}'));
  const options = (overrides: Partial<SubmitEnquiryOptions> = {}): SubmitEnquiryOptions => ({
    port: stub.port,
    secret: SECRET,
    ...overrides,
  });
  const requestId = randomUUID();

  await rejectsWithCode(submitEnquiry(undefined as any, requestId, basePayload()), 'VALIDATION_FAILED');
  await rejectsWithCode(submitEnquiry(options({ port: 80 }), requestId, basePayload()), 'VALIDATION_FAILED');
  await rejectsWithCode(submitEnquiry(options({ port: 0 }), requestId, basePayload()), 'VALIDATION_FAILED');
  await rejectsWithCode(submitEnquiry(options({ secret: Buffer.alloc(31) }), requestId, basePayload()), 'VALIDATION_FAILED');
  await rejectsWithCode(submitEnquiry(options({ timeoutMs: 0 }), requestId, basePayload()), 'VALIDATION_FAILED');
  await rejectsWithCode(submitEnquiry(options({ timeoutMs: 30_001 }), requestId, basePayload()), 'VALIDATION_FAILED');

  for (const badId of ['not-a-uuid', '00000000-0000-1000-8000-000000000000', requestId.toUpperCase()]) {
    await rejectsWithCode(submitEnquiry(options(), badId, basePayload()), 'VALIDATION_FAILED');
  }

  const badPayloads: unknown[] = [
    undefined,
    null,
    [],
    { ...basePayload(), unknown_field: 'refused' },
    { ...basePayload(), email: '' },
    { ...basePayload(), consent: false },
    { ...basePayload(), consent: 'true' },
    { ...basePayload(), source: 'email' },
    { ...basePayload(), service_type: 'Boiler Repair' },
    { ...basePayload(), urgency: 'whenever' },
    { ...basePayload(), message: '   ' },
    { ...basePayload(), message: 'x'.repeat(loadContract().limits.max_message_chars + 1) },
    { ...basePayload(), name: '' },
    { ...basePayload(), phone: 42 },
  ];
  for (const payload of badPayloads) {
    await rejectsWithCode(submitEnquiry(options(), requestId, payload), 'VALIDATION_FAILED');
  }

  assert.equal(stub.requests.length, 0);
});

test('sends one signed intake command with the gateway envelope fields', async (t) => {
  const secret = randomBytes(32);
  const stub = await jsonStub(t, validReceipt());
  const requestId = randomUUID();
  const payload = basePayload({ company: 'Alder & Pine Home Services', urgency: 'high' });

  const result = await submitEnquiry({ port: stub.port, secret }, requestId, payload);
  assert.deepEqual(result, { intake_id: RECEIPT_ID, status: 'DELIVERY_QUEUED', duplicate: false });

  assert.equal(stub.requests.length, 1);
  const request = stub.requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/intake');
  assert.equal(request.headers['content-type'], 'application/json');

  const signed = JSON.parse(request.body);
  assert.deepEqual(Object.keys(signed).sort(), ['body', 'nonce', 'signature', 'timestamp']);
  assert.equal(verifyPost(signed, secret, Date.now(), new Set()), true);

  const command = JSON.parse(signed.body);
  assert.deepEqual(Object.keys(command).sort(), ['envelope', 'kind']);
  assert.equal(command.kind, 'intake');
  const envelope = command.envelope;
  assert.deepEqual(
    Object.keys(envelope).sort(),
    ['correlation_id', 'event_id', 'event_type', 'idempotency_key', 'occurred_at', 'payload', 'producer', 'schema_version'],
  );
  assert.equal(envelope.event_id, `evt-${requestId}`);
  assert.equal(envelope.event_type, 'intake.received');
  assert.equal(envelope.schema_version, loadContract().version);
  assert.match(envelope.occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(envelope.correlation_id, `corr-${requestId}`);
  assert.equal(envelope.idempotency_key, `website_form:${requestId}`);
  assert.equal(envelope.producer, 'website_form');
  assert.deepEqual(envelope.payload, {
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+447700900101',
    company: 'Alder & Pine Home Services',
    source: 'website_form',
    service_type: 'boiler_repair',
    message: 'Our boiler is losing pressure. Please arrange a visit.',
    urgency: 'high',
    consent: true,
  });
});

test('submits to a real loopback relay and returns only the validated receipt', async (t) => {
  const { server, port } = await startRelay(t);
  const requestId = randomUUID();

  const result = await submitEnquiry({ port, secret: SECRET }, requestId, basePayload());
  assert.deepEqual(Object.keys(result).sort(), ['duplicate', 'intake_id', 'status']);
  assert.match(result.intake_id, INTAKE_ID);
  assert.equal(result.duplicate, false);
  assert.ok(loadContract().states.includes(result.status));

  const row = server.relay.db
    .prepare('SELECT event_id, source, correlation_id FROM intake_events WHERE intake_id = ?')
    .get(result.intake_id) as any;
  assert.equal(row.event_id, `evt-${requestId}`);
  assert.equal(row.source, 'website_form');
  assert.equal(row.correlation_id, `corr-${requestId}`);
  assert.equal(count(server, 'SELECT count(*) AS n FROM delivery_attempts'), 0);
});

test('the same request twice, re-signed, is a duplicate of one intake', async (t) => {
  const { server, port } = await startRelay(t);
  const requestId = randomUUID();
  const payload = basePayload();

  const first = await submitEnquiry({ port, secret: SECRET }, requestId, payload);
  const second = await submitEnquiry({ port, secret: SECRET }, requestId, payload);

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.intake_id, first.intake_id);
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 1);
  // Two accepted signed wrappers means the retry really was re-signed with a
  // fresh nonce rather than replayed byte for byte.
  assert.equal(count(server, 'SELECT count(*) AS n FROM auth_nonces'), 2);
});

test('changed content under the same request id is an identity conflict', async (t) => {
  const { server, port } = await startRelay(t);
  const requestId = randomUUID();
  await submitEnquiry({ port, secret: SECRET }, requestId, basePayload());

  await assert.rejects(
    submitEnquiry(
      { port, secret: SECRET },
      requestId,
      basePayload({ email: 'jordan.alt@example.test' }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof WebsiteAdapterError);
      assert.equal(error.code, 'IDENTITY_CONFLICT');
      assert.doesNotMatch(error.message, /jordan|example\.test/i);
      return true;
    },
  );
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 1);
});

test('a wrong signing key is rejected as unavailable', async (t) => {
  const { server, port } = await startRelay(t);
  const wrongSecret = randomBytes(32);

  await rejectsWithCode(
    submitEnquiry({ port, secret: wrongSecret }, randomUUID(), basePayload()),
    'UNAVAILABLE',
  );
  assert.equal(count(server, 'SELECT count(*) AS n FROM intake_events'), 0);
});

test('a redirect is rejected and never followed', async (t) => {
  const stub = await startStub(t, (_req, res) => {
    res.writeHead(302, { location: '/intake' });
    res.end();
  });

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
    'UNAVAILABLE',
  );
  assert.equal(stub.requests.length, 1);
});

test('a non-200 response is unavailable', async (t) => {
  const stub = await startStub(t, (_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'INTERNAL' }));
  });

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
    'UNAVAILABLE',
  );
});

test('a mismatched content type is uncertain', async (t) => {
  const stub = await jsonStub(t, validReceipt(), 'text/plain');

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
    'UNCERTAIN',
  );
});

test('malformed receipts are uncertain and carry no customer data', async (t) => {
  const cases: unknown[] = [
    'not json',
    JSON.stringify(null),
    JSON.stringify({ ...validReceipt(), intake_id: 'nope' }),
    JSON.stringify({ ...validReceipt(), status: 'NOT_A_STATE' }),
    JSON.stringify({ ...validReceipt(), duplicate: 'no' }),
  ];
  for (const value of cases) {
    const stub = await jsonStub(t, value);
    await assert.rejects(
      submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
      (error: unknown) => {
        assert.ok(error instanceof WebsiteAdapterError);
        assert.equal(error.code, 'UNCERTAIN');
        assert.doesNotMatch(error.message, /jordan|example\.test|boiler/i);
        return true;
      },
    );
  }
});

test('a relay-side validation block is reported as validation failed', async (t) => {
  const stub = await jsonStub(t, {
    intake_id: RECEIPT_ID,
    status: 'BLOCKED',
    duplicate: false,
    reason_code: 'VALIDATION_FAILED',
  });

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
    'VALIDATION_FAILED',
  );
});

test('an oversized response is rejected', async (t) => {
  const stub = await startStub(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...validReceipt(), pad: 'x'.repeat(17 * 1024) }));
  });

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload()),
    'UNCERTAIN',
  );
});

test('a timeout is uncertain', async (t) => {
  const stub = await startStub(t, () => {});

  await rejectsWithCode(
    submitEnquiry({ port: stub.port, secret: SECRET, timeoutMs: 100 }, randomUUID(), basePayload()),
    'UNCERTAIN',
  );
});

test('a refused connection is unavailable', async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, LOOPBACK, resolve));
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  await rejectsWithCode(
    submitEnquiry({ port, secret: SECRET, timeoutMs: 500 }, randomUUID(), basePayload()),
    'UNAVAILABLE',
  );
});

test('extra receipt fields never leak a delivery command or approval token', async (t) => {
  const receipt = validReceipt({
    duplicate: true,
    model_mode: 'rules',
    reason_code: 'ROUTED',
    deliveryCommand: { timestamp: 1, nonce: 'a'.repeat(32), body: '{}', signature: 'b'.repeat(64) },
    approval_token: 'synthetic-approval-token',
  });
  const stub = await jsonStub(t, receipt);

  const result = await submitEnquiry({ port: stub.port, secret: SECRET }, randomUUID(), basePayload());
  assert.deepEqual(result, { intake_id: RECEIPT_ID, status: 'DELIVERY_QUEUED', duplicate: true });
  assert.doesNotMatch(JSON.stringify(result), /deliveryCommand|approval|nonce|signature/i);
});
