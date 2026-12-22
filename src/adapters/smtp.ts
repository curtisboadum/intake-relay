import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isReservedMailDomain } from '../mail-policy.ts';

export type SmtpMode = 'capture' | 'smtp';

export type SmtpResult = 'success' | 'retryable' | 'fatal' | 'timeout';

export interface SmtpTransportOptions {
  mode: SmtpMode;
  host: string;
  port: number;
  from: string;
  subject: string;
  recipient: (intakeId: string) => string;
  username?: string;
  password?: string;
}

export interface SmtpJob {
  outbox_id: string;
  intake_id: string;
  destination: 'smtp';
  mode: SmtpMode;
  payload: { reply: string };
}

export type SmtpTransport = (job: SmtpJob) => SmtpResult;

const SUBMIT_SCRIPT = fileURLToPath(
  new URL('../../scripts/submit_mail.py', import.meta.url),
);

const MAX_REPLY_BYTES = 64 * 1024;
const MAX_SUBJECT_CHARS = 200;
const MAX_ADDRESS_CHARS = 254;
const MAX_LOCAL_PART_CHARS = 64;
const MAX_CHILD_TIMEOUT_MS = 20_000;
const SOCKET_TIMEOUT_SECONDS = 10;
const MIN_HIGH_PORT = 1024;
const MAX_PORT = 65_535;

const ADDRESS_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const RESULTS = new Set<SmtpResult>([
  'success',
  'retryable',
  'fatal',
  'timeout',
]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function hasHeaderBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

function isCleanAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_ADDRESS_CHARS) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  if (!ADDRESS_PATTERN.test(value)) return false;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at >= value.length - 1) return false;
  return at <= MAX_LOCAL_PART_CHARS;
}

function isCleanSubject(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SUBJECT_CHARS &&
    !hasHeaderBreak(value) &&
    !CONTROL_CHARS.test(value) &&
    !LONE_SURROGATE.test(value)
  );
}

function domainOf(address: string): string {
  return address
    .slice(address.lastIndexOf('@') + 1)
    .toLowerCase();
}

function isHighPort(port: number): boolean {
  return (
    Number.isInteger(port) && port >= MIN_HIGH_PORT && port <= MAX_PORT
  );
}

function isUnsafeSmtpHost(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) {
    return true;
  }
  if (host !== host.trim()) return true;
  // Reject bracketed literals, IPv6 and any host carrying a port or path.
  if (/[\s/:[\]]/.test(host)) return true;
  // Reject dotted-quad IPv4 literals even though they look like hostnames.
  if (/^[0-9.]+$/.test(host)) return true;
  if (host.toLowerCase() === 'localhost') return true;
  if (isReservedMailDomain(host)) return true;
  return !HOSTNAME_PATTERN.test(host);
}

function ciIsEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.CI;
  if (value === undefined || value === '') return false;
  return value !== '0' && value.toLowerCase() !== 'false';
}

/** Pure host policy: no loopback, IP literal, reserved name or port/path. */
export function isSmtpHostAllowed(host: string): boolean {
  return !isUnsafeSmtpHost(host);
}

/**
 * Pure production gate. It reads only the supplied policy object so tests can
 * exercise it with inert dictionaries instead of live environment variables.
 */
export function smtpEnvironmentAllows(
  env: NodeJS.ProcessEnv,
  host: string,
): boolean {
  if (env.TEST_MODE !== '0') return false;
  if (env.DRY_RUN !== '0') return false;
  if (env.ALLOW_LIVE_SEND !== '1') return false;
  if (env.SMTP_ALLOWED_HOST !== host) return false;
  return !ciIsEnabled(env);
}

interface Prepared {
  ok: true;
  recipient: string;
}

interface Rejected {
  ok: false;
  status: SmtpResult;
}

function reject(status: SmtpResult = 'fatal'): Rejected {
  return { ok: false, status };
}

function prepare(
  options: SmtpTransportOptions,
  job: SmtpJob,
  env: NodeJS.ProcessEnv,
): Prepared | Rejected {
  if (!job || job.destination !== 'smtp') return reject();
  if (job.mode !== options.mode) return reject();
  if (
    typeof job.outbox_id !== 'string' ||
    job.outbox_id.length === 0 ||
    job.outbox_id.length > 200 ||
    hasHeaderBreak(job.outbox_id)
  ) {
    return reject();
  }
  if (
    typeof job.intake_id !== 'string' ||
    job.intake_id.length === 0 ||
    job.intake_id.length > 200
  ) {
    return reject();
  }
  if (
    !job.payload ||
    typeof job.payload.reply !== 'string' ||
    Buffer.byteLength(job.payload.reply, 'utf8') > MAX_REPLY_BYTES
  ) {
    return reject();
  }
  if (!isCleanAddress(options.from)) return reject();
  if (!isCleanSubject(options.subject)) return reject();

  let recipient: string;
  try {
    recipient = options.recipient(job.intake_id);
  } catch {
    return reject();
  }
  if (!isCleanAddress(recipient)) return reject();

  if (options.mode === 'capture') {
    if (options.host !== '127.0.0.1') return reject();
    if (!isHighPort(options.port)) return reject();
    if (
      !domainOf(options.from).endsWith('.test') ||
      !domainOf(recipient).endsWith('.test')
    ) {
      return reject();
    }
    if (options.username !== undefined || options.password !== undefined) {
      return reject();
    }
    return { ok: true, recipient };
  }

  if (!smtpEnvironmentAllows(env, options.host)) return reject();
  if (typeof options.username !== 'string' || options.username.length === 0) {
    return reject();
  }
  if (typeof options.password !== 'string' || options.password.length === 0) {
    return reject();
  }
  if (options.port !== 465) return reject();
  if (!isSmtpHostAllowed(options.host)) return reject();
  if (
    isReservedMailDomain(domainOf(options.from)) ||
    isReservedMailDomain(domainOf(recipient))
  ) {
    return reject();
  }
  return { ok: true, recipient };
}

function childEnvironment(
  source: NodeJS.ProcessEnv,
  gateHost?: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: source.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const key of [
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'DEVELOPER_DIR',
    'SYSTEMROOT',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
  ] as const) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  if (gateHost !== undefined) {
    // Only non-secret gate names cross into the child, and only after the
    // production policy above has validated them for this exact host.
    for (const key of [
      'TEST_MODE',
      'DRY_RUN',
      'ALLOW_LIVE_SEND',
      'SMTP_ALLOWED_HOST',
    ] as const) {
      const value = source[key];
      if (value !== undefined) environment[key] = value;
    }
  }
  return environment;
}

function parseStatus(stdout: string | null): SmtpResult | null {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
  const last = lines.at(-1);
  if (!last) return null;
  try {
    const parsed = JSON.parse(last) as { status?: unknown };
    if (
      typeof parsed.status === 'string' &&
      RESULTS.has(parsed.status as SmtpResult)
    ) {
      return parsed.status as SmtpResult;
    }
  } catch {
    // Fall through to the ambiguous outcome below.
  }
  return null;
}

export function createSmtpTransport(
  options: SmtpTransportOptions,
): SmtpTransport {
  if (!options || (options.mode !== 'capture' && options.mode !== 'smtp')) {
    throw new TypeError('SMTP transport mode must be capture or smtp');
  }
  if (typeof options.recipient !== 'function') {
    throw new TypeError('SMTP transport needs a recipient lookup');
  }
  return (job: SmtpJob): SmtpResult => {
    const prepared = prepare(options, job, process.env);
    if (!prepared.ok) return prepared.status;

    const input = JSON.stringify({
      mode: options.mode,
      host: options.host,
      port: options.port,
      from: options.from,
      to: prepared.recipient,
      subject: options.subject,
      body: job.payload.reply,
      outbox_id: job.outbox_id,
      username: options.username,
      password: options.password,
      timeout_seconds: SOCKET_TIMEOUT_SECONDS,
    });

    const result = spawnSync('python3', ['-I', SUBMIT_SCRIPT], {
      input,
      encoding: 'utf8',
      timeout: MAX_CHILD_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      shell: false,
      env: childEnvironment(
        process.env,
        options.mode === 'smtp' ? options.host : undefined,
      ),
    });

    const status = parseStatus(result.stdout);
    if (status) return status;
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)
      ?.code;
    if (errorCode === 'ENOENT' || errorCode === 'EACCES') return 'fatal';
    // A killed child, a timeout or an unreadable outcome is ambiguous: never
    // report it as safe to resend.
    return 'timeout';
  };
}
