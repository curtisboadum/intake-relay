// Business follow-up: an SMTP acknowledgement is not task completion, and due
// dispatch can leave freshly queued jobs to n8n. Every case is local: isolated
// temporary SQLite, an injected in-process transport and synthetic .test data.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import type { Relay } from '../src/state.ts';
import { dispatchDue, listWork, reviewWork } from '../src/operator.ts';
import * as operatorModule from '../src/operator.ts';

const KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const PROFILE = {
  id: 'alder-pine-followup',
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
  envelope.event_id = `evt-followup-${n}`;
  envelope.correlation_id = `corr-followup-${n}`;
  envelope.idempotency_key = `website_form:followup-${n}`;
  envelope.payload.name = `Synthetic Followup ${n}`;
  envelope.payload.email = `followup${n}@example.test`;
  envelope.payload.phone = `+4477009002${String(n).padStart(2, '0')}`;
  envelope.payload.service_type = 'boiler_repair';
  envelope.payload.message = 'The boiler is not heating.';
  envelope.payload.consent = true;
  change(envelope);
  return envelope;
}

function clock(start = START) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function databaseFile(t: TestContext): string {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-followup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

// The SMTP bridge is always an injected in-process double here. It records the
// job and reports a confirmed handoff; no socket, provider or recipient exists.
function businessRelay(
  t: TestContext,
  filename: string,
  now: () => number,
  jobs: any[],
  overrides: Record<string, unknown> = {},
): Relay {
  const relay = createRelay({
    filename,
    business: structuredClone(PROFILE),
    mailMode: 'capture',
    signingKey: Buffer.from(KEY),
    now,
    transport: (job: any) => {
      jobs.push(job);
      return 'success';
    },
    ...overrides,
  });
  t.after(() => {
    try {
      relay.close();
    } catch {
      // already closed by a restart
    }
  });
  return relay;
}

// A plain relay exercises the dispatch selector without the business profile.
function plainRelay(
  t: TestContext,
  now: () => number,
  calls: any[],
  outcomes: Map<string, string> = new Map(),
): Relay {
  const relay = createRelay({
    now,
    signingKey: KEY,
    maxAttempts: 3,
    transport: (job: any) => {
      calls.push(job);
      return outcomes.get(job.intake_id) ?? 'success';
    },
  });
  t.after(() => relay.close());
  return relay;
}

function taskRow(relay: Relay, intakeId: string): any {
  return relay.db.prepare('SELECT status, owner_queue FROM tasks WHERE intake_id = ?').get(intakeId) as any;
}

function outboxRow(relay: Relay, intakeId: string): any {
  return relay.db.prepare('SELECT status, attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any;
}

// finishWork is the new command under test. Keep the red failure an explicit
// assertion instead of an import-time crash so every intended behaviour is
// visible in the transcript.
function finish(relay: Relay, intakeId: string, reviewHash: string): any {
  assert.equal(typeof (operatorModule as any).finishWork, 'function', 'finishWork is exported');
  return (operatorModule as any).finishWork(relay, intakeId, reviewHash);
}

// Persist a claim as a crashed worker would leave it: the outbox and one
// attempt are in flight and the intake is still queued.
function seedInFlight(relay: Relay, intakeId: string, ownerPid: number | null): void {
  const outbox = outboxRow(relay, intakeId);
  assert.ok(outbox);
  const at = Date.now();
  relay.db.prepare(
    `INSERT INTO delivery_attempts
     (attempt_id, outbox_id, mode, status, response_code, response_hash, error_code, created_at, created_at_ms, attempt_number, owner_pid, transport_kind)
     SELECT ?, outbox_id, mode, 'in_flight', NULL, NULL, NULL, ?, ?, 1, ?, 'injected'
     FROM outbox WHERE intake_id = ?`,
  ).run(`att_seed_${intakeId}`, new Date(at).toISOString(), at, ownerPid, intakeId);
  relay.db.prepare("UPDATE outbox SET status = 'IN_FLIGHT', attempt_count = 1 WHERE intake_id = ?").run(intakeId);
  relay.db.prepare("UPDATE intake_events SET status = 'DELIVERY_QUEUED' WHERE intake_id = ?").run(intakeId);
}

// --- acknowledgement is not completion --------------------------------------

test('an SMTP acknowledgement keeps its OPEN task listed, oldest first, across restart', (t) => {
  const c = clock();
  const filename = databaseFile(t);
  const jobs: any[] = [];
  let relay = businessRelay(t, filename, c.now, jobs);

  const first = relay.receive(enquiry(1));
  assert.equal(first.status, 'DELIVERY_QUEUED');
  c.advance(60 * 60 * 1000);
  const second = relay.receive(enquiry(2));
  assert.equal(second.status, 'DELIVERY_QUEUED');

  assert.deepEqual(dispatchDue(relay, c.now()), { checked: 2, accepted: 2, unknown: 0, failed: 0 });
  for (const id of [first.intake_id, second.intake_id]) {
    assert.equal(relay.get(id).status, 'SMTP_ACCEPTED');
    assert.equal(taskRow(relay, id).status, 'OPEN', 'acceptance must not complete the task');
  }

  const assertListed = (handle: Relay, label: string) => {
    const work = listWork(handle);
    const ids = work.map((row: any) => row.intake_id);
    assert.deepEqual(ids.slice(0, 2), [first.intake_id, second.intake_id], `${label}: oldest first, both retained`);
    const byId = new Map(work.map((row: any) => [row.intake_id, row]));
    assert.equal(byId.get(first.intake_id).status, 'SMTP_ACCEPTED');
    assert.equal(byId.get(first.intake_id).queue, 'heating');
    assert.deepEqual(Object.keys(byId.get(first.intake_id)).sort(), ['attempt', 'intake_id', 'queue', 'status']);
    const text = JSON.stringify(work);
    for (const secret of [
      'followup1@example.test',
      '+447700900201',
      'Synthetic Followup',
      'The boiler is not heating.',
      'Dear ',
    ]) {
      assert.equal(text.includes(secret), false, `${label}: list must not leak ${secret}`);
    }
  };

  assertListed(relay, 'before restart');
  relay.close();

  relay = businessRelay(t, filename, c.now, jobs);
  assertListed(relay, 'after restart');
  assert.equal(taskRow(relay, first.intake_id).status, 'OPEN', 'the OPEN task survived the restart');
});

test('finishWork refuses a wrong hash and a pending approval', (t) => {
  const c = clock();
  const jobs: any[] = [];
  const relay = businessRelay(t, databaseFile(t), c.now, jobs);
  const received = relay.receive(enquiry(1));
  dispatchDue(relay, c.now());
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED');

  const review = reviewWork(relay, received.intake_id);
  const wrongHash = `${review.reviewHash[0] === 'a' ? 'b' : 'a'}${review.reviewHash.slice(1)}`;
  const refused = finish(relay, received.intake_id, wrongHash);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason_code, 'REVIEW_MISMATCH');
  assert.equal(taskRow(relay, received.intake_id).status, 'OPEN');

  // An accepted acknowledgement with a pending human decision is not closable.
  const at = new Date(c.now()).toISOString();
  relay.db.prepare(
    `INSERT INTO approvals (approval_id, intake_id, status, token_hash, expires_at, created_at)
     VALUES (?, ?, 'pending', ?, ?, ?)`,
  ).run('app_seed_pending', received.intake_id, 'a'.repeat(64), at, at);
  relay.db.prepare('UPDATE intake_events SET requires_approval = 1 WHERE intake_id = ?').run(received.intake_id);
  const pending = finish(relay, received.intake_id, review.reviewHash);
  assert.equal(pending.ok, false);
  assert.equal(pending.reason_code, 'APPROVAL_PENDING');
  assert.equal(taskRow(relay, received.intake_id).status, 'OPEN');
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED');

  // A job still waiting for its approval can never be finished either.
  const waiting = relay.receive(
    enquiry(2, (envelope) => {
      envelope.payload.service_type = 'water_heater_quote';
      envelope.payload.message = 'Please quote a replacement water heater.';
    }),
  );
  assert.equal(waiting.status, 'AWAITING_APPROVAL');
  const waitingReview = reviewWork(relay, waiting.intake_id);
  const tooEarly = finish(relay, waiting.intake_id, waitingReview.reviewHash);
  assert.equal(tooEarly.ok, false);
  assert.equal(tooEarly.reason_code, 'INVALID_STATE');
  assert.equal(taskRow(relay, waiting.intake_id).status, 'OPEN');
  assert.equal(jobs.length, 1, 'no finish path may call the transport');
});

test('finishWork completes the task once, leaves delivery untouched and drops the job from the list', (t) => {
  const c = clock();
  const filename = databaseFile(t);
  const jobs: any[] = [];
  let relay = businessRelay(t, filename, c.now, jobs);
  const received = relay.receive(enquiry(1));
  dispatchDue(relay, c.now());
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED');
  assert.equal(jobs.length, 1);

  const review = reviewWork(relay, received.intake_id);
  assert.deepEqual(finish(relay, received.intake_id, review.reviewHash), {
    ok: true,
    status: 'SMTP_ACCEPTED',
    attempts: 1,
  });
  assert.equal(taskRow(relay, received.intake_id).status, 'COMPLETED');
  assert.equal(relay.get(received.intake_id).status, 'SMTP_ACCEPTED', 'delivery status is unchanged');
  assert.equal(outboxRow(relay, received.intake_id).status, 'SMTP_ACCEPTED');
  assert.equal(jobs.length, 1, 'finishing never sends again');
  assert.equal(
    Number((relay.db.prepare('SELECT count(*) AS n FROM intake_events WHERE intake_id = ?').get(received.intake_id) as any).n),
    1,
    'nothing is deleted',
  );

  const repeat = finish(relay, received.intake_id, review.reviewHash);
  assert.equal(repeat.ok, false);
  assert.equal(repeat.reason_code, 'INVALID_STATE');
  assert.equal(taskRow(relay, received.intake_id).status, 'COMPLETED');

  const audit = relay.db
    .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'task.completed' ORDER BY audit_id DESC LIMIT 1")
    .get(received.intake_id) as any;
  assert.ok(audit, 'the closure is audited');
  for (const secret of ['followup1@example.test', '+447700900201', 'Synthetic Followup', 'The boiler is not heating.', 'Dear ']) {
    assert.equal(String(audit.details_json).includes(secret), false, `audit must not contain ${secret}`);
  }

  assert.equal(listWork(relay).some((row: any) => row.intake_id === received.intake_id), false);
  relay.close();

  relay = businessRelay(t, filename, c.now, jobs);
  assert.equal(taskRow(relay, received.intake_id).status, 'COMPLETED', 'closure survives a restart');
  assert.equal(listWork(relay).some((row: any) => row.intake_id === received.intake_id), false);
});

// --- dispatch queue age ------------------------------------------------------

test('dispatchDue protects a job queued long after startup by the minimum queue age', (t) => {
  const c = clock();
  const calls: any[] = [];
  const relay = plainRelay(t, c.now, calls);

  const early = relay.receive(enquiry(1)).intake_id;
  // The worker has been polling since startup and this brand-new job is still
  // inside the age window, even though startup was hours ago.
  assert.deepEqual(dispatchDue(relay, c.now(), 8, 60_000), {
    checked: 0,
    accepted: 0,
    unknown: 0,
    failed: 0,
  });
  c.advance(5 * 60 * 60 * 1000);
  const late = relay.receive(enquiry(2)).intake_id;

  assert.deepEqual(dispatchDue(relay, c.now(), 8, 60_000), {
    checked: 1,
    accepted: 1,
    unknown: 0,
    failed: 0,
  });
  assert.equal(relay.get(early).status, 'DELIVERED_TEST');
  assert.equal(relay.get(late).status, 'DELIVERY_QUEUED', 'the fresh job is left for n8n');
  assert.deepEqual(calls.map((job) => job.intake_id), [early]);
});

test('dispatchDue keeps its default immediate pass and validates the queue age', (t) => {
  const c = clock();
  const calls: any[] = [];
  const relay = plainRelay(t, c.now, calls);

  const id = relay.receive(enquiry(1)).intake_id;
  assert.deepEqual(dispatchDue(relay, c.now()), { checked: 1, accepted: 1, unknown: 0, failed: 0 });
  assert.equal(relay.get(id).status, 'DELIVERED_TEST');

  for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10', null]) {
    assert.throws(() => dispatchDue(relay, c.now(), 8, invalid as any), /INVALID_MINIMUM_QUEUE_AGE/);
  }

  const fresh = relay.receive(enquiry(2)).intake_id;
  assert.deepEqual(dispatchDue(relay, c.now(), 8, Number.MAX_SAFE_INTEGER), {
    checked: 0,
    accepted: 0,
    unknown: 0,
    failed: 0,
  });
  assert.equal(relay.get(fresh).status, 'DELIVERY_QUEUED');
});

test('the queue age never blocks a due retry or abandoned in-flight recovery', (t) => {
  const c = clock();
  const calls: any[] = [];
  const outcomes = new Map<string, string>();
  const relay = plainRelay(t, c.now, calls, outcomes);

  const retried = relay.receive(enquiry(1)).intake_id;
  outcomes.set(retried, 'retryable');
  const retry = relay.deliver(retried);
  assert.equal(retry.status, 'RETRY_WAIT');
  outcomes.set(retried, 'success');
  c.advance((retry.next_attempt_at as number) - c.now());
  assert.deepEqual(dispatchDue(relay, c.now(), 8, DAY_MS), {
    checked: 1,
    accepted: 1,
    unknown: 0,
    failed: 0,
  });
  assert.equal(relay.get(retried).status, 'DELIVERED_TEST');

  const crashed = relay.receive(enquiry(2)).intake_id;
  seedInFlight(relay, crashed, null);
  assert.deepEqual(dispatchDue(relay, c.now(), 8, DAY_MS), {
    checked: 1,
    accepted: 0,
    unknown: 1,
    failed: 0,
  });
  assert.equal(relay.get(crashed).status, 'DELIVERY_UNKNOWN');
  assert.deepEqual(dispatchDue(relay, c.now(), 8, DAY_MS), {
    checked: 0,
    accepted: 0,
    unknown: 0,
    failed: 0,
  });
});
