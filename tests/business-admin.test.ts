// Staff administration is a data operation, not a mail operation. These tests
// prove an authorised staff process can operate a live-mode deployment
// offline, with no SMTP settings, transport or capability, while the existing
// database identity and mode stay independently bound. Every directory is an
// ephemeral private temp directory, every record is synthetic and the only
// transport is inert.
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initBusiness } from '../src/business-runtime.ts';
import * as runtimeModule from '../src/business-runtime.ts';
import { validateBusiness } from '../src/business.ts';
import { createRelay } from '../src/state.ts';
import * as operator from '../src/operator.ts';
import { runCli } from '../scripts/business.ts';

// The capability under test is added by this change; the cast keeps the red
// run a real assertion failure instead of a module import failure.
const loadStaffRuntime = (runtimeModule as any).loadStaffRuntime as (
  directory: string,
  mode: 'capture' | 'smtp',
) => {
  business: { id: string };
  mailMode: 'capture' | 'smtp';
  filename: string;
  signingKey: Buffer;
  secret: Buffer;
  readKey: Buffer;
  transport: (job: unknown) => string;
};

// Offline staff environment: no live flag, no SMTP host and no credential.
const OFFLINE_ENV = Object.freeze({ TEST_MODE: '1', DRY_RUN: '1', ALLOW_LIVE_SEND: '0' });

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-business-admin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function profile(): Record<string, unknown> {
  return {
    id: 'alder-pine',
    name: 'Alder & Pine Home Services',
    from: 'desk@alder.example.test',
    subject: "We've received your enquiry",
    services: {
      general: { label: 'General enquiry', queue: 'general', review: false },
    },
    dedupeWindowMinutes: 30,
  };
}

function initialized(t: TestContext): string {
  const root = workspace(t);
  const source = join(root, 'trusted-profile.json');
  writeFileSync(source, JSON.stringify(profile()), { mode: 0o600 });
  const directory = join(root, 'private');
  initBusiness(directory, source);
  return directory;
}

function signingKey(directory: string): Buffer {
  const value = JSON.parse(readFileSync(join(directory, 'keys.json'), 'utf8'));
  return Buffer.from(value.signingKey, 'hex');
}

// Pin a synthetic database identity with the real relay and an injected fake
// transport. The transport is never invoked.
function pinDatabase(directory: string, mailMode: 'capture' | 'smtp'): void {
  const business = validateBusiness(JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8')));
  const relay = createRelay({
    business,
    mailMode,
    filename: join(directory, 'relay.sqlite'),
    transport: () => 'success',
    signingKey: signingKey(directory),
  });
  relay.close();
  chmodSync(join(directory, 'relay.sqlite'), 0o600);
}

function recorder(): { lines: string[]; log: (line: string) => void; error: (line: string) => void } {
  const lines: string[] = [];
  return { lines, log: (line) => lines.push(line), error: (line) => lines.push(line) };
}

describe('loadStaffRuntime', () => {
  test('opens live-mode data offline with an inert transport and no smtp.json', (t) => {
    const directory = initialized(t);
    pinDatabase(directory, 'smtp');
    assert.equal(existsSync(join(directory, 'smtp.json')), false);

    const runtime = loadStaffRuntime(directory, 'smtp');
    assert.equal(runtime.mailMode, 'smtp');
    assert.equal(runtime.filename, join(realpathSync(directory), 'relay.sqlite'));
    assert.equal(typeof runtime.transport, 'function');
    assert.throws(() => runtime.transport({}), /no mail transport/);

    const relay = createRelay({ ...runtime });
    try {
      assert.deepEqual(operator.listWork(relay), []);
    } finally {
      relay.close();
    }
    assert.equal(existsSync(join(directory, 'smtp.json')), false);
  });

  test('refuses a directory without an existing database and creates nothing', (t) => {
    const directory = initialized(t);
    assert.throws(() => loadStaffRuntime(directory, 'capture'), /relay\.sqlite/);
    assert.equal(existsSync(join(directory, 'relay.sqlite')), false);
  });

  test('rejects a mode change against the pinned identity', (t) => {
    const directory = initialized(t);
    pinDatabase(directory, 'capture');
    const runtime = loadStaffRuntime(directory, 'smtp');
    assert.throws(() => createRelay({ ...runtime }), /business_mail_mode_mismatch/);
  });

  test('rejects a database copied from a different directory', (t) => {
    const source = initialized(t);
    pinDatabase(source, 'capture');
    const other = initialized(t);
    cpSync(join(source, 'relay.sqlite'), join(other, 'relay.sqlite'));
    chmodSync(join(other, 'relay.sqlite'), 0o600);
    const runtime = loadStaffRuntime(other, 'capture');
    assert.throws(() => createRelay({ ...runtime }), /business_signing_key_mismatch/);
  });
});

describe('staff commands', () => {
  test('list on a live-mode deployment runs offline with no SMTP settings', async (t) => {
    const directory = initialized(t);
    pinDatabase(directory, 'smtp');
    const out = recorder();
    const code = await runCli(['list', directory, '--smtp'], {
      deps: {
        env: { ...OFFLINE_ENV },
        log: out.log,
        error: out.error,
        createRelay: (options: Record<string, unknown>) => createRelay(options as any),
        loadOperator: async () => operator,
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.lines[0]), []);
    assert.equal(existsSync(join(directory, 'smtp.json')), false);
  });

  test('a staff command never creates a database for a typo directory', async (t) => {
    const directory = initialized(t);
    const out = recorder();
    const code = await runCli(['list', directory], {
      deps: { env: { ...OFFLINE_ENV }, log: out.log, error: out.error },
    });
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(out.lines[0]), { error: 'COMMAND_FAILED' });
    assert.equal(existsSync(join(directory, 'relay.sqlite')), false);
  });

  test('a missing staff directory is not created and never opens a delivery runtime', async (t) => {
    const root = workspace(t);
    const missing = join(root, 'missing');
    const out = recorder();
    let deliveryLoads = 0;
    let relayStarts = 0;
    const code = await runCli(['list', missing], {
      deps: {
        env: { ...OFFLINE_ENV },
        log: out.log,
        error: out.error,
        // The matching staff seam is real; the delivery loader is a trap that
        // the old filesystem fallback would have reached on the missing path.
        loadStaffRuntime: async (directory: string, mode: 'capture' | 'smtp') =>
          loadStaffRuntime(directory, mode),
        loadRuntime: async () => {
          deliveryLoads += 1;
          return { mailMode: 'capture', transport: () => 'success' };
        },
        createRelay: () => {
          relayStarts += 1;
          return { close: () => {} };
        },
        loadOperator: async () => ({ listWork: () => [] }),
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(out.lines[0]), { error: 'COMMAND_FAILED' });
    assert.equal(existsSync(missing), false);
    assert.equal(deliveryLoads, 0);
    assert.equal(relayStarts, 0);
  });

  test('capture staff list keeps working on the real relay', async (t) => {
    const directory = initialized(t);
    pinDatabase(directory, 'capture');
    const out = recorder();
    const code = await runCli(['list', directory], {
      deps: { env: { ...OFFLINE_ENV }, log: out.log, error: out.error },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.lines[0]), []);
  });
});
