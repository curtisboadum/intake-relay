import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';

import { startInstance } from '../scripts/n8n_instance.mjs';

type Context = {
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs: number;
  track: (command: unknown) => void;
};

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error('condition was not met in time');
}

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () =>
      new Promise<ReturnType<typeof createServer>>((resolveServer, rejectServer) => {
        const server = createServer();
        server.once('error', rejectServer);
        server.listen(0, '127.0.0.1', () => resolveServer(server));
      }),
    ),
  );
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(
    servers.map((server) => new Promise<void>((resolveClose) => server.close(() => resolveClose()))),
  );
  return ports;
}

function fakeServer({ stubborn = false } = {}) {
  let exited = false;
  let resolveExited: () => void = () => {};
  const exitedPromise = new Promise<void>((resolveExit) => {
    resolveExited = resolveExit;
  });
  const signals: string[] = [];
  const exit = () => {
    if (exited) return;
    exited = true;
    resolveExited();
  };
  return {
    pid: 4242,
    signals,
    exited: exitedPromise,
    hasExited: () => exited,
    exitNow: exit,
    kill(signal: string) {
      signals.push(signal);
      if (!stubborn || signal === 'SIGKILL') exit();
    },
  };
}

const okFetch = async () => new Response(null, { status: 200 });

const EXPECTED_ENV_KEYS = [
  'HOME',
  'N8N_COMMUNITY_PACKAGES_ENABLED',
  'N8N_DIAGNOSTICS_ENABLED',
  'N8N_HOST',
  'N8N_LISTEN_ADDRESS',
  'N8N_PORT',
  'N8N_PROTOCOL',
  'N8N_RUNNERS_BROKER_PORT',
  'N8N_TEMPLATES_ENABLED',
  'N8N_USER_FOLDER',
  'N8N_VERSION_NOTIFICATIONS_ENABLED',
  'PATH',
  'TMPDIR',
  'WEBHOOK_URL',
].sort();

test('refuses an occupied loopback port without disturbing the listener', async () => {
  const occupied = createServer();
  await new Promise<void>((resolveListen) => occupied.listen(0, '127.0.0.1', resolveListen));
  const port = (occupied.address() as { port: number }).port;
  const ports = await freePorts(3);
  let ran = false;
  try {
    await assert.rejects(
      startInstance({
        ports: [port, ...ports],
        log: () => {},
        run: async () => {
          ran = true;
        },
      }),
      /already in use/,
    );
    assert.equal(ran, false);
    assert.equal(occupied.listening, true);
  } finally {
    await new Promise<void>((resolveClose) => occupied.close(() => resolveClose()));
  }
});

test('starts a private instance, wires the fixed CLI flow, and closes idempotently', async () => {
  const ports = await freePorts(4);
  const calls: Array<{ args: string[]; context: Context }> = [];
  const server = fakeServer();
  let credentialsPath = '';
  let credentialsValue = '';
  let directory = '';

  const instance = await startInstance({
    ports,
    log: () => {},
    pollIntervalMs: 5,
    commandTimeoutMs: 4321,
    run: async (args: string[], context: Context) => {
      calls.push({ args, context });
      if (args[0] !== 'import:credentials') return;
      credentialsPath = args[2];
      const fileInfo = await stat(credentialsPath);
      assert.equal(fileInfo.mode & 0o777, 0o600);
      const entries = JSON.parse(await readFile(credentialsPath, 'utf8'));
      assert.equal(entries.length, 1);
      assert.equal(entries[0].id, 'RelayBridgeLocal');
      assert.equal(entries[0].name, 'Relay local bridge');
      assert.equal(entries[0].type, 'httpHeaderAuth');
      assert.equal(entries[0].data.name, 'X-Relay-Bridge');
      credentialsValue = entries[0].data.value;
      directory = context.env.N8N_USER_FOLDER as string;
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
    },
    spawnServer: () => {
      assert.equal(calls.length, 5);
      return server;
    },
    fetch: okFetch,
  });

  assert.match(instance.bridgeKey, /^[0-9a-f]{64}$/);
  assert.equal(credentialsValue, instance.bridgeKey);
  assert.equal(directory, instance.directory);
  assert.equal(existsSync(credentialsPath), false);

  assert.equal(calls.length, 5);
  assert.equal(calls[0].args[0], 'import:credentials');
  assert.equal(calls[0].args[2], credentialsPath);
  assert.deepEqual(calls[1].args, [
    'import:workflow',
    '--input',
    resolve('workflows/intake-errors.json'),
  ]);
  assert.deepEqual(calls[2].args, [
    'import:workflow',
    '--input',
    resolve('workflows/intake-relay.json'),
  ]);
  assert.equal(isAbsolute(calls[1].args[2]), true);
  assert.equal(isAbsolute(calls[2].args[2]), true);
  assert.deepEqual(calls[3].args, ['publish:workflow', '--id=relayErr0001']);
  assert.deepEqual(calls[4].args, ['publish:workflow', '--id=relayMain0001']);

  const env = calls[0].context.env;
  assert.deepEqual(Object.keys(env).sort(), EXPECTED_ENV_KEYS);
  assert.equal(env.TMPDIR, instance.directory);
  assert.equal(env.N8N_USER_FOLDER, instance.directory);
  assert.equal(env.N8N_HOST, '127.0.0.1');
  assert.equal(env.N8N_LISTEN_ADDRESS, '127.0.0.1');
  assert.equal(env.N8N_PROTOCOL, 'http');
  assert.equal(env.N8N_PORT, String(ports[2]));
  assert.equal(env.N8N_RUNNERS_BROKER_PORT, String(ports[3]));
  assert.equal(env.WEBHOOK_URL, `http://127.0.0.1:${ports[2]}/`);
  assert.equal(env.N8N_DIAGNOSTICS_ENABLED, 'false');
  assert.equal(env.N8N_VERSION_NOTIFICATIONS_ENABLED, 'false');
  assert.equal(env.N8N_TEMPLATES_ENABLED, 'false');
  assert.equal(env.N8N_COMMUNITY_PACKAGES_ENABLED, 'false');
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.HOME, process.env.HOME);
  assert.equal(calls.every((call) => call.context.timeoutMs === 4321), true);
  assert.equal(calls.every((call) => call.context.cwd === process.cwd()), true);

  const firstClose = instance.close();
  const secondClose = instance.close();
  assert.equal(firstClose, secondClose);
  await Promise.all([firstClose, secondClose]);
  assert.equal(existsSync(instance.directory), false);
  assert.deepEqual(server.signals, ['SIGTERM']);
});

test('stops and removes private data when a CLI command fails', async () => {
  const ports = await freePorts(4);
  let directory = '';
  let serverSpawned = false;
  await assert.rejects(
    startInstance({
      ports,
      log: () => {},
      pollIntervalMs: 5,
      run: async (args: string[], context: Context) => {
        directory = context.env.N8N_USER_FOLDER as string;
        if (args[0] === 'import:workflow') throw new Error('import failed');
      },
      spawnServer: () => {
        serverSpawned = true;
        return fakeServer();
      },
      fetch: okFetch,
    }),
    /import failed/,
  );
  assert.equal(serverSpawned, false);
  assert.notEqual(directory, '');
  assert.equal(existsSync(directory), false);
});

test('fails closed when the n8n child exits before readiness', async () => {
  const ports = await freePorts(4);
  const server = fakeServer();
  server.exitNow();
  let directory = '';
  await assert.rejects(
    startInstance({
      ports,
      log: () => {},
      pollIntervalMs: 5,
      run: async (_args: string[], context: Context) => {
        directory = context.env.N8N_USER_FOLDER as string;
      },
      spawnServer: () => server,
      fetch: okFetch,
    }),
    /exited before becoming ready/,
  );
  assert.deepEqual(server.signals, []);
  assert.equal(existsSync(directory), false);
});

test('times out readiness and escalates from SIGTERM to SIGKILL', async () => {
  const ports = await freePorts(4);
  const server = fakeServer({ stubborn: true });
  let directory = '';
  await assert.rejects(
    startInstance({
      ports,
      log: () => {},
      pollIntervalMs: 5,
      readinessTimeoutMs: 25,
      killGraceMs: 5,
      run: async (_args: string[], context: Context) => {
        directory = context.env.N8N_USER_FOLDER as string;
      },
      spawnServer: () => server,
      fetch: async () => {
        throw new Error('not up');
      },
    }),
    /did not become ready/,
  );
  assert.deepEqual(server.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(existsSync(directory), false);
});

test('SIGTERM during startup cleans up and re-raises the signal', async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'ir05-signal-'));
  const ports = await freePorts(4);
  const scriptFile = join(tmpRoot, 'child.mjs');
  const moduleUrl = new URL('../scripts/n8n_instance.mjs', import.meta.url).href;
  await writeFile(
    scriptFile,
    [
      `import { startInstance } from ${JSON.stringify(moduleUrl)};`,
      'setInterval(() => {}, 1000);',
      'startInstance({',
      `  ports: ${JSON.stringify(ports)},`,
      '  log: () => {},',
      '  run: () => new Promise(() => {}),',
      '}).catch(() => {});',
    ].join('\n'),
  );

  const child = spawn(process.execPath, [scriptFile], {
    env: { ...process.env, TMPDIR: tmpRoot },
    stdio: 'ignore',
  });
  try {
    await waitFor(async () =>
      (await readdir(tmpRoot)).some((name) => name.startsWith('intake-relay-n8n-')),
    );
    const exitPromise = once(child, 'exit');
    child.kill('SIGTERM');
    let killTimer;
    const [code, signal] = (await Promise.race([
      exitPromise,
      new Promise((_resolve, reject) => {
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('child did not exit after SIGTERM'));
        }, 5000);
      }),
    ]).finally(() => clearTimeout(killTimer))) as [number | null, string | null];
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
    assert.deepEqual(
      (await readdir(tmpRoot)).filter((name) => name.startsWith('intake-relay-n8n-')),
      [],
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
