// Business operator commands: bounded due dispatch, a privacy-safe work list,
// an explicit review read, staff decisions and local evidence resolution.
// Every case uses the existing relay API with isolated in-memory or temporary
// SQLite and the local simulator or a fake in-process transport. Nothing here
// opens a socket, sends mail or reads a real recipient.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRelay } from '../src/state.ts';
import type { Relay } from '../src/state.ts';
import { decideWork, dispatchDue, listWork, resolveWork, reviewWork } from '../src/operator.ts';

const KEY = Buffer.alloc(32, 7);

const BASE_ENVELOPE = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8'),
);

// Synthetic enquiries, one identity per number, so dedupe never joins them.
function enquiry(n: number, change: (envelope: any) => void = () => {}): any {
  const envelope = structuredClone(BASE_ENVELOPE);
  envelope.event_id = `evt-operator-${n}`;
  envelope.correlation_id = `corr-operator-${n}`;
  envelope.idempotency_key = `website_form:operator-${n}`;
  envelope.payload.name = `Synthetic Person ${n}`;
  envelope.payload.email = `person${n}@example.test`;
  envelope.payload.phone = `+4477009${String(n).padStart(5, '0')}`;
  change(envelope);
  return envelope;
}

interface Harness {
  relay: Relay;
  clock: { t: number };
  calls: any[];
  outcomes: Map<string, string>;
}

function harness(
  t: TestContext,
  options: { clock?: { t: number }; simulator?: boolean } = {},
): Harness {
  const clock = options.clock ?? { t: Date.now() };
  const calls: any[] = [];
  const outcomes = new Map<string, string>();
  const relay = createRelay({
    now: () => clock.t,
    signingKey: KEY,
    maxAttempts: 3,
    ...(options.simulator
      ? {}
      : {
          transport: (job: any) => {
            calls.push(job);
            return outcomes.get(job.intake_id) ?? 'success';
          },
        }),
  });
  t.after(() => relay.close());
  return { relay, clock, calls, outcomes };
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

// Persist a claim as a crashed worker would leave it: the outbox and one
// attempt are in flight and the intake is still queued.
function seedInFlight(relay: Relay, intakeId: string, ownerPid: number | null): void {
  const outbox = relay.db.prepare('SELECT outbox_id, mode FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  assert.ok(outbox);
  const at = Date.now();
  relay.db.prepare(
    `INSERT INTO delivery_attempts
     (attempt_id, outbox_id, mode, status, response_code, response_hash, error_code, created_at, created_at_ms, attempt_number, owner_pid, transport_kind)
     VALUES (?, ?, ?, 'in_flight', NULL, NULL, NULL, ?, ?, 1, ?, 'injected')`,
  ).run(`att_seed_${intakeId}`, outbox.outbox_id, outbox.mode, new Date(at).toISOString(), at, ownerPid);
  relay.db.prepare("UPDATE outbox SET status = 'IN_FLIGHT', attempt_count = 1 WHERE outbox_id = ?").run(outbox.outbox_id);
  relay.db.prepare("UPDATE intake_events SET status = 'DELIVERY_QUEUED' WHERE intake_id = ?").run(intakeId);
}

// Persist an unsettled attempt in DELIVERY_UNKNOWN without a transport call.
function seedUnknownAttempt(
  relay: Relay,
  intakeId: string,
  transportKind: 'simulator' | 'injected',
  atMs: number,
): void {
  const outbox = relay.db.prepare('SELECT outbox_id, mode FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  assert.ok(outbox);
  relay.db.prepare(
    `INSERT INTO delivery_attempts
     (attempt_id, outbox_id, mode, status, response_code, response_hash, error_code, created_at, created_at_ms, attempt_number, owner_pid, transport_kind)
     VALUES (?, ?, ?, 'in_flight', NULL, NULL, NULL, ?, ?, 1, ?, ?)`,
  ).run(
    `att_unknown_${intakeId}`,
    outbox.outbox_id,
    outbox.mode,
    new Date(atMs).toISOString(),
    atMs,
    process.pid,
    transportKind,
  );
  relay.db.prepare("UPDATE outbox SET status = 'DELIVERY_UNKNOWN', attempt_count = 1 WHERE outbox_id = ?").run(outbox.outbox_id);
  relay.db.prepare("UPDATE intake_events SET status = 'DELIVERY_UNKNOWN' WHERE intake_id = ?").run(intakeId);
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  const pid = Number(child.pid);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

// --- dispatch ---------------------------------------------------------------

test('dispatchDue sends queued work through the local simulator and then stops', (t) => {
  const h = harness(t, { simulator: true });
  const id = accept(h.relay, enquiry(1));

  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(h.relay.get(id).status, 'DELIVERED_TEST');
  const inbox = h.relay.db.prepare('SELECT intake_id FROM simulator_inbox').all() as any[];
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].intake_id, id);

  // The pass is not a loop: settled work is never handed to the simulator again.
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 0, accepted: 0, unknown: 0, failed: 0 });
  assert.equal((h.relay.db.prepare('SELECT count(*) AS n FROM simulator_inbox').get() as any).n, 1);
});

test('dispatchDue leaves a retry alone until its backoff expires', (t) => {
  const h = harness(t);
  const id = accept(h.relay, enquiry(1));
  h.outcomes.set(id, 'retryable');

  const retry = h.relay.deliver(id);
  assert.equal(retry.status, 'RETRY_WAIT');
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 0, accepted: 0, unknown: 0, failed: 0 });

  h.outcomes.set(id, 'success');
  h.clock.t = retry.next_attempt_at as number;
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(h.relay.get(id).status, 'DELIVERED_TEST');
});

test('dispatchDue never retries unknown, dead, accepted, active or waiting-approval rows', (t) => {
  const h = harness(t);
  const waiting = open(h.relay, enquiry(1)).intake_id;

  const unknown = accept(h.relay, enquiry(2));
  h.outcomes.set(unknown, 'timeout');
  assert.equal(h.relay.deliver(unknown).status, 'DELIVERY_UNKNOWN');

  const dead = accept(h.relay, enquiry(3));
  h.outcomes.set(dead, 'fatal');
  assert.equal(h.relay.deliver(dead).status, 'DEAD_LETTER');

  const accepted = accept(h.relay, enquiry(4));
  assert.equal(h.relay.deliver(accepted).status, 'DELIVERED_TEST');

  const active = accept(h.relay, enquiry(5));
  seedInFlight(h.relay, active, process.pid);

  // The control row proves the pass is live while every other row is excluded.
  const due = accept(h.relay, enquiry(6));

  h.calls.length = 0;
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(h.calls.length, 1, 'exactly one transport call, for the due row');
  assert.equal(h.calls[0].intake_id, due);
  assert.equal(h.relay.get(due).status, 'DELIVERED_TEST');
  assert.equal(h.relay.get(waiting).status, 'AWAITING_APPROVAL');
  assert.equal(h.relay.get(unknown).status, 'DELIVERY_UNKNOWN');
  assert.equal(h.relay.get(dead).status, 'DEAD_LETTER');
  assert.equal(h.relay.get(accepted).status, 'DELIVERED_TEST');
  assert.equal(h.relay.get(active).status, 'DELIVERY_QUEUED');

  // Evidence resolution is the only way out of uncertain, never a dispatch.
  assert.equal(h.relay.deliver(unknown).status, 'DELIVERY_UNKNOWN');
  assert.equal(h.calls.length, 1);
});

test('dispatchDue recovers an abandoned in-flight claim without sending again', (t) => {
  const h = harness(t);
  const crashed = accept(h.relay, enquiry(1));
  const legacy = accept(h.relay, enquiry(2));
  seedInFlight(h.relay, crashed, deadPid());
  seedInFlight(h.relay, legacy, null);

  const summary = dispatchDue(h.relay, h.clock.t);
  assert.deepEqual(summary, { checked: 2, accepted: 0, unknown: 2, failed: 0 });
  assert.equal(h.calls.length, 0, 'recovery never calls the transport');

  for (const id of [crashed, legacy]) {
    assert.equal(h.relay.get(id).status, 'DELIVERY_UNKNOWN');
    const outbox = h.relay.db.prepare('SELECT status FROM outbox WHERE intake_id = ?').get(id) as any;
    assert.equal(outbox.status, 'DELIVERY_UNKNOWN');
    const attempt = h.relay.db
      .prepare('SELECT status, error_code FROM delivery_attempts WHERE outbox_id = (SELECT outbox_id FROM outbox WHERE intake_id = ?)')
      .get(id) as any;
    assert.equal(attempt.status, 'unknown');
    assert.equal(attempt.error_code, 'CLAIM_RECOVERY');
  }
});

test('dispatchDue bounds a pass by the limit and validates its arguments', (t) => {
  const h = harness(t, { simulator: true });
  const ids = [1, 2, 3].map((n) => accept(h.relay, enquiry(n)));

  assert.deepEqual(dispatchDue(h.relay, h.clock.t, 2), { checked: 2, accepted: 2, unknown: 0, failed: 0 });
  assert.equal(ids.filter((id) => h.relay.get(id).status === 'DELIVERY_QUEUED').length, 1);
  assert.deepEqual(dispatchDue(h.relay, h.clock.t, 2), { checked: 1, accepted: 1, unknown: 0, failed: 0 });

  for (const limit of [0, -1, 1.5, Number.NaN, '2']) {
    assert.throws(() => dispatchDue(h.relay, h.clock.t, limit as any), /INVALID_LIMIT/);
  }
  for (const nowMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => dispatchDue(h.relay, nowMs), /INVALID_NOW/);
  }
});

// --- work list --------------------------------------------------------------

test('listWork reports actionable tasks and failed deliveries without private data', (t) => {
  const h = harness(t);
  const waiting = open(h.relay, enquiry(1)).intake_id;

  const unknown = accept(h.relay, enquiry(2));
  h.outcomes.set(unknown, 'timeout');
  h.relay.deliver(unknown);

  const dead = accept(h.relay, enquiry(3));
  h.outcomes.set(dead, 'fatal');
  h.relay.deliver(dead);

  const delivered = accept(h.relay, enquiry(4));
  h.relay.deliver(delivered);

  const work = listWork(h.relay);
  const byId = new Map(work.map((row: any) => [row.intake_id, row]));

  assert.ok(byId.has(waiting), 'waiting work is listed');
  assert.deepEqual(Object.keys(byId.get(waiting)).sort(), ['attempt', 'intake_id', 'queue', 'status']);
  assert.equal(byId.get(waiting).status, 'AWAITING_APPROVAL');
  assert.equal(byId.get(waiting).queue, 'quote_approval');
  assert.equal(byId.get(waiting).attempt, 0);
  assert.equal(byId.get(unknown).status, 'DELIVERY_UNKNOWN');
  assert.equal(byId.get(unknown).attempt, 1);
  assert.equal(byId.get(dead).status, 'DEAD_LETTER');
  assert.equal(byId.get(dead).attempt, 1);
  assert.equal(byId.has(delivered), false, 'settled work is not listed');
  assert.equal(new Set(work.map((row: any) => row.intake_id)).size, work.length, 'no duplicates');

  const text = JSON.stringify(work);
  for (const secret of [
    'person1@example.test',
    '+447700900001',
    'Synthetic Person',
    'Our water heater is leaking',
    'Dear ',
    'v1.',
  ]) {
    assert.equal(text.includes(secret), false, `list must not leak ${secret}`);
  }
});

test('listWork is bounded on a large work queue', (t) => {
  const h = harness(t);
  const at = new Date(h.clock.t).toISOString();
  const insertIntake = h.relay.db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, ?, ?, ?, 'website_form', '{}', 'hash', 'AWAITING_APPROVAL', '1.0', 'corr', 1, NULL, ?)`,
  );
  const insertTask = h.relay.db.prepare(
    "INSERT INTO tasks (task_id, intake_id, owner_queue, status, due_at, created_at) VALUES (?, ?, 'quote_approval', 'OPEN', ?, ?)",
  );
  for (let n = 0; n < 210; n += 1) {
    const id = `int_seed_${String(n).padStart(3, '0')}`;
    insertIntake.run(id, `evt_seed_${n}`, `idem_seed_${n}`, at, at);
    insertTask.run(`task_seed_${n}`, id, h.clock.t, at);
  }

  const work = listWork(h.relay);
  assert.equal(work.length, 200);
  assert.equal(new Set(work.map((row: any) => row.intake_id)).size, 200);
});

// --- review -----------------------------------------------------------------

test('reviewWork returns the persisted draft and restricted contact with a bound hash', (t) => {
  const h = harness(t);
  const envelope = enquiry(1);
  const received = open(h.relay, envelope);

  const review = reviewWork(h.relay, received.intake_id);
  assert.equal(review.intake_id, received.intake_id);
  assert.equal(review.status, 'AWAITING_APPROVAL');
  assert.equal(review.recipient, envelope.payload.email);
  assert.equal(review.message, envelope.payload.message);
  assert.match(review.draft, /^Dear Synthetic,/);
  assert.match(review.reviewHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(reviewWork(h.relay, received.intake_id), review, 'the hash is deterministic');

  // No raw token and no stored token hash is ever part of the review output.
  const text = JSON.stringify(review);
  assert.equal(text.includes(received.approval_token as string), false);
  const approval = h.relay.db.prepare('SELECT token_hash FROM approvals WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(text.includes(approval.token_hash), false);

  assert.throws(() => reviewWork(h.relay, ''), /INVALID_INTAKE_ID/);
  assert.throws(() => reviewWork(h.relay, 'int_missing'), /NOT_FOUND/);
  h.relay.db.prepare('DELETE FROM drafts WHERE intake_id = ?').run(received.intake_id);
  assert.throws(() => reviewWork(h.relay, received.intake_id), /DRAFT_MISSING/);
});

test('reviewWork falls back to the phone when no email is present', (t) => {
  const h = harness(t);
  const envelope = enquiry(2, (item) => {
    item.payload.email = '';
  });
  const received = open(h.relay, envelope);
  assert.equal(reviewWork(h.relay, received.intake_id).recipient, envelope.payload.phone);
});

// --- decisions --------------------------------------------------------------

test('decideWork approves once, records a private audit and never delivers inline', (t) => {
  const h = harness(t);
  const received = open(h.relay, enquiry(1));
  const review = reviewWork(h.relay, received.intake_id);

  const decided = decideWork(h.relay, KEY, received.intake_id, 'approved', review.reviewHash);
  assert.deepEqual(decided, { ok: true, status: 'DELIVERY_QUEUED', attempts: 0 });
  assert.equal(h.calls.length, 0, 'approval queues only; dispatchDue sends');
  assert.equal(h.relay.get(received.intake_id).status, 'DELIVERY_QUEUED');

  const approval = h.relay.db.prepare('SELECT status FROM approvals WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(approval.status, 'approved');
  const outbox = h.relay.db.prepare('SELECT count(*) AS n FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(Number(outbox.n), 1);

  const audit = h.relay.db
    .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'approval.reissued' ORDER BY audit_id DESC LIMIT 1")
    .get(received.intake_id) as any;
  assert.ok(audit, 'the reissue is audited');
  const details = String(audit.details_json);
  for (const secret of ['person1@example.test', '+447700900001', 'Synthetic Person', 'Our water heater', 'Dear ', 'v1.']) {
    assert.equal(details.includes(secret), false, `audit must not contain ${secret}`);
  }

  const duplicate = decideWork(h.relay, KEY, received.intake_id, 'approved', review.reviewHash);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason_code, 'INVALID_STATE');
  assert.equal(
    Number((h.relay.db.prepare('SELECT count(*) AS n FROM outbox WHERE intake_id = ?').get(received.intake_id) as any).n),
    1,
    'an already-decided request cannot be queued twice',
  );

  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(h.calls.length, 1);
});

test('decideWork rejects a request without queueing it', (t) => {
  const h = harness(t);
  const received = open(h.relay, enquiry(1));
  const review = reviewWork(h.relay, received.intake_id);

  const rejected = decideWork(h.relay, KEY, received.intake_id, 'rejected', review.reviewHash);
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(h.relay.get(received.intake_id).status, 'REJECTED');
  assert.equal(
    Number((h.relay.db.prepare('SELECT count(*) AS n FROM outbox WHERE intake_id = ?').get(received.intake_id) as any).n),
    0,
  );
  assert.equal(decideWork(h.relay, KEY, received.intake_id, 'rejected', review.reviewHash).reason_code, 'INVALID_STATE');
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 0, accepted: 0, unknown: 0, failed: 0 });
});

test('decideWork refuses tampered, stale and distinct requests', (t) => {
  const h = harness(t);
  const first = open(h.relay, enquiry(1));
  const second = open(h.relay, enquiry(2));
  const firstReview = reviewWork(h.relay, first.intake_id);
  const secondReview = reviewWork(h.relay, second.intake_id);
  assert.notEqual(firstReview.reviewHash, secondReview.reviewHash);

  assert.equal(decideWork(h.relay, KEY, second.intake_id, 'approved', firstReview.reviewHash).reason_code, 'REVIEW_MISMATCH');
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'approved', 'abc').reason_code, 'INVALID_REVIEW_HASH');
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'maybe' as any, firstReview.reviewHash).reason_code, 'INVALID_DECISION');
  assert.equal(decideWork(h.relay, KEY, '', 'approved', firstReview.reviewHash).reason_code, 'INVALID_INTAKE_ID');
  assert.equal(decideWork(h.relay, KEY, 'int_missing', 'approved', firstReview.reviewHash).reason_code, 'NOT_FOUND');
  assert.equal(decideWork(h.relay, Buffer.alloc(0), first.intake_id, 'approved', firstReview.reviewHash).reason_code, 'INVALID_SIGNING_KEY');

  const originalRaw = String((h.relay.db.prepare('SELECT raw_json FROM intake_events WHERE intake_id = ?').get(first.intake_id) as any).raw_json);
  h.relay.db.prepare('UPDATE drafts SET template = template || ? WHERE intake_id = ?').run('\nTampered', first.intake_id);
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'approved', firstReview.reviewHash).reason_code, 'REVIEW_MISMATCH');
  h.relay.db.prepare('UPDATE drafts SET template = ? WHERE intake_id = ?').run(firstReview.draft, first.intake_id);

  const changedContact = JSON.parse(originalRaw);
  changedContact.payload.email = 'changed@example.test';
  h.relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(JSON.stringify(changedContact), first.intake_id);
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'approved', firstReview.reviewHash).reason_code, 'REVIEW_MISMATCH');

  const changedMessage = JSON.parse(originalRaw);
  changedMessage.payload.message = 'A different enquiry.';
  h.relay.db.prepare('UPDATE intake_events SET raw_json = ? WHERE intake_id = ?').run(JSON.stringify(changedMessage), first.intake_id);
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'approved', firstReview.reviewHash).reason_code, 'REVIEW_MISMATCH');

  h.relay.db.prepare('UPDATE intake_events SET raw_json = ?, status = ? WHERE intake_id = ?').run(originalRaw, 'REJECTED', first.intake_id);
  assert.equal(decideWork(h.relay, KEY, first.intake_id, 'approved', firstReview.reviewHash).reason_code, 'INVALID_STATE');
  h.relay.db.prepare("UPDATE intake_events SET status = 'AWAITING_APPROVAL' WHERE intake_id = ?").run(first.intake_id);

  const wrongKey = decideWork(h.relay, Buffer.alloc(32, 9), first.intake_id, 'approved', firstReview.reviewHash);
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason_code, 'INVALID_TOKEN');
  const recovered = decideWork(h.relay, KEY, first.intake_id, 'approved', firstReview.reviewHash);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 'DELIVERY_QUEUED');
});

test('decideWork survives a stop/restart before review and a second handle', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-operator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'relay.sqlite');
  const clock = { t: Date.now() };
  const calls: any[] = [];
  const options = () => ({
    filename,
    now: () => clock.t,
    signingKey: KEY,
    maxAttempts: 3,
    transport: (job: any) => {
      calls.push(job);
      return 'success';
    },
  });

  const before = createRelay(options());
  const received = before.receive(enquiry(1));
  assert.equal(received.status, 'AWAITING_APPROVAL');
  before.close();

  const first = createRelay(options());
  const second = createRelay(options());
  t.after(() => {
    first.close();
    second.close();
  });

  const review = reviewWork(first, received.intake_id);
  assert.equal(decideWork(first, KEY, received.intake_id, 'approved', review.reviewHash).ok, true);

  const loser = decideWork(second, KEY, received.intake_id, 'approved', review.reviewHash);
  assert.equal(loser.ok, false);
  assert.equal(loser.reason_code, 'INVALID_STATE');
  assert.equal(
    Number((first.db.prepare('SELECT count(*) AS n FROM outbox WHERE intake_id = ?').get(received.intake_id) as any).n),
    1,
  );
  assert.equal(calls.length, 0);

  assert.deepEqual(dispatchDue(first, clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(calls.length, 1);
});

// --- local evidence ---------------------------------------------------------

test('resolveWork maps explicit human evidence and fails closed on invalid input', (t) => {
  const h = harness(t);
  const id = accept(h.relay, enquiry(1));
  h.outcomes.set(id, 'timeout');
  assert.equal(h.relay.deliver(id).status, 'DELIVERY_UNKNOWN');

  const invalid: Array<[string, number, any, number, RegExp]> = [
    [id, 0, 'accepted', h.clock.t, /INVALID_ATTEMPT/],
    [id, 1.5, 'accepted', h.clock.t, /INVALID_ATTEMPT/],
    [id, 1, 'delivered', h.clock.t, /INVALID_OUTCOME/],
    [id, 1, 'accepted', -1, /INVALID_OBSERVED_AT/],
    [id, 1, 'accepted', Number.NaN, /INVALID_OBSERVED_AT/],
    ['', 1, 'accepted', h.clock.t, /INVALID_INTAKE_ID/],
    ['int_missing', 1, 'accepted', h.clock.t, /NOT_FOUND/],
  ];
  for (const [intake, attempt, outcome, observedAt, pattern] of invalid) {
    assert.match(resolveWork(h.relay, intake, attempt, outcome, observedAt).reason_code ?? '', pattern);
  }

  assert.equal(resolveWork(h.relay, id, 1, 'accepted', h.clock.t - 1).reason_code, 'EVIDENCE_NOT_FRESH');
  assert.equal(resolveWork(h.relay, id, 2, 'accepted', h.clock.t).reason_code, 'EVIDENCE_ATTEMPT_MISMATCH');
  assert.deepEqual(resolveWork(h.relay, id, 1, 'accepted', h.clock.t), {
    ok: true,
    status: 'DELIVERED_TEST',
    attempts: 1,
  });
  assert.equal(resolveWork(h.relay, id, 1, 'accepted', h.clock.t).reason_code, 'INVALID_STATE');

  const retryId = accept(h.relay, enquiry(2));
  h.outcomes.set(retryId, 'timeout');
  assert.equal(h.relay.deliver(retryId).status, 'DELIVERY_UNKNOWN');
  const retried = resolveWork(h.relay, retryId, 1, 'not_accepted', h.clock.t);
  assert.equal(retried.ok, true);
  assert.equal(retried.status, 'RETRY_WAIT');
});

test('resolveWork never invents a simulator receipt', (t) => {
  const h = harness(t, { simulator: true });
  const id = accept(h.relay, enquiry(1));
  seedUnknownAttempt(h.relay, id, 'simulator', h.clock.t);

  const claimed = resolveWork(h.relay, id, 1, 'accepted', h.clock.t);
  assert.equal(claimed.ok, false);
  assert.equal(claimed.reason_code, 'DESTINATION_PROOF_MISSING');
  assert.equal(h.relay.get(id).status, 'DELIVERY_UNKNOWN');

  const confirmedAbsent = resolveWork(h.relay, id, 1, 'not_accepted', h.clock.t);
  assert.equal(confirmedAbsent.ok, true);
  assert.equal(confirmedAbsent.status, 'RETRY_WAIT');

  h.clock.t = confirmedAbsent.next_attempt_at as number;
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(h.relay.get(id).status, 'DELIVERED_TEST');
});
