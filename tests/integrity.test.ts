// IR-03 integrity regressions: identity aliasing, audit immutability,
// invalid-source storage and reconcile evidence strictness.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = (name = 'website-water-heater-quote.json') =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid', name), 'utf8')));

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test('reused event and idempotency key with changed contacts is blocked', () => {
  const relay = createRelay();
  try {
    const first = relay.receive(fixture());
    assert.equal(first.status, 'AWAITING_APPROVAL');

    const changed = fixture();
    changed.payload.email = 'intruder@example.test';
    changed.payload.phone = '+447700900199';
    changed.payload.name = 'Changed Contact';
    const second = relay.receive(changed);

    assert.equal(second.duplicate, false);
    assert.equal(second.status, 'BLOCKED');
    assert.equal(second.reason_code, 'IDENTITY_CONFLICT');

    const original = relay.db.prepare('SELECT raw_json FROM intake_events WHERE intake_id = ?').get(first.intake_id) as any;
    assert.match(original.raw_json, /jordan\.miles@example\.test/);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'approvals'), 1);
  } finally {
    relay.close();
  }
});

test('a known contact with a different nonempty second channel is blocked', () => {
  const relay = createRelay();
  try {
    relay.receive(fixture());

    const changedPhone = fixture();
    changedPhone.event_id = 'evt-changed-phone';
    changedPhone.idempotency_key = 'website_form:changed-phone';
    changedPhone.payload.phone = '+447700900199';
    const byPhone = relay.receive(changedPhone);
    assert.equal(byPhone.status, 'BLOCKED');
    assert.equal(byPhone.reason_code, 'IDENTITY_CONFLICT');
    assert.equal(byPhone.intake_id, '');

    const changedEmail = fixture();
    changedEmail.event_id = 'evt-changed-email';
    changedEmail.idempotency_key = 'website_form:changed-email';
    changedEmail.payload.email = 'intruder@example.test';
    const byEmail = relay.receive(changedEmail);
    assert.equal(byEmail.status, 'BLOCKED');
    assert.equal(byEmail.reason_code, 'IDENTITY_CONFLICT');
    assert.equal(byEmail.intake_id, '');
  } finally {
    relay.close();
  }
});

test('a channel missing from the original lead is never attached as an alias', () => {
  const relay = createRelay();
  try {
    const first = relay.receive(fixture('email-only-enquiry.json'));
    assert.ok(first.intake_id);

    const extended = fixture('email-only-enquiry.json');
    extended.payload.phone = '+447700900123';
    const second = relay.receive(extended);
    assert.equal(second.duplicate, true);
    assert.equal(second.intake_id, first.intake_id);

    const phoneLead = fixture('email-only-enquiry.json');
    phoneLead.event_id = 'evt-phone-only-new';
    phoneLead.correlation_id = 'corr-phone-only-new';
    phoneLead.idempotency_key = 'website_form:phone-only-new';
    phoneLead.payload.email = '';
    phoneLead.payload.phone = '+447700900123';
    const third = relay.receive(phoneLead);
    assert.equal(third.duplicate, false);
    assert.ok(third.intake_id);
    assert.notEqual(third.intake_id, first.intake_id);
  } finally {
    relay.close();
  }
});

test('identity conflicts are audited without raw contacts and do not poison aliases', () => {
  const relay = createRelay();
  try {
    const first = relay.receive(fixture());
    const changed = fixture();
    changed.payload.email = 'intruder@example.test';
    changed.payload.phone = '+447700900199';
    const conflict = relay.receive(changed);
    assert.equal(conflict.reason_code, 'IDENTITY_CONFLICT');

    const audits = relay.db
      .prepare("SELECT details_json, correlation_id FROM audit_log WHERE intake_id = ? AND action = 'identity.conflict'")
      .all(first.intake_id) as any[];
    assert.equal(audits.length, 1);
    const dump = JSON.stringify(audits);
    assert.equal(dump.includes('intruder@example.test'), false);
    assert.equal(dump.includes('+447700900199'), false);

    const fresh = fixture();
    fresh.event_id = 'evt-fresh-contact';
    fresh.correlation_id = 'corr-fresh-contact';
    fresh.idempotency_key = 'website_form:fresh-contact';
    fresh.payload.email = 'intruder@example.test';
    fresh.payload.phone = '+447700900199';
    fresh.payload.name = 'Fresh Contact';
    const third = relay.receive(fresh);
    assert.equal(third.duplicate, false);
    assert.ok(third.intake_id);
    assert.notEqual(third.intake_id, first.intake_id);
  } finally {
    relay.close();
  }
});

test('email-only and phone-only retries still dedupe on the shared channel', () => {
  const relay = createRelay();
  try {
    const emailFirst = relay.receive(fixture('email-only-enquiry.json'));
    const emailRetry = fixture('email-only-enquiry.json');
    emailRetry.event_id = 'evt-email-retry';
    emailRetry.idempotency_key = 'email:retry';
    const emailSecond = relay.receive(emailRetry);
    assert.equal(emailSecond.duplicate, true);
    assert.equal(emailSecond.intake_id, emailFirst.intake_id);

    const phoneFirst = relay.receive(fixture('partner-phone-only.json'));
    const phoneRetry = fixture('partner-phone-only.json');
    phoneRetry.event_id = 'evt-phone-retry';
    phoneRetry.idempotency_key = 'partner:retry';
    const phoneSecond = relay.receive(phoneRetry);
    assert.equal(phoneSecond.duplicate, true);
    assert.equal(phoneSecond.intake_id, phoneFirst.intake_id);
  } finally {
    relay.close();
  }
});

test('audit rows are append-only even against INSERT OR REPLACE', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(fixture());
    const row = relay.db.prepare('SELECT audit_id, action, details_json FROM audit_log ORDER BY audit_id LIMIT 1').get() as any;
    assert.ok(row);

    assert.throws(() =>
      relay.db.prepare(
        `INSERT OR REPLACE INTO audit_log
         (audit_id, intake_id, actor, action, before_hash, after_hash, details_json, created_at, correlation_id)
         VALUES (?, ?, 'system:test', 'tampered', 'before', 'after', '{}', '2026-12-21T00:00:00.000Z', '')`,
      ).run(row.audit_id, received.intake_id),
    );

    const after = relay.db.prepare('SELECT action, details_json FROM audit_log WHERE audit_id = ?').get(row.audit_id) as any;
    assert.equal(after.action, row.action);
    assert.equal(after.details_json, row.details_json);
    assert.equal((relay.db.prepare('PRAGMA recursive_triggers').get() as any).recursive_triggers, 1);

    const before = count(relay, 'audit_log');
    relay.db.prepare(
      `INSERT INTO audit_log (intake_id, actor, action, before_hash, after_hash, details_json, created_at, correlation_id)
       VALUES (?, 'system:test', 'appended', 'before', 'after', '{}', '2026-12-21T00:00:01.000Z', '')`,
    ).run(received.intake_id);
    assert.equal(count(relay, 'audit_log'), before + 1);
  } finally {
    relay.close();
  }
});

test('invalid source and unbounded correlation data never reach storage or audit', () => {
  const relay = createRelay();
  try {
    const marker = 'private-marker@example.test';
    const envelope = fixture();
    envelope.payload.source = marker;
    envelope.correlation_id = `${marker}:${'x'.repeat(5000)}`;
    const result = relay.receive(envelope);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.reason_code, 'VALIDATION_FAILED');

    const intake = relay.db
      .prepare('SELECT source, correlation_id, raw_json FROM intake_events WHERE intake_id = ?')
      .get(result.intake_id) as any;
    assert.ok(intake);
    assert.ok(['website_form', 'email', 'partner_webhook', 'invalid', 'unknown'].includes(intake.source));
    assert.equal(intake.correlation_id.includes(marker), false);
    assert.ok(intake.correlation_id.length <= 128);
    assert.equal(intake.raw_json.includes(marker), false);
    assert.ok(intake.raw_json.length < 4096);

    const audits = relay.db
      .prepare('SELECT details_json, correlation_id FROM audit_log WHERE intake_id = ?')
      .all(result.intake_id) as any[];
    assert.ok(audits.length > 0);
    const dump = JSON.stringify(audits);
    assert.equal(dump.includes(marker), false);
    assert.ok(dump.length < 8192);
  } finally {
    relay.close();
  }
});

function unknownState(t: TestContext) {
  const clock = { t: Date.parse('2026-12-21T10:00:00Z') };
  const relay = createRelay({ now: () => clock.t, transport: () => 'timeout', maxAttempts: 3 });
  t.after(() => relay.close());
  const received = relay.receive(fixture());
  relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  assert.equal(relay.deliver(received.intake_id).status, 'DELIVERY_UNKNOWN');
  return { relay, clock, id: received.intake_id };
}

test('reconcile rejects contradictory or malformed evidence and stays unknown', (t) => {
  const s = unknownState(t);
  const observed = s.clock.t;
  const denied = [
    { attempt: 1, outcome: 'not_delivered', observed_at: observed, confirmed_delivered: true },
    { attempt: 1, outcome: 'not_delivered', observed_at: observed + 0.5 },
    { attempt: 1, outcome: 'delivered', observed_at: observed, extra: 'x' },
    { attempt: 1, outcome: 'unknown', observed_at: observed },
    { attempt: 2, outcome: 'not_delivered', observed_at: observed },
    { attempt: 1, outcome: 'not_delivered', observed_at: observed - 1 },
    { attempt: 1, outcome: 'not_delivered', observed_at: s.clock.t + 1 },
  ];
  for (const evidence of denied) {
    const result = s.relay.reconcile(s.id, evidence as any);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'DELIVERY_UNKNOWN');
    assert.equal(result.next_attempt_at, undefined);
    assert.equal(s.relay.get(s.id).status, 'DELIVERY_UNKNOWN');
  }
  const outbox = s.relay.db.prepare('SELECT status, next_attempt_at FROM outbox WHERE intake_id = ?').get(s.id) as any;
  assert.equal(outbox.status, 'DELIVERY_UNKNOWN');
  assert.equal(outbox.next_attempt_at, null);
});

test('reconcile accepts strict fresh evidence for both outcomes', (t) => {
  const delivered = unknownState(t);
  const okDelivered = delivered.relay.reconcile(delivered.id, {
    attempt: 1,
    outcome: 'delivered',
    observed_at: delivered.clock.t,
  });
  assert.equal(okDelivered.ok, true);
  assert.equal(okDelivered.status, 'DELIVERED_TEST');

  const notDelivered = unknownState(t);
  const okRetry = notDelivered.relay.reconcile(notDelivered.id, {
    attempt: 1,
    outcome: 'not_delivered',
    observed_at: notDelivered.clock.t,
  });
  assert.equal(okRetry.ok, true);
  assert.equal(okRetry.status, 'RETRY_WAIT');
  assert.ok(okRetry.next_attempt_at! > notDelivered.clock.t);
});
