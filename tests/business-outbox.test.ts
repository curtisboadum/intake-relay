// Portable business deployment: SMTP outbox rows, acceptance and reconciliation.
// Every case uses isolated in-memory SQLite rows plus a fake in-process
// transport. Nothing here opens a socket, sends mail or reads a recipient.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/db.ts';
import { buildMetrics, readTimeline } from '../src/metrics.ts';
import { deliverOutbox, queueOutbox, reconcileOutbox } from '../src/outbox.ts';
import type { OutboxRuntime } from '../src/outbox.ts';

const BASE = Date.parse('2026-12-21T10:00:00Z');
const REPLY = "We've received your enquiry";
const INTAKE = 'int_business_outbox';

interface Harness {
  db: DatabaseSync;
  clock: { t: number };
  calls: any[];
  runtime: (overrides?: Partial<OutboxRuntime>) => OutboxRuntime;
}

function harness(t: TestContext): Harness {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const clock = { t: BASE };
  const calls: any[] = [];
  const runtime = (overrides: Partial<OutboxRuntime> = {}): OutboxRuntime => ({
    db,
    now: () => clock.t,
    transport: (job: any) => {
      calls.push(job);
      return 'success';
    },
    maxAttempts: 3,
    transportKind: 'smtp',
    mailMode: 'smtp',
    ...overrides,
  });
  return { db, clock, calls, runtime };
}

function seedQueued(db: DatabaseSync, receivedAt = BASE): void {
  const at = new Date(receivedAt).toISOString();
  db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, 'evt_business', 'idem_business', ?, 'website_form', '{}', 'hash', 'DELIVERY_QUEUED', '1.0', 'corr_business', 0, NULL, ?)`,
  ).run(INTAKE, at, at);
}

function queue(db: DatabaseSync, mailMode?: 'capture' | 'smtp'): string {
  return queueOutbox(db, {
    intakeId: INTAKE,
    nowMs: BASE,
    payload: { reply: REPLY },
    ...(mailMode === undefined ? {} : { mailMode }),
  });
}

function intakeStatus(db: DatabaseSync): string {
  return String((db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(INTAKE) as any).status);
}

function outboxRow(db: DatabaseSync): any {
  return db.prepare('SELECT * FROM outbox WHERE intake_id = ?').get(INTAKE) as any;
}

function attemptRow(db: DatabaseSync): any {
  return db.prepare('SELECT * FROM delivery_attempts ORDER BY attempt_number DESC LIMIT 1').get() as any;
}

function auditActions(db: DatabaseSync): string[] {
  return (db.prepare('SELECT action FROM audit_log WHERE intake_id = ? ORDER BY audit_id').all(INTAKE) as any[]).map(
    (row) => String(row.action),
  );
}

test('queueOutbox records the configured mail mode instead of the test simulator', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  const outboxId = queue(h.db, 'capture');
  assert.match(outboxId, /^out_/);
  const row = outboxRow(h.db);
  assert.deepEqual(
    { destination: row.destination, mode: row.mode },
    { destination: 'smtp', mode: 'capture' },
  );
});

test('queueOutbox accepts only explicit capture or smtp and keeps one route per intake', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  const first = queue(h.db, 'smtp');
  assert.equal(outboxRow(h.db).mode, 'smtp');
  assert.equal(queue(h.db, 'smtp'), first, 'the same configured route is idempotent');
  assert.throws(() => queue(h.db, 'capture'), /OUTBOX_TRANSPORT_MISMATCH/);
  assert.throws(
    () =>
      queueOutbox(h.db, {
        intakeId: INTAKE,
        nowMs: BASE,
        payload: { reply: REPLY },
        mailMode: 'live' as any,
      }),
    /INVALID_MAIL_MODE/,
  );
});

for (const mailMode of ['capture', 'smtp'] as const) {
  test(`confirmed SMTP ${mailMode} is recorded as SMTP_ACCEPTED, never DELIVERED_TEST`, (t) => {
    const h = harness(t);
    seedQueued(h.db);
    queue(h.db, mailMode);
    h.clock.t = BASE + 500;

    const result = deliverOutbox(h.runtime({ mailMode }), INTAKE);
    assert.deepEqual(result, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
    assert.notEqual(result.status, 'DELIVERED_TEST');
    assert.equal(h.calls.length, 1);

    // The trusted worker receives the configured route and the reply only:
    // no recipient, provider setting or credential comes from a form.
    const job = h.calls[0];
    assert.equal(job.destination, 'smtp');
    assert.equal(job.mode, mailMode);
    assert.deepEqual(job.payload, { reply: REPLY });
    for (const forbidden of ['to', 'recipient', 'cc', 'bcc', 'password', 'username', 'host']) {
      assert.equal(forbidden in job.payload, false, `payload must not carry ${forbidden}`);
    }

    assert.equal(intakeStatus(h.db), 'SMTP_ACCEPTED');
    assert.equal(outboxRow(h.db).status, 'SMTP_ACCEPTED');
    const attempt = attemptRow(h.db);
    assert.equal(attempt.transport_kind, 'smtp');
    assert.equal(attempt.status, 'accepted');
    assert.equal(attempt.response_code, 'SMTP_250');

    const actions = auditActions(h.db);
    assert.ok(actions.includes('smtp.accepted'), 'acceptance is audited under its own event');
    assert.equal(actions.includes('delivery.succeeded'), false, 'acceptance is not test delivery');

    // An accepted row is terminal: it is never handed to a transport again.
    const again = deliverOutbox(h.runtime({ mailMode }), INTAKE);
    assert.deepEqual(again, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
    assert.equal(h.calls.length, 1);
    assert.equal(
      h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulator_inbox'").get(),
      undefined,
      'the SMTP path never creates or reads the simulator inbox',
    );
  });
}

test('a simulator row is never processed as SMTP', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db);

  const result = deliverOutbox(h.runtime(), INTAKE);
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(h.calls.length, 0);
  assert.equal(Number(outboxRow(h.db).attempt_count), 0);
  assert.equal(intakeStatus(h.db), 'DELIVERY_QUEUED');
});

test('an SMTP row is never processed as the simulator', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');

  const result = deliverOutbox(h.runtime({ transportKind: 'simulator', mailMode: undefined }), INTAKE);
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(h.calls.length, 0);
  assert.equal(Number(outboxRow(h.db).attempt_count), 0);
  assert.equal(intakeStatus(h.db), 'DELIVERY_QUEUED');
});

test('SMTP transport requires an explicit capture or smtp mail mode', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');

  const missing = deliverOutbox(h.runtime({ mailMode: undefined }), INTAKE);
  assert.equal(missing.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(h.calls.length, 0);

  const wrongTransport = deliverOutbox(h.runtime({ transportKind: 'simulator' }), INTAKE);
  assert.equal(wrongTransport.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(h.calls.length, 0);
});

test('a retry row keeps its transport mode', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');
  const retry = deliverOutbox(
    h.runtime({
      transport: (job: any) => {
        h.calls.push(job);
        return 'retryable';
      },
    }),
    INTAKE,
  );
  assert.equal(retry.status, 'RETRY_WAIT');
  assert.equal(h.calls.length, 1);

  h.clock.t = retry.next_attempt_at as number;
  const wrong = deliverOutbox(h.runtime({ mailMode: 'capture' }), INTAKE);
  assert.equal(wrong.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(h.calls.length, 1);
  assert.equal(intakeStatus(h.db), 'RETRY_WAIT');
});

test('SMTP uncertainty is not retried and only fresh positive reconciliation accepts it', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');
  const timeout = (job: any) => {
    h.calls.push(job);
    return 'timeout';
  };

  const first = deliverOutbox(h.runtime({ transport: timeout }), INTAKE);
  assert.equal(first.status, 'DELIVERY_UNKNOWN');
  assert.equal(h.calls.length, 1);

  h.clock.t += 60_000;
  const repeat = deliverOutbox(h.runtime({ transport: timeout }), INTAKE);
  assert.equal(repeat.status, 'DELIVERY_UNKNOWN');
  assert.equal(h.calls.length, 1, 'DELIVERY_UNKNOWN never retries by itself');

  const stale = reconcileOutbox(h.runtime(), INTAKE, { attempt: 1, outcome: 'delivered', observed_at: BASE - 1 });
  assert.equal(stale.reason_code, 'EVIDENCE_NOT_FRESH');
  const mismatched = reconcileOutbox(h.runtime(), INTAKE, { attempt: 2, outcome: 'delivered', observed_at: BASE });
  assert.equal(mismatched.reason_code, 'EVIDENCE_ATTEMPT_MISMATCH');
  assert.equal(intakeStatus(h.db), 'DELIVERY_UNKNOWN');

  const accepted = reconcileOutbox(h.runtime(), INTAKE, { attempt: 1, outcome: 'delivered', observed_at: BASE });
  assert.deepEqual(accepted, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
  assert.equal(intakeStatus(h.db), 'SMTP_ACCEPTED');
  assert.equal(attemptRow(h.db).status, 'reconciled_accepted');
  assert.equal(attemptRow(h.db).response_code, 'OPERATOR_CONFIRMED_ACCEPTED');

  const provenance = h.db
    .prepare("SELECT details_json FROM audit_log WHERE action = 'delivery.reconciliation' ORDER BY audit_id DESC LIMIT 1")
    .get() as any;
  assert.ok(provenance, 'reconciliation records its provenance');
  const details = JSON.parse(provenance.details_json);
  assert.equal(details.transport_kind, 'smtp');
  assert.equal(details.attempt, 1);
  assert.equal(details.observed_at, BASE);

  // Accepted stays accepted: contradictory later claims cannot reopen it.
  const denied = reconcileOutbox(h.runtime(), INTAKE, { attempt: 1, outcome: 'not_delivered', observed_at: BASE });
  assert.equal(denied.status, 'SMTP_ACCEPTED');
  assert.equal(deliverOutbox(h.runtime({ transport: timeout }), INTAKE).status, 'SMTP_ACCEPTED');
  assert.equal(h.calls.length, 1);
});

test('a persisted SMTP attempt is not reconciled through a simulator row', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');
  const timeout = (job: any) => {
    h.calls.push(job);
    return 'timeout';
  };
  assert.equal(deliverOutbox(h.runtime({ transport: timeout }), INTAKE).status, 'DELIVERY_UNKNOWN');
  h.db.prepare("UPDATE outbox SET destination = 'simulator', mode = 'test' WHERE intake_id = ?").run(INTAKE);

  const result = reconcileOutbox(h.runtime(), INTAKE, { attempt: 1, outcome: 'delivered', observed_at: BASE });
  assert.equal(result.reason_code, 'TRANSPORT_MODE_MISMATCH');
  assert.equal(intakeStatus(h.db), 'DELIVERY_UNKNOWN');
});

test('metrics records SMTP acceptance as the response and closes the intake', (t) => {
  const h = harness(t);
  seedQueued(h.db);
  queue(h.db, 'smtp');
  h.db.prepare("UPDATE intake_events SET status = 'SMTP_ACCEPTED' WHERE intake_id = ?").run(INTAKE);
  h.db.prepare("UPDATE outbox SET status = 'SMTP_ACCEPTED' WHERE intake_id = ?").run(INTAKE);
  h.db.prepare(
    `INSERT INTO audit_log (intake_id, actor, action, before_hash, after_hash, details_json, created_at, correlation_id)
     VALUES (?, 'system:delivery', 'smtp.accepted', 'before', 'after', '{}', ?, 'corr_business')`,
  ).run(INTAKE, new Date(BASE + 1_000).toISOString());

  const timeline = readTimeline(h.db);
  assert.equal(timeline[0].first_response_recorded_at, new Date(BASE + 1_000).toISOString());
  const metrics = buildMetrics(h.db, 300_000, BASE + 1_000_000);
  assert.equal(metrics.response_count, 1);
  assert.deepEqual(metrics.total_ms, { n: 1, p50: 1_000, p95: 1_000 });
  assert.equal(metrics.pending_over_sla, 0);
  assert.equal(metrics.sla_breaches, 0);
});

test('the local simulator and injected test paths keep DELIVERED_TEST semantics', (t) => {
  for (const transportKind of ['simulator', 'injected'] as const) {
    const h = harness(t);
    seedQueued(h.db);
    queue(h.db);
    const result = deliverOutbox(h.runtime({ transportKind, mailMode: undefined }), INTAKE);
    assert.deepEqual(result, { ok: true, status: 'DELIVERED_TEST', attempts: 1 });
    assert.equal(intakeStatus(h.db), 'DELIVERED_TEST');
  }
});
