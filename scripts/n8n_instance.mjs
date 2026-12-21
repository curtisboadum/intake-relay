import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const N8N_PACKAGE = 'n8n@2.50.17';
const DEFAULT_PORTS = [15860, 15861, 15862, 15863];

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

const defaultLog = (message) => process.stderr.write(`n8n-instance: ${message}\n`);

function assertPortFree(port) {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', (error) => {
      rejectPort(
        error.code === 'EADDRINUSE'
          ? new Error(`loopback port ${port} is already in use`)
          : new Error(`cannot check loopback port ${port} (${error.code ?? 'listen failed'})`),
      );
    });
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      probe.close((error) => {
        if (error) rejectPort(new Error(`cannot release loopback port ${port}`));
        else resolvePort();
      });
    });
  });
}

function buildEnvironment(directory, ports) {
  const env = {};
  for (const key of ['PATH', 'HOME']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return Object.assign(env, {
    TMPDIR: directory,
    N8N_USER_FOLDER: directory,
    N8N_HOST: '127.0.0.1',
    N8N_LISTEN_ADDRESS: '127.0.0.1',
    N8N_PROTOCOL: 'http',
    N8N_PORT: String(ports[2]),
    N8N_RUNNERS_BROKER_PORT: String(ports[3]),
    WEBHOOK_URL: `http://127.0.0.1:${ports[2]}/`,
    N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_TEMPLATES_ENABLED: 'false',
    N8N_COMMUNITY_PACKAGES_ENABLED: 'false',
  });
}

function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function runCommand(args, { env, cwd, timeoutMs, track }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('npx', ['--yes', '--offline', N8N_PACKAGE, ...args], {
      cwd,
      env,
      detached: true,
      stdio: 'ignore',
    });
    let exited = false;
    let resolveExit;
    const exitedPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const markExited = () => {
      if (exited) return;
      exited = true;
      resolveExit();
      track?.(null);
    };
    track?.({
      pid: child.pid ?? null,
      exited: exitedPromise,
      hasExited: () => exited,
      kill: (signal) => killGroup(child.pid, signal),
    });

    let settled = false;
    let hardKill;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardKill);
      if (error) rejectRun(error);
      else resolveRun();
    };
    const timer = setTimeout(() => {
      try {
        killGroup(child.pid, 'SIGTERM');
      } catch {
        // The owned group may already be gone.
      }
      hardKill = setTimeout(() => {
        try {
          killGroup(child.pid, 'SIGKILL');
        } catch {
          // The owned group may already be gone.
        }
      }, 1000);
      hardKill.unref();
      finish(new Error(`n8n command ${args[0]} timed out`));
    }, timeoutMs);
    child.once('error', () => {
      markExited();
      finish(new Error(`could not run n8n command ${args[0]}`));
    });
    child.once('exit', (code, signal) => {
      markExited();
      finish(code === 0 ? undefined : new Error(`n8n command ${args[0]} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

function spawnServer({ env, cwd }) {
  const child = spawn('npx', ['--yes', '--offline', N8N_PACKAGE, 'start'], {
    cwd,
    env,
    detached: true,
    stdio: 'ignore',
  });
  let exited = false;
  const exitedPromise = new Promise((resolveExit) => {
    const settle = () => {
      exited = true;
      resolveExit();
    };
    child.once('exit', settle);
    child.once('error', settle);
  });
  return {
    pid: child.pid ?? null,
    exited: exitedPromise,
    hasExited: () => exited || child.exitCode !== null || child.signalCode !== null,
    kill: (signal) => killGroup(child.pid, signal),
  };
}

async function waitForExit(handle, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      handle.exited.then(() => 'exited'),
      new Promise((resolveWait) => {
        timer = setTimeout(() => resolveWait('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopServer(handle, graceMs) {
  if (!handle || handle.hasExited()) return;
  try {
    handle.kill('SIGTERM');
  } catch {
    // Fall through to the bounded wait; the group may already be gone.
  }
  if ((await waitForExit(handle, graceMs)) === 'timeout') {
    try {
      handle.kill('SIGKILL');
    } catch {
      // Nothing left to kill.
    }
    await waitForExit(handle, 1000);
  }
}

async function waitForReady({ url, timeoutMs, pollIntervalMs, fetchImpl, handle, ensureRunning }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    ensureRunning();
    if (handle.hasExited()) throw new Error('n8n exited before becoming ready');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('n8n did not become ready before the timeout');
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, remaining))),
      });
      if (response.ok) return;
    } catch {
      // Not ready yet; keep polling until the deadline.
    }
    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }
}

export async function startInstance(options = {}) {
  const {
    cwd = process.cwd(),
    ports = DEFAULT_PORTS,
    commandTimeoutMs = 120_000,
    readinessTimeoutMs = 60_000,
    pollIntervalMs = 250,
    killGraceMs = 5_000,
    run = runCommand,
    spawnServer: startServer = spawnServer,
    fetch: fetchImpl = globalThis.fetch,
    log = defaultLog,
  } = options;

  if (!Array.isArray(ports) || ports.length !== 4) {
    throw new Error('exactly four loopback ports are required');
  }

  const say = (message) => {
    try {
      log(message);
    } catch {
      // Logging must never break startup or cleanup.
    }
  };

  let directory;
  let handle;
  let activeCommand;
  let cleaning;
  let signaled;

  const cleanup = () => {
    if (!cleaning) {
      cleaning = (async () => {
        try {
          await stopServer(handle, killGraceMs);
          await stopServer(activeCommand, killGraceMs);
        } finally {
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      })();
    }
    return cleaning;
  };

  const ensureRunning = () => {
    if (signaled) throw new Error(`startup interrupted by ${signaled}`);
  };

  const onSignal = (signal) => {
    if (signaled) return;
    signaled = signal;
    say(`received ${signal}, stopping`);
    cleanup()
      .catch(() => {})
      .finally(() => {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
        process.kill(process.pid, signal);
      });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    say('checking loopback ports');
    for (const port of ports) {
      ensureRunning();
      await assertPortFree(port);
    }

    ensureRunning();
    say('creating private workspace');
    directory = await mkdtemp(join(tmpdir(), 'intake-relay-n8n-'));
    await chmod(directory, 0o700);

    const bridgeKey = randomBytes(32).toString('hex');
    const credentialsFile = join(directory, 'relay-bridge-credentials.json');
    await writeFile(
      credentialsFile,
      JSON.stringify([
        {
          id: 'RelayBridgeLocal',
          name: 'Relay local bridge',
          type: 'httpHeaderAuth',
          data: { name: 'X-Relay-Bridge', value: bridgeKey },
        },
      ]),
      { mode: 0o600, flag: 'wx' },
    );
    await chmod(credentialsFile, 0o600);

    const env = buildEnvironment(directory, ports);
    const context = {
      env,
      cwd,
      timeoutMs: commandTimeoutMs,
      track: (command) => {
        activeCommand = command;
      },
    };

    ensureRunning();
    say('importing bridge credential');
    await run(['import:credentials', '--input', credentialsFile], context);
    await rm(credentialsFile, { force: true });

    ensureRunning();
    say('importing workflows');
    await run(['import:workflow', '--input', resolve(cwd, 'workflows/intake-errors.json')], context);
    await run(['import:workflow', '--input', resolve(cwd, 'workflows/intake-relay.json')], context);

    ensureRunning();
    say('publishing workflows');
    await run(['publish:workflow', '--id=relayErr0001'], context);
    await run(['publish:workflow', '--id=relayMain0001'], context);

    ensureRunning();
    say('starting n8n');
    handle = startServer({ env, cwd });
    await waitForReady({
      url: `http://127.0.0.1:${ports[2]}/healthz/readiness`,
      timeoutMs: readinessTimeoutMs,
      pollIntervalMs,
      fetchImpl,
      handle,
      ensureRunning,
    });
    say('n8n is ready');

    return {
      bridgeKey,
      directory,
      close: () => {
        cleaning ??= cleanup();
        return cleaning;
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}
