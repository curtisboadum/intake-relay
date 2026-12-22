// Business mail-domain policy: SMTP recipients must be real routable domains,
// while capture remains isolated to .test. Every transport is an injected
// in-process fake; there is no DNS, socket, provider or recipient.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');
const PROFILE = {
  id: 'domain-policy',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.org',
  subject: "We've received your enquiry",
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
  },
  dedupeWindowMinutes: 60,
};

let sequence = 0;

function enquiry(email: string): any {
  sequence += 1;
  return {
    event_id: `evt-domains-${sequence}`,
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: '2026-12-21T10:00:00Z',
    correlation_id: `corr-domains-${sequence}`,
    idempotency_key: `website_form:domains-${sequence}`,
    producer: 'website_form',
    payload: {
      name: 'Jordan Miles',
      email,
      phone: `+4477009${String(sequence).padStart(5, '0')}`,
      source: 'website_form',
      service_type: 'boiler_repair',
      message: 'The boiler is not heating.',
      consent: true,
    },
  };
}

function relayFor(
  t: TestContext,
  mailMode: 'capture' | 'smtp',
  jobs: any[] = [],
  overrides: Record<string, unknown> = {},
): any {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-domains-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay = createRelay({
    filename: join(dir, 'relay.sqlite'),
    business: structuredClone(PROFILE),
    mailMode,
    signingKey: Buffer.from(KEY),
    transport: (job: any) => {
      jobs.push(job);
      return 'success';
    },
    now: () => START,
    ...overrides,
  });
  t.after(() => relay.close());
  return relay;
}

const count = (relay: any, table: string): number =>
  Number((relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as any).n);

const RESERVED = [
  'jordan@example.test',
  'jordan@example.invalid',
  'jordan@Sub.Example.TEST',
  'jordan@studio.local',
  'jordan@box.internal',
  'jordan@host.localhost',
  'jordan@mail.example',
];

test('smtp mode fails closed for reserved recipient domains before any work', (t) => {
  let extracts = 0;
  const jobs: any[] = [];
  const relay = relayFor(t, 'smtp', jobs, {
    extract: () => {
      extracts += 1;
      return '{}';
    },
  });

  for (const email of RESERVED) {
    const result = relay.receive(enquiry(email));
    assert.equal(result.status, 'BLOCKED', email);
    assert.equal(result.reason_code, 'BUSINESS_SMTP_RECIPIENT_RESERVED', email);
  }

  assert.equal(extracts, 0, 'no extraction runs for a reserved recipient');
  assert.equal(jobs.length, 0, 'no transport is called');
  assert.equal(count(relay, 'intake_events'), RESERVED.length, 'one blocked record per receive');
  for (const table of ['drafts', 'tasks', 'outbox']) {
    assert.equal(count(relay, table), 0, `${table} stays empty`);
  }
});

test('async smtp receive applies the same reserved-address guard once', async (t) => {
  const jobs: any[] = [];
  const relay = relayFor(t, 'smtp', jobs);

  const result = await relay.receiveAsync(enquiry('jordan@example.invalid'));
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reason_code, 'BUSINESS_SMTP_RECIPIENT_RESERVED');
  assert.equal(count(relay, 'intake_events'), 1, 'the blocked intake is recorded once');
  for (const table of ['drafts', 'tasks', 'outbox']) {
    assert.equal(count(relay, table), 0, `${table} stays empty`);
  }
  assert.equal(jobs.length, 0, 'no transport is called');
});

test('smtp accepts the IANA synthetic example.org domain', (t) => {
  const jobs: any[] = [];
  const relay = relayFor(t, 'smtp', jobs);
  const result = relay.receive(enquiry('jordan@example.org'));
  assert.equal(result.status, 'DELIVERY_QUEUED');
  assert.equal(count(relay, 'outbox'), 1);
});

test('capture remains isolated to .test with its existing control', (t) => {
  const relay = relayFor(t, 'capture');
  const accepted = relay.receive(enquiry('jordan@example.test'));
  assert.equal(accepted.status, 'DELIVERY_QUEUED');
  assert.equal(count(relay, 'outbox'), 1);

  const rejected = relay.receive(enquiry('jordan@example.org'));
  assert.equal(rejected.status, 'BLOCKED');
  assert.equal(rejected.reason_code, 'BUSINESS_CAPTURE_RECIPIENT_REQUIRED');
});
