// Business contact review: the privileged review exposes bounded, sanitized
// persisted contact detail, every field is bound into one review hash, and the
// anonymous work list stays free of private text. Every case is local: isolated
// in-memory SQLite, an injected in-process transport and synthetic .test data.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import type { Relay } from '../src/state.ts';
import { decideWork, dispatchDue, finishWork, listWork, reviewWork } from '../src/operator.ts';

const KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');

const PROFILE = {
  id: 'alder-pine-contact',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: "We've received your enquiry",
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
    water_heater_quote: { label: 'water heater', queue: 'quotes', review: true },
  },
  dedupeWindowMinutes: 60,
};

const BASE_ENVELOPE = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8'),
);

// Synthetic enquiries, one identity per number, so dedupe never joins them.
function enquiry(n: number, change: (envelope: any) => void = () => {}): any {
  const envelope = structuredClone(BASE_ENVELOPE);
  envelope.event_id = `evt-contact-${n}`;
  envelope.correlation_id = `corr-contact-${n}`;
  envelope.idempotency_key = `website_form:contact-${n}`;
  envelope.payload.name = `Synthetic Contact ${n}`;
  envelope.payload.email = `contact${n}@example.test`;
  envelope.payload.phone = `+4477009003${String(n).padStart(2, '0')}`;
  change(envelope);
  return envelope;
}

function relayFor(
  t: TestContext,
  now: () => number,
  options: Record<string, unknown> = {},
  outcomes: Map<string, string> = new Map(),
): Relay {
  const relay = createRelay({
    now,
    signingKey: KEY,
    maxAttempts: 3,
    transport: (job: any) => outcomes.get(job.intake_id) ?? 'success',
    ...options,
  });
  t.after(() => relay.close());
  return relay;
}

function open(relay: Relay, envelope: any) {
  const received = relay.receive(envelope);
  assert.equal(received.status, 'AWAITING_APPROVAL');
  return received;
}

function accept(relay: Relay, envelope: any): string {
  const received = open(relay, envelope);
  const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  assert.equal(decided.status, 'DELIVERY_QUEUED');
  return received.intake_id;
}

function rawJson(relay: Relay, intakeId: string): string {
  return String((relay.db.prepare('SELECT raw_json FROM intake_events WHERE intake_id = ?').get(intakeId) as any).raw_json);
}

function queueOf(relay: Relay, intakeId: string): string {
  return String((relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(intakeId) as any).owner_queue);
}

// --- review -----------------------------------------------------------------

test('reviewWork returns bounded sanitized persisted contact and queue', (t) => {
  const clock = { t: START };
  const relay = relayFor(t, () => clock.t);
  const envelope = enquiry(1, (item) => {
    item.payload.name = '  Jordan   Miles  ';
    item.payload.phone = ' +447700900101 ';
    item.payload.company = `Alder & Pine ${'Home Services '.repeat(20)}`;
  });
  const received = open(relay, envelope);

  const review = reviewWork(relay, received.intake_id);
  assert.equal(review.name, 'Jordan Miles');
  assert.equal(review.phone, '+447700900101');
  assert.equal(review.company.length, 120);
  assert.match(review.company, /^Alder & Pine Home Services/);
  assert.equal(review.service_type, envelope.payload.service_type);
  assert.equal(review.queue, 'quote_approval');
  assert.equal(review.recipient, envelope.payload.email);
  assert.equal(review.message, envelope.payload.message);
  assert.deepEqual(reviewWork(relay, received.intake_id), review, 'the hash is deterministic');
});

// --- decisions and finish ---------------------------------------------------

test('decideWork refuses a substituted contact field and leaves state unchanged', (t) => {
  const clock = { t: START };
  const relay = relayFor(t, () => clock.t);
  const received = open(relay, enquiry(2));
  const review = reviewWork(relay, received.intake_id);
  const originalRaw = rawJson(relay, received.intake_id);
  const originalQueue = queueOf(relay, received.intake_id);

  const mutate = (apply: (payload: any) => void) => {
    const envelope = JSON.parse(originalRaw);
    apply(envelope.payload);
    relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(JSON.stringify(envelope), received.intake_id);
  };
  const restore = () => {
    relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(originalRaw, received.intake_id);
    relay.db.prepare('UPDATE tasks SET owner_queue = ? WHERE intake_id = ?').run(originalQueue, received.intake_id);
  };

  const substitutions: Array<[string, () => void]> = [
    ['name', () => mutate((payload) => { payload.name = 'Substituted Name'; })],
    ['phone', () => mutate((payload) => { payload.phone = '+447700900999'; })],
    ['company', () => mutate((payload) => { payload.company = 'Substituted Company'; })],
    ['service_type', () => mutate((payload) => { payload.service_type = 'boiler_repair'; })],
    ['queue', () => relay.db.prepare('UPDATE tasks SET owner_queue = ? WHERE intake_id = ?').run('heating', received.intake_id)],
  ];

  for (const [field, apply] of substitutions) {
    apply();
    assert.notEqual(reviewWork(relay, received.intake_id).reviewHash, review.reviewHash, `${field} changes the review hash`);
    const refused = decideWork(relay, KEY, received.intake_id, 'approved', review.reviewHash);
    assert.equal(refused.ok, false, `${field} substitution is refused`);
    assert.equal(refused.reason_code, 'REVIEW_MISMATCH');
    assert.equal(relay.get(received.intake_id).status, 'AWAITING_APPROVAL', `${field} leaves the intake unchanged`);
    assert.equal(
      Number((relay.db.prepare('SELECT count(*) AS n FROM outbox WHERE intake_id = ?').get(received.intake_id) as any).n),
      0,
      `${field} queues nothing`,
    );
    assert.equal(
      String((relay.db.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(received.intake_id) as any).status),
      'pending',
      `${field} reissues no approval`,
    );
    restore();
    assert.equal(reviewWork(relay, received.intake_id).reviewHash, review.reviewHash, `${field} restores the reviewed hash`);
  }

  const accepted = decideWork(relay, KEY, received.intake_id, 'approved', review.reviewHash);
  assert.equal(accepted.ok, true);
  const audit = relay.db
    .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'approval.reissued' ORDER BY audit_id DESC LIMIT 1")
    .get(received.intake_id) as any;
  const details = String(audit.details_json);
  for (const secret of ['Jordan Miles', 'contact2@example.test', '+447700900302', 'Alder & Pine', 'Our water heater', 'Dear ']) {
    assert.equal(details.includes(secret), false, `audit must not contain ${secret}`);
  }
});

test('finishWork refuses a substituted contact field and leaves the task open', (t) => {
  const clock = { t: START };
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-contact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay = relayFor(t, () => clock.t, {
    filename: join(dir, 'relay.sqlite'),
    business: structuredClone(PROFILE),
    mailMode: 'capture',
  });
  const received = relay.receive(
    enquiry(3, (envelope) => {
      envelope.payload.service_type = 'boiler_repair';
      envelope.payload.message = 'The boiler is not heating.';
    }),
  );
  assert.equal(received.status, 'DELIVERY_QUEUED');
  assert.deepEqual(dispatchDue(relay, clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED');

  const review = reviewWork(relay, received.intake_id);
  const originalRaw = rawJson(relay, received.intake_id);
  const changed = JSON.parse(originalRaw);
  changed.payload.company = 'Substituted Company';
  relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(JSON.stringify(changed), received.intake_id);

  const refused = finishWork(relay, received.intake_id, review.reviewHash);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason_code, 'REVIEW_MISMATCH');
  assert.equal(
    String((relay.db.prepare('SELECT status FROM tasks WHERE intake_id = ?').get(received.intake_id) as any).status),
    'OPEN',
    'the task is not completed',
  );
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED', 'delivery is untouched');
  assert.equal(
    Number(
      (relay.db
        .prepare("SELECT count(*) AS n FROM audit_log WHERE intake_id = ? AND action = 'task.completed'")
        .get(received.intake_id) as any).n,
    ),
    0,
    'no closure is audited',
  );

  relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(originalRaw, received.intake_id);
  const finished = finishWork(relay, received.intake_id, review.reviewHash);
  assert.equal(finished.ok, true);
  const audit = relay.db
    .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'task.completed' ORDER BY audit_id DESC LIMIT 1")
    .get(received.intake_id) as any;
  const details = String(audit.details_json);
  for (const secret of ['Synthetic Contact 3', 'contact3@example.test', '+447700900303', 'Alder & Pine', 'The boiler is not heating.', 'Dear ']) {
    assert.equal(details.includes(secret), false, `audit must not contain ${secret}`);
  }
});

// --- anonymous work list ----------------------------------------------------

test('listWork stays anonymous and orders pending work before other open work, oldest first', (t) => {
  const clock = { t: START };
  const outcomes = new Map<string, string>();
  const relay = relayFor(t, () => clock.t, {}, outcomes);
  const completeTask = (intakeId: string) =>
    relay.db.prepare("UPDATE tasks SET status = 'COMPLETED' WHERE intake_id = ?").run(intakeId);

  clock.t = START;
  const failedOld = accept(relay, enquiry(10));
  outcomes.set(failedOld, 'timeout');
  assert.equal(relay.deliver(failedOld).status, 'DELIVERY_UNKNOWN');
  completeTask(failedOld);

  clock.t = START + 1_000;
  const pendingOld = open(relay, enquiry(11)).intake_id;

  clock.t = START + 2_000;
  const failedNew = accept(relay, enquiry(12));
  outcomes.set(failedNew, 'timeout');
  assert.equal(relay.deliver(failedNew).status, 'DELIVERY_UNKNOWN');
  completeTask(failedNew);

  clock.t = START + 3_000;
  const pendingNew = open(relay, enquiry(13)).intake_id;

  const work = listWork(relay);
  assert.deepEqual(work.map((row: any) => row.intake_id), [pendingOld, pendingNew, failedOld, failedNew]);
  for (const row of work) {
    assert.deepEqual(Object.keys(row).sort(), ['attempt', 'intake_id', 'queue', 'status']);
  }

  const text = JSON.stringify(work);
  for (const secret of [
    'Synthetic Contact 11',
    'contact11@example.test',
    '+447700900311',
    'Alder & Pine',
    'Our water heater',
    'Dear ',
  ]) {
    assert.equal(text.includes(secret), false, `list must not leak ${secret}`);
  }
});
