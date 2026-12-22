// Business stale SMTP claim recovery: a live owner pid is not proof forever.
// A claim older than the conservative lease is uncertain even when its pid is
// still alive, because a restart can reuse that pid. Every case uses a capture
// profile, an in-process fake clock and an inert injected transport over
// isolated temporary SQLite. No socket, provider, recipient or real mail
// adapter is involved.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import type { Relay } from '../src/state.ts';
import { dispatchDue, resolveWork } from '../src/operator.ts';

const KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');
const FIVE_MIN = 5 * 60 * 1000;

const PROFILE = {
  id: 'alder-pine-stale',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: "We've received your enquiry",
  services: {
    water_heater_quote: { label: 'water heater', queue: 'quotes', review: true },
  },
  dedupeWindowMinutes: 60,
};

const BASE_ENVELOPE = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8'),
);

// Synthetic enquiries, one identity per number, so dedupe never joins them.
function enquiry(n: number): any {
  const envelope = structuredClone(BASE_ENVELOPE);
  envelope.event_id = `evt-stale-${n}`;
  envelope.correlation_id = `corr-stale-${n}`;
  envelope.idempotency_key = `website_form:stale-${n}`;
  envelope.payload.name = `Synthetic Stale ${n}`;
  envelope.payload.email = `stale${n}@example.test`;
  envelope.payload.phone = `+4477009003${String(n).padStart(2, '0')}`;
  envelope.payload.service_type = 'water_heater_quote';
  envelope.payload.consent = true;
  return envelope;
}

function databaseFile(t: TestContext): string {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

interface Harness {
  relay: Relay;
  clock: { t: number };
  calls: any[];
}

// Capture is the isolated loopback profile: the recipient is a reserved .test
// mailbox and the transport is an inert in-process double.
function harness(t: TestContext, filename = databaseFile(t), clock = { t: START }, calls: any[] = []): Harness {
  const relay = createRelay({
    filename,
    business: structuredClone(PROFILE),
    mailMode: 'capture',
    signingKey: Buffer.from(KEY),
    now: () => clock.t,
    transport: (job: any) => {
      calls.push(job);
      return 'success';
    },
  });
  t.after(() => {
    try {
      relay.close();
    } catch {
      // already closed by a restart-style test
    }
  });
  return { relay, clock, calls };
}

function accept(relay: Relay, envelope: any): string {
  const received = relay.receive(envelope);
  assert.equal(received.status, 'AWAITING_APPROVAL');
  const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  assert.equal(decided.status, 'DELIVERY_QUEUED');
  return received.intake_id;
}

interface ClaimSeed {
  ageMs?: number;
  createdAtMs?: number;
  ownerPid?: unknown;
  transportKind?: string | null;
}

// Persist a claim as a restarted worker would leave it: outbox and one attempt
// in flight, intake still queued. No transport runs.
function seedClaim(relay: Relay, intakeId: string, clock: { t: number }, seed: ClaimSeed = {}): void {
  const outbox = relay.db.prepare('SELECT outbox_id, mode FROM outbox WHERE intake_id = ?').get(intakeId) as any;
  assert.ok(outbox);
  const createdAtMs = seed.createdAtMs ?? clock.t - (seed.ageMs ?? 0);
  relay.db.prepare(
    `INSERT INTO delivery_attempts
     (attempt_id, outbox_id, mode, status, response_code, response_hash, error_code, created_at, created_at_ms, attempt_number, owner_pid, transport_kind)
     VALUES (?, ?, ?, 'in_flight', NULL, NULL, NULL, ?, ?, 1, ?, ?)`,
  ).run(
    `att_stale_${intakeId}`,
    outbox.outbox_id,
    outbox.mode,
    new Date(createdAtMs).toISOString(),
    createdAtMs,
    seed.ownerPid === undefined ? process.pid : seed.ownerPid,
    seed.transportKind === undefined ? 'smtp' : seed.transportKind,
  );
  relay.db.prepare("UPDATE outbox SET status = 'IN_FLIGHT', attempt_count = 1 WHERE outbox_id = ?").run(outbox.outbox_id);
  relay.db.prepare("UPDATE intake_events SET status = 'DELIVERY_QUEUED' WHERE intake_id = ?").run(intakeId);
}

function attemptCount(relay: Relay, intakeId: string): number {
  return Number((relay.db.prepare('SELECT attempt_count FROM outbox WHERE intake_id = ?').get(intakeId) as any).attempt_count);
}

test('relay.deliver skips a fresh live SMTP owner and recovers an expired one once', (t) => {
  const h = harness(t);
  const fresh = accept(h.relay, enquiry(1));
  seedClaim(h.relay, fresh, h.clock, { ageMs: FIVE_MIN - 1000 });
  assert.deepEqual(h.relay.deliver(fresh), {
    ok: false,
    status: 'DELIVERY_QUEUED',
    attempts: 1,
    reason_code: 'IN_FLIGHT',
  });
  assert.equal(h.calls.length, 0);
  assert.equal(h.relay.get(fresh).status, 'DELIVERY_QUEUED');

  // The owner pid is this live process, yet the claim is past the lease.
  const stale = accept(h.relay, enquiry(2));
  seedClaim(h.relay, stale, h.clock, { ageMs: FIVE_MIN + 60_000 });
  assert.deepEqual(h.relay.deliver(stale), {
    ok: false,
    status: 'DELIVERY_UNKNOWN',
    attempts: 1,
    reason_code: 'DELIVERY_UNKNOWN',
  });
  assert.equal(h.calls.length, 0, 'recovery never calls the transport');
  assert.equal(attemptCount(h.relay, stale), 1, 'recovery adds no attempt');
  assert.equal(h.relay.get(stale).status, 'DELIVERY_UNKNOWN');
  const attempt = h.relay.db
    .prepare('SELECT status, error_code FROM delivery_attempts WHERE outbox_id = (SELECT outbox_id FROM outbox WHERE intake_id = ?)')
    .get(stale) as any;
  assert.equal(attempt.status, 'unknown');
  assert.equal(attempt.error_code, 'CLAIM_RECOVERY');

  // Exactly once: a second manual delivery neither recovers nor sends again.
  assert.equal(h.relay.deliver(stale).status, 'DELIVERY_UNKNOWN');
  assert.equal(attemptCount(h.relay, stale), 1);
  assert.equal(h.calls.length, 0);

  // The recovered claim is evidence work, never an automatic retry.
  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 0, accepted: 0, unknown: 0, failed: 0 });
  assert.equal(h.calls.length, 0);
  assert.equal(resolveWork(h.relay, stale, 1, 'accepted', h.clock.t).status, 'SMTP_ACCEPTED');
});

test('dispatchDue skips a fresh SMTP owner and recovers an expired one exactly once', (t) => {
  const h = harness(t);
  const fresh = accept(h.relay, enquiry(1));
  seedClaim(h.relay, fresh, h.clock, { ageMs: FIVE_MIN - 1000 });
  const stale = accept(h.relay, enquiry(2));
  seedClaim(h.relay, stale, h.clock, { ageMs: FIVE_MIN + 60_000 });

  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 1, accepted: 0, unknown: 1, failed: 0 });
  assert.equal(h.calls.length, 0, 'dispatch recovers without a transport call');
  assert.equal(h.relay.get(fresh).status, 'DELIVERY_QUEUED');
  assert.equal(h.relay.get(stale).status, 'DELIVERY_UNKNOWN');
  assert.equal(attemptCount(h.relay, stale), 1);

  assert.deepEqual(dispatchDue(h.relay, h.clock.t), { checked: 0, accepted: 0, unknown: 0, failed: 0 });
  assert.equal(h.calls.length, 0);
  assert.equal(attemptCount(h.relay, stale), 1);
});

test('guarded SMTP semantics stay for young, unreadable, invalid and future timestamps', (t) => {
  const h = harness(t);
  const cases: Array<[string, ClaimSeed]> = [
    ['young', { ageMs: 1000 }],
    ['unreadable owner pid', { ageMs: 1000, ownerPid: 'not-a-pid' }],
    ['unreadable timestamp', { createdAtMs: null as any }],
    ['invalid timestamp', { createdAtMs: 1.5 }],
    ['future timestamp', { createdAtMs: START + 60_000 }],
  ];
  let n = 1;
  for (const [label, seed] of cases) {
    const id = accept(h.relay, enquiry(n));
    seedClaim(h.relay, id, h.clock, seed);
    assert.deepEqual(
      h.relay.deliver(id),
      { ok: false, status: 'DELIVERY_QUEUED', attempts: 1, reason_code: 'IN_FLIGHT' },
      label,
    );
    assert.equal(h.relay.get(id).status, 'DELIVERY_QUEUED', label);
    n += 1;
  }
  assert.equal(h.calls.length, 0);
});

test('an old non-SMTP or legacy claim keeps the prior live-owner guard', (t) => {
  const calls: any[] = [];
  const relay = createRelay({
    now: () => START,
    signingKey: KEY,
    maxAttempts: 3,
    transport: (job: any) => {
      calls.push(job);
      return 'success';
    },
  });
  t.after(() => relay.close());
  const clock = { t: START };

  const injected = accept(relay, enquiry(1));
  seedClaim(relay, injected, clock, { ageMs: FIVE_MIN + 60_000, transportKind: 'injected' });
  assert.equal(relay.deliver(injected).reason_code, 'IN_FLIGHT');

  const legacy = accept(relay, enquiry(2));
  seedClaim(relay, legacy, clock, { ageMs: FIVE_MIN + 60_000, transportKind: null });
  assert.equal(relay.deliver(legacy).reason_code, 'IN_FLIGHT');
  assert.equal(calls.length, 0);
});

test('a late transport result cannot convert a recovered claim or send twice', (t) => {
  const filename = databaseFile(t);
  const clock = { t: START };
  const callsB: any[] = [];
  let lateCalls = 0;
  let nested: any;
  let intakeId = '';

  const relayB = harness(t, filename, clock, callsB).relay;
  // The sending handle's transport advances the shared clock past the lease
  // while it is still "sending", then asks a second handle to recover it.
  const relayC = createRelay({
    filename,
    business: structuredClone(PROFILE),
    mailMode: 'capture',
    signingKey: Buffer.from(KEY),
    now: () => clock.t,
    transport: () => {
      lateCalls += 1;
      clock.t += FIVE_MIN + 60_000;
      nested = relayB.deliver(intakeId);
      return 'success';
    },
  });
  t.after(() => relayC.close());

  intakeId = accept(relayC, enquiry(1));
  const late = relayC.deliver(intakeId);

  assert.deepEqual(nested, {
    ok: false,
    status: 'DELIVERY_UNKNOWN',
    attempts: 1,
    reason_code: 'DELIVERY_UNKNOWN',
  });
  assert.deepEqual(late, { ok: false, status: 'DELIVERY_UNKNOWN', attempts: 1 });
  assert.equal(callsB.length, 0, 'the recovering handle never sends');
  assert.equal(lateCalls, 1);
  assert.equal(attemptCount(relayC, intakeId), 1);
  assert.equal(relayC.get(intakeId).status, 'DELIVERY_UNKNOWN');
  const attempt = relayC.db.prepare('SELECT status FROM delivery_attempts').get() as any;
  assert.equal(attempt.status, 'unknown');
});
