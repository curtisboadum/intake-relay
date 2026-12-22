// Office storage: preflight, consistent backup and maintenance restore for the
// private single-business workspace. Every directory is an ephemeral private
// temp directory, every message is synthetic .test mail and every transport is
// an injected fake. No test starts a service, opens a socket, sends mail or
// touches a real provider.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { initBusiness } from '../src/business-runtime.ts';
import { createRelay } from '../src/state.ts';
import type { Relay } from '../src/state.ts';
import {
  backupWorkspace,
  checkWorkspace,
  restoreWorkspace,
  StorageError,
} from '../scripts/office-storage.ts';

const START = Date.parse('2026-12-21T10:00:00Z');
const SCRIPT = fileURLToPath(new URL('../scripts/office-storage.ts', import.meta.url));

// Synthetic admin configuration. No real business, mailbox or key.
const PROFILE = {
  id: 'alder-pine',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: "We've received your enquiry",
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
    water_heater_quote: { label: 'water heater', queue: 'quotes', review: true },
  },
  dedupeWindowMinutes: 60,
};

interface Keys {
  secret: string;
  signingKey: string;
  readKey: string;
}

function readKeys(directory: string): Keys {
  return JSON.parse(readFileSync(join(directory, 'keys.json'), 'utf8')) as Keys;
}

function workspace(t: TestContext): { root: string; directory: string } {
  const root = mkdtempSync(join(tmpdir(), 'ir-business-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'profile-source.json');
  writeFileSync(source, JSON.stringify(PROFILE), { mode: 0o600 });
  const directory = join(root, 'private');
  initBusiness(directory, source);
  return { root, directory };
}

function relayOptions(directory: string, overrides: Record<string, unknown> = {}): any {
  const keys = readKeys(directory);
  return {
    filename: join(directory, 'relay.sqlite'),
    business: structuredClone(PROFILE),
    mailMode: 'capture',
    signingKey: Buffer.from(keys.signingKey, 'hex'),
    transport: () => 'success',
    now: () => START,
    ...overrides,
  };
}

function openRelay(
  t: TestContext,
  directory: string,
  jobs: any[] = [],
  overrides: Record<string, unknown> = {},
): Relay {
  const relay = createRelay(
    relayOptions(directory, {
      transport: (job: any) => {
        jobs.push(job);
        return 'success';
      },
      ...overrides,
    }),
  );
  // The runtime only accepts a private relay database; the test fixture owns
  // the mode the deployment would set.
  chmodSync(join(directory, 'relay.sqlite'), 0o600);
  t.after(() => {
    try {
      relay.close();
    } catch {
      // Already closed by the test body.
    }
  });
  return relay;
}

function enquiry(
  overrides: { envelope?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
): any {
  return {
    event_id: 'evt-storage-0001',
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: '2026-12-21T10:00:00Z',
    correlation_id: 'corr-storage-0001',
    idempotency_key: 'storage:0001',
    producer: 'website_form',
    payload: {
      name: 'Jordan Miles',
      email: 'jordan.miles@example.test',
      phone: '+447700900101',
      source: 'website_form',
      service_type: 'boiler_repair',
      message: 'The boiler is not heating.',
      consent: true,
      ...overrides.payload,
    },
    ...overrides.envelope,
  };
}

function refuses(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof StorageError && error.code === code);
}

async function refusesAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(
    fn,
    (error: unknown) => error instanceof StorageError && error.code === code,
  );
}

// Logical content digest: table rows sorted, so only real drift changes it.
function databaseDigest(filename: string): string {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const hash = createHash('sha256');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const rows = (db.prepare(`SELECT * FROM "${name}"`).all() as any[])
        .map((row) => JSON.stringify(row))
        .sort();
      hash.update(`${name}\n${rows.join('\n')}\n`);
    }
    return hash.digest('hex');
  } finally {
    db.close();
  }
}

function copyArchive(source: string, target: string): string {
  mkdirSync(target, { mode: 0o700 });
  for (const name of readdirSync(source)) {
    copyFileSync(join(source, name), join(target, name));
    chmodSync(join(target, name), 0o600);
  }
  return target;
}

// Simulate a well-formed archive whose database content is unsafe.
function refreshManifest(archive: string): void {
  const path = join(archive, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  for (const name of ['profile.json', 'relay.sqlite']) {
    const data = readFileSync(join(archive, name));
    manifest.files[name] = {
      sha256: createHash('sha256').update(data).digest('hex'),
      bytes: data.length,
    };
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// End to end: backup, restore, resume
// ---------------------------------------------------------------------------

test('backup and restore keep the snapshot healthy and resume dedupe with the matching key', async (t) => {
  const { root, directory } = workspace(t);
  const jobs: any[] = [];
  const relay = openRelay(t, directory, jobs);

  const first = relay.receive(enquiry());
  assert.equal(first.status, 'DELIVERY_QUEUED');
  assert.equal(relay.deliver(first.intake_id).status, 'SMTP_ACCEPTED');
  assert.equal(jobs.length, 1);
  const before = databaseDigest(join(directory, 'relay.sqlite'));
  relay.close();

  const archive = join(root, 'snapshot');
  const backed = await backupWorkspace(directory, archive);
  assert.deepEqual(backed, { ok: true, command: 'backup', snapshot: 'ok', files: 2 });
  assert.equal(existsSync(join(archive, 'relay.sqlite')), true, 'backup writes the database snapshot');

  // The archive holds only the profile, the consistent database snapshot and a
  // hash manifest. Keys, mail settings and captured mail never travel.
  assert.deepEqual(readdirSync(archive).sort(), ['manifest.json', 'profile.json', 'relay.sqlite']);
  assert.equal(lstatSync(archive).mode & 0o777, 0o700);
  for (const name of readdirSync(archive)) {
    assert.equal(lstatSync(join(archive, name)).mode & 0o777, 0o600, name);
  }
  const keys = readKeys(directory);
  const manifest = readFileSync(join(archive, 'manifest.json'), 'utf8');
  for (const forbidden of [
    keys.secret,
    keys.signingKey,
    keys.readKey,
    PROFILE.name,
    PROFILE.from,
    'jordan.miles@example.test',
  ]) {
    assert.equal(manifest.includes(forbidden), false, 'manifest carries no secret or profile string');
  }
  const snapshotBytes = readFileSync(join(archive, 'relay.sqlite'));
  for (const key of Object.values(keys)) {
    assert.equal(snapshotBytes.includes(key), false, 'no key material in the snapshot');
  }

  // Restore into a new empty private target. No keys, no mail settings, no mail.
  const restored = join(root, 'restored');
  mkdirSync(restored, { mode: 0o700 });
  const result = restoreWorkspace(archive, restored);
  assert.deepEqual(result, { ok: true, command: 'restore', restored: 'ok', files: 2 });
  assert.equal(existsSync(join(restored, 'keys.json')), false, 'restore never copies keys');
  assert.equal(existsSync(join(restored, 'smtp.json')), false, 'restore never copies mail settings');
  assert.deepEqual(readdirSync(join(restored, 'mail')), [], 'restore never copies captured mail');
  assert.equal(lstatSync(join(restored, 'mail')).mode & 0o777, 0o700);
  assert.equal(databaseDigest(join(restored, 'relay.sqlite')), before, 'restored content matches the source');

  // The operator restores matching keys separately; until then preflight is
  // honestly not ready.
  refuses(() => checkWorkspace(restored), 'MISSING');
  writeFileSync(join(restored, 'keys.json'), readFileSync(join(directory, 'keys.json')), { mode: 0o600 });
  assert.deepEqual(checkWorkspace(restored), {
    ok: true,
    command: 'check',
    privacy: 'ok',
    profile: 'ok',
    sqlite: 'ok',
    active_attempts: 0,
    unknown: 0,
  });

  // A different key cannot adopt the restored database.
  assert.throws(
    () => createRelay(relayOptions(restored, { signingKey: Buffer.alloc(32, 9) })),
    /business/i,
  );

  const resumedJobs: any[] = [];
  const resumed = openRelay(t, restored, resumedJobs);
  const repeated = resumed.receive(
    enquiry({
      envelope: {
        event_id: 'evt-storage-0002',
        correlation_id: 'corr-storage-0002',
        idempotency_key: 'storage:0002',
      },
    }),
  );
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, first.intake_id);
  assert.deepEqual(resumed.deliver(first.intake_id), { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
  assert.equal(resumedJobs.length, 0, 'an accepted delivery is never sent again after restore');
});

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

test('check reports readiness without writing anything', (t) => {
  const { directory } = workspace(t);
  assert.deepEqual(checkWorkspace(directory), {
    ok: true,
    command: 'check',
    privacy: 'ok',
    profile: 'ok',
    sqlite: 'absent',
    active_attempts: 0,
    unknown: 0,
  });
});

test('check reports active attempts and unknown deliveries as counts', (t) => {
  const { directory } = workspace(t);
  const relay = openRelay(t, directory);
  const received = relay.receive(enquiry());
  const outbox = relay.db
    .prepare('SELECT outbox_id, mode FROM outbox WHERE intake_id = ?')
    .get(received.intake_id) as any;
  relay.db
    .prepare(
      `INSERT INTO delivery_attempts
       (attempt_id, outbox_id, mode, status, created_at, created_at_ms, attempt_number)
       VALUES ('att_probe', ?, ?, 'in_flight', ?, ?, 1)`,
    )
    .run(outbox.outbox_id, outbox.mode, new Date(START).toISOString(), START);

  const report = checkWorkspace(directory);
  assert.equal(report.ok, true);
  assert.equal(report.active_attempts, 1);
  assert.equal(report.unknown, 0);
});

test('check records an uncertain delivery as unknown', (t) => {
  const { directory } = workspace(t);
  const relay = openRelay(t, directory, [], { transport: () => 'timeout' });
  const received = relay.receive(enquiry());
  assert.equal(relay.deliver(received.intake_id).status, 'DELIVERY_UNKNOWN');

  const report = checkWorkspace(directory);
  assert.equal(report.ok, true);
  assert.equal(report.active_attempts, 0);
  assert.equal(report.unknown, 1);
});

test('check refuses insecure modes, links and invalid private files', (t) => {
  {
    const { directory } = workspace(t);
    chmodSync(directory, 0o755);
    refuses(() => checkWorkspace(directory), 'INSECURE_MODE');
  }
  {
    const { directory } = workspace(t);
    symlinkSync(join(directory, 'profile.json'), join(directory, 'linked-profile'));
    refuses(() => checkWorkspace(directory), 'SYMLINK');
  }
  {
    const { directory } = workspace(t);
    linkSync(join(directory, 'profile.json'), join(directory, 'hard-profile'));
    refuses(() => checkWorkspace(directory), 'HARD_LINK');
  }
  {
    const { directory } = workspace(t);
    chmodSync(join(directory, 'keys.json'), 0o640);
    refuses(() => checkWorkspace(directory), 'INSECURE_MODE');
  }
  {
    const { directory } = workspace(t);
    writeFileSync(join(directory, 'profile.json'), JSON.stringify({ ...PROFILE, from: 'not-an-address' }), {
      mode: 0o600,
    });
    refuses(() => checkWorkspace(directory), 'PROFILE_INVALID');
  }
  {
    const { directory } = workspace(t);
    const relay = openRelay(t, directory);
    relay.close();
    writeFileSync(join(directory, 'relay.sqlite'), 'not a database', { mode: 0o600 });
    refuses(() => checkWorkspace(directory), 'SQLITE_INVALID');
  }
});

// ---------------------------------------------------------------------------
// Backup refusals
// ---------------------------------------------------------------------------

test('backup refuses queued mail that could retry after a restore', async (t) => {
  const { root, directory } = workspace(t);
  const relay = openRelay(t, directory);
  assert.equal(relay.receive(enquiry()).status, 'DELIVERY_QUEUED');
  await refusesAsync(() => backupWorkspace(directory, join(root, 'snapshot')), 'PENDING_MAIL');
  assert.equal(existsSync(join(root, 'snapshot')), false);
});

test('backup refuses an in-flight claim', async (t) => {
  const { root, directory } = workspace(t);
  const relay = openRelay(t, directory);
  const received = relay.receive(enquiry());
  relay.db.prepare("UPDATE outbox SET status = 'IN_FLIGHT' WHERE intake_id = ?").run(received.intake_id);
  await refusesAsync(() => backupWorkspace(directory, join(root, 'snapshot')), 'IN_FLIGHT');
});

test('backup refuses an unresolved delivery', async (t) => {
  const { root, directory } = workspace(t);
  const relay = openRelay(t, directory, [], { transport: () => 'timeout' });
  const received = relay.receive(enquiry());
  assert.equal(relay.deliver(received.intake_id).status, 'DELIVERY_UNKNOWN');
  await refusesAsync(() => backupWorkspace(directory, join(root, 'snapshot')), 'UNRESOLVED_DELIVERY');
});

test('backup refuses existing, linked and repository destinations without touching them', async (t) => {
  const { root, directory } = workspace(t);
  openRelay(t, directory).close();

  const existing = join(root, 'existing');
  mkdirSync(existing, { mode: 0o700 });
  writeFileSync(join(existing, 'keep.txt'), 'keep');
  await refusesAsync(() => backupWorkspace(directory, existing), 'DESTINATION_EXISTS');
  assert.equal(readFileSync(join(existing, 'keep.txt'), 'utf8'), 'keep');

  const real = join(root, 'real');
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, join(root, 'linked'));
  await refusesAsync(() => backupWorkspace(directory, join(root, 'linked')), 'DESTINATION_UNSAFE');

  const inside = join(process.cwd(), '.test-tmp-office-storage-backup');
  try {
    await refusesAsync(() => backupWorkspace(directory, inside), 'REPOSITORY_PATH');
    assert.equal(existsSync(inside), false);
  } finally {
    rmSync(inside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Restore refusals
// ---------------------------------------------------------------------------

test('restore refuses partial, extra and corrupted archives', async (t) => {
  const { root, directory } = workspace(t);
  openRelay(t, directory).close();
  const archive = join(root, 'snapshot');
  await backupWorkspace(directory, archive);

  const partial = join(root, 'partial');
  mkdirSync(partial, { mode: 0o700 });
  for (const name of ['manifest.json', 'profile.json']) {
    copyFileSync(join(archive, name), join(partial, name));
    chmodSync(join(partial, name), 0o600);
  }
  refuses(() => restoreWorkspace(partial, join(root, 'r1')), 'ARCHIVE_INVALID');

  const extra = copyArchive(archive, join(root, 'extra'));
  writeFileSync(join(extra, 'keys.json'), readFileSync(join(directory, 'keys.json')), { mode: 0o600 });
  refuses(() => restoreWorkspace(extra, join(root, 'r2')), 'ARCHIVE_INVALID');

  const corrupt = copyArchive(archive, join(root, 'corrupt'));
  writeFileSync(join(corrupt, 'relay.sqlite'), `${readFileSync(join(corrupt, 'relay.sqlite')).toString('latin1')}x`, {
    mode: 0o600,
  });
  refuses(() => restoreWorkspace(corrupt, join(root, 'r3')), 'ARCHIVE_CORRUPT');

  assert.equal(existsSync(join(root, 'r1')), false);
  assert.equal(existsSync(join(root, 'r2')), false);
  assert.equal(existsSync(join(root, 'r3')), false);
});

test('restore refuses a non-empty target and leaves it untouched', async (t) => {
  const { root, directory } = workspace(t);
  openRelay(t, directory).close();
  const archive = join(root, 'snapshot');
  await backupWorkspace(directory, archive);

  const target = join(root, 'target');
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(join(target, 'keep.txt'), 'keep');
  refuses(() => restoreWorkspace(archive, target), 'TARGET_NOT_EMPTY');
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
});

test('restore refuses a well-formed archive with retryable mail', async (t) => {
  const { root, directory } = workspace(t);
  const relay = openRelay(t, directory);
  const received = relay.receive(enquiry());
  assert.equal(relay.deliver(received.intake_id).status, 'SMTP_ACCEPTED');
  relay.close();
  const archive = join(root, 'snapshot');
  await backupWorkspace(directory, archive);

  const unsafe = copyArchive(archive, join(root, 'unsafe'));
  const db = new DatabaseSync(join(unsafe, 'relay.sqlite'));
  db.prepare("UPDATE outbox SET status = 'QUEUED'").run();
  db.close();
  refreshManifest(unsafe);

  refuses(() => restoreWorkspace(unsafe, join(root, 'restored')), 'PENDING_MAIL');
  assert.equal(existsSync(join(root, 'restored')), false);
});

// ---------------------------------------------------------------------------
// CLI output
// ---------------------------------------------------------------------------

test('the CLI prints one clean failure object without paths or secrets', async (t) => {
  const { root, directory } = workspace(t);
  const relay = openRelay(t, directory);
  relay.receive(enquiry());

  const result = spawnSync(process.execPath, [SCRIPT, 'backup', directory, join(root, 'snapshot')], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout.trim());
  assert.deepEqual(output, { ok: false, command: 'backup', reason: 'PENDING_MAIL' });
  const keys = readKeys(directory);
  for (const text of [directory, root, PROFILE.name, PROFILE.from, keys.secret, keys.signingKey, keys.readKey]) {
    assert.equal(result.stdout.includes(text), false);
  }

  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.deepEqual(JSON.parse(usage.stdout.trim()), { ok: false, command: 'usage', reason: 'USAGE' });
});
