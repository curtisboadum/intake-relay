// IR-10 CR-01: reconciliation must not accredit a claim the destination does
// not prove. Simulator attempts are checked against simulator_inbox.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRelay } from '../src/state.ts';
import { createDeliverySimulator } from '../src/adapters/delivery_sim.ts';

const CLOCK = Date.parse('2026-12-21T10:00:00Z');

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-ir10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

function open(options: { filename?: string; transport?: (job: any) => any } = {}) {
  const clock = { t: CLOCK };
  const relay = createRelay({
    ...(options.filename ? { filename: options.filename } : {}),
    now: () => clock.t,
    maxAttempts: 3,
    ...(options.transport ? { transport: options.transport } : {}),
  });
  return { relay, clock };
}

function queueOne(relay: ReturnType<typeof createRelay>): string {
  const received = relay.receive(fixture());
  const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  assert.equal(decided.status, 'DELIVERY_QUEUED');
  return received.intake_id;
}

const inboxCount = (relay: ReturnType<typeof createRelay>) =>
  Number((relay.db.prepare('SELECT count(*) AS n FROM simulator_inbox').get() as any).n);

// Rebuild the crash window after a real simulator send: the destination holds
// the receipt but the relay never committed the outcome.
function loseOutcomeAfterReceipt(relay: ReturnType<typeof createRelay>, intakeId: string) {
  const sent = relay.deliver(intakeId);
  assert.equal(sent.status, 'DELIVERED_TEST');
  relay.db.prepare("UPDATE intake_events SET status='DELIVERY_UNKNOWN', reason_code='DELIVERY_UNKNOWN' WHERE intake_id=?").run(intakeId);
  relay.db.prepare("UPDATE outbox SET status='DELIVERY_UNKNOWN', next_attempt_at=NULL WHERE intake_id=?").run(intakeId);
  relay.db.prepare(
    "UPDATE delivery_attempts SET status='timeout', response_code='UNKNOWN', error_code='TRANSPORT_TIMEOUT' WHERE outbox_id=(SELECT outbox_id FROM outbox WHERE intake_id=?)",
  ).run(intakeId);
}

// A real attempt through the default simulator that left no receipt.
function deliverWithoutReceipt(relay: ReturnType<typeof createRelay>, intakeId: string) {
  relay.db.exec('DROP TABLE simulator_inbox');
  const result = relay.deliver(intakeId);
  assert.equal(result.status, 'DELIVERY_UNKNOWN');
  createDeliverySimulator(relay.db); // restore the authoritative, still empty inbox
}

test('a present simulator receipt blocks a not_delivered claim and confirms delivery', (t) => {
  const { relay } = open();
  t.after(() => relay.close());
  const intakeId = queueOne(relay);
  loseOutcomeAfterReceipt(relay, intakeId);
  assert.equal(inboxCount(relay), 1);

  const denied = relay.reconcile(intakeId, { attempt: 1, outcome: 'not_delivered', observed_at: CLOCK });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'DELIVERY_UNKNOWN');
  assert.equal(denied.reason_code, 'DESTINATION_RECEIPT_CONFLICT');
  assert.equal(relay.get(intakeId).status, 'DELIVERY_UNKNOWN');
  const attempt = relay.db.prepare('SELECT status FROM delivery_attempts').get() as any;
  assert.equal(attempt.status, 'timeout');

  const accepted = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 'DELIVERED_TEST');

  const resent = relay.deliver(intakeId);
  assert.equal(resent.status, 'DELIVERED_TEST');
  assert.equal(inboxCount(relay), 1);
});

test('a delivered claim without a receipt stays unknown, while absence proves not_delivered', (t) => {
  const { relay, clock } = open();
  t.after(() => relay.close());
  const intakeId = queueOne(relay);
  deliverWithoutReceipt(relay, intakeId);

  const denied = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(denied.status, 'DELIVERY_UNKNOWN');
  assert.equal(denied.reason_code, 'DESTINATION_PROOF_MISSING');
  const outbox = relay.db.prepare('SELECT status FROM outbox WHERE intake_id=?').get(intakeId) as any;
  assert.equal(outbox.status, 'DELIVERY_UNKNOWN');

  const accepted = relay.reconcile(intakeId, { attempt: 1, outcome: 'not_delivered', observed_at: CLOCK });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 'RETRY_WAIT');

  clock.t = accepted.next_attempt_at!;
  assert.equal(relay.deliver(intakeId).status, 'DELIVERED_TEST');
  assert.equal(inboxCount(relay), 1);
});

test('a simulator receipt with the wrong reply or intake is rejected as corruption', (t) => {
  const { relay } = open();
  t.after(() => relay.close());
  const intakeId = queueOne(relay);
  loseOutcomeAfterReceipt(relay, intakeId);

  relay.db.prepare("UPDATE simulator_inbox SET reply='tampered reply'").run();
  const wrongReply = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(wrongReply.status, 'DELIVERY_UNKNOWN');
  assert.equal(wrongReply.reason_code, 'DESTINATION_PROOF_MISMATCH');

  const reply = JSON.parse((relay.db.prepare('SELECT payload_json FROM outbox').get() as any).payload_json).reply;
  relay.db.prepare('UPDATE simulator_inbox SET reply = ?, intake_id = ?').run(reply, 'int_someone_else');
  const wrongIntake = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(wrongIntake.status, 'DELIVERY_UNKNOWN');
  assert.equal(wrongIntake.reason_code, 'DESTINATION_PROOF_MISMATCH');
  assert.equal(relay.get(intakeId).status, 'DELIVERY_UNKNOWN');

  relay.db.exec('DROP TABLE simulator_inbox');
  const unavailable = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(unavailable.reason_code, 'DESTINATION_INBOX_UNAVAILABLE');
});

test('reopening with a different transport cannot bypass a present receipt', (t) => {
  const filename = tempDb(t);
  const first = open({ filename });
  const intakeId = queueOne(first.relay);
  loseOutcomeAfterReceipt(first.relay, intakeId);
  first.relay.close();

  const second = open({ filename, transport: () => 'success' });
  t.after(() => second.relay.close());
  const denied = second.relay.reconcile(intakeId, { attempt: 1, outcome: 'not_delivered', observed_at: CLOCK });
  assert.equal(denied.reason_code, 'DESTINATION_RECEIPT_CONFLICT');
  const accepted = second.relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(accepted.status, 'DELIVERED_TEST');
});

test('reopening with a different transport cannot attest a missing receipt', (t) => {
  const filename = tempDb(t);
  const first = open({ filename });
  const intakeId = queueOne(first.relay);
  deliverWithoutReceipt(first.relay, intakeId);
  first.relay.close();

  const second = open({ filename, transport: () => 'success' });
  t.after(() => second.relay.close());
  const denied = second.relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(denied.reason_code, 'DESTINATION_PROOF_MISSING');
  assert.equal(second.relay.get(intakeId).status, 'DELIVERY_UNKNOWN');
});

test('legacy attempts without transport provenance fail closed', (t) => {
  const { relay } = open({ transport: () => 'timeout' });
  t.after(() => relay.close());
  const intakeId = queueOne(relay);
  assert.equal(relay.deliver(intakeId).status, 'DELIVERY_UNKNOWN');
  relay.db.prepare('UPDATE delivery_attempts SET transport_kind = NULL').run();
  for (const outcome of ['delivered', 'not_delivered'] as const) {
    const result = relay.reconcile(intakeId, { attempt: 1, outcome, observed_at: CLOCK });
    assert.equal(result.status, 'DELIVERY_UNKNOWN');
    assert.equal(result.reason_code, 'DESTINATION_PROVENANCE_UNKNOWN');
  }
  assert.equal(relay.get(intakeId).status, 'DELIVERY_UNKNOWN');
});

test('injected test transports keep the trusted-operator attestation interface', (t) => {
  const { relay } = open({ transport: () => 'timeout' });
  t.after(() => relay.close());
  const intakeId = queueOne(relay);
  assert.equal(relay.deliver(intakeId).status, 'DELIVERY_UNKNOWN');
  const table = relay.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='simulator_inbox'")
    .get();
  assert.equal(table, undefined);
  const accepted = relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 'DELIVERED_TEST');
});

test('a restart after simulator store loss refuses to recreate an empty inbox', (t) => {
  const filename = tempDb(t);
  const first = open({ filename });
  const intakeId = queueOne(first.relay);
  loseOutcomeAfterReceipt(first.relay, intakeId);
  first.relay.db.exec('DROP TABLE simulator_inbox');
  first.relay.close();

  assert.throws(() => open({ filename }), /simulator_inbox_missing/);

  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='simulator_inbox'").get(),
    undefined,
  );
  const outbox = db.prepare('SELECT status, attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  assert.equal(outbox.status, 'DELIVERY_UNKNOWN');
  assert.equal(Number(outbox.attempt_count), 1);
  const intake = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
  assert.equal(intake.status, 'DELIVERY_UNKNOWN');
});

test('a restart with the simulator store intact still reconciles', (t) => {
  const filename = tempDb(t);
  const first = open({ filename });
  const intakeId = queueOne(first.relay);
  loseOutcomeAfterReceipt(first.relay, intakeId);
  first.relay.close();

  const second = open({ filename });
  t.after(() => second.relay.close());
  const denied = second.relay.reconcile(intakeId, { attempt: 1, outcome: 'not_delivered', observed_at: CLOCK });
  assert.equal(denied.reason_code, 'DESTINATION_RECEIPT_CONFLICT');
  const accepted = second.relay.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: CLOCK });
  assert.equal(accepted.status, 'DELIVERED_TEST');
});
