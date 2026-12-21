// IR-06 A: overlapping delivery claims and crash recovery for the outbox.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-ir06-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

function queueOne(relay: ReturnType<typeof createRelay>): string {
  const received = relay.receive(fixture());
  const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
  assert.equal(decided.status, 'DELIVERY_QUEUED');
  return received.intake_id;
}

function attemptRows(relay: ReturnType<typeof createRelay>): number {
  const row = relay.db.prepare('SELECT count(*) AS n FROM delivery_attempts').get() as { n: number };
  return Number(row.n);
}

// The child claims the attempt durably, then dies inside the simulated
// transport. It never performs an external send.
function crashInsideTransport(filename: string, intakeId: string) {
  const stateUrl = pathToFileURL(join(process.cwd(), 'src/state.ts')).href;
  const code = `
import { createRelay } from ${JSON.stringify(stateUrl)};
const relay = createRelay({
  filename: process.argv[1],
  transport: () => { process.exit(37); },
});
relay.deliver(process.argv[2]);
relay.close();
process.exit(38);
`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code, filename, intakeId], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('overlapping success keeps the receipt and adds no duplicate attempt', (t) => {
  const filename = tempDb(t);
  const clock = { t: Date.parse('2026-12-21T10:00:00Z') };
  let calls = 0;
  let nested: any;
  let intakeId = '';

  const relayB = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      throw new Error('nested transport must not send');
    },
  });
  const relayA = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      calls += 1;
      nested = relayB.deliver(intakeId);
      return 'success';
    },
  });
  t.after(() => {
    relayA.close();
    relayB.close();
  });

  intakeId = queueOne(relayA);
  const result = relayA.deliver(intakeId);

  assert.equal(calls, 1);
  assert.deepEqual(nested, { ok: false, status: 'DELIVERY_QUEUED', attempts: 1, reason_code: 'IN_FLIGHT' });
  assert.deepEqual(result, { ok: true, status: 'DELIVERED_TEST', attempts: 1 });
  assert.equal(relayA.get(intakeId).status, 'DELIVERED_TEST');
  assert.equal(attemptRows(relayA), 1);
  const attempt = relayA.db.prepare('SELECT status, owner_pid FROM delivery_attempts').get() as any;
  assert.equal(attempt.status, 'success');
  assert.equal(Number(attempt.owner_pid), process.pid);
});

test('overlapping uncertain delivery stays unknown with one attempt until fresh evidence', (t) => {
  const filename = tempDb(t);
  const clock = { t: Date.parse('2026-12-21T10:00:00Z') };
  let calls = 0;
  let nested: any;
  let intakeId = '';

  const relayB = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      throw new Error('nested transport must not send');
    },
  });
  const relayA = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      calls += 1;
      nested = relayB.deliver(intakeId);
      return 'timeout';
    },
  });
  t.after(() => {
    relayA.close();
    relayB.close();
  });

  intakeId = queueOne(relayA);
  const first = relayA.deliver(intakeId);

  assert.equal(calls, 1);
  assert.deepEqual(nested, { ok: false, status: 'DELIVERY_QUEUED', attempts: 1, reason_code: 'IN_FLIGHT' });
  assert.deepEqual(first, { ok: false, status: 'DELIVERY_UNKNOWN', attempts: 1, reason_code: 'DELIVERY_UNKNOWN' });
  assert.equal(attemptRows(relayA), 1);

  const repeat = relayA.deliver(intakeId);
  assert.equal(repeat.status, 'DELIVERY_UNKNOWN');
  assert.equal(calls, 1);
  assert.equal(attemptRows(relayA), 1);

  const created = Number(
    (relayA.db.prepare('SELECT created_at_ms FROM delivery_attempts').get() as any).created_at_ms,
  );
  assert.equal(
    relayA.reconcile(intakeId, { attempt: 2, outcome: 'delivered', observed_at: clock.t }).reason_code,
    'EVIDENCE_ATTEMPT_MISMATCH',
  );
  assert.equal(
    relayA.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: created - 1 }).reason_code,
    'EVIDENCE_NOT_FRESH',
  );
  assert.equal(
    relayA.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: clock.t + 1 }).reason_code,
    'EVIDENCE_NOT_FRESH',
  );
  assert.equal(
    relayA.reconcile(intakeId, { attempt: 1, outcome: 'delivered' } as any).reason_code,
    'INVALID_EVIDENCE',
  );
  assert.equal(relayA.get(intakeId).status, 'DELIVERY_UNKNOWN');
  assert.equal(attemptRows(relayA), 1);

  const reconciled = relayA.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: clock.t });
  assert.deepEqual(reconciled, { ok: true, status: 'DELIVERED_TEST', attempts: 1 });
  assert.equal(attemptRows(relayA), 1);
  assert.equal(relayA.deliver(intakeId).status, 'DELIVERED_TEST');
  assert.equal(calls, 1);
});

test('a crashed worker is recovered to DELIVERY_UNKNOWN without a second send', (t) => {
  const filename = tempDb(t);
  const setup = createRelay({ filename, now: () => Date.now(), maxAttempts: 3 });
  const intakeId = queueOne(setup);
  setup.close();

  const child = crashInsideTransport(filename, intakeId);
  assert.equal(child.status, 37, child.stderr);

  let calls = 0;
  const parent = createRelay({
    filename,
    now: () => Date.now(),
    maxAttempts: 3,
    transport: () => {
      calls += 1;
      return 'success';
    },
  });
  t.after(() => parent.close());

  const recovered = parent.deliver(intakeId);
  assert.deepEqual(recovered, { ok: false, status: 'DELIVERY_UNKNOWN', attempts: 1, reason_code: 'DELIVERY_UNKNOWN' });
  assert.equal(calls, 0);
  assert.equal(attemptRows(parent), 1);
  const outbox = parent.db.prepare('SELECT status, attempt_count FROM outbox').get() as any;
  assert.equal(outbox.status, 'DELIVERY_UNKNOWN');
  assert.equal(Number(outbox.attempt_count), 1);

  assert.equal(parent.deliver(intakeId).status, 'DELIVERY_UNKNOWN');
  assert.equal(calls, 0);
  assert.equal(attemptRows(parent), 1);

  assert.equal(
    parent.reconcile(intakeId, { attempt: 2, outcome: 'not_delivered', observed_at: Date.now() }).reason_code,
    'EVIDENCE_ATTEMPT_MISMATCH',
  );
  const reconciled = parent.reconcile(intakeId, { attempt: 1, outcome: 'delivered', observed_at: Date.now() });
  assert.deepEqual(reconciled, { ok: true, status: 'DELIVERED_TEST', attempts: 1 });
  assert.equal(attemptRows(parent), 1);
});

test('a legacy in-flight attempt without an owner is treated as unknown', (t) => {
  const filename = tempDb(t);
  const clock = { t: Date.parse('2026-12-21T10:00:00Z') };
  let intakeId = '';
  let nested: any;
  let calls = 0;

  const relayB = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      throw new Error('nested transport must not send');
    },
  });
  const relayA = createRelay({
    filename,
    now: () => clock.t,
    maxAttempts: 3,
    transport: () => {
      calls += 1;
      relayA.db.prepare('UPDATE delivery_attempts SET owner_pid = NULL').run();
      nested = relayB.deliver(intakeId);
      return 'timeout';
    },
  });
  t.after(() => {
    relayA.close();
    relayB.close();
  });

  intakeId = queueOne(relayA);
  const result = relayA.deliver(intakeId);

  assert.equal(calls, 1);
  assert.deepEqual(nested, { ok: false, status: 'DELIVERY_UNKNOWN', attempts: 1, reason_code: 'DELIVERY_UNKNOWN' });
  assert.equal(result.status, 'DELIVERY_UNKNOWN');
  assert.equal(attemptRows(relayA), 1);
});
