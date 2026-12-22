import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openPilotDatabase,
  createPilotService,
  migrateV1Database,
} from '../src/v2/domain.ts';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const business = {
  name: 'Alder & Pine Home Services',
  replyTo: 'hello@alderpine.example.test',
  staffRecipient: 'operator@alderpine.example.test',
  timezone: 'Europe/London',
  currency: 'GBP',
  services: {
    plumbing: { label: 'Plumbing', queue: 'general', review: false },
    quote: { label: 'Quote', queue: 'quote_approval', review: true },
  },
  dedupeWindowMinutes: 30,
} as const;

function base(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-0000000000000001',
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+447700900101',
    serviceType: 'plumbing',
    message: 'There is a leak under the kitchen sink and the cupboard is filling with water.',
    contactPreference: 'email',
    ...overrides,
  };
}

function setup(now = NOW) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-domain-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  let clock = now;
  const service = createPilotService({
    db,
    business,
    now: () => clock,
    captureDir: join(dir, 'capture'),
  });
  return {
    dir,
    db,
    service,
    advance(ms: number) { clock += ms; },
    close() { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a repeat customer with a new request keeps one contact and opens a new job', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    assert.equal(first.kind, 'created');
    s.advance(60_000);
    const second = s.service.submit(base({
      requestId: 'req-0000000000000002',
      message: 'The bathroom radiator is cold and the pressure has dropped.',
      serviceType: 'plumbing',
    }));
    assert.equal(second.kind, 'created');
    assert.notEqual(second.jobId, first.jobId);
    assert.equal(s.service.getJob(first.jobId).contact.id, s.service.getJob(second.jobId).contact.id);
    assert.equal(s.service.listJobs().length, 2);
    assert.equal(s.service.listJobs().filter((j) => j.contactId === first.contactId).length, 2);
  } finally { s.close(); }
});

test('the same request id and unchanged content replay the original job and never resend', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    s.service.approve(first.jobId, 'operator:test');
    assert.equal(s.service.runDueDeliveries().accepted, 1);
    s.advance(24 * 60 * 60 * 1000);
    const replay = s.service.submit(base({ name: '  Jordan   Miles ' }));
    assert.equal(replay.kind, 'replay');
    assert.equal(replay.jobId, first.jobId);
    assert.equal(s.service.listJobs().length, 1);
    assert.equal(s.service.listDeliveries(first.jobId).length, 1);
    assert.equal(s.service.runDueDeliveries().accepted, 0);
  } finally { s.close(); }
});

test('reusing an old request id with changed content returns a conflict and changes nothing', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    const before = s.service.getJob(first.jobId);
    const conflict = s.service.submit(base({ message: 'A different problem at another address.' }));
    assert.deepEqual(conflict, { kind: 'conflict', code: 'REQUEST_ID_REUSED' });
    assert.deepEqual(s.service.getJob(first.jobId), before);
    assert.equal(s.service.listJobs().length, 1);
  } finally { s.close(); }
});

test('a materially identical new request inside the window returns the original job and records the block', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    s.advance(10 * 60_000);
    const duplicate = s.service.submit(base({ requestId: 'req-0000000000000002' }));
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.jobId, first.jobId);
    assert.equal(s.service.listJobs().length, 1);
    assert.equal(s.service.stats(NOW + 10 * 60_000).duplicateBlocks, 1);
  } finally { s.close(); }
});

test('the same request after the window opens a new job for a legitimate repeat', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    s.advance(31 * 60_000);
    const later = s.service.submit(base({ requestId: 'req-0000000000000002' }));
    assert.equal(later.kind, 'created');
    assert.notEqual(later.jobId, first.jobId);
    assert.equal(later.contactId, first.contactId);
    assert.equal(s.service.listJobs().length, 2);
  } finally { s.close(); }
});

test('identifiers matching different contacts stop for operator resolution rather than merging people', () => {
  const s = setup();
  try {
    s.service.submit(base());
    s.advance(60_000);
    s.service.submit(base({
      requestId: 'req-0000000000000002',
      email: 'sam.taylor@example.test',
      phone: '+447700900202',
      message: 'A separate boiler service request.',
      serviceType: 'quote',
    }));
    const result = s.service.submit(base({
      requestId: 'req-0000000000000003',
      email: 'jordan.miles@example.test',
      phone: '+447700900202',
      message: 'Another unrelated request.',
    }));
    assert.deepEqual(result, { kind: 'conflict', code: 'CONTACT_AMBIGUOUS' });
    assert.equal(s.service.listJobs().length, 2);
  } finally { s.close(); }
});

test('approval is idempotent, reject queues nothing, and capture delivery is recorded once', () => {
  const s = setup();
  try {
    const a = s.service.submit(base());
    const approved = s.service.approve(a.jobId, 'operator:test');
    assert.equal(approved.kind, 'approved');
    const again = s.service.approve(a.jobId, 'operator:test');
    assert.equal(again.kind, 'unchanged');
    assert.equal(s.service.listDeliveries(a.jobId).length, 1);
    assert.equal(s.service.runDueDeliveries().accepted, 1);
    assert.equal(s.service.runDueDeliveries().accepted, 0);
    const delivery = s.service.listDeliveries(a.jobId)[0];
    assert.equal(delivery.state, 'accepted');
    assert.equal(readdirSync(join(s.dir, 'capture')).length, 1);
    assert.equal(s.service.closeJob(a.jobId, 'Replied and booked.', 'operator:test').kind, 'closed');

    const b = s.service.submit(base({
      requestId: 'req-0000000000000002',
      message: 'Please quote for replacing the kitchen tap.',
      serviceType: 'quote',
    }));
    assert.equal(s.service.reject(b.jobId, 'Out of area.', 'operator:test').kind, 'rejected');
    assert.equal(s.service.listDeliveries(b.jobId).length, 0);
    assert.equal(s.service.approve(b.jobId, 'operator:test').kind, 'conflict');
  } finally { s.close(); }
});

test('a job cannot close before its approved delivery is terminal and appointments belong to the job', () => {
  const s = setup();
  try {
    const a = s.service.submit(base());
    assert.equal(s.service.closeJob(a.jobId, 'Done', 'operator:test').kind, 'conflict');
    s.service.approve(a.jobId, 'operator:test');
    assert.equal(s.service.closeJob(a.jobId, 'Done', 'operator:test').kind, 'conflict');
    s.service.runDueDeliveries();
    const appointment = s.service.addAppointment(a.jobId, {
      startsAt: '2026-12-23T10:00:00.000Z',
      endsAt: '2026-12-23T11:00:00.000Z',
      note: 'Kitchen sink inspection',
    }, 'operator:test');
    assert.equal(appointment.kind, 'created');
    assert.equal(s.service.getJob(a.jobId).appointments.length, 1);
    assert.equal(s.service.closeJob(a.jobId, 'Replied and booked.', 'operator:test').kind, 'closed');
  } finally { s.close(); }
});

test('v1 migration is additive, idempotent, preserves every stored intake and creates no delivery work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-migrate-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  try {
    db.exec(`CREATE TABLE intake_events (
      intake_id TEXT PRIMARY KEY, status TEXT NOT NULL, raw_json TEXT NOT NULL,
      received_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    const insert = db.prepare('INSERT INTO intake_events VALUES (?, ?, ?, ?, ?)');
    const payload = (id: string, message: string) => JSON.stringify({
      payload: { name: 'Jordan Miles', email: 'jordan.miles@example.test', phone: '+447700900101',
        service_type: 'plumbing', message, source: 'website' },
    });
    insert.run('int_old_1', 'AWAITING_APPROVAL', payload('1', 'Leak under the sink.'), '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z');
    insert.run('int_old_2', 'SMTP_ACCEPTED', payload('2', 'Cold radiator in the back bedroom.'), '2026-12-20T11:00:00.000Z', '2026-12-20T11:00:00.000Z');
    insert.run('int_old_3', 'BLOCKED', JSON.stringify({ payload: { email: 'spam@example.test' } }), '2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z');
    const before = db.prepare('SELECT * FROM intake_events ORDER BY intake_id').all();
    const first = migrateV1Database(db);
    assert.deepEqual(first, { migrated: 2, skippedBlocked: 1, alreadyMigrated: 0 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE status = ?').get('migrated').n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n, 0);
    const second = migrateV1Database(db);
    assert.deepEqual(second, { migrated: 0, skippedBlocked: 1, alreadyMigrated: 2 });
    assert.deepEqual(db.prepare('SELECT * FROM intake_events ORDER BY intake_id').all(), before);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a transport timeout is uncertain, is never auto-resent, and needs explicit reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-uncertain-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  let calls = 0;
  try {
    const service = createPilotService({
      db, business, now: () => NOW,
      transport: () => { calls += 1; return { outcome: 'timeout' }; },
    });
    const a = service.submit(base());
    service.approve(a.jobId, 'operator:test');
    const first = service.runDueDeliveries();
    assert.equal(first.uncertain, 1);
    assert.equal(service.runDueDeliveries().checked, 0);
    assert.equal(calls, 1);
    assert.equal(service.closeJob(a.jobId, 'Done', 'operator:test').kind, 'conflict');
    const delivery = service.listDeliveries(a.jobId)[0];
    assert.equal(delivery.state, 'uncertain');
    assert.equal(service.resolveDelivery(delivery.id, 'accepted', 'Provider receipt checked by hand.', 'operator:test').kind, 'delivery_resolved');
    assert.equal(service.runDueDeliveries().checked, 0);
    assert.equal(calls, 1);
    assert.equal(service.closeJob(a.jobId, 'Done', 'operator:test').kind, 'closed');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a terminally failed delivery can be closed without pretending it was accepted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-failed-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  try {
    const service = createPilotService({ db, business, now: () => NOW, transport: () => ({ outcome: 'fatal' }) });
    const a = service.submit(base());
    service.approve(a.jobId, 'operator:test');
    assert.equal(service.runDueDeliveries().failed, 1);
    assert.equal(service.listDeliveries(a.jobId)[0].state, 'failed');
    assert.equal(service.closeJob(a.jobId, 'Provider rejected the address after operator review.', 'operator:test').kind, 'closed');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('contact identifiers added on a later request are tracked and surfaced without splitting one phone across contacts', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    s.advance(60_000);
    const second = s.service.submit(base({
      requestId: 'req-0000000000000002', phone: '07700 900303',
      message: 'The upstairs radiator valve is leaking onto the carpet.',
    }));
    assert.equal(second.kind, 'created');
    assert.equal(second.contactId, first.contactId);
    assert.equal(s.service.getJob(second.jobId).contact.phone, '+447700900303');
    s.advance(60_000);
    const third = s.service.submit(base({
      requestId: 'req-0000000000000003', email: 'new.person@example.test', phone: '07700 900303',
      message: 'A different request from a household member using the same phone.',
    }));
    assert.equal(third.kind, 'created');
    assert.equal(third.contactId, first.contactId);
    assert.equal(s.service.listJobs().filter((j: any) => j.contactId === first.contactId).length, 3);
  } finally { s.close(); }
});

test('a duplicate receipt carries the original durable reference even after the dedupe window', () => {
  const s = setup();
  try {
    const first = s.service.submit(base());
    s.advance(10 * 60_000);
    const duplicate = s.service.submit(base({ requestId: 'req-0000000000000002' }));
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.requestId, first.requestId);
    s.advance(31 * 60_000);
    const later = s.service.submit(base({ requestId: 'req-0000000000000002' }));
    assert.equal(later.kind, 'replay');
    assert.equal(later.jobId, first.jobId);
    assert.equal(later.requestId, first.requestId);
    const changed = s.service.submit(base({ requestId: 'req-0000000000000002', message: 'Changed content under the duplicate reference.' }));
    assert.deepEqual(changed, { kind: 'conflict', code: 'REQUEST_ID_REUSED' });
    assert.equal(s.service.listJobs().length, 1);
  } finally { s.close(); }
});

test('v1 migration rolls back the whole run when one row is unrepresentable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-migrate-atomic-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  try {
    db.exec(`CREATE TABLE intake_events (intake_id TEXT PRIMARY KEY, status TEXT NOT NULL, raw_json TEXT NOT NULL, received_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    const now = '2026-12-20T10:00:00.000Z';
    db.prepare("INSERT INTO contacts(id,name,email,email_norm,phone,phone_norm,created_at,updated_at) VALUES ('c1','One','one@example.test','one@example.test','+447700900111','+447700900111',?,?)").run(now, now);
    db.prepare("INSERT INTO contacts(id,name,email,email_norm,phone,phone_norm,created_at,updated_at) VALUES ('c2','Two','two@example.test','two@example.test','+447700900222','+447700900222',?,?)").run(now, now);
    db.prepare("INSERT INTO contact_identifiers VALUES ('c1','email','one@example.test',?),('c1','phone','+447700900111',?),('c2','email','two@example.test',?),('c2','phone','+447700900222',?)").run(now, now, now, now);
    const insert = db.prepare('INSERT INTO intake_events VALUES (?, ?, ?, ?, ?)');
    insert.run('int_ok', 'AWAITING_APPROVAL', JSON.stringify({ payload: { name: 'Valid', email: 'valid@example.test', phone: '+447700900333', service_type: 'plumbing', message: 'First valid row.' } }), now, now);
    insert.run('int_bad', 'AWAITING_APPROVAL', JSON.stringify({ payload: { name: 'Ambiguous', email: 'one@example.test', phone: '+447700900222', service_type: 'plumbing', message: 'Conflicting identity row.' } }), now, now);
    assert.throws(() => migrateV1Database(db), /MIGRATION_UNREPRESENTABLE:int_bad/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM requests').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM migration_map').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('direct v1 migration backfills identifiers for a pre-existing v2 contact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-migrate-backfill-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  try {
    const at = '2026-12-20T09:00:00.000Z';
    db.prepare("INSERT INTO contacts(id,name,email,email_norm,phone,phone_norm,created_at,updated_at) VALUES ('pre','Jordan Miles','jordan.miles@example.test','jordan.miles@example.test','+447700900101','+447700900101',?,?)").run(at, at);
    db.exec(`CREATE TABLE intake_events (intake_id TEXT PRIMARY KEY, status TEXT NOT NULL, raw_json TEXT NOT NULL, received_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.prepare('INSERT INTO intake_events VALUES (?, ?, ?, ?, ?)').run('int_pre', 'AWAITING_APPROVAL',
      JSON.stringify({ payload: { name: 'Jordan Miles', email: 'jordan.miles@example.test', phone: '+447700900101', service_type: 'plumbing', message: 'Legacy leak request.' } }), at, at);
    const report = migrateV1Database(db);
    assert.equal(report.migrated, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 1);
    assert.equal(db.prepare('SELECT contact_id FROM jobs').get().contact_id, 'pre');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contact_identifiers').get().n, 2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('capture mode refuses an administrator delivery override outside .test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-override-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  try {
    assert.throws(() => createPilotService({
      db, now: () => NOW, captureDir: join(dir, 'capture'),
      business: { ...business, deliveryRecipientOverride: 'real.person@example.com' },
    }), /capture delivery override/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
