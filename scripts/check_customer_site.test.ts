// Independent black-box acceptance test for the optional customer site.
//
// Invoked separately because it uses fixed loopback ports:
//   node --test scripts/check_customer_site.test.ts
//
// Nothing is mocked: the real CLI initialises and serves the private office,
// the real customer-site launcher serves the browser surface, the public
// POST /enquiry travels through the signed private request into the SQLite
// queue, and mail leaves through the real SMTP adapter into the isolated
// loopback capture inbox. Synthetic .test data only; no live flags, no SMTP
// configuration, no approval and no CRM command.
//
// Written without TypeScript-only syntax so `node --check` can parse it
// offline; it still runs as a .ts file under node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readInbox } from './test_inbox.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const CLI = join(ROOT, 'scripts', 'business.ts');
const SITE = join(ROOT, 'scripts', 'customer-site.ts');
const PROFILE = join(ROOT, 'config', 'north-studio.json');

// Fixed loopback ports are part of the deployment contract.
const RELAY_PORT = 15861;
const SITE_PORT = 15864;
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;
const SITE_ORIGIN = `http://127.0.0.1:${SITE_PORT}`;
const SITE_URL = `${SITE_ORIGIN}/`;

const READY_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;
const MAIL_TIMEOUT_MS = 20_000;
const HOLD_WINDOW_MS = 2_500;
const REQUEST_TIMEOUT_MS = 5_000;

// A fixed, minimal environment: no inherited credentials or SMTP settings.
// TEST_MODE/DRY_RUN stay at their safe values and the live-send flag is off for
// the whole run. DEVELOPER_DIR is the only preserved toolchain hint because the
// SMTP adapter starts python3 on macOS.
const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const COMMAND_LINE_TOOLS = '/Library/Developer/CommandLineTools';
const developerDir =
  process.env.DEVELOPER_DIR ??
  (process.platform === 'darwin' && existsSync(COMMAND_LINE_TOOLS) ? COMMAND_LINE_TOOLS : undefined);

const ENV = {
  PATH: process.env.PATH ?? SAFE_PATH,
  ...(developerDir === undefined ? {} : { DEVELOPER_DIR: developerDir }),
  TEST_MODE: '1',
  DRY_RUN: '1',
  ALLOW_LIVE_SEND: '0',
  ALLOW_REAL_MODEL: '0',
};

function delay(ms) {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref();
  });
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function launch(entry, args) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: ROOT,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    output += chunk;
  });
  // Drain diagnostics, but keep them out of the output used for readiness.
  child.stderr?.on('data', () => {});
  return { child, exited: once(child, 'exit'), output: () => output };
}

// Only the process this test started is ever signalled.
async function stop(run) {
  if (run.child.exitCode !== null || run.child.signalCode !== null) {
    await run.exited.catch(() => {});
    return;
  }
  run.child.kill('SIGTERM');
  const outcome = await Promise.race([
    run.exited.then(() => 'exited'),
    delay(STOP_TIMEOUT_MS).then(() => 'timeout'),
  ]);
  if (outcome === 'timeout') {
    run.child.kill('SIGKILL');
    await run.exited.catch(() => {});
  }
}

async function runOnce(entry, args) {
  const run = launch(entry, args);
  try {
    const [code] = await withTimeout(run.exited, COMMAND_TIMEOUT_MS, 'command timed out');
    return { code, out: run.output() };
  } finally {
    await stop(run);
  }
}

// Ready means our own child printed the readiness JSON with the exact URL.
// A foreign listener on the fixed port cannot satisfy this, and a child that
// exits first is reported as the port being busy or the startup failing.
async function waitForReady(run, url) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error(`service exited before ready on ${url}: unexpected port busy or startup failure`);
    }
    for (const line of run.output().split('\n')) {
      if (!line.includes('"ready":true')) continue;
      let ready;
      try {
        ready = JSON.parse(line);
      } catch {
        continue; // A partially written line is retried on the next poll.
      }
      assert.equal(ready.ready, true);
      assert.equal(ready.url, url);
      return;
    }
    await delay(50);
  }
  throw new Error(`service was not ready at ${url} within the bounded timeout`);
}

async function waitForMail(directory, count, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await readInbox(directory).catch(() => []);
    if (messages.length >= count) return messages;
    await delay(100);
  }
  throw new Error('captured mail did not arrive within the bounded timeout');
}

async function listWork(office) {
  const result = await runOnce(CLI, ['list', office]);
  assert.equal(result.code, 0);
  const work = JSON.parse(result.out.trim());
  assert.ok(Array.isArray(work));
  return work;
}

// Every local request is bounded to five seconds.
function local(method, path, body, origin) {
  return new Promise((resolveReply, reject) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: SITE_PORT,
        path,
        method,
        headers: {
          connection: 'close',
          ...(text === ''
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }),
          ...(origin === undefined ? {} : { origin }),
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        response.on('error', reject);
        response.on('end', () => {
          const received = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = JSON.parse(received);
          } catch {
            parsed = undefined;
          }
          resolveReply({ status: response.statusCode ?? 0, text: received, body: parsed });
        });
      },
    );
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('request timed out')));
    request.on('error', reject);
    request.end(text);
  });
}

function payload(overrides = {}) {
  return {
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+44 7700 900101',
    service_type: 'portrait_session',
    urgency: 'normal',
    message: 'I would like to book a portrait session next month.',
    consent: true,
    ...overrides,
  };
}

function enquiry(requestId, overrides = {}) {
  return { requestId, payload: payload(overrides) };
}

test(
  'customer site: brand redaction, validation, signed intake, duplicate and held quote',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'intake-customer-site-'));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const office = join(root, 'office');
    const mailDirectory = join(office, 'mail');

    const init = await runOnce(CLI, ['init', office, PROFILE]);
    assert.equal(init.code, 0);

    let relay;
    let site;
    try {
      relay = launch(CLI, ['serve', office]);
      await waitForReady(relay, RELAY_URL);

      site = launch(SITE, [office]);
      await waitForReady(site, SITE_URL);

      // The browser surface gets only the customer-safe brand: no queue,
      // routing, sender, review flag, key or staff field.
      const brand = await local('GET', '/brand');
      assert.equal(brand.status, 200);
      assert.deepEqual(brand.body, {
        name: 'North Studio',
        services: [
          { id: 'portrait_session', label: 'Portrait session' },
          { id: 'print_quote', label: 'Print quote' },
        ],
      });
      assert.doesNotMatch(
        brand.text,
        /queue|review|bookings|quotes|north\.example\.test|secret|signing|token/i,
      );

      assert.deepEqual(await listWork(office), []);
      assert.deepEqual(await readInbox(mailDirectory), []);

      // Consent must be a real boolean true, and the origin must be exactly
      // this local origin. Neither rejection may create work or mail.
      const noConsent = await local('POST', '/enquiry', enquiry(randomUUID(), { consent: false }), SITE_ORIGIN);
      assert.equal(noConsent.status, 400);
      assert.deepEqual(noConsent.body, { received: false });

      const crossOrigin = await local(
        'POST',
        '/enquiry',
        enquiry(randomUUID()),
        'https://customer.example.test',
      );
      assert.equal(crossOrigin.status, 400);
      assert.deepEqual(crossOrigin.body, { received: false });

      assert.deepEqual(await listWork(office), []);
      assert.deepEqual(await readInbox(mailDirectory), []);

      // One accepted enquiry: 202 only after the signed private request was
      // queued, with no internal fields in the reply.
      const portraitId = randomUUID();
      const portrait = enquiry(portraitId);
      const accepted = await local('POST', '/enquiry', portrait, SITE_ORIGIN);
      assert.equal(accepted.status, 202);
      assert.deepEqual(accepted.body, { received: true });

      // The stable request id is a retry, not a second job: still exactly 202.
      const duplicate = await local('POST', '/enquiry', portrait, SITE_ORIGIN);
      assert.equal(duplicate.status, 202);
      assert.deepEqual(duplicate.body, { received: true });

      // A changed payload under the same request id is a conflict, reported
      // without internal detail.
      const conflict = await local(
        'POST',
        '/enquiry',
        enquiry(portraitId, { message: 'A different portrait request.' }),
        SITE_ORIGIN,
      );
      assert.equal(conflict.status, 409);
      assert.deepEqual(conflict.body, { received: false });

      // The real adapter delivered one acknowledgement into the capture inbox.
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

      // A pricing question is a second job held for review, never mailed.
      const quote = await local(
        'POST',
        '/enquiry',
        enquiry(randomUUID(), {
          name: 'Sam Lee',
          email: 'sam.lee@example.test',
          phone: '+447700900102',
          service_type: 'print_quote',
          message: 'Our budget is around 200 pounds for a print quote.',
        }),
        SITE_ORIGIN,
      );
      assert.equal(quote.status, 202);
      assert.deepEqual(quote.body, { received: true });

      await delay(HOLD_WINDOW_MS);
      assert.equal((await readInbox(mailDirectory)).length, 1);

      const work = await listWork(office);
      assert.equal(work.length, 2);
      const awaiting = work.filter((row) => row.status === 'AWAITING_APPROVAL');
      assert.equal(awaiting.length, 1);
      // Protected review always takes precedence over the ordinary service queue.
      assert.equal(awaiting[0].queue, 'quote_approval');
      assert.equal(work.find((item) => item.status === 'SMTP_ACCEPTED')?.queue, 'bookings');
    } finally {
      // Every child this test owns is stopped, in dependency order, even when
      // an assertion above failed.
      if (site) await stop(site);
      if (relay) await stop(relay);
    }

    // No approval ran and no CRM sync exists: the held job is still pending
    // and the CRM table stayed empty.
    const database = new DatabaseSync(join(office, 'relay.sqlite'), { readOnly: true });
    try {
      const held = database
        .prepare("SELECT COUNT(*) AS count FROM intake_events WHERE status = 'AWAITING_APPROVAL'")
        .get();
      assert.equal(Number(held.count), 1);
      const crm = database.prepare('SELECT COUNT(*) AS count FROM crm_sync').get();
      assert.equal(Number(crm.count), 0);
    } finally {
      database.close();
    }
  },
);
