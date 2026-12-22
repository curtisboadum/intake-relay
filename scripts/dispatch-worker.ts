// Trusted dispatch worker for the private `serve` command.
//
// The main thread owns the HTTP relay; this worker owns the due-dispatch loop.
// It receives only an opaque private directory and an optional capture port,
// opens the same SQLite runtime as the relay, and reuses the existing
// dispatchDue/atomic outbox claims. A slow mail handshake blocks this thread,
// never the HTTP event loop.
import { isAbsolute } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createRelay } from '../src/state.ts';
import { loadBusinessRuntime } from '../src/business-runtime.ts';
import { dispatchDue } from '../src/operator.ts';

const DISPATCH_INTERVAL_MS = 1_000;
const DISPATCH_LIMIT = 8;
const MAX_DISPATCH_FAILURES = 3;
const MIN_HIGH_PORT = 1024;
const MAX_PORT = 65_535;

interface DispatchWorkerData {
  directory?: unknown;
  capturePort?: unknown;
}

function send(message: Record<string, string>): void {
  parentPort?.postMessage(message);
}

function trustedInput(data: DispatchWorkerData): { directory: string; capturePort?: number } {
  if (typeof data?.directory !== 'string' || !isAbsolute(data.directory)) {
    throw new Error('INVALID_WORKER_DATA');
  }
  if (
    data.capturePort !== undefined &&
    (!Number.isInteger(data.capturePort) ||
      (data.capturePort as number) < MIN_HIGH_PORT ||
      (data.capturePort as number) > MAX_PORT)
  ) {
    throw new Error('INVALID_WORKER_DATA');
  }
  return { directory: data.directory, capturePort: data.capturePort as number | undefined };
}

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('NO_PARENT_PORT');
  const { directory, capturePort } = trustedInput(workerData as DispatchWorkerData);

  let stopped = false;
  const cancel = (): void => {
    stopped = true;
  };
  const onMessage = (message: unknown): void => {
    if ((message as { type?: unknown } | null)?.type === 'cancel') cancel();
  };
  port.on('message', onMessage);
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);

  let relay: ReturnType<typeof createRelay> | undefined;
  try {
    const runtime = loadBusinessRuntime(directory, capturePort);
    relay = createRelay({ ...runtime });
    // Readiness is only reported once the database and transport are open.
    send({ type: 'ready' });

    let failures = 0;
    while (!stopped) {
      try {
        dispatchDue(relay, Date.now(), DISPATCH_LIMIT, 0);
        failures = 0;
      } catch {
        failures += 1;
        if (failures >= MAX_DISPATCH_FAILURES) throw new Error('DISPATCH_FAILED');
      }
      if (stopped) break;
      await new Promise<void>((resolve) => setTimeout(resolve, DISPATCH_INTERVAL_MS));
    }
    send({ type: 'stopped' });
  } finally {
    try {
      relay?.close();
    } catch {
      // A close failure never replaces the bounded outcome.
    }
    port.off('message', onMessage);
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    port.unref();
  }
}

main().catch(() => {
  send({ type: 'failed' });
  parentPort?.unref();
});
