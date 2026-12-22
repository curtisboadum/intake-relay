// Business urgency identity: the same words with a genuinely different
// explicit urgency are a new job, while an exact key reuse is a conflict.
// Node built-ins only; the transport is an injected synchronous test double.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const SIGNING_KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');

const PROFILE = {
  id: 'alder-pine',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: "We've received your enquiry",
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
  },
  dedupeWindowMinutes: 60,
};

function databaseFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-urgency-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

function enquiry(
  overrides: { envelope?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
): any {
  return {
    event_id: 'evt-urgency-0001',
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: '2026-12-21T10:00:00Z',
    correlation_id: 'corr-urgency-0001',
    idempotency_key: 'urgency:0001',
    producer: 'website_form',
    payload: {
      name: 'Jordan Miles',
      email: 'jordan@example.org',
      phone: '+447700900101',
      source: 'website_form',
      service_type: 'boiler_repair',
      message: 'The boiler is not heating.',
      consent: true,
      ...overrides.payload,
    },
    ...overrides.envelope,
  };
}

// Fresh ids for a genuinely new submission, kept deterministic.
const fresh = (n: number) => ({
  event_id: `evt-urgency-000${n}`,
  correlation_id: `corr-urgency-000${n}`,
  idempotency_key: `urgency:000${n}`,
});

function relayFor(t: TestContext): any {
  const relay = createRelay({
    filename: databaseFile(t),
    business: structuredClone(PROFILE),
    mailMode: 'smtp',
    signingKey: Buffer.from(SIGNING_KEY),
    transport: () => 'success',
    now: () => START,
  });
  t.after(() => {
    try {
      relay.close();
    } catch {
      // already closed
    }
  });
  return relay;
}

const count = (relay: any, table: string): number =>
  Number((relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as any).n);

test('a changed explicit urgency with fresh ids is a new scored job', (t) => {
  const relay = relayFor(t);
  const first = relay.receive(enquiry({ payload: { urgency: 'normal' } }));
  assert.equal(first.status, 'DELIVERY_QUEUED');

  const urgent = relay.receive(enquiry({ envelope: fresh(2), payload: { urgency: 'high' } }));

  assert.equal(urgent.duplicate, false);
  assert.notEqual(urgent.intake_id, first.intake_id);
  assert.equal(count(relay, 'intake_events'), 2);
  const score = relay.db
    .prepare('SELECT breakdown_json FROM scores WHERE intake_id = ?')
    .get(urgent.intake_id) as any;
  assert.equal(JSON.parse(score.breakdown_json).factors.urgency, 20);
  assert.ok(
    relay.db.prepare('SELECT 1 FROM staff_notifications WHERE intake_id = ?').get(urgent.intake_id),
  );
  // The original job is never altered or auto approved by the new one.
  const original = relay.db
    .prepare('SELECT status FROM intake_events WHERE intake_id = ?')
    .get(first.intake_id) as any;
  assert.equal(original.status, 'DELIVERY_QUEUED');
});

test('reusing an exact event or idempotency key with changed urgency is a conflict', (t) => {
  const relay = relayFor(t);
  const first = relay.receive(enquiry({ payload: { urgency: 'normal' } }));

  const reusedKey = relay.receive(
    enquiry({ envelope: { ...fresh(2), idempotency_key: 'urgency:0001' }, payload: { urgency: 'high' } }),
  );
  assert.equal(reusedKey.status, 'BLOCKED');
  assert.equal(reusedKey.reason_code, 'IDENTITY_CONFLICT');

  const reusedEvent = relay.receive(
    enquiry({ envelope: { ...fresh(3), event_id: 'evt-urgency-0001' }, payload: { urgency: 'high' } }),
  );
  assert.equal(reusedEvent.status, 'BLOCKED');
  assert.equal(reusedEvent.reason_code, 'IDENTITY_CONFLICT');

  assert.equal(count(relay, 'intake_events'), 1);
  const original = relay.db
    .prepare('SELECT status FROM intake_events WHERE intake_id = ?')
    .get(first.intake_id) as any;
  assert.equal(original.status, 'DELIVERY_QUEUED');
});

test('an omitted urgency and an explicit normal remain the same request', (t) => {
  const relay = relayFor(t);
  const first = relay.receive(enquiry());
  const repeated = relay.receive(enquiry({ envelope: fresh(2), payload: { urgency: 'normal' } }));

  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, first.intake_id);
  assert.equal(count(relay, 'intake_events'), 1);
});

test('receiveAsync agrees: new urgent job, exact reuse conflict, equal normal dedupe', async (t) => {
  const relay = relayFor(t);
  const first = await relay.receiveAsync(enquiry({ payload: { urgency: 'normal' } }));

  const urgent = await relay.receiveAsync(enquiry({ envelope: fresh(2), payload: { urgency: 'high' } }));
  assert.equal(urgent.duplicate, false);
  assert.notEqual(urgent.intake_id, first.intake_id);

  const reused = await relay.receiveAsync(
    enquiry({ envelope: { ...fresh(3), idempotency_key: 'urgency:0001' }, payload: { urgency: 'high' } }),
  );
  assert.equal(reused.status, 'BLOCKED');
  assert.equal(reused.reason_code, 'IDENTITY_CONFLICT');

  const repeated = await relay.receiveAsync(enquiry({ envelope: fresh(4), payload: { urgency: 'normal' } }));
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, first.intake_id);
});
