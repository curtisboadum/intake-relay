import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';
function fixture() {
  return JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'));
}

test('The exact expiry instant is already too late', (t) => {
  let now = Date.now();

  const relay = createRelay({ now: () => now });
  t.after(() => relay.close());

  const r = relay.receive(fixture());
  assert.equal(r.status, 'AWAITING_APPROVAL');

  const expiresAt = new Date(relay.db.prepare('SELECT expires_at FROM approvals').get().expires_at);
  now = Date.parse(expiresAt.toISOString());

  assert.equal(relay.decide(r.intake_id, r.approval_token, 'approved').ok, false);
  assert.equal(relay.decide(r.intake_id, r.approval_token, 'approved').reason_code, 'TOKEN_EXPIRED');
  assert.equal(relay.deliver(r.intake_id).ok, false);
  assert.equal(relay.get(r.intake_id).status, 'AWAITING_APPROVAL');
  assert.equal(relay.db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
});

test('water-heater-quote-rejection-and-idempotency', (t) => {
  const relay = createRelay();
  t.after(() => relay.close());
  const x = fixture();
  const r = relay.receive(x);
  assert.equal(r.status, 'AWAITING_APPROVAL');
  assert.ok(r.approval_token);
  assert.equal(relay.db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
  assert.equal(
    JSON.stringify(relay.db.prepare('SELECT * FROM audit_log').all()).includes(r.approval_token),
    false,
  );
  const rejectResult = relay.decide(r.intake_id, r.approval_token, 'rejected');
  assert.ok(rejectResult.ok);
  const y = fixture();
  y.event_id = 'evt-rejected-02';
  y.idempotency_key = 'website_form:rejected-02';
  y.payload.email = x.payload.email.toUpperCase();
  const r2 = relay.receive(y);
  assert.equal(r2.intake_id, r.intake_id);
  assert.ok(r2.duplicate);
  assert.ok(!r2.approval_token);
  const approveResult = relay.decide(r2.intake_id, r.approval_token, 'approved');
  assert.ok(!approveResult.ok);
  const deliverResult = relay.deliver(r2.intake_id);
  assert.ok(!deliverResult.ok);
  assert.equal(relay.db.prepare('SELECT count(*) AS n FROM delivery_attempts').get().n, 0);
  assert.equal(relay.db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
});

test('Approval is valid one millisecond before the one-hour limit', (t) => {
  let now = Date.now();

  const relay = createRelay({ now: () => now });
  t.after(() => relay.close());

  const r = relay.receive(fixture());
  assert.equal(r.status, 'AWAITING_APPROVAL');
  now += 3_599_999;

  const result = relay.decide(r.intake_id, r.approval_token!, 'approved');

  assert.equal(result.ok, true);
});

test('Approval expires at the one-hour limit without queuing delivery', (t) => {
  let now = Date.now();

  const relay = createRelay({ now: () => now });
  t.after(() => relay.close());

  const r = relay.receive(fixture());
  assert.equal(r.status, 'AWAITING_APPROVAL');
  now += 3_600_000;

  const result = relay.decide(r.intake_id, r.approval_token!, 'approved');
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, 'TOKEN_EXPIRED');
  const deliverResult = relay.deliver(r.intake_id);
  assert.equal(deliverResult.ok, false);
  const { n } = relay.db.prepare('SELECT count(*) AS n FROM outbox').get();
  assert.equal(n, 0);
});
