#!/usr/bin/env node
// Private single-business Intake Relay CLI.
//
// One command surface for a single-business deployment: initialize the
// business workspace, run the private desk (n8n + gateway + relay core), run
// the signed relay API alone, or operate the review queue. The public demo is
// untouched. Everything here is loopback-only and admin-configured; no option
// is ever taken from an untrusted form.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createRelay } from '../src/state.ts';
import { startRelayServer } from '../src/server.ts';
import { startGateway } from '../src/gateway.ts';
import { loadStaffRuntime } from '../src/business-runtime.ts';
import { startInstance } from './n8n_instance.mjs';
import { readInbox } from './test_inbox.mjs';

const DISPATCH_WORKER_START_TIMEOUT_MS = 10_000;
const DISPATCH_WORKER_STOP_TIMEOUT_MS = 3_000;
const SMTP_GATE_KEYS = ['TEST_MODE', 'DRY_RUN', 'ALLOW_LIVE_SEND', 'SMTP_ALLOWED_HOST', 'CI'] as const;

export interface DispatchWorkerOptions {
  directory: string;
  capturePort?: number;
  env?: Record<string, string | undefined>;
}

export interface DispatchWorkerHandle {
  exited: Promise<void>;
  stop(): Promise<void>;
}

// The worker gets a minimal environment: PATH to start the isolated mail
// helper, the non-secret DEVELOPER_DIR that macOS /usr/bin/python3 -I needs to
// start, and the SMTP gate names only when the CLI is in live mode. Test/capture
// mode never receives a live flag.
export function dispatchWorkerEnvironment(
  env: Record<string, string | undefined>,
  live: boolean,
): Record<string, string> {
  const output: Record<string, string> = {
    PATH: typeof env.PATH === 'string' ? env.PATH : '',
  };
  if (typeof env.DEVELOPER_DIR === 'string' && env.DEVELOPER_DIR.length > 0) {
    output.DEVELOPER_DIR = env.DEVELOPER_DIR;
  }
  if (live) {
    for (const key of SMTP_GATE_KEYS) {
      const value = env[key];
      if (typeof value === 'string') output[key] = value;
    }
  }
  return output;
}

function boundedWait<T>(promise: Promise<T>, ms: number): Promise<T | false> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

// Starts the trusted worker from a fixed local URL. Only the opaque directory
// and capture port cross the thread boundary; keys, transport settings and
// mail credentials stay in the worker's own runtime load.
export async function startDispatchWorker(options: DispatchWorkerOptions): Promise<DispatchWorkerHandle> {
  if (
    typeof options !== 'object' ||
    options === null ||
    typeof options.directory !== 'string' ||
    !isAbsolute(options.directory) ||
    options.directory.length > MAX_PATH ||
    UNSAFE_TEXT.test(options.directory) ||
    (options.capturePort !== undefined &&
      (!Number.isInteger(options.capturePort) || options.capturePort < 1024 || options.capturePort > 65535))
  ) {
    throw new CliError('INVALID_ARGUMENTS');
  }

  const worker = new Worker(new URL('./dispatch-worker.ts', import.meta.url), {
    workerData:
      options.capturePort === undefined
        ? { directory: options.directory }
        : { directory: options.directory, capturePort: options.capturePort },
    env: dispatchWorkerEnvironment(options.env ?? process.env, options.capturePort === undefined),
  });

  let ready = false;
  let exited = false;
  let resolveExited: () => void = () => {};
  const exitedPromise = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  let resolveStarted: () => void = () => {};
  let rejectStarted: (error: CliError) => void = () => {};
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });

  const finish = (): void => {
    if (exited) return;
    exited = true;
    resolveExited();
    if (!ready) rejectStarted(new CliError('DISPATCH_WORKER_FAILED'));
  };

  worker.on('message', (message: unknown) => {
    const type = (message as { type?: unknown } | null)?.type;
    if (type === 'ready' && !ready && !exited) {
      ready = true;
      resolveStarted();
    } else if (type === 'failed' && !ready) {
      rejectStarted(new CliError('DISPATCH_WORKER_FAILED'));
    }
  });
  worker.on('error', () => {
    if (!ready) rejectStarted(new CliError('DISPATCH_WORKER_FAILED'));
  });
  worker.on('exit', finish);

  const timer = setTimeout(() => {
    if (ready) return;
    void worker.terminate().catch(() => {});
    rejectStarted(new CliError('DISPATCH_WORKER_FAILED'));
  }, DISPATCH_WORKER_START_TIMEOUT_MS);

  try {
    await started;
  } catch (error) {
    clearTimeout(timer);
    await worker.terminate().catch(() => {});
    throw error;
  }
  clearTimeout(timer);

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (exited) return;
      worker.postMessage({ type: 'cancel' });
      const graceful = await boundedWait(
        exitedPromise.then(() => true),
        DISPATCH_WORKER_STOP_TIMEOUT_MS,
      );
      if (!graceful) {
        await worker.terminate().catch(() => {});
        await boundedWait(exitedPromise, 1_000);
      }
    })();
    return stopping;
  };

  return { exited: exitedPromise, stop };
}

function waitForServe(
  signal: AbortSignal,
  worker: DispatchWorkerHandle,
  inbox: CaptureInbox | undefined,
): Promise<'worker' | 'capture' | 'abort'> {
  const aborted = new Promise<'abort'>((resolve) => {
    if (signal.aborted) resolve('abort');
    else signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });
  const capture = inbox ? inbox.exited.then(() => 'capture' as const) : new Promise<never>(() => {});
  return Promise.race([worker.exited.then(() => 'worker' as const), capture, aborted]);
}

export const LOOPBACK_HOST = '127.0.0.1';

// The desk mirrors the local demo topology: public gateway 15860, relay core
// 15861, n8n 15862 and its runner broker 15863. `serve` exposes only the
// signed private relay API on 15861, never the public gateway.
export const SERVICE_PORTS = Object.freeze({
  gateway: 15860,
  relay: 15861,
  n8n: 15862,
  n8nBroker: 15863,
});

// Used for admin commands that load a capture runtime but must not start any
// mail listener or touch the network.
export const ADMIN_CAPTURE_PORT = 45999;

// n8n gets first refusal on fresh deliveries. The queue is only drained by the
// service loop after this grace period, and only for already-due work.
export const FALLBACK_DELAY_MS = 15_000;
export const DISPATCH_INTERVAL_MS = 1_000;
export const DISPATCH_LIMIT = 8;
const MAX_DISPATCH_FAILURES = 3;

const MAX_PATH = 4096;
const MAX_ID = 128;
const MAX_HASH = 128;
const MAX_ATTEMPT = 1_000_000;
const CAPTURE_ATTEMPTS = 3;
const CAPTURE_TIMEOUT_MS = 10_000;
const CAPTURE_GRACE_MS = 5_000;
const MAX_CAPTURE_OUTPUT = 4096;

// The mail-runtime preflight is one isolated interpreter start: a fixed short
// timeout, no connection, no shell and no secret.
export const MAIL_RUNTIME_TIMEOUT_MS = 5_000;
const MAIL_PROBE = [
  'import sys',
  'if sys.version_info < (3, 9): raise SystemExit(2)',
  'import ssl, email, smtplib',
].join('\n');
const SUBMIT_MAIL_SCRIPT = fileURLToPath(new URL('./submit_mail.py', import.meta.url));

const INTAKE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const REVIEW_HASH = /^[A-Za-z0-9_-]{1,128}$/;
const READY_LINE = /^READY (\d{1,5})$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f]/;

const HELP = [
  'usage: node scripts/business.ts <command> [ABS_DIR ...] [--smtp]',
  '',
  'commands:',
  '  init ABS_DIR PROFILE_PATH',
  '  desk ABS_DIR',
  '  serve ABS_DIR [--smtp]',
  '  list ABS_DIR [--smtp]',
  '  review ABS_DIR ID [--smtp]',
  '  approve ABS_DIR ID REVIEW_HASH [--smtp]',
  '  reject ABS_DIR ID REVIEW_HASH [--smtp]',
  '  finish ABS_DIR ID REVIEW_HASH [--smtp]',
  '  resolve ABS_DIR ID ATTEMPT accepted|not_accepted OBSERVED_MS [--smtp]',
].join('\n');

const COMMAND_ARITY: Record<CommandName, number> = {
  init: 2,
  desk: 1,
  serve: 1,
  list: 1,
  review: 2,
  approve: 3,
  reject: 3,
  finish: 3,
  resolve: 5,
};

const SMTP_COMMANDS = new Set<CommandName>([
  'serve',
  'list',
  'review',
  'approve',
  'reject',
  'finish',
  'resolve',
]);

// A stable code, never a raw message: paths, keys and exception text never
// reach an operator terminal.
export class CliError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'CliError';
    this.code = code;
  }
}

export type CommandName =
  | 'init'
  | 'desk'
  | 'serve'
  | 'list'
  | 'review'
  | 'approve'
  | 'reject'
  | 'finish'
  | 'resolve';

export interface ParsedCommand {
  name: CommandName;
  smtp: boolean;
  operands: string[];
}

export interface Command extends ParsedCommand {
  directory: string;
  profilePath?: string;
  intakeId?: string;
  reviewHash?: string;
  attempt?: number;
  outcome?: 'accepted' | 'not_accepted';
  observedAt?: number;
}

export function parseCommand(argv: readonly string[]): ParsedCommand | { name: 'help' } {
  const args = [...argv];
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h' || args[0] === 'help')) {
    return { name: 'help' };
  }
  if (args.length === 0) throw new CliError('INVALID_ARGUMENTS');

  const name = args.shift() as CommandName;
  if (!Object.hasOwn(COMMAND_ARITY, name)) throw new CliError('INVALID_ARGUMENTS');

  let smtp = false;
  if (args[args.length - 1] === '--smtp') {
    smtp = true;
    args.pop();
  }
  // A duplicate, misplaced or unsupported --smtp is rejected, as is any other
  // option: ports and modes are never operator-supplied.
  if (args.some((arg) => arg.startsWith('-'))) throw new CliError('INVALID_ARGUMENTS');
  if (smtp && !SMTP_COMMANDS.has(name)) throw new CliError('INVALID_ARGUMENTS');
  if (args.length !== COMMAND_ARITY[name]) throw new CliError('INVALID_ARGUMENTS');

  return { name, smtp, operands: args };
}

function pathOperand(value: string): string {
  if (value.length === 0 || value.length > MAX_PATH || UNSAFE_TEXT.test(value)) {
    throw new CliError('INVALID_ARGUMENTS');
  }
  return value;
}

function idOperand(value: string): string {
  if (!INTAKE_ID.test(value)) throw new CliError('INVALID_ARGUMENTS');
  return value;
}

function hashOperand(value: string): string {
  if (!REVIEW_HASH.test(value)) throw new CliError('INVALID_ARGUMENTS');
  return value;
}

function integerOperand(value: string, min: number, max: number): number {
  if (!/^\d{1,16}$/.test(value)) throw new CliError('INVALID_ARGUMENTS');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new CliError('INVALID_ARGUMENTS');
  return number;
}

// Syntax (parseCommand) is separate from semantics (validateCommand): path
// absoluteness, identifier shapes and bounded numbers are checked here.
export function validateCommand(parsed: ParsedCommand): Command {
  if (parsed === null || typeof parsed !== 'object' || !Object.hasOwn(COMMAND_ARITY, parsed.name)) {
    throw new CliError('INVALID_ARGUMENTS');
  }
  if (!Array.isArray(parsed.operands) || typeof parsed.smtp !== 'boolean') {
    throw new CliError('INVALID_ARGUMENTS');
  }
  const operands = parsed.operands.map((operand) =>
    typeof operand === 'string' ? operand : (() => {
      throw new CliError('INVALID_ARGUMENTS');
    })(),
  );
  const command: Command = {
    name: parsed.name,
    smtp: parsed.smtp,
    operands,
    directory: pathOperand(operands[0] ?? ''),
  };
  if (!isAbsolute(command.directory)) throw new CliError('INVALID_ARGUMENTS');

  switch (command.name) {
    case 'init':
      command.profilePath = pathOperand(operands[1]);
      break;
    case 'review':
      command.intakeId = idOperand(operands[1]);
      break;
    case 'approve':
    case 'reject':
    case 'finish':
      command.intakeId = idOperand(operands[1]);
      command.reviewHash = hashOperand(operands[2]);
      break;
    case 'resolve':
      command.intakeId = idOperand(operands[1]);
      command.attempt = integerOperand(operands[2], 1, MAX_ATTEMPT);
      if (operands[3] !== 'accepted' && operands[3] !== 'not_accepted') {
        throw new CliError('INVALID_ARGUMENTS');
      }
      command.outcome = operands[3];
      command.observedAt = integerOperand(operands[4], 0, Number.MAX_SAFE_INTEGER);
      break;
    case 'desk':
    case 'serve':
    case 'list':
      break;
  }
  return command;
}

export function servicePorts(name: 'serve' | 'desk'): Readonly<Record<string, number>> {
  if (name === 'serve') return Object.freeze({ relay: SERVICE_PORTS.relay });
  if (name === 'desk') return Object.freeze({ ...SERVICE_PORTS });
  throw new CliError('INVALID_ARGUMENTS');
}

export function assertCapturePort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new CliError('INVALID_CAPTURE_PORT');
  }
  if (Object.values(SERVICE_PORTS).includes(port)) {
    throw new CliError('INVALID_CAPTURE_PORT');
  }
  return port;
}

export interface MailRuntimeOptions {
  env?: Record<string, string | undefined>;
  scriptPath?: string;
}

// Startup preflight for commands that can touch the mail runtime. It proves
// only that the isolated interpreter starts, the submitting script exists and
// the standard mail imports are available on Python >= 3.9: no connection, no
// recipient, no provider and no secret. The child sees PATH, an optional
// non-secret CLT DEVELOPER_DIR and locale values only.
export function checkMailRuntime(options: MailRuntimeOptions = {}): void {
  const env = options.env ?? process.env;
  const scriptPath = options.scriptPath ?? SUBMIT_MAIL_SCRIPT;
  try {
    if (!statSync(scriptPath).isFile()) throw new Error('not a file');
  } catch {
    throw new CliError('MAIL_RUNTIME_UNAVAILABLE');
  }
  const childEnv: NodeJS.ProcessEnv = {
    PATH: typeof env.PATH === 'string' ? env.PATH : '',
    LANG: typeof env.LANG === 'string' ? env.LANG : 'C.UTF-8',
    LC_ALL: typeof env.LC_ALL === 'string' ? env.LC_ALL : 'C.UTF-8',
  };
  if (typeof env.DEVELOPER_DIR === 'string' && env.DEVELOPER_DIR.length > 0) {
    childEnv.DEVELOPER_DIR = env.DEVELOPER_DIR;
  }
  const result = spawnSync('python3', ['-I', '-c', MAIL_PROBE], {
    encoding: 'utf8',
    timeout: MAIL_RUNTIME_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
  });
  if (result.error || result.status !== 0) {
    throw new CliError('MAIL_RUNTIME_UNAVAILABLE');
  }
}

// Real model access is opt-in, admin-configured and never active in CI.
export function realModelAllowed(env: Record<string, string | undefined>): boolean {
  return env.ALLOW_REAL_MODEL === '1' && !env.CI;
}

export function buildRelayOptions(runtime: any, allowRealModel: boolean): Record<string, unknown> {
  // The relay server owns the core; dispatch is a separate loop. The runtime
  // carries the persistent filename, signed keys, business profile, mail mode
  // and transport, so all of them reach the server unchanged.
  return { ...runtime, port: SERVICE_PORTS.relay, allowRealModel };
}

export function buildGatewayOptions(
  runtime: any,
  instance: any,
  directory: string,
  readInboxFn: (directory: string) => unknown,
  allowRealModel: boolean,
): Record<string, any> {
  return {
    capture: {
      runtime,
      readInbox: () => readInboxFn(join(directory, 'mail')),
    },
    n8nPort: SERVICE_PORTS.n8n,
    port: SERVICE_PORTS.gateway,
    corePort: SERVICE_PORTS.relay,
    bridgeKey: instance.bridgeKey,
    allowRealModel,
  };
}

export interface StaffRequest {
  method: 'listWork' | 'reviewWork' | 'decideWork' | 'finishWork' | 'resolveWork';
  args: unknown[];
}

export function staffRequest(command: Command): StaffRequest {
  switch (command.name) {
    case 'list':
      return { method: 'listWork', args: [] };
    case 'review':
      return { method: 'reviewWork', args: [command.intakeId] };
    case 'approve':
    case 'reject':
      return {
        method: 'decideWork',
        args: [command.intakeId, command.name === 'approve' ? 'approved' : 'rejected', command.reviewHash],
      };
    case 'finish':
      return { method: 'finishWork', args: [command.intakeId, command.reviewHash] };
    case 'resolve':
      return {
        method: 'resolveWork',
        args: [command.intakeId, command.attempt, command.outcome, command.observedAt],
      };
    default:
      throw new CliError('INVALID_ARGUMENTS');
  }
}

const REDACTED_KEYS = new Set([
  'token',
  'approval_token',
  'secret',
  'signingkey',
  'signing_key',
  'readkey',
  'read_key',
  'bridgekey',
  'bridge_key',
  'password',
  'credential',
  'credentials',
  'authorization',
  'apikey',
  'api_key',
]);

// Staff output is always JSON, but never carries transport credentials or raw
// buffers. Private review details stay because `review` is a deliberate act.
export function publicResult(value: unknown): unknown {
  return sanitize(value, 0);
}

function sanitize(value: unknown, depth: number): unknown {
  if (depth > 8) return '[truncated]';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return '[redacted]';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitize(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).slice(0, 100)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) continue;
      const item = sanitize((value as Record<string, unknown>)[key], depth + 1);
      if (item !== undefined) output[key] = item;
    }
    return output;
  }
  return value;
}

export interface CaptureInbox {
  port: number;
  child: ChildProcess;
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

export interface StartCaptureOptions {
  scriptPath?: string;
  timeoutMs?: number;
  graceMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Capture is the only default mail path. The child is the isolated loopback
// test inbox; it gets a minimal environment and its output is never echoed.
export async function startCaptureInbox(
  directory: string,
  options: StartCaptureOptions = {},
): Promise<CaptureInbox> {
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory.length > MAX_PATH || UNSAFE_TEXT.test(directory)) {
    throw new CliError('INVALID_ARGUMENTS');
  }
  const scriptPath = options.scriptPath ?? join(dirname(fileURLToPath(import.meta.url)), 'test_inbox.mjs');
  if (!isAbsolute(scriptPath)) throw new CliError('INVALID_ARGUMENTS');
  const mailDirectory = join(directory, 'mail');
  try {
    await mkdir(mailDirectory, { recursive: true, mode: 0o700 });
    await chmod(mailDirectory, 0o700);
    const info = await stat(mailDirectory);
    if (!info.isDirectory()) throw new CliError('CAPTURE_INBOX_FAILED');
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('CAPTURE_INBOX_FAILED');
  }

  // An ephemeral port can collide with a reserved service port; retry a
  // bounded number of times rather than stealing 15861 from the relay.
  for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt += 1) {
    const inbox = await spawnCapture(scriptPath, mailDirectory, options);
    try {
      assertCapturePort(inbox.port);
      return inbox;
    } catch {
      await inbox.stop();
    }
  }
  throw new CliError('CAPTURE_INBOX_FAILED');
}

function spawnCapture(
  scriptPath: string,
  mailDirectory: string,
  options: StartCaptureOptions,
): Promise<CaptureInbox> {
  const timeoutMs = options.timeoutMs ?? CAPTURE_TIMEOUT_MS;
  const graceMs = options.graceMs ?? CAPTURE_GRACE_MS;
  const child = spawn(process.execPath, [scriptPath, mailDirectory, '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '' },
  });

  let stopped = false;
  let settled = false;
  let output = '';
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // The child may already be gone.
    }
    const ended = await Promise.race([exited.then(() => true), delay(graceMs).then(() => false)]);
    if (!ended && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Nothing left to kill.
      }
      await Promise.race([exited, delay(1000)]);
    }
  };

  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void stop().finally(() => reject(new CliError('CAPTURE_INBOX_FAILED')));
    };

    timer = setTimeout(fail, timeoutMs);

    child.once('exit', (code) => {
      resolveExit(code);
      fail();
    });
    child.once('error', () => {
      resolveExit(null);
      fail();
    });
    child.stdout?.on('error', fail);
    child.stderr?.on('error', () => {});
    child.stderr?.on('data', () => {
      // Drain but never surface child diagnostics.
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      output = (output + chunk.toString('utf8')).slice(0, MAX_CAPTURE_OUTPUT);
      const newline = output.indexOf('\n');
      if (newline < 0) return;
      const match = READY_LINE.exec(output.slice(0, newline));
      if (!match) {
        fail();
        return;
      }
      const port = Number(match[1]);
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.stdout?.resume();
      resolve({ port, child, exited, stop });
    });
  });
}

export interface CliDeps {
  env: Record<string, string | undefined>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  log(line: string): void;
  error(line: string): void;
  loadRuntime(directory: string, capturePort?: number): Promise<any>;
  loadStaffRuntime?(directory: string, mode: 'capture' | 'smtp'): Promise<any>;
  checkMailRuntime?(): void;
  loadOperator(): Promise<any>;
  startCapture(directory: string): Promise<CaptureInbox>;
  startRelay(options: Record<string, unknown>): Promise<any>;
  startDispatchWorker?(options: DispatchWorkerOptions): Promise<DispatchWorkerHandle>;
  startGateway(options: Record<string, unknown>): Promise<any>;
  startInstance(options: Record<string, unknown>): Promise<any>;
  createRelay(options: Record<string, unknown>): any;
  readInbox(directory: string): Promise<unknown>;
  checkWebhookAuth(url: string, signal: AbortSignal): Promise<void>;
}

export interface RunOptions {
  deps?: Partial<CliDeps>;
  signal?: AbortSignal;
  installSignalHandlers?: boolean;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(finish, Math.min(Math.max(0, ms), 60_000));
    function finish(): void {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new Error('aborted'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function loadPending(specifier: string): Promise<any> {
  try {
    return await import(specifier);
  } catch {
    // Pending or broken deployment modules are one stable code, never a
    // module path or a stack trace.
    throw new CliError('DEPENDENCY_UNAVAILABLE');
  }
}

async function checkN8nWebhookAuth(url: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!signal.aborted) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return;
      // 404/503 mean the workflow is still loading; anything else is an
      // unprotected or unexpected webhook and must stop the desk.
      if (response.status !== 404 && response.status !== 503) {
        throw new CliError('N8N_WEBHOOK_UNPROTECTED');
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (signal.aborted) break;
    }
    if (Date.now() >= deadline) break;
    try {
      await sleepAbortable(250, signal);
    } catch {
      break;
    }
  }
  throw new CliError('N8N_WEBHOOK_NOT_READY');
}

function defaultDeps(): CliDeps {
  return {
    env: process.env,
    now: () => Date.now(),
    sleep: sleepAbortable,
    log: (line) => process.stdout.write(`${line}\n`),
    error: (line) => process.stderr.write(`${line}\n`),
    loadRuntime: async (directory, capturePort) => {
      const module = await loadPending('../src/business-runtime.ts');
      if (typeof module.loadBusinessRuntime !== 'function') throw new CliError('DEPENDENCY_UNAVAILABLE');
      return module.loadBusinessRuntime(directory, capturePort);
    },
    loadOperator: async () => {
      const module = await loadPending('../src/operator.ts');
      return module;
    },
    startCapture: (directory) => startCaptureInbox(directory),
    startRelay: (options) => startRelayServer(options as any),
    startGateway: (options) => startGateway(options as any),
    startInstance: (options) => startInstance(options as any),
    createRelay: (options) => createRelay(options as any),
    readInbox: (directory) => readInbox(directory),
    checkWebhookAuth: checkN8nWebhookAuth,
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new CliError('ABORTED');
}

interface SignalScope {
  signal: AbortSignal;
  abort(): void;
}

async function withSignals<T>(
  options: RunOptions,
  action: (scope: SignalScope) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const external = options.signal;
  const onExternal = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  const onSignal = (): void => controller.abort();
  const installed = options.installSignalHandlers === true;
  if (installed) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }
  try {
    return await action({ signal: controller.signal, abort: () => controller.abort() });
  } finally {
    if (external) external.removeEventListener('abort', onExternal);
    if (installed) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  }
}

async function loadRuntimeFor(
  deps: CliDeps,
  directory: string,
  smtp: boolean,
  capturePort?: number,
): Promise<any> {
  const runtime = smtp ? await deps.loadRuntime(directory) : await deps.loadRuntime(directory, capturePort);
  if (runtime === null || typeof runtime !== 'object') throw new CliError('DEPENDENCY_UNAVAILABLE');
  if (smtp) {
    // --smtp is only honoured when the deployment really is configured for
    // SMTP. The CLI never flips a live flag itself.
    if (runtime.mailMode !== 'smtp') throw new CliError('LIVE_MAIL_NOT_CONFIGURED');
  } else if (runtime.mailMode !== 'capture') {
    throw new CliError('MAIL_MODE_MISMATCH');
  }
  return runtime;
}

async function runDispatchLoop(
  deps: CliDeps,
  operator: any,
  relay: any,
  signal: AbortSignal,
  minimumQueueAgeMs: number,
  before: (nowMs: number) => boolean = () => true,
): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    if (before(deps.now())) {
      try {
        if (typeof operator.dispatchDue !== 'function') throw new CliError('DEPENDENCY_UNAVAILABLE');
        await operator.dispatchDue(relay, deps.now(), DISPATCH_LIMIT, minimumQueueAgeMs);
        failures = 0;
      } catch (error) {
        if (error instanceof CliError) throw error;
        failures += 1;
        if (failures >= MAX_DISPATCH_FAILURES) throw new CliError('DISPATCH_FAILED');
      }
    }
    try {
      await deps.sleep(DISPATCH_INTERVAL_MS, signal);
    } catch {
      break;
    }
  }
}

async function runInit(command: Command, deps: CliDeps): Promise<void> {
  const module = await loadPending('../src/business-runtime.ts');
  if (typeof module.initBusiness !== 'function') throw new CliError('DEPENDENCY_UNAVAILABLE');
  await module.initBusiness(command.directory, command.profilePath);
  deps.log(JSON.stringify({ ok: true, command: 'init' }));
}

async function runServe(command: Command, deps: CliDeps, options: RunOptions): Promise<void> {
  await withSignals(options, async ({ signal, abort }) => {
    const allowRealModel = realModelAllowed(deps.env);
    let inbox: CaptureInbox | undefined;
    let server: any;
    let worker: DispatchWorkerHandle | undefined;
    try {
      deps.checkMailRuntime?.();
      throwIfAborted(signal);
      let runtime: any;
      if (command.smtp) {
        runtime = await loadRuntimeFor(deps, command.directory, true);
      } else {
        inbox = await deps.startCapture(command.directory);
        throwIfAborted(signal);
        runtime = await loadRuntimeFor(deps, command.directory, false, inbox.port);
      }
      throwIfAborted(signal);
      // The relay owns the HTTP core; due dispatch is worker-only for serve.
      server = await deps.startRelay({
        ...buildRelayOptions(runtime, allowRealModel),
        dispatchOnlyInWorker: true,
      });
      throwIfAborted(signal);
      if (deps.startDispatchWorker) {
        worker = await deps.startDispatchWorker({
          directory: command.directory,
          capturePort: inbox?.port,
          env: deps.env,
        });
        throwIfAborted(signal);
      }
      // Ready is reported only after the relay and its dispatch worker opened.
      deps.log(JSON.stringify({ ready: true, service: 'relay', url: server.url }));

      if (worker) {
        const outcome = await waitForServe(signal, worker, inbox);
        if (outcome === 'capture') {
          if (signal.aborted) return;
          abort();
          throw new CliError('CAPTURE_INBOX_EXITED');
        }
        if (outcome === 'worker' && !signal.aborted) throw new CliError('DISPATCH_WORKER_EXITED');
        return;
      }

      const operator = await deps.loadOperator();
      // Due work is drained every tick, so a restart resumes the queue. This
      // loop never approves, rejects or resolves anything.
      const loop = runDispatchLoop(deps, operator, server.relay, signal, 0);
      if (!inbox) {
        await loop;
        return;
      }
      const winner = await Promise.race([
        loop.then(() => 'loop' as const),
        inbox.exited.then(() => 'capture' as const),
      ]);
      if (winner === 'capture') {
        if (signal.aborted) return;
        abort();
        await loop.catch(() => {});
        throw new CliError('CAPTURE_INBOX_EXITED');
      }
    } finally {
      try {
        // The worker owns the same database as the relay: stop it first.
        await worker?.stop();
      } catch {
        // Cleanup failures never replace the original bounded code.
      }
      try {
        await server?.close();
      } catch {
        // Cleanup failures never replace the original bounded code.
      }
      await inbox?.stop();
    }
  });
}

async function runDesk(command: Command, deps: CliDeps, options: RunOptions): Promise<void> {
  await withSignals(options, async ({ signal, abort }) => {
    const allowRealModel = realModelAllowed(deps.env);
    let inbox: CaptureInbox | undefined;
    let instance: any;
    let gateway: any;
    try {
      deps.checkMailRuntime?.();
      throwIfAborted(signal);
      inbox = await deps.startCapture(command.directory);
      throwIfAborted(signal);
      const runtime = await loadRuntimeFor(deps, command.directory, false, inbox.port);
      throwIfAborted(signal);

      instance = await deps.startInstance({
        ports: [
          SERVICE_PORTS.gateway,
          SERVICE_PORTS.relay,
          SERVICE_PORTS.n8n,
          SERVICE_PORTS.n8nBroker,
        ],
      });
      throwIfAborted(signal);

      gateway = await deps.startGateway(
        buildGatewayOptions(
          runtime,
          instance,
          command.directory,
          (mailDirectory) => deps.readInbox(mailDirectory),
          allowRealModel,
        ),
      );
      throwIfAborted(signal);

      // Do not print ready until the n8n intake webhook is proven to require
      // auth. The check is loopback-only.
      await deps.checkWebhookAuth(
        `http://${LOOPBACK_HOST}:${SERVICE_PORTS.n8n}/webhook/intake`,
        signal,
      );
      throwIfAborted(signal);
      deps.log(
        JSON.stringify({
          ready: true,
          service: 'desk',
          gateway: gateway.url,
          n8n: `http://${LOOPBACK_HOST}:${SERVICE_PORTS.n8n}`,
        }),
      );

      const operator = await deps.loadOperator();
      const relay = gateway?.core?.relay;
      if (!relay) throw new CliError('DEPENDENCY_UNAVAILABLE');
      const startedAt = deps.now();
      // n8n executes fresh deliveries first. The startup wait gives it that
      // head start, and the minimum queue age keeps protecting every freshly
      // queued item after startup, not just items seen during the wait.
      const loop = runDispatchLoop(
        deps,
        operator,
        relay,
        signal,
        FALLBACK_DELAY_MS,
        (nowMs) => nowMs - startedAt >= FALLBACK_DELAY_MS,
      );
      const winner = await Promise.race([
        loop.then(() => 'loop' as const),
        inbox.exited.then(() => 'capture' as const),
      ]);
      if (winner === 'capture') {
        if (signal.aborted) return;
        abort();
        await loop.catch(() => {});
        throw new CliError('CAPTURE_INBOX_EXITED');
      }
    } finally {
      try {
        await gateway?.close();
      } catch {
        // Cleanup failures never replace the original bounded code.
      }
      try {
        await instance?.close();
      } catch {
        // Cleanup failures never replace the original bounded code.
      }
      await inbox?.stop();
    }
  });
}

async function runStaff(
  command: Command,
  deps: CliDeps,
  injectedStaffLoader?: CliDeps['loadStaffRuntime'],
  injectedDeliveryLoader?: CliDeps['loadRuntime'],
): Promise<void> {
  // Staff administration is a data operation: it needs the private profile,
  // keys and an existing database, never a mail transport, smtp.json or live
  // settings. Only an explicitly injected test seam replaces the staff loader.
  // The delivery loader is never a fallback, not even when the directory is
  // absent: a missing path must not open a mail-capable runtime.
  const mode = command.smtp ? 'smtp' : 'capture';
  let runtime: any;
  if (injectedStaffLoader) {
    runtime = await injectedStaffLoader(command.directory, mode);
  } else if (injectedDeliveryLoader) {
    runtime = await loadRuntimeFor(
      deps,
      command.directory,
      command.smtp,
      command.smtp ? undefined : ADMIN_CAPTURE_PORT,
    );
  } else {
    runtime = await loadStaffRuntime(command.directory, mode);
  }
  const operator = await deps.loadOperator();
  const relay = deps.createRelay({ ...runtime });
  try {
    const request = staffRequest(command);
    const method = operator?.[request.method];
    if (typeof method !== 'function') throw new CliError('DEPENDENCY_UNAVAILABLE');
    const args =
      request.method === 'decideWork'
        ? [relay, runtime.signingKey, ...request.args]
        : [relay, ...request.args];
    const result = await method(...args);
    const text = JSON.stringify(publicResult(result));
    deps.log(text === undefined ? 'null' : text);
  } finally {
    try {
      relay.close();
    } catch {
      // The command result or bounded error is already being reported.
    }
  }
}

export async function runCli(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...(options.deps ?? {}) };
  try {
    const parsed = parseCommand(argv);
    if (parsed.name === 'help') {
      deps.log(HELP);
      return 0;
    }
    const command = validateCommand(parsed);
    switch (command.name) {
      case 'init':
        await runInit(command, deps);
        return 0;
      case 'desk':
        await runDesk(command, deps, options);
        return 0;
      case 'serve':
        await runServe(command, deps, options);
        return 0;
      default:
        await runStaff(command, deps, options.deps?.loadStaffRuntime, options.deps?.loadRuntime);
        return 0;
    }
  } catch (error) {
    deps.error(JSON.stringify({ error: error instanceof CliError ? error.code : 'COMMAND_FAILED' }));
    return 1;
  }
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.umask(0o077);
  runCli(process.argv.slice(2), {
    installSignalHandlers: true,
    deps: {
      checkMailRuntime: () => checkMailRuntime(),
      // The real CLI isolates dispatch on a worker; injected test deps keep
      // the existing in-process operator path.
      startDispatchWorker: (options) => startDispatchWorker(options),
    },
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write(`${JSON.stringify({ error: 'COMMAND_FAILED' })}\n`);
      process.exitCode = 1;
    });
}
