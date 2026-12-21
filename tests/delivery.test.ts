// IR-02 part B: delivery, reconciliation, retry backoff and dead letters.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

function start(t: TestContext) {
  const clock = { t: Date.parse('2026-12-21T10:00:00Z') };
  const calls: unknown[] = [];
  const state = { outcome: 'success' as 'success' | 'timeout' | 'retryable' | 'fatal' };
  const relay = createRelay({
    now: () => clock.t,
    transport: (job) => {
      calls.push(job);
      return state.outcome;
    },
    maxAttempts: 3,
  });
  t.after(() => relay.close());
  const received = relay.receive(fixture());
  const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  return { relay, clock, calls, state, received, decided };
}

function assertAccepted(s: ReturnType<typeof start>) {
  assert.equal(s.received.status, 'AWAITING_APPROVAL');
  assert.equal(s.decided.status, 'DELIVERY_QUEUED');
}

const rows = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test('timeout stays DELIVERY_UNKNOWN with no repeat call', (t) => {
  const s = start(t);
  s.state.outcome = 'timeout';
  const first = s.relay.deliver(s.received.intake_id);
  assert.equal(first.status, 'DELIVERY_UNKNOWN');
  assertAccepted(s);
  assert.equal(s.calls.length, 1);
  const repeat = s.relay.deliver(s.received.intake_id);
  assert.equal(repeat.ok, false);
  assert.equal(repeat.status, 'DELIVERY_UNKNOWN');
  assert.equal(s.calls.length, 1);
  s.clock.t += 60_000;
  const later = s.relay.deliver(s.received.intake_id);
  assert.equal(later.ok, false);
  assert.equal(later.status, 'DELIVERY_UNKNOWN');
  assert.equal(s.calls.length, 1);
  const stale = s.relay.reconcile(s.received.intake_id, {
    attempt: 1,
    outcome: 'not_delivered',
    observed_at: s.clock.t - 10 * 60_000,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 'DELIVERY_UNKNOWN');
  assert.equal(s.calls.length, 1);
});

test('fresh confirmed delivery reconciles without a second transport', (t) => {
  const s = start(t);
  s.state.outcome = 'timeout';
  assert.equal(s.relay.deliver(s.received.intake_id).status, 'DELIVERY_UNKNOWN');
  assertAccepted(s);
  assert.equal(s.calls.length, 1);
  const reconciled = s.relay.reconcile(s.received.intake_id, {
    attempt: 1,
    outcome: 'delivered',
    observed_at: s.clock.t,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.status, 'DELIVERED_TEST');
  assert.equal(s.calls.length, 1);
  assert.equal(rows(s.relay, 'delivery_attempts'), 1);
});

test('fresh not_delivered retries only after backoff', (t) => {
  const s = start(t);
  s.state.outcome = 'timeout';
  assert.equal(s.relay.deliver(s.received.intake_id).status, 'DELIVERY_UNKNOWN');
  assertAccepted(s);
  const mismatched = s.relay.reconcile(s.received.intake_id, {
    attempt: 2,
    outcome: 'not_delivered',
    observed_at: s.clock.t,
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.status, 'DELIVERY_UNKNOWN');
  const reconciled = s.relay.reconcile(s.received.intake_id, {
    attempt: 1,
    outcome: 'not_delivered',
    observed_at: s.clock.t,
  });
  assert.equal(reconciled.status, 'RETRY_WAIT');
  assert.ok(reconciled.next_attempt_at! > s.clock.t);
  const early = s.relay.deliver(s.received.intake_id);
  assert.equal(early.ok, false);
  assert.equal(s.calls.length, 1);
  s.clock.t = reconciled.next_attempt_at!;
  s.state.outcome = 'success';
  assert.equal(s.relay.deliver(s.received.intake_id).status, 'DELIVERED_TEST');
  assert.equal(s.calls.length, 2);
});

test('retryable failures back off exponentially then dead-letter at max attempts', (t) => {
  const s = start(t);
  s.state.outcome = 'retryable';
  const first = s.relay.deliver(s.received.intake_id);
  assert.equal(first.status, 'RETRY_WAIT');
  assertAccepted(s);
  assert.equal(first.attempts, 1);
  const delay1 = first.next_attempt_at! - s.clock.t;
  assert.ok(delay1 > 0);
  const early = s.relay.deliver(s.received.intake_id);
  assert.equal(early.ok, false);
  assert.equal(s.calls.length, 1);
  s.clock.t = first.next_attempt_at!;
  const second = s.relay.deliver(s.received.intake_id);
  assert.equal(second.status, 'RETRY_WAIT');
  assert.equal(second.attempts, 2);
  const delay2 = second.next_attempt_at! - s.clock.t;
  assert.ok(delay2 > delay1);
  s.clock.t = second.next_attempt_at!;
  const third = s.relay.deliver(s.received.intake_id);
  assert.equal(third.status, 'DEAD_LETTER');
  assert.equal(third.attempts, 3);
  assert.equal(s.calls.length, 3);
  const blocked = s.relay.deliver(s.received.intake_id);
  assert.equal(blocked.ok, false);
  assert.equal(s.calls.length, 3);
  assert.equal(rows(s.relay, 'delivery_attempts'), 3);
  assert.equal(rows(s.relay, 'dead_letters'), 1);
});

test('fatal transport dead-letters immediately', (t) => {
  const s = start(t);
  s.state.outcome = 'fatal';
  const result = s.relay.deliver(s.received.intake_id);
  assert.equal(result.status, 'DEAD_LETTER');
  assertAccepted(s);
  assert.equal(result.attempts, 1);
  assert.equal(s.calls.length, 1);
  const blocked = s.relay.deliver(s.received.intake_id);
  assert.equal(blocked.ok, false);
  assert.equal(s.calls.length, 1);
  assert.equal(rows(s.relay, 'delivery_attempts'), 1);
  assert.equal(rows(s.relay, 'dead_letters'), 1);
});
