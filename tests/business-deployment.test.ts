// End-to-end public regression for the signed single-business service.
//
// The real CLI serves the real relay core over loopback with persistent
// SQLite, and mail leaves through the real SMTP adapter into the isolated
// loopback test inbox. No module is mocked. Synthetic .test data only, no
// live flags, no SMTP configuration and no approval command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readInbox } from '../scripts/test_inbox.mjs';
import { submitEnquiry, WebsiteAdapterError } from '../src/adapters/website.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI = join(ROOT, 'scripts', 'business.ts');
const PROFILE = join(ROOT, 'config', 'north-studio.json');
const RELAY_PORT = 15861;

const READY_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;
const MAIL_TIMEOUT_MS = 20_000;
const HOLD_WINDOW_MS = 2_500;

// A fixed, minimal environment: no SMTP settings, no live flags, no inherited
// credentials. PATH is the only inherited search path and DEVELOPER_DIR is the
// only allowlisted toolchain hint (macOS Command Line Tools), because the SMTP
// adapter runs python3. TEST_MODE/DRY_RUN stay at their safe values throughout.
const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const COMMAND_LINE_TOOLS = '/Library/Developer/CommandLineTools';
const developerDir =
  process.env.DEVELOPER_DIR ??
  (process.platform === 'darwin' && existsSync(COMMAND_LINE_TOOLS)
    ? COMMAND_LINE_TOOLS
    : undefined);

const ENV: Record<string, string> = {
  PATH: process.env.PATH ?? SAFE_PATH,
  ...(developerDir === undefined ? {} : { DEVELOPER_DIR: developerDir }),
  TEST_MODE: '1',
  DRY_RUN: '1',
  ALLOW_LIVE_SEND: '0',
  ALLOW_REAL_MODEL: '0',
};

interface Run {
  child: ChildProcess;
  exited: Promise<[number | null, string | null]>;
  output(): string;
  errors(): string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref();
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function launch(args: string[]): Run {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    errors += chunk;
  });
  return {
    child,
    exited: once(child, 'exit') as Promise<[number | null, string | null]>,
    output: () => output,
    errors: () => errors,
  };
}

// Only the process this test started is ever signalled.
async function stop(run: Run): Promise<void> {
  if (run.child.exitCode !== null || run.child.signalCode !== null) {
    await run.exited.catch(() => {});
    return;
  }
  run.child.kill('SIGTERM');
  const outcome = await Promise.race([
    run.exited.then(() => 'exited' as const),
    delay(STOP_TIMEOUT_MS).then(() => 'timeout' as const),
  ]);
  if (outcome === 'timeout') {
    run.child.kill('SIGKILL');
    await run.exited.catch(() => {});
  }
}

async function runOnce(args: string[]): Promise<{ code: number | null; out: string }> {
  const run = launch(args);
  try {
    const [code] = await withTimeout(run.exited, COMMAND_TIMEOUT_MS, 'command timed out');
    return { code, out: run.output() };
  } finally {
    await stop(run);
  }
}

async function waitForReady(run: Run): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error('service exited before it was ready');
    }
    const line = run.output().split('\n').find((entry) => entry.includes('"ready":true'));
    if (line) {
      const ready = JSON.parse(line);
      assert.equal(ready.service, 'relay');
      return;
    }
    await delay(50);
  }
  throw new Error('service was not ready within the bounded timeout');
}

async function waitForMail(directory: string, count: number, timeoutMs: number): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await readInbox(directory).catch(() => []);
    if (messages.length >= count) return messages;
    await delay(100);
  }
  throw new Error('captured mail did not arrive within the bounded timeout');
}

async function listWork(office: string): Promise<any[]> {
  const result = await runOnce(['list', office]);
  assert.equal(result.code, 0);
  const work = JSON.parse(result.out.trim());
  assert.ok(Array.isArray(work));
  return work;
}

function enquiry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+447700900101',
    source: 'website_form',
    service_type: 'portrait_session',
    message: 'I would like to book a portrait session next month.',
    consent: true,
    ...overrides,
  };
}

async function rejectsWithCode(code: string, action: Promise<unknown>): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof WebsiteAdapterError);
    assert.equal(error.code, code);
    return true;
  });
}

test(
  'signed business service: capture mail, review hold, restart replay and conflict',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'intake-business-e2e-'));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const office = join(root, 'office');
    const mailDirectory = join(office, 'mail');

    const init = await runOnce(['init', office, PROFILE]);
    assert.equal(init.code, 0);

    // The generated signing material is read silently and never printed.
    const keys = JSON.parse(await readFile(join(office, 'keys.json'), 'utf8')) as Record<string, string>;
    const secret = Buffer.from(keys.secret, 'hex');
    assert.equal(secret.length, 32);

    let service: Run | undefined;
    try {
      service = launch(['serve', office]);
      await waitForReady(service);

      const options = { port: RELAY_PORT, secret, timeoutMs: 10_000 };

      // Each negative request must leave no work item and no captured mail.
      await rejectsWithCode(
        'UNAVAILABLE',
        submitEnquiry({ ...options, secret: Buffer.alloc(32, 1) }, randomUUID(), enquiry()),
      );
      await rejectsWithCode(
        'VALIDATION_FAILED',
        submitEnquiry(options, randomUUID(), enquiry({ consent: false })),
      );
      await rejectsWithCode(
        'VALIDATION_FAILED',
        submitEnquiry(options, randomUUID(), enquiry({ service_type: 'window_cleaning' })),
      );
      assert.deepEqual(await listWork(office), []);
      assert.deepEqual(await readInbox(mailDirectory), []);

      // A routine service is delivered by the real adapter into the inbox.
      const firstId = randomUUID();
      const first = await submitEnquiry(options, firstId, enquiry());
      assert.equal(first.duplicate, false);
      assert.ok(first.intake_id.startsWith('int_'));

      // The same content under a different UUID is a duplicate: same intake,
      // no second delivery.
      const duplicate = await submitEnquiry(options, randomUUID(), enquiry());
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.intake_id, first.intake_id);

      // A new pricing question must wait for a human, not be mailed.
      const quote = await submitEnquiry(
        options,
        randomUUID(),
        enquiry({
          name: 'Sam Lee',
          email: 'sam.lee@example.test',
          phone: '+447700900102',
          service_type: 'print_quote',
          message: 'Our budget is around 200 pounds for a print quote.',
        }),
      );
      assert.equal(quote.duplicate, false);
      assert.equal(quote.status, 'AWAITING_APPROVAL');

      const mail = await waitForMail(mailDirectory, 1, MAIL_TIMEOUT_MS);
      assert.equal(mail.length, 1);
      const confirmation = mail[0];
      assert.equal(confirmation.to, 'jordan.miles@example.test');
      assert.ok(confirmation.messageId.length > 0);
      assert.match(confirmation.from, /studio@north\.example\.test/);
      assert.equal(confirmation.subject, 'Thanks for your enquiry');
      assert.match(confirmation.body, /North Studio/);
      assert.match(confirmation.body, /portrait session/i);
      assert.doesNotMatch(`${confirmation.from}\n${confirmation.subject}\n${confirmation.body}`, /alder/i);

      // The booking task stays listed after its acknowledgement, and the
      // pricing request is retained awaiting review: exactly two task ids.
      const work = await listWork(office);
      assert.equal(work.length, 2);
      assert.deepEqual(
        new Set(work.map((row) => row.intake_id)),
        new Set([first.intake_id, quote.intake_id]),
      );
      const booking = work.find((row) => row.intake_id === first.intake_id);
      assert.equal(booking?.queue, 'bookings');
      const awaiting = work.find((row) => row.intake_id === quote.intake_id);
      assert.equal(awaiting?.status, 'AWAITING_APPROVAL');

      // Graceful stop, then restart on the same private database.
      await stop(service);
      service = launch(['serve', office]);
      await waitForReady(service);

      const replay = await submitEnquiry(options, firstId, enquiry());
      assert.equal(replay.duplicate, true);
      assert.equal(replay.intake_id, first.intake_id);

      await rejectsWithCode(
        'IDENTITY_CONFLICT',
        submitEnquiry(options, firstId, enquiry({ message: 'A different portrait request.' })),
      );

      // No further mail, and the review hold survives the restart and the
      // dispatch loop: nothing was approved by this test.
      const after = await waitForMail(mailDirectory, 1, MAIL_TIMEOUT_MS);
      assert.equal(after.length, 1);
      const held = await listWork(office);
      assert.equal(held.length, 2);
      const stillHeld = held.find((row) => row.intake_id === quote.intake_id);
      assert.equal(stillHeld?.status, 'AWAITING_APPROVAL');

      await delay(HOLD_WINDOW_MS);
      const stable = await listWork(office);
      assert.equal(stable.find((row) => row.intake_id === quote.intake_id)?.status, 'AWAITING_APPROVAL');
      assert.equal((await readInbox(mailDirectory)).length, 1);
    } finally {
      if (service) await stop(service);
    }
  },
);
