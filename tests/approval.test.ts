// IR-02: approval tokens are signed, single-use and context-bound.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

const invalidDecisions = () =>
  JSON.parse(readFileSync(join(process.cwd(), 'fixtures/invalid-decisions.json'), 'utf8')) as string[];

function accepted(t: TestContext) {
  let now = Date.parse('2026-12-21T10:00:00Z');
  const calls: unknown[] = [];
  const relay = createRelay({
    now: () => now,
    transport: (job) => {
      calls.push(job);
      return 'success';
    },
  });
  t.after(() => relay.close());
  const received = relay.receive(fixture());
  assert.ok(received.intake_id);
  return { relay, calls, id: received.intake_id, token: received.approval_token ?? '', advance: (ms: number) => (now += ms) };
}

test('receive issues a token and delivery waits for approval', (t) => {
  const s = accepted(t);
  assert.ok(s.token);
  assert.equal(s.relay.get(s.id).status, 'AWAITING_APPROVAL');
  const delivery = s.relay.deliver(s.id);
  assert.equal(delivery.ok, false);
  assert.equal(delivery.status, 'AWAITING_APPROVAL');
  assert.equal(s.calls.length, 0);
  const rows = s.relay.db.prepare('SELECT token_hash FROM approvals WHERE intake_id = ?').all(s.id) as any[];
  assert.equal(rows.length, 1);
  assert.match(rows[0].token_hash, /^[a-f0-9]{64}$/);
  const dump = JSON.stringify(s.relay.db.prepare('SELECT * FROM approvals').all());
  assert.equal(dump.includes(s.token), false);
});

test('forged and empty tokens are refused without consuming the valid token', (t) => {
  const s = accepted(t);
  const forged = s.token.slice(0, -1) + (s.token.endsWith('a') ? 'b' : 'a');
  assert.equal(s.relay.decide(s.id, forged, 'approved').ok, false);
  assert.equal(s.relay.get(s.id).status, 'AWAITING_APPROVAL');
  assert.equal(s.relay.decide(s.id, '', 'approved').ok, false);
  assert.equal(s.relay.get(s.id).status, 'AWAITING_APPROVAL');
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, true);
  assert.equal(s.relay.get(s.id).status, 'DELIVERY_QUEUED');
});

test('expired token is refused', (t) => {
  const s = accepted(t);
  s.advance(8 * 24 * 60 * 60 * 1000);
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, false);
  assert.equal(s.relay.get(s.id).status, 'AWAITING_APPROVAL');
});

test('used token cannot be replayed', (t) => {
  const s = accepted(t);
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, true);
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, false);
  assert.equal(s.relay.get(s.id).status, 'DELIVERY_QUEUED');
});

test('token from another intake is refused and not consumed', (t) => {
  const s = accepted(t);
  const other = fixture();
  other.event_id = 'evt-other';
  other.correlation_id = 'corr-other';
  other.idempotency_key = 'website_form:other';
  other.payload.email = 'sam.lee@example.test';
  other.payload.phone = '+447700900102';
  other.payload.name = 'Sam Lee';
  const second = s.relay.receive(other);
  assert.ok(second.intake_id);
  assert.notEqual(second.intake_id, s.id);
  assert.equal(s.relay.decide(second.intake_id, s.token, 'approved').ok, false);
  assert.equal(s.relay.get(second.intake_id).status, 'AWAITING_APPROVAL');
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, true);
});

test('rejected intake stays undeliverable', (t) => {
  const s = accepted(t);
  const rejected = s.relay.decide(s.id, s.token, 'rejected');
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'REJECTED');
  const delivery = s.relay.deliver(s.id);
  assert.equal(delivery.ok, false);
  assert.equal(delivery.status, 'REJECTED');
  assert.equal(s.calls.length, 0);
});

test('malformed decisions are refused and leave the token unused', (t) => {
  const s = accepted(t);
  for (const decision of invalidDecisions()) {
    assert.equal(s.relay.decide(s.id, s.token, decision as any).ok, false);
    assert.equal(s.relay.get(s.id).status, 'AWAITING_APPROVAL');
  }
  assert.equal(s.relay.decide(s.id, s.token, 'approved').ok, true);
});

test('direct delivery cannot bypass a pending quote', (t) => {
  const relay = createRelay();
  t.after(() => relay.close());
  const received = relay.receive(fixture());
  const delivery = relay.deliver(received.intake_id);
  assert.equal(delivery.status, 'AWAITING_APPROVAL');
  assert.equal(delivery.ok, false);
  assert.equal(delivery.attempts, 0);
});
