// IR-02 part A: one intake per logical request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test('same key and event with changed email casing is one intake', () => {
  const relay = createRelay({ transport: () => 'success' });
  try {
    const envelope = fixture();
    const first = relay.receive(envelope);

    const retry = structuredClone(envelope);
    retry.payload.email = retry.payload.email.toUpperCase();
    const second = relay.receive(retry);
    assert.equal(second.duplicate, true);
    assert.equal(first.status, 'AWAITING_APPROVAL');
    assert.ok(first.intake_id);
    assert.ok(first.approval_token);
    assert.equal(first.duplicate, false);
    assert.equal(second.intake_id, first.intake_id);
    assert.equal(second.approval_token, undefined);

    assert.equal(relay.decide(first.intake_id, first.approval_token, 'approved').status, 'DELIVERY_QUEUED');
    assert.equal(relay.deliver(first.intake_id).status, 'DELIVERED_TEST');

    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'approvals'), 1);
    assert.equal(count(relay, 'outbox'), 1);
    assert.equal(count(relay, 'delivery_attempts'), 1);
  } finally {
    relay.close();
  }
});

test('new event id and key with the same contact dedupe to the same intake', () => {
  const relay = createRelay();
  try {
    const first = relay.receive(fixture());

    const retry = fixture();
    retry.event_id = 'evt-dedupe-2';
    retry.correlation_id = 'corr-dedupe-2';
    retry.idempotency_key = 'website_form:dedupe:2';
    const second = relay.receive(retry);

    assert.equal(second.duplicate, true);
    assert.equal(first.status, 'AWAITING_APPROVAL');
    assert.equal(second.intake_id, first.intake_id);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'approvals'), 1);
    assert.equal(count(relay, 'outbox'), 0);
  } finally {
    relay.close();
  }
});

test('unrelated valid inputs stay separate', () => {
  const relay = createRelay();
  try {
    const other = fixture();
    other.event_id = 'evt-other';
    other.correlation_id = 'corr-other';
    other.idempotency_key = 'website_form:other';
    other.payload.email = 'sam.lee@example.test';
    other.payload.phone = '+447700900102';
    other.payload.name = 'Sam Lee';

    const first = relay.receive(fixture());
    const second = relay.receive(other);

    assert.equal(first.status, 'AWAITING_APPROVAL');
    assert.equal(second.status, 'AWAITING_APPROVAL');
    assert.ok(first.intake_id);
    assert.ok(second.intake_id);
    assert.notEqual(second.intake_id, first.intake_id);
    assert.equal(count(relay, 'tasks'), 2);
    assert.equal(count(relay, 'approvals'), 2);
  } finally {
    relay.close();
  }
});
