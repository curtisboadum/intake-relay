// IR-07 A: operator metrics are derived from real SQLite state and events.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import { buildMetrics, readTimeline } from '../src/metrics.ts';

const BASE = Date.parse('2026-12-21T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function fixture(index = 0): any {
  const value = structuredClone(
    JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')),
  );
  value.event_id = `evt-metrics-${index}`;
  value.idempotency_key = `metrics:${index}`;
  value.payload.email = `jordan.miles${index}@example.test`;
  value.payload.phone = `+4477009${String(index).padStart(5, '0')}`;
  return value;
}

function setup(
  t: TestContext,
  options: { extract?: (payload: any) => string; transport?: (job: any) => 'success' | 'fatal' } = {},
) {
  const clock = { t: BASE };
  const relay = createRelay({
    now: () => clock.t,
    ...(options.extract ? { extract: options.extract } : {}),
    transport: options.transport ?? (() => 'success'),
  });
  t.after(() => relay.close());
  return { relay, clock };
}

function acceptAt(
  relay: ReturnType<typeof createRelay>,
  clock: { t: number },
  index: number,
  received: number,
  decided: number,
  delivered: number,
): string {
  clock.t = received;
  const result = relay.receive(fixture(index));
  assert.equal(result.status, 'AWAITING_APPROVAL');
  clock.t = decided;
  assert.equal(relay.decide(result.intake_id, result.approval_token ?? '', 'approved').status, 'DELIVERY_QUEUED');
  clock.t = delivered;
  assert.equal(relay.deliver(result.intake_id).status, 'DELIVERED_TEST');
  return result.intake_id;
}

test('readTimeline and buildMetrics follow real receive, approve and deliver events', (t) => {
  const { relay, clock } = setup(t);
  clock.t = BASE;
  const received = relay.receive(fixture());
  assert.equal(received.status, 'AWAITING_APPROVAL');

  clock.t = BASE + 1_200;
  assert.equal(relay.decide(received.intake_id, received.approval_token ?? '', 'approved').status, 'DELIVERY_QUEUED');

  clock.t = BASE + 4_200;
  assert.equal(relay.deliver(received.intake_id).status, 'DELIVERED_TEST');
  assert.equal(relay.get(received.intake_id).status, 'DELIVERED_TEST');

  assert.deepEqual(readTimeline(relay.db), [
    {
      intake_id: received.intake_id,
      received_at: iso(BASE),
      validated_at: iso(BASE),
      extracted_at: iso(BASE),
      drafted_at: iso(BASE),
      approval_requested_at: iso(BASE),
      approved_at: iso(BASE + 1_200),
      first_response_recorded_at: iso(BASE + 4_200),
    },
  ]);

  const metrics = buildMetrics(relay.db, 300_000, BASE + 5_000);
  assert.deepEqual(metrics.pipeline_ms, { n: 1, p50: 0, p95: 0 });
  assert.deepEqual(metrics.approval_wait_ms, { n: 1, p50: 1_200, p95: 1_200 });
  assert.deepEqual(metrics.total_ms, { n: 1, p50: 4_200, p95: 4_200 });
  assert.equal(metrics.sla_breaches, 0);
  assert.equal(metrics.pending_over_sla, 0);
  assert.equal(metrics.response_count, 1);
  assert.equal(metrics.duplicates, 0);
  assert.equal(metrics.dead_letters, 0);
  assert.equal(metrics.unresolved_dead_letters, 0);
  assert.equal(metrics.extractions, 1);
  assert.equal(metrics.schema_valid, 1);
  assert.equal(metrics.schema_valid_rate, 1);
  assert.equal(metrics.fallbacks, 0);
  assert.equal(metrics.fallback_rate, 0);
  assert.deepEqual(metrics.model_modes, { rules: 1 });

  const serialized = JSON.stringify(metrics);
  for (const forbidden of [
    received.intake_id,
    fixture().payload.email,
    fixture().payload.phone,
    fixture().payload.name,
    fixture().payload.message,
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('duplicates and forged or missing decisions do not fabricate timeline endpoints', (t) => {
  const { relay, clock } = setup(t);
  clock.t = BASE;
  const received = relay.receive(fixture());
  clock.t = BASE + 10;
  assert.equal(relay.receive(fixture()).duplicate, true);

  clock.t = BASE + 20;
  assert.equal(relay.decide(received.intake_id, 'forged-token', 'approved').reason_code, 'INVALID_TOKEN');
  clock.t = BASE + 30;
  assert.equal(relay.decide(received.intake_id, '', 'approved').reason_code, 'INVALID_TOKEN');
  assert.equal(relay.get(received.intake_id).status, 'AWAITING_APPROVAL');

  const rows = readTimeline(relay.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approved_at, null);
  assert.equal(rows[0].first_response_recorded_at, null);

  const metrics = buildMetrics(relay.db, 300_000, BASE + 1_000);
  assert.equal(metrics.duplicates, 1);
  assert.deepEqual(metrics.approval_wait_ms, { n: 0, p50: null, p95: null });
  assert.deepEqual(metrics.total_ms, { n: 0, p50: null, p95: null });
  assert.equal(metrics.response_count, 0);
  assert.equal(metrics.pending_over_sla, 0);
});

test('pending SLA is strict, only for open states, and total SLA is strict at equality', (t) => {
  const { relay, clock } = setup(t);
  clock.t = BASE;
  const received = relay.receive(fixture());
  assert.equal(relay.get(received.intake_id).status, 'AWAITING_APPROVAL');

  assert.equal(buildMetrics(relay.db, 300_000, BASE + 300_000).pending_over_sla, 0);
  assert.equal(buildMetrics(relay.db, 300_000, BASE + 300_001).pending_over_sla, 1);

  clock.t = BASE + 300_001;
  assert.equal(relay.decide(received.intake_id, received.approval_token ?? '', 'approved').status, 'DELIVERY_QUEUED');
  assert.equal(relay.deliver(received.intake_id).status, 'DELIVERED_TEST');

  acceptAt(relay, clock, 1, BASE + 400_000, BASE + 400_001, BASE + 700_000);
  const metrics = buildMetrics(relay.db, 300_000, BASE + 700_000);
  assert.deepEqual(metrics.total_ms, { n: 2, p50: 300_000, p95: 300_001 });
  assert.equal(metrics.sla_breaches, 1);
  assert.equal(metrics.pending_over_sla, 0);
  assert.equal(metrics.response_count, 2);
});

test('nearest-rank percentiles use a sorted sample with an outlier', (t) => {
  const { relay, clock } = setup(t);
  acceptAt(relay, clock, 0, BASE, BASE + 10, BASE + 100);
  acceptAt(relay, clock, 1, BASE + 1_000, BASE + 1_010, BASE + 1_200);
  acceptAt(relay, clock, 2, BASE + 2_000, BASE + 2_010, BASE + 12_000);

  const metrics = buildMetrics(relay.db, 1_000, BASE + 12_000);
  assert.deepEqual(metrics.total_ms, { n: 3, p50: 200, p95: 10_000 });
  assert.equal(metrics.sla_breaches, 1);
  assert.deepEqual(metrics.approval_wait_ms, { n: 3, p50: 10, p95: 10 });
});

test('empty state has zero counts, null percentiles and null rates', (t) => {
  const { relay } = setup(t);
  assert.deepEqual(readTimeline(relay.db), []);
  assert.deepEqual(buildMetrics(relay.db), {
    sla_ms: 300_000,
    pipeline_ms: { n: 0, p50: null, p95: null },
    approval_wait_ms: { n: 0, p50: null, p95: null },
    total_ms: { n: 0, p50: null, p95: null },
    sla_breaches: 0,
    pending_over_sla: 0,
    response_count: 0,
    clock_anomalies: 0,
    duplicates: 0,
    dead_letters: 0,
    unresolved_dead_letters: 0,
    extractions: 0,
    schema_valid: 0,
    schema_valid_rate: null,
    fallbacks: 0,
    fallback_rate: null,
    model_modes: {},
  });
});

test('invalid extraction records a fallback while rates stay fractional', (t) => {
  const { relay, clock } = setup(t, { extract: () => '{"service_type":"water_heater_quote"}' });
  clock.t = BASE;
  const received = relay.receive(fixture());
  assert.equal(received.model_mode, 'fallback');

  const metrics = buildMetrics(relay.db, 300_000, BASE);
  assert.equal(metrics.extractions, 1);
  assert.equal(metrics.schema_valid, 0);
  assert.equal(metrics.schema_valid_rate, 0);
  assert.equal(metrics.fallbacks, 1);
  assert.equal(metrics.fallback_rate, 1);
  assert.deepEqual(metrics.model_modes, { fallback: 1 });
});

test('dead letters are counted and unresolved', (t) => {
  const { relay, clock } = setup(t, { transport: () => 'fatal' });
  clock.t = BASE;
  const received = relay.receive(fixture());
  clock.t = BASE + 10;
  relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  clock.t = BASE + 20;
  assert.equal(relay.deliver(received.intake_id).status, 'DEAD_LETTER');

  const metrics = buildMetrics(relay.db, 300_000, BASE + 20);
  assert.equal(metrics.dead_letters, 1);
  assert.equal(metrics.unresolved_dead_letters, 1);
  assert.deepEqual(metrics.total_ms, { n: 0, p50: null, p95: null });
  assert.equal(metrics.response_count, 0);
});

test('invalid SLA values are rejected', (t) => {
  const { relay } = setup(t);
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '300000']) {
    assert.throws(() => buildMetrics(relay.db, value as number), RangeError);
  }
});

test('clock rollback excludes the affected timeline but preserves verified delivery counts', (t) => {
  const { relay, clock } = setup(t);
  acceptAt(relay, clock, 101, BASE, BASE - 60000, BASE - 59000);
  acceptAt(relay, clock, 102, BASE + 100000, BASE + 103000, BASE + 105000);
  const m = buildMetrics(relay.db, 300000, clock.t);
  assert.equal(m.clock_anomalies, 1);
  assert.equal(m.response_count, 2);
  assert.deepEqual(m.total_ms, { n: 1, p50: 5000, p95: 5000 });
  assert.deepEqual(m.approval_wait_ms, { n: 1, p50: 3000, p95: 3000 });
  assert.equal(m.pipeline_ms.n, 1);
  assert.equal(m.sla_breaches, 0);
});
