// Portable business runtime: private configuration, capture-only test mail and
// strict persisted-recipient lookup. Every directory here is an ephemeral
// private temp directory. No test opens a socket, sends mail, starts a server
// or reads a recipient from anywhere but its own synthetic SQLite fixture.
// This suite never writes, deletes or overrides process.env: policy cases run
// against inert plain-data dictionaries, and every address outside .test uses
// RFC-reserved example.com/example.org subdomains.
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createBusinessTransport,
  initBusiness,
  loadBusinessRuntime,
  mailPolicyProblems,
  resolveRecipient,
} from '../src/business-runtime.ts';
import type {
  BusinessTransportSettings,
  TransportResult,
} from '../src/business-runtime.ts';

const ENV_KEYS = ['TEST_MODE', 'DRY_RUN', 'ALLOW_LIVE_SEND', 'SMTP_ALLOWED_HOST', 'CI'] as const;

// RFC-reserved names for inert policy data. Nothing here is a real service.
const INERT_HOST = 'mail.alderpine.example.com';
const INERT_FROM = 'desk@alderpine.example.com';
const INERT_RECIPIENT = 'owner@example.org';

// Inert dictionary only: it is passed to the pure policy function and is never
// assigned to process.env. No test activates a live mail mode.
const INERT_LIVE_ENV: Record<string, string> = {
  TEST_MODE: '0',
  DRY_RUN: '0',
  ALLOW_LIVE_SEND: '1',
  SMTP_ALLOWED_HOST: INERT_HOST,
};

function ephemeral(): string {
  return randomBytes(18).toString('hex');
}

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-business-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'alder-pine',
    name: 'Alder & Pine Home Services',
    from: 'desk@alder.example.test',
    subject: "We've received your enquiry",
    services: {
      general: { label: 'General enquiry', queue: 'general', review: false },
    },
    dedupeWindowMinutes: 30,
    ...overrides,
  };
}

function writeProfile(root: string, value: unknown = profile()): string {
  const file = join(root, 'trusted-profile.json');
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}

function initialized(t: TestContext, value: unknown = profile()): string {
  const root = workspace(t);
  const source = writeProfile(root, value);
  const directory = join(root, 'private');
  initBusiness(directory, source);
  return directory;
}

function writeSmtp(directory: string, value: Record<string, unknown>): void {
  writeFileSync(join(directory, 'smtp.json'), JSON.stringify(value), { mode: 0o600 });
}

function seedDatabase(
  t: TestContext,
  rows: Array<[string, unknown]>,
): string {
  const root = workspace(t);
  const filename = join(root, 'relay.sqlite');
  const db = new DatabaseSync(filename);
  db.exec('CREATE TABLE intake_events (intake_id TEXT PRIMARY KEY, raw_json TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO intake_events (intake_id, raw_json) VALUES (?, ?)');
  for (const [id, raw] of rows) insert.run(id, typeof raw === 'string' ? raw : JSON.stringify(raw));
  db.close();
  chmodSync(filename, 0o600);
  return filename;
}

function envelope(email: unknown, consent: unknown = true): Record<string, unknown> {
  return { schema_version: '1.0', payload: { email, consent } };
}

function captureSettings(filename: string, overrides: Partial<BusinessTransportSettings> = {}): BusinessTransportSettings {
  return {
    mode: 'capture',
    host: '127.0.0.1',
    port: 2525,
    from: 'desk@alder.example.test',
    subject: "We've received your enquiry",
    filename,
    ...overrides,
  };
}

function smtpSettings(filename: string, overrides: Partial<BusinessTransportSettings> = {}): BusinessTransportSettings {
  return {
    mode: 'smtp',
    host: INERT_HOST,
    port: 465,
    from: INERT_FROM,
    subject: "We've received your enquiry",
    filename,
    username: 'desk',
    password: ephemeral(),
    ...overrides,
  };
}

function recorder(result: TransportResult | (() => TransportResult) = 'success') {
  const calls: any[] = [];
  const inner = (job: any): TransportResult => {
    calls.push(job);
    return typeof result === 'function' ? result() : result;
  };
  return { calls, inner };
}

function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    outbox_id: 'out_00000000-0000-4000-8000-000000000001',
    intake_id: 'int_business',
    destination: 'smtp',
    mode: 'capture',
    payload: { reply: "We've received your enquiry" },
    ...overrides,
  };
}

describe('initBusiness', () => {
  test('creates an exclusive private layout with independent keys', (t) => {
    const directory = initialized(t);

    assert.equal(lstatSync(directory).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(directory, 'profile.json')).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(directory, 'keys.json')).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(directory, 'mail')).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(directory, 'mail')).isDirectory(), true);

    const keys = JSON.parse(readFileSync(join(directory, 'keys.json'), 'utf8'));
    assert.deepEqual(Object.keys(keys).sort(), ['readKey', 'secret', 'signingKey']);
    const values = [keys.secret, keys.signingKey, keys.readKey];
    for (const value of values) {
      assert.match(value, /^[0-9a-f]{64}$/);
      assert.equal(Buffer.from(value, 'hex').length, 32);
    }
    assert.equal(new Set(values).size, 3, 'the three keys are independent');
  });

  test('copies only the validated profile and never links to the source', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    const directory = join(root, 'private');
    initBusiness(directory, source);

    const stored = JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8'));
    assert.deepEqual(stored, profile());

    writeFileSync(source, JSON.stringify(profile({ name: 'Changed after init' })));
    assert.equal(loadBusinessRuntime(directory, 2525).business.name, 'Alder & Pine Home Services');
  });

  test('rejects an invalid trusted profile and leaves nothing behind', (t) => {
    const root = workspace(t);
    const source = writeProfile(root, profile({ from: 'not-an-address' }));
    const directory = join(root, 'private');

    assert.throws(() => initBusiness(directory, source), /from/);
    assert.equal(existsSync(directory), false);
  });

  test('rejects a profile carrying a recipient or credential field', (t) => {
    const root = workspace(t);
    for (const extra of [{ recipient: 'owner@alder.example.test' }, { smtpPassword: ephemeral() }]) {
      const source = writeProfile(root, profile(extra));
      assert.throws(() => initBusiness(join(root, 'private'), source), /unsupported field/);
      assert.equal(existsSync(join(root, 'private')), false);
    }
  });

  test('refuses an existing target and never touches its contents', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    const target = join(root, 'existing');
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, 'keep.txt'), 'keep');

    assert.throws(() => initBusiness(target, source), /exists/);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
  });

  test('refuses a symlinked target', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(root, 'link'));

    assert.throws(() => initBusiness(join(root, 'link'), source), /exists/);
  });

  test('refuses a symlinked profile source', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    symlinkSync(source, join(root, 'linked-profile.json'));

    assert.throws(
      () => initBusiness(join(root, 'private'), join(root, 'linked-profile.json')),
      /symbolic|link/i,
    );
    assert.equal(existsSync(join(root, 'private')), false);
  });

  test('refuses to create the private directory inside the repository', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    const target = join(process.cwd(), '.test-tmp-business-runtime-must-not-exist');
    rmSync(target, { recursive: true, force: true });
    try {
      assert.throws(() => initBusiness(target, source), /repository/);
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  test('refuses a relative directory or missing parent', (t) => {
    const root = workspace(t);
    const source = writeProfile(root);
    t.after(() => rmSync('relative-private', { recursive: true, force: true }));
    assert.throws(() => initBusiness('relative-private', source), /absolute/);
    assert.throws(() => initBusiness(join(root, 'missing', 'private'), source), /parent/);
  });
});

describe('loadBusinessRuntime', () => {
  test('loads the validated profile, keys and absolute database path', (t) => {
    const directory = initialized(t);
    const runtime = loadBusinessRuntime(directory, 2525);

    assert.equal(runtime.mailMode, 'capture');
    assert.equal(runtime.business.id, 'alder-pine');
    assert.equal(runtime.business.from, 'desk@alder.example.test');
    assert.equal(runtime.filename, join(realpathSync(directory), 'relay.sqlite'));
    assert.equal(runtime.filename.startsWith(realpathSync(directory)), true);

    const keys = JSON.parse(readFileSync(join(directory, 'keys.json'), 'utf8'));
    for (const [name, hex] of [
      ['secret', keys.secret],
      ['signingKey', keys.signingKey],
      ['readKey', keys.readKey],
    ] as const) {
      assert.equal(runtime[name].length, 32);
      assert.equal(runtime[name].toString('hex'), hex);
    }
    assert.equal(typeof runtime.transport, 'function');
  });

  test('canonicalises a temp parent on both Darwin and Linux', (t) => {
    const directory = initialized(t);
    // The caller may hold /var/... while the files really live under
    // /private/var/... (Darwin). Both spellings name the same private dir.
    const runtime = loadBusinessRuntime(directory, 2525);
    assert.equal(runtime.filename, join(realpathSync(directory), 'relay.sqlite'));
  });

  test('rejects insecure file and directory modes', (t) => {
    for (const [name, mode] of [
      ['profile.json', 0o644],
      ['keys.json', 0o640],
      ['mail', 0o755],
      ['mail', 0o750],
    ] as const) {
      const directory = initialized(t);
      chmodSync(join(directory, name), mode);
      assert.throws(() => loadBusinessRuntime(directory, 2525), /insecure mode/, `${name} ${mode.toString(8)}`);
    }
  });

  test('rejects a symlinked profile or keys file', (t) => {
    for (const name of ['profile.json', 'keys.json']) {
      const directory = initialized(t);
      const target = join(directory, name);
      const copy = join(directory, `copy-${name}`);
      writeFileSync(copy, readFileSync(target), { mode: 0o600 });
      rmSync(target);
      symlinkSync(copy, target);
      assert.throws(() => loadBusinessRuntime(directory, 2525), /symbolic|link/i);
    }
  });

  test('rejects malformed or duplicated keys', (t) => {
    const changes = [
      (keys: any) => ({ ...keys, readKey: keys.secret }),
      (keys: any) => ({ ...keys, secret: 'abc' }),
      (keys: any) => ({ ...keys, signingKey: 'zz'.repeat(32) }),
      (keys: any) => ({ secret: keys.secret, signingKey: keys.signingKey }),
      (keys: any) => ({ ...keys, extra: '00'.repeat(32) }),
    ];
    for (const change of changes) {
      const directory = initialized(t);
      const path = join(directory, 'keys.json');
      writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, 'utf8')))));
      assert.throws(() => loadBusinessRuntime(directory, 2525), /keys/);
    }
  });

  test('rejects an invalid stored profile', (t) => {
    const directory = initialized(t);
    writeFileSync(join(directory, 'profile.json'), JSON.stringify(profile({ subject: 'Hello\nworld' })));
    assert.throws(() => loadBusinessRuntime(directory, 2525), /subject/);
  });

  test('rejects a private directory that is a symlink or a plain file', (t) => {
    const root = workspace(t);
    const directory = initialized(t);
    symlinkSync(directory, join(root, 'linked-private'));
    assert.throws(() => loadBusinessRuntime(join(root, 'linked-private'), 2525), /symbolic|link/i);

    const file = join(root, 'private-file');
    writeFileSync(file, 'x', { mode: 0o600 });
    assert.throws(() => loadBusinessRuntime(file, 2525), /directory/);
  });

  test('rejects a relay database that is a symlink or has an insecure mode', (t) => {
    for (const setup of ['symlink', 'mode'] as const) {
      const directory = initialized(t);
      const filename = join(directory, 'relay.sqlite');
      const db = new DatabaseSync(filename);
      db.exec('CREATE TABLE intake_events (intake_id TEXT PRIMARY KEY, raw_json TEXT NOT NULL)');
      db.close();
      if (setup === 'mode') {
        chmodSync(filename, 0o644);
      } else {
        const real = join(directory, 'real.sqlite');
        rmSync(filename);
        writeFileSync(real, '', { mode: 0o600 });
        symlinkSync(real, filename);
      }
      assert.throws(() => loadBusinessRuntime(directory, 2525), /relay\.sqlite|symbolic|link|insecure mode/i);
    }
  });
});

describe('capture mode', () => {
  test('requires an explicit high loopback port', (t) => {
    const directory = initialized(t);
    for (const port of [0, 80, 1023, 65536, 1.5, '2525']) {
      assert.throws(() => loadBusinessRuntime(directory, port as any), /high TCP port/);
    }
    assert.equal(loadBusinessRuntime(directory, 1024).mailMode, 'capture');
    assert.equal(loadBusinessRuntime(directory, 65535).mailMode, 'capture');
  });

  test('rejects a sender that is not a .test address', (t) => {
    const directory = initialized(t, profile({ from: INERT_FROM }));
    assert.throws(() => loadBusinessRuntime(directory, 2525), /\.test sender/);
  });

  test('rejects live flags instead of silently ignoring them', () => {
    // Inert policy dictionaries only; process.env is never touched. Each case
    // is exactly the data the pure guard would see, not an activated mode.
    for (const values of [
      { TEST_MODE: '0' },
      { DRY_RUN: '0' },
      { ALLOW_LIVE_SEND: '1' },
      { SMTP_ALLOWED_HOST: INERT_HOST },
    ]) {
      const problems = mailPolicyProblems({
        mode: 'capture',
        host: '127.0.0.1',
        from: 'desk@alder.example.test',
        recipient: 'owner@alder.example.test',
        env: values,
      });
      assert.ok(problems.some((problem) => /live transport/.test(problem)), JSON.stringify(values));
    }

    assert.deepEqual(
      mailPolicyProblems({
        mode: 'capture',
        host: '127.0.0.1',
        from: 'desk@alder.example.test',
        recipient: 'owner@alder.example.test',
        env: {},
      }),
      [],
    );
  });

  test('refuses capture when smtp.json is configured', (t) => {
    const directory = initialized(t);
    writeSmtp(directory, { host: INERT_HOST, port: 465, username: 'desk', password: ephemeral() });
    assert.throws(() => loadBusinessRuntime(directory, 2525), /smtp\.json|configured|capture mode/i);
  });
});

describe('smtp mode configuration', () => {
  test('has no automatic live mode when the capture port is missing', (t) => {
    const directory = initialized(t, profile({ from: INERT_FROM }));
    assert.throws(() => loadBusinessRuntime(directory), /no mail mode configured/);
  });

  test('requires every live transport gate', () => {
    const base = { mode: 'smtp' as const, host: INERT_HOST, from: INERT_FROM, recipient: INERT_RECIPIENT };
    assert.ok(mailPolicyProblems({ ...base, env: {} }).some((problem) => /live transport/.test(problem)));
    for (const missing of Object.keys(INERT_LIVE_ENV)) {
      const env: Record<string, string> = { ...INERT_LIVE_ENV };
      delete env[missing];
      assert.ok(
        mailPolicyProblems({ ...base, env }).some((problem) => /live transport/.test(problem)),
        `missing ${missing}`,
      );
    }
  });

  test('rejects CI, a host mismatch and unsafe hosts', (t) => {
    const base = { mode: 'smtp' as const, host: INERT_HOST, from: INERT_FROM, recipient: INERT_RECIPIENT };
    assert.ok(
      mailPolicyProblems({ ...base, env: { ...INERT_LIVE_ENV, CI: '1' } }).some((problem) => /CI/.test(problem)),
    );
    assert.ok(
      mailPolicyProblems({
        ...base,
        env: { ...INERT_LIVE_ENV, SMTP_ALLOWED_HOST: 'mail.other.example.com' },
      }).some((problem) => /SMTP_ALLOWED_HOST/.test(problem)),
    );

    const directory = initialized(t);
    for (const host of ['127.0.0.1', 'localhost', 'smtp.alderpine.test', '10.0.0.5']) {
      writeSmtp(directory, { host, port: 465, username: 'desk', password: ephemeral() });
      assert.throws(() => loadBusinessRuntime(directory), /public hostname/, host);
    }
  });

  test('rejects a non-465 port, a .test sender and insecure or malformed smtp.json', (t) => {
    const directory = initialized(t, profile({ from: INERT_FROM }));

    writeSmtp(directory, { host: INERT_HOST, port: 25, username: 'desk', password: ephemeral() });
    assert.throws(() => loadBusinessRuntime(directory), /port must be 465/);

    writeSmtp(directory, { host: INERT_HOST, port: 465, username: 'desk', password: ephemeral() });
    chmodSync(join(directory, 'smtp.json'), 0o644);
    assert.throws(() => loadBusinessRuntime(directory), /insecure mode/);

    chmodSync(join(directory, 'smtp.json'), 0o600);
    writeSmtp(directory, { host: INERT_HOST, port: 465, username: 'desk' });
    assert.throws(() => loadBusinessRuntime(directory), /smtp\.json/);

    const testSender = initialized(t);
    writeSmtp(testSender, { host: INERT_HOST, port: 465, username: 'desk', password: ephemeral() });
    assert.throws(() => loadBusinessRuntime(testSender), /real domain/);
  });

  test('rejects explicit live configuration when capture flags are set', () => {
    const problems = mailPolicyProblems({
      mode: 'capture',
      host: '127.0.0.1',
      from: 'desk@alder.example.test',
      recipient: 'owner@alder.example.test',
      env: INERT_LIVE_ENV,
    });
    assert.ok(problems.some((problem) => /live transport/.test(problem)));
  });

  test('accepts smtp policy only when every gate is satisfied', () => {
    const base = { mode: 'smtp' as const, host: INERT_HOST, from: INERT_FROM, recipient: INERT_RECIPIENT };
    assert.deepEqual(mailPolicyProblems({ ...base, env: INERT_LIVE_ENV }), []);
    assert.ok(
      mailPolicyProblems({ ...base, env: { ...INERT_LIVE_ENV, CI: '1' } }).some((problem) => /CI/.test(problem)),
    );
    // No transport is constructed or invoked: this is policy data, not a mode.
  });
});

describe('resolveRecipient', () => {
  test('returns the persisted email only for the exact intake and consent', (t) => {
    const filename = seedDatabase(t, [
      ['int_first', envelope('first@alder.example.test')],
      ['int_business', envelope('owner@alder.example.test')],
    ]);
    assert.equal(resolveRecipient(filename, 'int_business', 'capture'), 'owner@alder.example.test');
    assert.equal(resolveRecipient(filename, 'int_first', 'capture'), 'first@alder.example.test');
  });

  test('refuses a missing intake or an injection-shaped id', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    assert.throws(() => resolveRecipient(filename, 'int_missing', 'capture'), /not found/);
    assert.throws(() => resolveRecipient(filename, "int_business' OR '1'='1", 'capture'), /invalid intake/);
    assert.throws(() => resolveRecipient(filename, '', 'capture'), /invalid intake/);
    assert.throws(() => resolveRecipient(filename, 'x'.repeat(201), 'capture'), /invalid intake/);
  });

  test('requires explicit consent before reading the email', (t) => {
    for (const raw of [
      envelope('owner@alder.example.test', false),
      envelope('owner@alder.example.test', 'true'),
      envelope('owner@alder.example.test', 1),
      envelope('owner@alder.example.test', null),
      { schema_version: '1.0', payload: { email: 'owner@alder.example.test' } },
    ]) {
      const filename = seedDatabase(t, [['int_business', raw]]);
      assert.throws(() => resolveRecipient(filename, 'int_business', 'capture'), /consent/);
    }
  });

  test('rejects a missing, malformed or unsafe email', (t) => {
    for (const email of [
      undefined,
      '',
      'owner',
      'owner@',
      '@alder.example.test',
      'owner@@alder.example.test',
      'owner@alder..test',
      'owner@alder.test\r\nBcc: victim@example.test',
      'own er@alder.example.test',
      `${'a'.repeat(65)}@alder.example.test`,
    ]) {
      const filename = seedDatabase(t, [['int_business', envelope(email)]]);
      assert.throws(() => resolveRecipient(filename, 'int_business', 'capture'), /address/);
    }
  });

  test('requires .test recipients for capture but not for smtp', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope(INERT_RECIPIENT)]]);
    assert.throws(() => resolveRecipient(filename, 'int_business', 'capture'), /\.test/);
    assert.equal(resolveRecipient(filename, 'int_business', 'smtp'), INERT_RECIPIENT);
  });

  test('rejects a malformed stored record and an unavailable database', (t) => {
    const filename = seedDatabase(t, [
      ['int_bad_json', '{'],
      ['int_array', '[]'],
      ['int_no_payload', JSON.stringify({ schema_version: '1.0' })],
    ]);
    for (const id of ['int_bad_json', 'int_array', 'int_no_payload']) {
      assert.throws(() => resolveRecipient(filename, id, 'capture'), /invalid/);
    }
    assert.throws(() => resolveRecipient(join(workspace(t), 'missing.sqlite'), 'int_x', 'capture'), /unavailable/);
  });
});

describe('createBusinessTransport', () => {
  test('validates capture settings at construction', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const { inner } = recorder();
    for (const override of [
      { host: '192.0.2.1' },
      { host: 'localhost' },
      { port: 80 },
      { from: INERT_FROM },
      { username: 'desk' },
      { password: ephemeral() },
    ]) {
      assert.throws(() => createBusinessTransport(captureSettings(filename, override), inner), /capture/);
    }
  });

  test('validates smtp settings at construction', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope(INERT_RECIPIENT)]]);
    const { inner } = recorder();
    for (const override of [
      { host: '127.0.0.1' },
      { host: 'smtp.alderpine.test' },
      { port: 25 },
      { username: undefined },
      { password: '' },
    ]) {
      assert.throws(() => createBusinessTransport(smtpSettings(filename, override), inner), /smtp/);
    }
  });

  test('passes one reconstructed job with no recipient or credential fields', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const { calls, inner } = recorder();
    const transport = createBusinessTransport(captureSettings(filename), inner);

    const attacker = ephemeral();
    const result = transport(job({
      to: `attacker-${attacker}@example.test`,
      recipient: `attacker-${attacker}@example.test`,
      cc: `attacker-${attacker}@example.test`,
      username: attacker,
      password: attacker,
      payload: { reply: 'Hello', html: '<b>Hello</b>', to: `attacker-${attacker}@example.test` },
    }));

    assert.equal(result, 'success');
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(calls[0]).sort(), ['destination', 'intake_id', 'mode', 'outbox_id', 'payload']);
    assert.deepEqual(calls[0], {
      outbox_id: 'out_00000000-0000-4000-8000-000000000001',
      intake_id: 'int_business',
      destination: 'smtp',
      mode: 'capture',
      payload: { reply: 'Hello' },
    });
  });

  test('rejects a wrong mode or destination before the transport', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const { calls, inner } = recorder();
    const transport = createBusinessTransport(captureSettings(filename), inner);

    assert.equal(transport(job({ mode: 'smtp' })), 'fatal');
    assert.equal(transport(job({ destination: 'simulator' })), 'fatal');
    assert.equal(transport(job({ destination: 'smtp2' })), 'fatal');
    assert.equal(calls.length, 0);
  });

  test('rejects malformed jobs before the transport', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const { calls, inner } = recorder();
    const transport = createBusinessTransport(captureSettings(filename), inner);

    for (const bad of [
      null,
      'job',
      job({ outbox_id: '' }),
      job({ outbox_id: 'x\r\ny' }),
      job({ intake_id: '' }),
      job({ intake_id: 42 }),
      job({ payload: null }),
      job({ payload: { reply: 42 } }),
      job({ payload: { reply: 'x'.repeat(64 * 1024 + 1) } }),
    ]) {
      assert.equal(transport(bad), 'fatal');
    }
    assert.equal(calls.length, 0);
  });

  test('re-checks capture recipient and consent at send time', (t) => {
    const { calls, inner } = recorder();
    const good = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const realRecipient = seedDatabase(t, [['int_business', envelope(INERT_RECIPIENT)]]);
    const noConsent = seedDatabase(t, [['int_business', envelope('owner@alder.example.test', false)]]);

    assert.equal(createBusinessTransport(captureSettings(good), inner)(job()), 'success');
    assert.equal(createBusinessTransport(captureSettings(realRecipient), inner)(job()), 'fatal');
    assert.equal(createBusinessTransport(captureSettings(noConsent), inner)(job()), 'fatal');
    assert.equal(calls.length, 1, 'only the one valid capture reached the transport');
  });

  test('never invokes the transport for an unavailable database', (t) => {
    const { calls, inner } = recorder();
    const transport = createBusinessTransport(captureSettings(join(workspace(t), 'missing.sqlite')), inner);
    assert.equal(transport(job()), 'fatal');
    assert.equal(calls.length, 0);
  });

  test('maps thrown or unknown transport outcomes to timeout, never retryable', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const thrown = createBusinessTransport(captureSettings(filename), () => {
      throw new Error('ambiguous');
    });
    assert.equal(thrown(job()), 'timeout');

    const unknown = createBusinessTransport(captureSettings(filename), () => 'sent' as any);
    assert.equal(unknown(job()), 'timeout');

    for (const result of ['success', 'retryable', 'fatal', 'timeout'] as const) {
      const transport = createBusinessTransport(captureSettings(filename), () => result);
      assert.equal(transport(job()), result);
    }
  });

  test('smtp calls fail closed without the live gates or a real recipient', (t) => {
    const { calls, inner } = recorder();
    const testRecipient = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const transport = createBusinessTransport(smtpSettings(testRecipient), inner);
    const smtpJob = job({ mode: 'smtp' });

    // The ambient environment is never altered. Whatever it holds, a .test
    // recipient can never be a live recipient, so this fails closed.
    assert.equal(transport(smtpJob), 'fatal');
    assert.equal(calls.length, 0);

    const base = { mode: 'smtp' as const, host: INERT_HOST, from: INERT_FROM, recipient: INERT_RECIPIENT };
    assert.ok(mailPolicyProblems({ ...base, env: {} }).some((problem) => /live transport/.test(problem)));
    assert.ok(
      mailPolicyProblems({
        ...base,
        env: { ...INERT_LIVE_ENV, SMTP_ALLOWED_HOST: 'mail.other.example.com' },
      }).some((problem) => /SMTP_ALLOWED_HOST/.test(problem)),
    );
    assert.ok(
      mailPolicyProblems({ ...base, env: { ...INERT_LIVE_ENV, CI: '1' } }).some((problem) => /CI/.test(problem)),
    );
  });

  test('does not mutate the environment', (t) => {
    const filename = seedDatabase(t, [['int_business', envelope('owner@alder.example.test')]]);
    const { inner } = recorder();
    const before = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
    createBusinessTransport(captureSettings(filename), inner)(job());
    for (const key of ENV_KEYS) assert.equal(process.env[key], before.get(key));
  });
});
