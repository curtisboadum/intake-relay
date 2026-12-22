// Behaviour specification for the private single-business CLI.
// These tests exercise argument semantics, fixed loopback ports, connector
// wiring, bounded dispatch and capture-inbox lifecycle without needing the
// pending business-runtime/operator modules: those are reached only through
// injected dependencies here. The supervisor runs the full integration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_CAPTURE_PORT,
  CliError,
  FALLBACK_DELAY_MS,
  LOOPBACK_HOST,
  SERVICE_PORTS,
  assertCapturePort,
  buildGatewayOptions,
  buildRelayOptions,
  parseCommand,
  publicResult,
  realModelAllowed,
  runCli,
  servicePorts,
  staffRequest,
  startCaptureInbox,
  validateCommand,
} from '../scripts/business.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliFile = join(repoRoot, 'scripts', 'business.ts');

function fakeRuntime(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    business: { id: 'alder-pine', name: 'Alder & Pine Home Services' },
    mailMode: 'capture',
    filename: '/abs/business/relay.sqlite',
    signingKey: Buffer.alloc(32, 1),
    secret: Buffer.alloc(32, 2),
    readKey: Buffer.alloc(32, 3),
    transport: () => 'success',
    ...overrides,
  };
}

function recorder(): { lines: string[]; log: (line: string) => void; error: (line: string) => void } {
  const lines: string[] = [];
  return { lines, log: (line) => lines.push(line), error: (line) => lines.push(line) };
}

function deps(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    env: {},
    now: () => 0,
    sleep: async () => {},
    log: () => {},
    error: () => {},
    ...overrides,
  };
}

// Resolves only when the run is aborted, matching a daemon's idle wait.
function abortableSleep(_ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

function fakeInbox(overrides: Record<string, unknown> = {}): Record<string, any> {
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  return {
    port: 45999,
    child: { exitCode: null, signalCode: null, kill: () => true },
    exited,
    stop: async () => {
      resolveExit(0);
    },
    ...overrides,
  };
}

function invalidArguments(fn: () => unknown): void {
  assert.throws(fn, (error: any) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS');
}

function runProcess(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliFile, ...args], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('parseCommand accepts every documented command with a trailing --smtp', () => {
  assert.deepEqual(parseCommand(['--help']), { name: 'help' });
  assert.deepEqual(parseCommand(['serve', '/abs/business', '--smtp']), {
    name: 'serve',
    smtp: true,
    operands: ['/abs/business'],
  });
  assert.deepEqual(parseCommand(['init', '/abs/business', '/abs/profile.json']), {
    name: 'init',
    smtp: false,
    operands: ['/abs/business', '/abs/profile.json'],
  });
  assert.deepEqual(parseCommand(['resolve', '/abs/business', 'int_1', '2', 'accepted', '1700']), {
    name: 'resolve',
    smtp: false,
    operands: ['/abs/business', 'int_1', '2', 'accepted', '1700'],
  });
  for (const name of ['list', 'review', 'approve', 'reject', 'finish']) {
    const operands =
      name === 'list'
        ? ['/abs/business']
        : name === 'review'
          ? ['/abs/business', 'int_1']
          : ['/abs/business', 'int_1', 'a'.repeat(64)];
    assert.equal((parseCommand([name, ...operands, '--smtp']) as any).smtp, true);
  }
});

test('parseCommand fails closed on missing, unknown or misplaced arguments', () => {
  const cases = [
    [],
    ['unknown'],
    ['serve'],
    ['serve', '/abs/business', '--smtp', 'extra'],
    ['serve', '/abs/business', '--smtp', '--smtp'],
    ['serve', '/abs/business', '--live'],
    ['desk', '/abs/business', '--smtp'],
    ['init', '/abs/business', '/abs/profile.json', '--smtp'],
    ['approve', '/abs/business', 'int_1', 'hash', '--smtp', 'x'],
    ['finish', '/abs/business', 'int_1'],
    ['finish', '/abs/business', 'int_1', 'hash', '--smtp', 'x'],
    ['--help', 'extra'],
  ];
  for (const argv of cases) {
    assert.throws(
      () => parseCommand(argv),
      (error: any) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
      JSON.stringify(argv),
    );
  }
});

test('validateCommand rejects relative directories, unsafe ids, bad hashes and bad numbers', () => {
  assert.equal(
    (validateCommand(parseCommand(['resolve', '/abs/business', 'int_1', '2', 'accepted', '1700']) as any) as any).attempt,
    2,
  );
  const cases = [
    ['list', 'relative/path'],
    ['list', ''],
    ['list', '/abs/business\u0000'],
    ['review', '/abs/business', 'bad id'],
    ['review', '/abs/business', 'int/1'],
    ['approve', '/abs/business', 'int_1', 'bad hash'],
    ['approve', '/abs/business', 'int_1', ''],
    ['finish', '/abs/business', 'int_1', 'bad hash'],
    ['resolve', '/abs/business', 'int_1', '0', 'accepted', '0'],
    ['resolve', '/abs/business', 'int_1', '1.5', 'accepted', '0'],
    ['resolve', '/abs/business', 'int_1', '1', 'maybe', '0'],
    ['resolve', '/abs/business', 'int_1', '1', 'accepted', '-1'],
    ['resolve', '/abs/business', 'int_1', '1', 'accepted', '1.5'],
    ['init', '/abs/business', ''],
  ];
  for (const argv of cases) {
    invalidArguments(() => validateCommand(parseCommand(argv as any) as any));
  }
});

test('real model access requires ALLOW_REAL_MODEL=1 and no CI', () => {
  assert.equal(realModelAllowed({ ALLOW_REAL_MODEL: '1' }), true);
  assert.equal(realModelAllowed({ ALLOW_REAL_MODEL: '1', CI: '1' }), false);
  assert.equal(realModelAllowed({ ALLOW_REAL_MODEL: '1', CI: 'true' }), false);
  assert.equal(realModelAllowed({ ALLOW_REAL_MODEL: 'true' }), false);
  assert.equal(realModelAllowed({ CI: '1' }), false);
  assert.equal(realModelAllowed({}), false);
});

test('service ports are fixed, loopback-only and serve never exposes the gateway', () => {
  assert.equal(LOOPBACK_HOST, '127.0.0.1');
  assert.deepEqual(SERVICE_PORTS, { gateway: 15860, relay: 15861, n8n: 15862, n8nBroker: 15863 });
  assert.deepEqual(servicePorts('serve'), { relay: 15861 });
  assert.deepEqual(servicePorts('desk'), { gateway: 15860, relay: 15861, n8n: 15862, n8nBroker: 15863 });
  assert.equal(Object.hasOwn(servicePorts('serve'), 'gateway'), false);
  for (const port of Object.values(SERVICE_PORTS)) assert.ok(port > 1023 && port < 65536);
});

test('assertCapturePort only accepts a high, unreserved port', () => {
  assert.equal(assertCapturePort(ADMIN_CAPTURE_PORT), ADMIN_CAPTURE_PORT);
  assert.equal(assertCapturePort(1024), 1024);
  for (const bad of [0, 80, 1023, 65536, 1.5, Number.NaN, 15860, 15861, 15862, 15863]) {
    assert.throws(
      () => assertCapturePort(bad),
      (error: any) => error instanceof CliError && error.code === 'INVALID_CAPTURE_PORT',
      String(bad),
    );
  }
});

test('relay connector carries the signed keys and the fixed private port', () => {
  const runtime = fakeRuntime();
  const options = buildRelayOptions(runtime as any, true);
  assert.equal(options.port, 15861);
  assert.equal(options.filename, runtime.filename);
  assert.equal(options.secret, runtime.secret);
  assert.equal(options.signingKey, runtime.signingKey);
  assert.equal(options.readKey, runtime.readKey);
  assert.equal(options.business, runtime.business);
  assert.equal(options.mailMode, runtime.mailMode);
  assert.equal(options.transport, runtime.transport);
  assert.equal(options.allowRealModel, true);
});

test('gateway connector reads the capture maildir and fixes all loopback ports', async () => {
  const runtime = fakeRuntime();
  const seen: string[] = [];
  const options = buildGatewayOptions(
    runtime as any,
    { bridgeKey: 'bridge-key' } as any,
    '/abs/business',
    ((directory: string) => {
      seen.push(directory);
      return { messages: [] };
    }) as any,
    false,
  );
  assert.equal(options.port, 15860);
  assert.equal(options.corePort, 15861);
  assert.equal(options.n8nPort, 15862);
  assert.equal(options.bridgeKey, 'bridge-key');
  assert.equal(options.allowRealModel, false);
  assert.equal(options.capture.runtime, runtime);
  assert.deepEqual(await options.capture.readInbox(), { messages: [] });
  assert.deepEqual(seen, [join('/abs/business', 'mail')]);
});

test('staffRequest maps each command to the operator method and bounded arguments', () => {
  const request = (argv: string[]) => staffRequest(validateCommand(parseCommand(argv) as any));
  assert.deepEqual(request(['list', '/abs/business']), { method: 'listWork', args: [] });
  assert.deepEqual(request(['review', '/abs/business', 'int_1']), { method: 'reviewWork', args: ['int_1'] });
  assert.deepEqual(request(['approve', '/abs/business', 'int_1', 'a'.repeat(64)]), {
    method: 'decideWork',
    args: ['int_1', 'approved', 'a'.repeat(64)],
  });
  assert.deepEqual(request(['reject', '/abs/business', 'int_1', 'b'.repeat(64)]), {
    method: 'decideWork',
    args: ['int_1', 'rejected', 'b'.repeat(64)],
  });
  assert.deepEqual(request(['finish', '/abs/business', 'int_1', 'c'.repeat(64)]), {
    method: 'finishWork',
    args: ['int_1', 'c'.repeat(64)],
  });
  assert.deepEqual(request(['resolve', '/abs/business', 'int_1', '3', 'not_accepted', '1700']), {
    method: 'resolveWork',
    args: ['int_1', 3, 'not_accepted', 1700],
  });
});

test('publicResult strips tokens, secrets and raw buffers but keeps review data', () => {
  const value = publicResult({
    intake_id: 'int_1',
    review_hash: 'a'.repeat(64),
    token: 'approval-token',
    nested: { secret: 's3cret', ok: 1, signingKey: 'k' },
    raw: Buffer.from('bytes'),
  });
  assert.deepEqual(value, {
    intake_id: 'int_1',
    review_hash: 'a'.repeat(64),
    nested: { ok: 1 },
    raw: '[redacted]',
  });
});

test('review is the explicit private response and keeps business fields through the filter', async () => {
  const out = recorder();
  const code = await runCli(['review', '/abs/business', 'int_1'], {
    deps: deps({
      log: out.log,
      loadRuntime: async () => fakeRuntime(),
      loadOperator: async () => ({
        reviewWork: () => ({
          intake_id: 'int_1',
          name: 'Synthetic Contact',
          phone: '+447700900101',
          service_type: 'boiler_repair',
          company: 'Alder & Pine Home Services',
          queue: 'heating',
          token: 'approval-token',
          raw: Buffer.from('bytes'),
        }),
      }),
      createRelay: () => ({ close: () => {} }),
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out.lines[0]), {
    intake_id: 'int_1',
    name: 'Synthetic Contact',
    phone: '+447700900101',
    service_type: 'boiler_repair',
    company: 'Alder & Pine Home Services',
    queue: 'heating',
    raw: '[redacted]',
  });
});

test('list loads capture runtime on a high dummy port, prints JSON and closes the relay', async () => {
  const out = recorder();
  let loaded: any;
  let closed = false;
  const code = await runCli(['list', '/abs/business'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async (directory: string, port?: number) => {
        loaded = { directory, port };
        return fakeRuntime();
      },
      loadOperator: async () => ({ listWork: () => ({ items: [] }) }),
      createRelay: () => ({ close: () => (closed = true) }),
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(loaded, { directory: '/abs/business', port: ADMIN_CAPTURE_PORT });
  assert.deepEqual(out.lines, [JSON.stringify({ items: [] })]);
  assert.equal(closed, true);
});

test('staff --smtp loads the runtime without a capture port only when it is really SMTP', async () => {
  const loaded: unknown[][] = [];
  let started = 0;
  let code = await runCli(['list', '/abs/business', '--smtp'], {
    deps: deps({
      loadRuntime: async (...args: unknown[]) => {
        loaded.push(args);
        return fakeRuntime({ mailMode: 'smtp' });
      },
      loadOperator: async () => ({ listWork: () => ({ ok: true }) }),
      createRelay: () => {
        started++;
        return { close: () => {} };
      },
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(loaded, [['/abs/business']]);
  assert.equal(started, 1);

  const out = recorder();
  loaded.length = 0;
  code = await runCli(['list', '/abs/business', '--smtp'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async (...args: unknown[]) => {
        loaded.push(args);
        return fakeRuntime({ mailMode: 'capture' });
      },
      createRelay: () => {
        started++;
        return { close: () => {} };
      },
    }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out.lines, [JSON.stringify({ error: 'LIVE_MAIL_NOT_CONFIGURED' })]);
  assert.equal(started, 1);
});

test('approve passes the signing key, the reviewed hash and the deliberate id', async () => {
  const runtime = fakeRuntime();
  const relay: any = { close: () => {} };
  let received: unknown[] = [];
  const code = await runCli(['approve', '/abs/business', 'int_1', 'c'.repeat(64)], {
    deps: deps({
      loadRuntime: async () => runtime,
      loadOperator: async () => ({
        decideWork: (...args: unknown[]) => {
          received = args;
          return { status: 'approved' };
        },
      }),
      createRelay: () => relay,
    }),
  });
  assert.equal(code, 0);
  assert.equal(received[0], relay);
  assert.equal(received[1], runtime.signingKey);
  assert.deepEqual(received.slice(2), ['int_1', 'approved', 'c'.repeat(64)]);
});

test('finish closes the reviewed task through finishWork without a signing key', async () => {
  const runtime = fakeRuntime();
  const relay: any = { close: () => {} };
  const out = recorder();
  let received: unknown[] = [];
  const code = await runCli(['finish', '/abs/business', 'int_1', 'd'.repeat(64)], {
    deps: deps({
      log: out.log,
      loadRuntime: async (_directory: string, port?: number) => {
        assert.equal(port, ADMIN_CAPTURE_PORT);
        return runtime;
      },
      loadOperator: async () => ({
        finishWork: (...args: unknown[]) => {
          received = args;
          return { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 };
        },
      }),
      createRelay: () => relay,
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(received, [relay, 'int_1', 'd'.repeat(64)]);
  assert.deepEqual(JSON.parse(out.lines[0]), { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
});

test('review is deliberate and resolve forwards the bounded evidence', async () => {
  const calls: unknown[][] = [];
  const relay: any = { close: () => {} };
  let code = await runCli(['review', '/abs/business', 'int_1'], {
    deps: deps({
      loadRuntime: async () => fakeRuntime(),
      loadOperator: async () => ({
        reviewWork: (...args: unknown[]) => {
          calls.push(args);
          return { intake_id: 'int_1', message: 'private detail' };
        },
      }),
      createRelay: () => relay,
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls[0], [relay, 'int_1']);

  calls.length = 0;
  code = await runCli(['resolve', '/abs/business', 'int_1', '4', 'not_accepted', '1700'], {
    deps: deps({
      loadRuntime: async () => fakeRuntime(),
      loadOperator: async () => ({
        resolveWork: (...args: unknown[]) => {
          calls.push(args);
          return { status: 'resolved' };
        },
      }),
      createRelay: () => relay,
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls[0], [relay, 'int_1', 4, 'not_accepted', 1700]);
});

test('operator failures become one safe JSON code, never the raw exception', async () => {
  const out = recorder();
  let closed = false;
  const code = await runCli(['list', '/abs/business'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async () => fakeRuntime(),
      loadOperator: async () => ({
        listWork: () => {
          throw new Error('secret detail /synthetic/private/place');
        },
      }),
      createRelay: () => ({ close: () => (closed = true) }),
    }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out.lines, [JSON.stringify({ error: 'COMMAND_FAILED' })]);
  assert.equal(closed, true);
});

test('serve starts only the signed relay, dispatches continuously and closes cleanly', async () => {
  const controller = new AbortController();
  const out = recorder();
  const runtime = fakeRuntime();
  let captures = 0;
  let stopped = 0;
  let closed = 0;
  let gatewayStarted = 0;
  let dispatches = 0;
  const dispatchAges: unknown[] = [];
  let relayOptions: any;
  const code = await runCli(['serve', '/abs/business'], {
    signal: controller.signal,
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async (_directory: string, port?: number) => {
        assert.equal(port, 45999);
        return runtime;
      },
      startCapture: async () => {
        captures++;
        return fakeInbox({ port: 45999, stop: async () => (stopped += 1) });
      },
      startRelay: async (options: any) => {
        relayOptions = options;
        return { relay: {}, url: 'http://127.0.0.1:15861', close: async () => (closed += 1) };
      },
      startGateway: async () => {
        gatewayStarted++;
        return { close: async () => {} };
      },
      loadOperator: async () => ({
        dispatchDue: async (...args: unknown[]) => {
          dispatchAges.push(args[3]);
          dispatches++;
          if (dispatches === 3) controller.abort();
          return { checked: 0, accepted: 0, unknown: 0, failed: 0 };
        },
      }),
    }),
  });
  assert.equal(code, 0);
  assert.equal(captures, 1);
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
  assert.equal(gatewayStarted, 0);
  assert.equal(dispatches, 3);
  assert.deepEqual(dispatchAges, [0, 0, 0]);
  assert.equal(relayOptions.port, 15861);
});

test('serve --smtp skips capture entirely and refuses an unconfirmed live mode', async () => {
  const controller = new AbortController();
  let captureStarted = 0;
  let runtimeArgs: unknown[] = [];
  let relayStarted = 0;
  let code = await runCli(['serve', '/abs/business', '--smtp'], {
    signal: controller.signal,
    deps: deps({
      loadRuntime: async (...args: unknown[]) => {
        runtimeArgs = args;
        return fakeRuntime({ mailMode: 'smtp' });
      },
      startCapture: async () => {
        captureStarted++;
        return fakeInbox();
      },
      startRelay: async () => {
        relayStarted++;
        return { relay: {}, url: 'http://127.0.0.1:15861', close: async () => {} };
      },
      loadOperator: async () => ({
        dispatchDue: async () => {
          controller.abort();
          return { checked: 0, accepted: 0, unknown: 0, failed: 0 };
        },
      }),
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(runtimeArgs, ['/abs/business']);
  assert.equal(captureStarted, 0);
  assert.equal(relayStarted, 1);

  const out = recorder();
  runtimeArgs = [];
  code = await runCli(['serve', '/abs/business', '--smtp'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async (...args: unknown[]) => {
        runtimeArgs = args;
        return fakeRuntime({ mailMode: 'capture' });
      },
      startRelay: async () => {
        relayStarted++;
        return { relay: {}, url: 'http://127.0.0.1:15861', close: async () => {} };
      },
    }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out.lines, [JSON.stringify({ error: 'LIVE_MAIL_NOT_CONFIGURED' })]);
  assert.equal(relayStarted, 1);
});

test('serve stops the relay and inbox when the capture child exits unexpectedly', async () => {
  const out = recorder();
  let stopped = 0;
  let closed = 0;
  const inbox = fakeInbox({ exited: Promise.resolve(0), stop: async () => (stopped += 1) });
  const code = await runCli(['serve', '/abs/business'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async () => fakeRuntime(),
      startCapture: async () => inbox,
      startRelay: async () => ({
        relay: {},
        url: 'http://127.0.0.1:15861',
        close: async () => (closed += 1),
      }),
      loadOperator: async () => ({
        dispatchDue: async () => ({ checked: 0, accepted: 0, unknown: 0, failed: 0 }),
      }),
      sleep: abortableSleep,
    }),
  });
  assert.equal(code, 1);
  assert.equal(out.lines.at(-1), JSON.stringify({ error: 'CAPTURE_INBOX_EXITED' }));
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
});

test('startup failure closes every resource and never prints the raw error', async () => {
  const out = recorder();
  let stopped = 0;
  const code = await runCli(['serve', '/abs/business'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async () => fakeRuntime(),
      startCapture: async () => fakeInbox({ stop: async () => (stopped += 1) }),
      startRelay: async () => {
        throw new Error('boom /synthetic/private/place');
      },
    }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out.lines, [JSON.stringify({ error: 'COMMAND_FAILED' })]);
  assert.equal(stopped, 1);
});

test('desk wires gateway, core and n8n ports and waits 15s before fallback dispatch', async () => {
  const controller = new AbortController();
  let clock = 0;
  const dispatchedAt: number[] = [];
  const dispatchAges: unknown[] = [];
  let gatewayOptions: any;
  let instanceOptions: any;
  let authChecked = false;
  let readyLine = '';
  let mailDirectory = '';
  const gate = { url: 'http://127.0.0.1:15860', core: { relay: {} }, close: async () => {} };
  const instance = { bridgeKey: 'bridge-key', close: async () => {} };
  const code = await runCli(['desk', '/abs/business'], {
    signal: controller.signal,
    deps: deps({
      log: (line: string) => (readyLine = line),
      error: () => {},
      loadRuntime: async (_directory: string, port?: number) => {
        assert.equal(port, 45999);
        return fakeRuntime();
      },
      startCapture: async () => fakeInbox({ port: 45999 }),
      startInstance: async (options: any) => {
        instanceOptions = options;
        return instance;
      },
      startGateway: async (options: any) => {
        gatewayOptions = options;
        return gate;
      },
      checkWebhookAuth: async () => {
        authChecked = true;
      },
      readInbox: async (directory: string) => {
        mailDirectory = directory;
        return { messages: [] };
      },
      loadOperator: async () => ({
        dispatchDue: async (...args: unknown[]) => {
          dispatchedAt.push(clock);
          dispatchAges.push(args[3]);
          if (dispatchedAt.length === 2) controller.abort();
          return { checked: 0, accepted: 0, unknown: 0, failed: 0 };
        },
      }),
      now: () => clock,
      sleep: async () => {
        clock += 5000;
      },
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(instanceOptions.ports, [15860, 15861, 15862, 15863]);
  assert.equal(gatewayOptions.port, 15860);
  assert.equal(gatewayOptions.corePort, 15861);
  assert.equal(gatewayOptions.n8nPort, 15862);
  assert.equal(gatewayOptions.bridgeKey, 'bridge-key');
  assert.equal(gatewayOptions.allowRealModel, false);
  assert.equal(gatewayOptions.capture.runtime.mailMode, 'capture');
  assert.deepEqual(await gatewayOptions.capture.readInbox(), { messages: [] });
  assert.equal(mailDirectory, join('/abs/business', 'mail'));
  assert.equal(authChecked, true);
  assert.equal(FALLBACK_DELAY_MS, 15000);
  assert.deepEqual(dispatchedAt, [15000, 20000]);
  assert.deepEqual(dispatchAges, [FALLBACK_DELAY_MS, FALLBACK_DELAY_MS]);
  assert.match(readyLine, /"ready":true/);
  assert.match(readyLine, /"service":"desk"/);
});

test('desk startup failure closes the instance and the capture inbox', async () => {
  const out = recorder();
  let stopped = 0;
  let instanceClosed = 0;
  const code = await runCli(['desk', '/abs/business'], {
    deps: deps({
      log: out.log,
      error: out.error,
      loadRuntime: async () => fakeRuntime(),
      startCapture: async () => fakeInbox({ stop: async () => (stopped += 1) }),
      startInstance: async () => ({ bridgeKey: 'k', close: async () => (instanceClosed += 1) }),
      startGateway: async () => {
        throw new Error('gateway failed');
      },
    }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out.lines, [JSON.stringify({ error: 'COMMAND_FAILED' })]);
  assert.equal(stopped, 1);
  assert.equal(instanceClosed, 1);
});

test('capture inbox binds an ephemeral high loopback port and stops without deleting mail', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ir-business-cli-'));
  const mail = join(directory, 'mail');
  await mkdir(mail, { mode: 0o700 });
  const inbox = await startCaptureInbox(directory);
  try {
    assert.ok(inbox.port >= 1024 && inbox.port <= 65535);
    assert.equal(Object.values(SERVICE_PORTS).includes(inbox.port), false);
    assert.equal(inbox.child.exitCode, null);
  } finally {
    await inbox.stop();
  }
  await inbox.stop();
  assert.ok(inbox.child.exitCode !== null || inbox.child.signalCode !== null);
  assert.equal(existsSync(mail), true);
  await rm(directory, { recursive: true, force: true });
});

test('capture inbox startup failure is bounded, safe and leaves no maildir behind', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ir-business-cli-'));
  await writeFile(join(directory, 'mail'), 'not a directory', { mode: 0o600 });
  const started = Date.now();
  await assert.rejects(
    startCaptureInbox(directory),
    (error: any) => error instanceof CliError && error.code === 'CAPTURE_INBOX_FAILED' && !String(error.message).includes(directory),
  );
  assert.ok(Date.now() - started < 10000);
  assert.equal(existsSync(join(directory, 'mail')), true);
  await rm(directory, { recursive: true, force: true });
});

test('capture inbox reports an unexpected child exit and stays idempotent', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ir-business-cli-'));
  await mkdir(join(directory, 'mail'), { mode: 0o700 });
  const inbox = await startCaptureInbox(directory);
  inbox.child.kill('SIGTERM');
  const code = await inbox.exited;
  assert.equal(code, 0);
  await inbox.stop();
  assert.equal(existsSync(join(directory, 'mail')), true);
  await rm(directory, { recursive: true, force: true });
});

test('the real CLI prints usage for --help and JSON codes without stacks for bad input', async () => {
  const help = await runProcess(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /usage:/);
  assert.match(help.stdout, /serve ABS_DIR \[--smtp\]/);
  assert.equal(help.stderr, '');

  for (const args of [[], ['unknown'], ['list', 'relative/path'], ['desk', '/abs/business', '--smtp']]) {
    const result = await runProcess(args);
    assert.equal(result.code, 1, JSON.stringify(args));
    assert.deepEqual(JSON.parse(result.stderr), { error: 'INVALID_ARGUMENTS' });
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
});
