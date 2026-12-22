// Behaviour specification for the serve dispatch worker.
// The worker is a separate trusted thread: it opens the same private SQLite
// runtime and drains due work while the main thread stays responsive. Every
// case is synthetic and local: a temporary private directory, an ephemeral
// loopback SMTP stub and .test addresses only.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as businessModule from '../scripts/business.ts';
import { CliError, dispatchWorkerEnvironment, runCli } from '../scripts/business.ts';
import { initBusiness, loadBusinessRuntime } from '../src/business-runtime.ts';
import { createRelay } from '../src/state.ts';

const PROFILE = {
  id: 'alder-pine-dispatch',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: 'We have received your enquiry',
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
  },
  dedupeWindowMinutes: 60,
};

// The worker API is new. Gate each behaviour on an explicit assertion so the
// red transcript names the missing behaviour instead of an import crash.
function workerStarter(): any {
  const start = (businessModule as any).startDispatchWorker;
  assert.equal(typeof start, 'function', 'startDispatchWorker is exported');
  return start;
}

// Every stub wait is bounded: a failed handshake rejects instead of leaving a
// listener behind, and the timer is cleared so no rejected timer leaks.
function within<T>(promise: Promise<T>, ms = 6000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stub wait timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

test('dispatchWorkerEnvironment forwards DEVELOPER_DIR and excludes unknown values', () => {
  const env = dispatchWorkerEnvironment(
    {
      PATH: '/synthetic/bin',
      DEVELOPER_DIR: '/Library/Developer/CommandLineTools',
      SMTP_ALLOWED_HOST: 'mail.example.test',
      SMTP_PASSWORD: 'synthetic-secret',
      UNKNOWN_SETTING: 'ignored',
    },
    false,
  );
  assert.deepEqual(env, {
    PATH: '/synthetic/bin',
    DEVELOPER_DIR: '/Library/Developer/CommandLineTools',
  });
});

function workspace(t: TestContext): string {
  const parent = mkdtempSync(join(tmpdir(), 'ir-worker-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function initialized(t: TestContext): string {
  const parent = workspace(t);
  const profile = join(parent, 'profile.json');
  writeFileSync(profile, JSON.stringify(PROFILE), { mode: 0o600 });
  const directory = join(parent, 'business');
  initBusiness(directory, profile);
  return directory;
}

interface Stub {
  port: number;
  connected: Promise<void>;
  accepted: Promise<void>;
  close(): Promise<void>;
}

// One inert loopback SMTP peer. It delays only the greeting, which is exactly
// the blocking handshake the worker must absorb for the main thread.
async function slowSmtpStub(delayMs: number): Promise<Stub> {
  const sockets = new Set<Socket>();
  let markConnected: () => void = () => {};
  let markAccepted: () => void = () => {};
  const connected = new Promise<void>((resolve) => (markConnected = resolve));
  const accepted = new Promise<void>((resolve) => (markAccepted = resolve));
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    console.error('STUB connected');
    markConnected();
    socket.setEncoding('utf8');
    let buffer = '';
    let dataMode = false;
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const greeting = setTimeout(() => socket.write('220 synthetic.test ESMTP\r\n'), delayMs);
    socket.on('close', () => clearTimeout(greeting));
    socket.on('data', (chunk: string) => {
      console.error('STUB DATA', JSON.stringify(chunk.slice(0, 120)));
      buffer += chunk;
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          dataMode = false;
          socket.write('250 accepted\r\n');
          markAccepted();
          continue;
        }
        const newline = buffer.indexOf('\r\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 synthetic.test\r\n');
        else if (verb === 'MAIL' || verb === 'RCPT') socket.write('250 ok\r\n');
        else if (verb === 'DATA') {
          dataMode = true;
          socket.write('354 send\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    connected,
    accepted,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Queue one synthetic enquiry through the real relay, then close the seeding
// handle so only the worker owns the database when it starts.
function seedQueued(directory: string, capturePort: number): string {
  const runtime = loadBusinessRuntime(directory, capturePort);
  const relay = createRelay({ ...runtime });
  try {
    const envelope = JSON.parse(
      readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8'),
    );
    envelope.event_id = 'evt-worker-1';
    envelope.correlation_id = 'corr-worker-1';
    envelope.idempotency_key = 'website_form:worker-1';
    envelope.payload.email = 'worker1@example.test';
    envelope.payload.consent = true;
    envelope.payload.service_type = 'boiler_repair';
    const received = relay.receive(envelope);
    if (received.status === 'AWAITING_APPROVAL') {
      const decided = relay.decide(received.intake_id, received.approval_token, 'approved');
      assert.equal(decided.status, 'DELIVERY_QUEUED');
    } else {
      assert.equal(received.status, 'DELIVERY_QUEUED');
    }
    return received.intake_id;
  } finally {
    relay.close();
  }
  // The relay creates the database; the private runtime requires mode 0600.
}

function privateDatabase(directory: string): string {
  const filename = join(directory, 'relay.sqlite');
  chmodSync(filename, 0o600);
  return filename;
}

async function waitForStatus(filename: string, intakeId: string, expected: string): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000;');
      const row = db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(intakeId) as any;
      if (row?.status === expected) return String(row.status);
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('status timeout');
}

function fakeRuntime(): Record<string, any> {
  return {
    business: { id: 'alder-pine', name: 'Alder & Pine Home Services' },
    mailMode: 'capture',
    filename: '/abs/business/relay.sqlite',
    signingKey: Buffer.alloc(32, 1),
    secret: Buffer.alloc(32, 2),
    readKey: Buffer.alloc(32, 3),
    transport: () => 'success',
  };
}

function fakeInbox(): Record<string, any> {
  return {
    port: 45999,
    child: { exitCode: null, signalCode: null, kill: () => true },
    exited: new Promise(() => {}),
    stop: async () => {},
  };
}

test('serve uses the injected worker, marks dispatch worker-only and logs ready only after it opens', async () => {
  const controller = new AbortController();
  const lines: string[] = [];
  let relayOptions: any;
  let workerOptions: any;
  let operatorLoaded = 0;
  let resolveExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => (resolveExit = resolve));
  const code = await runCli(['serve', '/abs/business'], {
    signal: controller.signal,
    deps: {
      env: {},
      now: () => 0,
      sleep: async () => {
        throw new Error('stop');
      },
      log: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
      loadRuntime: async () => fakeRuntime(),
      startCapture: async () => fakeInbox(),
      startRelay: async (options: any) => {
        relayOptions = options;
        return { relay: {}, url: 'http://127.0.0.1:15861', close: async () => {} };
      },
      loadOperator: async () => {
        operatorLoaded += 1;
        return { dispatchDue: async () => ({ checked: 0, accepted: 0, unknown: 0, failed: 0 }) };
      },
      startDispatchWorker: async (options: any) => {
        workerOptions = options;
        assert.deepEqual(lines, [], 'ready is not logged before the worker opens');
        setTimeout(() => controller.abort(), 0);
        return { exited, stop: async () => resolveExit() };
      },
    },
  });
  assert.equal(code, 0);
  assert.equal(relayOptions.dispatchOnlyInWorker, true);
  assert.equal(relayOptions.port, 15861);
  assert.equal(workerOptions.directory, '/abs/business');
  assert.equal(workerOptions.capturePort, 45999);
  assert.equal(operatorLoaded, 0, 'the main thread never runs the dispatcher when a worker is injected');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"ready":true/);
});

test('staff commands never start the dispatch worker', async () => {
  let started = 0;
  const code = await runCli(['list', '/abs/business'], {
    deps: {
      env: {},
      now: () => 0,
      sleep: async () => {},
      log: () => {},
      error: () => {},
      loadRuntime: async () => fakeRuntime(),
      loadOperator: async () => ({ listWork: () => ({ items: [] }) }),
      createRelay: () => ({ close: () => {} }),
      startDispatchWorker: async () => {
        started += 1;
        throw new Error('must not start');
      },
    },
  });
  assert.equal(code, 0);
  assert.equal(started, 0);
});

test('the worker dispatches slow mail without blocking the main event loop', { timeout: 30000 }, async (t) => {
  const start = workerStarter();
  const directory = initialized(t);
  const stub = await slowSmtpStub(1200);
  let worker: any;
  try {
    const intakeId = seedQueued(directory, stub.port);
    const filename = privateDatabase(directory);
    worker = await start({
      directory,
      capturePort: stub.port,
      env: { PATH: process.env.PATH, DEVELOPER_DIR: process.env.DEVELOPER_DIR },
    });
    const connected = within(stub.connected);
    const accepted = within(stub.accepted);
    await connected;
    const winner = await Promise.race([
      new Promise((resolve) => setTimeout(() => resolve('timer'), 100)),
      accepted.then(() => 'mail'),
    ]);
    assert.equal(winner, 'timer', 'a main-thread timer fires while the worker waits on the slow handshake');
    await accepted;
    assert.equal(await waitForStatus(filename, intakeId, 'SMTP_ACCEPTED'), 'SMTP_ACCEPTED');
  } finally {
    await worker?.stop();
    await stub.close();
  }
});

test('worker cancellation during a slow handshake shuts down cleanly', { timeout: 30000 }, async (t) => {
  const start = workerStarter();
  const directory = initialized(t);
  const stub = await slowSmtpStub(700);
  let worker: any;
  try {
    seedQueued(directory, stub.port);
    privateDatabase(directory);
    worker = await start({
      directory,
      capturePort: stub.port,
      env: { PATH: process.env.PATH, DEVELOPER_DIR: process.env.DEVELOPER_DIR },
    });
    const connected = within(stub.connected);
    const accepted = within(stub.accepted);
    await connected;
    const began = Date.now();
    await worker.stop();
    assert.ok(Date.now() - began < 3000, 'stop is bounded');
    await accepted;
  } finally {
    await worker?.stop();
    await stub.close();
  }
});

test('worker startup failure is bounded and never reports ready', async () => {
  const start = workerStarter();
  const missing = join(tmpdir(), `ir-worker-missing-${Date.now()}`);
  await assert.rejects(
    start({ directory: missing, capturePort: 45999, env: { PATH: process.env.PATH } }),
    (error: any) => error instanceof CliError && error.code === 'DISPATCH_WORKER_FAILED',
  );
});
