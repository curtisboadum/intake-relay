import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openPilotDatabase, createPilotService } from '../src/v2/domain.ts';
import { encryptBackup, restoreBackup, runRetention, summarizePilotMetrics, parseBackupKey } from '../src/v2/operations.ts';

const business = {
  name: 'Alder & Pine Home Services', replyTo: 'hello@alderpine.example.test', staffRecipient: 'operator@alderpine.example.test',
  services: { plumbing: { label: 'Plumbing', queue: 'general', review: false } }, dedupeWindowMinutes: 30,
} as const;
const request = {
  requestId: 'req-0000000000000001', name: 'Jordan Miles', email: 'jordan.miles@example.test',
  phone: '+447700900101', serviceType: 'plumbing', message: 'There is a leak under the kitchen sink and the cupboard is filling.',
};
function setup(transport?: any) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-ops-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  let clock = Date.parse('2026-12-22T12:00:00.000Z');
  const service = createPilotService({
    db, business, now: () => clock, captureDir: join(dir, 'capture'), ...(transport ? { transport } : {}),
  });
  return { dir, db, service, advance(ms: number) { clock += ms; }, now: () => clock,
    close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('metrics report persisted timings, duplicate blocks and delivery outcomes without customer fields', () => {
  const s = setup((msg: any) => msg.recipient.includes('timeout')
    ? { outcome: 'timeout' } : { outcome: 'accepted', providerMessageId: 'test:1' });
  try {
    const a = s.service.submit(request);
    s.advance(5 * 60_000);
    s.service.approve(a.jobId, 'operator:test');
    s.advance(2_000);
    s.service.runDueDeliveries();
    s.advance(60_000);
    s.service.closeJob(a.jobId, 'Done', 'operator:test');
    s.advance(1_000);
    s.service.submit({ ...request, requestId: 'req-0000000000000003' });
    const b = s.service.submit({ ...request, requestId: 'req-0000000000000002', phone: '+447700900202', email: 'timeout@example.test', message: 'A different blocked drain behind the utility room.' });
    s.advance(120_000);
    s.service.approve(b.jobId, 'operator:test');
    s.advance(1_000);
    s.service.runDueDeliveries();
    const metrics = summarizePilotMetrics(s.db, s.now());
    assert.equal(metrics.counts.jobs, 2);
    assert.equal(metrics.counts.duplicateBlocks, 1);
    assert.equal(metrics.counts.deliveryAccepted, 1);
    assert.equal(metrics.counts.deliveryUncertain, 1);
    assert.equal(metrics.timings.approvalWaitMs.count, 2);
    assert.equal(metrics.timings.approvalWaitMs.p50, 120_000);
    assert.equal(metrics.timings.deliveryAfterApprovalMs.samples[0], 2_000);
    const serialized = JSON.stringify(metrics);
    assert.equal(serialized.includes('Jordan'), false);
    assert.equal(serialized.includes('jordan.miles@example.test'), false);
    assert.equal(serialized.includes('leak under'), false);
  } finally { s.close(); }
});

test('encrypted backup decrypts to an intact database, refuses overwrite and does not contain plaintext customer fields', () => {
  const s = setup();
  try {
    s.service.submit(request);
    const key = parseBackupKey(Buffer.alloc(32, 7).toString('base64'));
    const shared = join(s.dir, 'preexisting-0755');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    const backup = join(shared, 'pilot.backup.enc');
    let observedTempDirMode = -1;
    const probeDb = {
      exec(sql: string) {
        const match = sql.match(/'([^']*snapshot\.sqlite)'/);
        if (match) observedTempDirMode = statSync(dirname(match[1])).mode & 0o777;
        return (s.db as any).exec(sql);
      },
    };
    encryptBackup({ db: probeDb as any, outPath: backup, key });
    assert.equal(observedTempDirMode & 0o077, 0);
    assert.deepEqual(readdirSync(shared).filter((name) => name.startsWith('.ir-backup-')), []);
    assert.equal(statSync(backup).mode & 0o077, 0);
    const bytes = readFileSync(backup);
    assert.equal(bytes.includes(Buffer.from('jordan.miles@example.test')), false);
    assert.equal(bytes.includes(Buffer.from('kitchen sink')), false);
    assert.throws(() => encryptBackup({ db: s.db, outPath: backup, key }), /exist/i);
    const restored = join(s.dir, 'restored.sqlite');
    const report = restoreBackup({ inPath: backup, outPath: restored, key });
    assert.equal(report.integrity, 'ok');
    const copy = new DatabaseSync(restored);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
    assert.equal(JSON.parse(copy.prepare('SELECT payload_json FROM requests').get().payload_json).message.includes('kitchen sink'), true);
    copy.close();
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 1] ^= 1;
    const bad = join(s.dir, 'tampered.enc');
    writeFileSync(bad, tampered, { mode: 0o600 });
    assert.throws(() => restoreBackup({ inPath: bad, outPath: join(s.dir, 'bad.sqlite'), key }), /authentication|decrypt/i);
    assert.throws(() => restoreBackup({ inPath: backup, outPath: join(s.dir, 'bad-key.sqlite'), key: parseBackupKey(Buffer.alloc(32, 8).toString('base64')) }), /authentication|decrypt/i);
  } finally { s.close(); }
});

test('a decryptable but invalid restore database is removed instead of left at the output path', () => {
  const s = setup();
  try {
    const key = Buffer.alloc(32, 9);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const magic = Buffer.from('IRB2');
    cipher.setAAD(magic);
    const encrypted = Buffer.concat([cipher.update(Buffer.alloc(512, 120)), cipher.final()]);
    const input = join(s.dir, 'not-a-database.enc');
    writeFileSync(input, Buffer.concat([magic, iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
    const out = join(s.dir, 'rejected.sqlite');
    assert.throws(() => restoreBackup({ inPath: input, outPath: out, key }), /database|integrity/i);
    assert.deepEqual(readdirSync(s.dir).filter((name) => name.startsWith('rejected.sqlite')), []);
  } finally { s.close(); }
});

test('retention dry-run reports candidates and apply removes only eligible closed work and orphaned contacts', () => {
  const s = setup();
  try {
    const old = s.service.submit(request);
    const oldRequestId = old.requestId;
    s.service.approve(old.jobId, 'operator:test');
    s.service.runDueDeliveries();
    s.service.closeJob(old.jobId, 'Done', 'operator:test');
    s.advance(366 * 24 * 60 * 60 * 1000);
    const active = s.service.submit({ ...request, requestId: 'req-0000000000000002', phone: '+447700900202', email: 'active@example.test', message: 'Another active enquiry that must never be deleted.' });
    const cutoff = s.now();
    const captureDir = join(s.dir, 'capture');
    assert.equal(readdirSync(captureDir).length, 1);
    const dry = runRetention(s.db, { nowMs: cutoff, apply: false, closedDays: 365, rejectedDays: 180, captureDir });
    assert.equal(dry.apply, false);
    assert.equal(dry.jobs, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 2);
    assert.throws(() => runRetention(s.db, { nowMs: cutoff, apply: true, closedDays: 365, rejectedDays: 180 }), /capture directory/i);
    const applied = runRetention(s.db, { nowMs: cutoff, apply: true, closedDays: 365, rejectedDays: 180, captureDir });
    assert.equal(applied.apply, true);
    assert.equal(applied.jobs, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, 1);
    assert.equal(s.service.getJob(active.jobId).status, 'awaiting_review');
    assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(readdirSync(captureDir).length, 0);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM job_events WHERE request_id = ?').get(oldRequestId).n, 0);
  } finally { s.close(); }
});
