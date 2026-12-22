// Portable business runtime for the private single-business deployment.
// Configuration comes only from admin-owned files and the process environment:
// a delivery job can never choose a recipient, host, credential or path.
// Node built-ins only. No network calls, no server bind and no logging of mail
// settings or message contents.

import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createSmtpTransport } from './adapters/smtp.ts';
import { validateBusiness } from './business.ts';
import type { BusinessProfile } from './business.ts';
import { isReservedMailDomain } from './mail-policy.ts';

export type MailMode = 'capture' | 'smtp';
export type TransportResult = 'success' | 'timeout' | 'retryable' | 'fatal';

export type BusinessRuntime = {
  business: BusinessProfile;
  mailMode: MailMode;
  filename: string;
  signingKey: Buffer;
  secret: Buffer;
  readKey: Buffer;
  transport: (job: any) => TransportResult;
};

// The subset of admin configuration the transport needs. It is separate from
// the public BusinessProfile contract, which never carries transport settings.
export interface BusinessTransportSettings {
  mode: MailMode;
  host: string;
  port: number;
  from: string;
  subject: string;
  filename: string;
  username?: string;
  password?: string;
}

export type InnerTransport = (job: any) => TransportResult;

// Plain-data input for the pure policy check. It carries no capability: the
// result is a list of problems, never a transport or a permission token, so a
// caller cannot forge live sending by passing a fabricated environment. The
// runtime is the only code that feeds it the real process environment.
export interface MailPolicyInput {
  mode: MailMode;
  host: string;
  from: string;
  recipient?: string;
  env: Record<string, string | undefined>;
}

const REPOSITORY_ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const LOOPBACK = '127.0.0.1';
const MIN_HIGH_PORT = 1024;
const MAX_PORT = 65_535;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ADDRESS_CHARS = 254;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_ID_CHARS = 200;

const HEX_KEY = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const KEY_FIELDS = ['readKey', 'secret', 'signingKey'] as const;
const SMTP_FIELDS = ['host', 'password', 'port', 'username'] as const;
const RESULTS = new Set<TransportResult>(['success', 'timeout', 'retryable', 'fatal']);

function fail(message: string): never {
  throw new Error(`business runtime: ${message}`);
}

function absolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    fail(`${label} must be an absolute path`);
  }
  return resolve(value);
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function modeOf(stat: Stats): number {
  return stat.mode & 0o7777;
}

function ownedByCurrentUser(stat: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

function requireOutsideRepository(target: string): void {
  const path = resolve(target);
  if (path === REPOSITORY_ROOT || path.startsWith(REPOSITORY_ROOT + sep)) {
    fail('the private directory must be outside the repository');
  }
}

function requirePrivateDirectory(path: string, label: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${label} must be a directory without links`);
  if (!ownedByCurrentUser(stat)) fail(`${label} must be owned by the current user`);
  if (modeOf(stat) !== 0o700) fail(`${label} has an insecure mode`);
}

function requirePrivateFile(path: string, label: string, maxBytes = MAX_CONFIG_BYTES): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`${label} must be a regular file without links`);
  if (!ownedByCurrentUser(stat)) fail(`${label} must be owned by the current user`);
  if (modeOf(stat) !== 0o600) fail(`${label} has an insecure mode`);
  if (stat.nlink !== 1) fail(`${label} must not be hard linked`);
  if (stat.size > maxBytes) fail(`${label} is too large`);
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${label} must be a JSON object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${label} must be a JSON object`);
  return value as Record<string, unknown>;
}

function closedFields(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(`${label} has unsupported field(s): ${unknown.sort().join(', ')}`);
  for (const field of allowed) {
    if (!Object.hasOwn(record, field)) fail(`${label} is missing ${field}`);
  }
}

function readPrivateJson(path: string, label: string): unknown {
  requirePrivateFile(path, label);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    fail(`${label} is unreadable`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(`${label} is not valid JSON`);
  }
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

function isCleanAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ADDRESS_CHARS) return false;
  if (!PRINTABLE_ASCII.test(value)) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !LOCAL_PART.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2 || labels[labels.length - 1].length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

function requireCleanAddress(value: unknown, label: string): string {
  if (!isCleanAddress(value)) fail(`${label} must be a clean single ASCII address`);
  return value;
}

function isPublicHostname(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) return false;
  if (host !== host.trim()) return false;
  if (/[\s/:[\]@]/.test(host)) return false;
  if (/^[0-9.]+$/.test(host)) return false;
  if (host.toLowerCase() === 'localhost') return false;
  if (isReservedMailDomain(host)) return false;
  return HOSTNAME.test(host);
}

function isHighPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= MIN_HIGH_PORT && (value as number) <= MAX_PORT;
}

function ciEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.CI;
  if (value === undefined || value === '') return false;
  return value !== '0' && value.toLowerCase() !== 'false';
}

function hasLiveFlags(env: Record<string, string | undefined>): boolean {
  return (
    env.TEST_MODE === '0' ||
    env.DRY_RUN === '0' ||
    env.ALLOW_LIVE_SEND === '1' ||
    env.SMTP_ALLOWED_HOST !== undefined
  );
}

// Pure guard over plain data. Capture mail is loopback test mail only; live
// mail needs every explicit gate, no CI and a real sender/recipient domain.
export function mailPolicyProblems(input: MailPolicyInput): string[] {
  if (typeof input !== 'object' || input === null) return ['mail policy is required'];
  const env = input.env ?? {};
  const problems: string[] = [];

  if (input.mode === 'capture') {
    if (hasLiveFlags(env)) problems.push('capture cannot use live transport settings');
    if (!domainOf(input.from).endsWith('.test')) problems.push('capture requires a .test sender');
    if (input.recipient !== undefined && !domainOf(input.recipient).endsWith('.test')) {
      problems.push('capture recipient must be a .test address');
    }
    return problems;
  }

  if (input.mode !== 'smtp') return ['invalid mail mode'];

  if (env.TEST_MODE !== '0' || env.DRY_RUN !== '0' || env.ALLOW_LIVE_SEND !== '1') {
    problems.push('live transport requires TEST_MODE=0, DRY_RUN=0 and ALLOW_LIVE_SEND=1');
  }
  if (env.SMTP_ALLOWED_HOST !== input.host) {
    problems.push('live transport requires SMTP_ALLOWED_HOST to match smtp.json');
  }
  if (ciEnabled(env)) problems.push('live transport is disabled in CI');
  if (isReservedMailDomain(domainOf(input.from))) problems.push('smtp sender must be a real domain');
  if (input.recipient !== undefined && isReservedMailDomain(domainOf(input.recipient))) {
    problems.push('smtp recipient must be a real domain');
  }
  return problems;
}

// The one bridge between the real process environment and the pure guard.
// Callers cannot supply an environment: every check reads process.env here.
function requireMailPolicy(input: Omit<MailPolicyInput, 'env'>): void {
  const problems = mailPolicyProblems({ ...input, env: process.env });
  if (problems.length > 0) fail(problems[0]);
}

interface BusinessKeys {
  secret: Buffer;
  signingKey: Buffer;
  readKey: Buffer;
}

interface ModeFields {
  mode: MailMode;
  host: string;
  port: number;
  from: string;
  username?: string;
  password?: string;
}

interface MailSettings extends ModeFields {
  subject: string;
}

interface ModeFieldsInput {
  mode: unknown;
  host: unknown;
  port: unknown;
  from: unknown;
  username?: unknown;
  password?: unknown;
}

// One validation path for the settings loaded from files and the settings
// rebuilt by the transport. It never reads the environment.
function checkedModeFields(input: ModeFieldsInput): ModeFields {
  if (input.mode !== 'capture' && input.mode !== 'smtp') fail('transport mode must be capture or smtp');
  const mode = input.mode;
  const from = requireCleanAddress(input.from, 'sender');
  if (typeof input.host !== 'string' || input.host.length === 0) fail('transport host is required');
  const host = input.host;

  if (mode === 'capture') {
    if (host !== LOOPBACK) fail('capture host must be 127.0.0.1');
    if (!isHighPort(input.port)) fail('capture port must be a high TCP port');
    if (!domainOf(from).endsWith('.test')) fail('capture requires a .test sender');
    if (input.username !== undefined || input.password !== undefined) {
      fail('capture must not carry credentials');
    }
    return { mode, host, port: input.port, from };
  }

  if (input.port !== 465) fail('smtp port must be 465');
  if (!isPublicHostname(host)) fail('smtp host must be a public hostname');
  if (isReservedMailDomain(domainOf(from))) fail('smtp sender must be a real domain');
  if (typeof input.username !== 'string' || input.username.length === 0 || input.username.length > 320) {
    fail('smtp username is required');
  }
  if (typeof input.password !== 'string' || input.password.length === 0 || input.password.length > 1024) {
    fail('smtp password is required');
  }
  return { mode, host, port: 465, from, username: input.username, password: input.password };
}

function requireCleanSubject(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 200 ||
    /[\r\n]/.test(value) ||
    !/^[\x20-\x7e]+$/.test(value)
  ) {
    fail('transport subject must be one clean ASCII header line');
  }
  return value;
}

function newKeys(): { secret: string; signingKey: string; readKey: string } {
  const values = new Set<string>();
  while (values.size < 3) values.add(randomBytes(32).toString('hex'));
  const [secret, signingKey, readKey] = [...values];
  return { secret, signingKey, readKey };
}

function loadKeys(path: string): BusinessKeys {
  const record = plainRecord(readPrivateJson(path, 'keys.json'), 'keys.json');
  closedFields(record, KEY_FIELDS, 'keys.json');

  const hex: Record<string, string> = {};
  for (const field of KEY_FIELDS) {
    const value = record[field];
    if (typeof value !== 'string' || !HEX_KEY.test(value)) {
      fail(`keys.json ${field} must be 32 bytes of lowercase hex`);
    }
    hex[field] = value;
  }
  if (new Set(Object.values(hex)).size !== KEY_FIELDS.length) fail('keys.json keys must be independent');

  return {
    secret: Buffer.from(hex.secret, 'hex'),
    signingKey: Buffer.from(hex.signingKey, 'hex'),
    readKey: Buffer.from(hex.readKey, 'hex'),
  };
}

function openPrivateDirectory(directory: string): string {
  const absolute = absolutePath(directory, 'directory');
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('directory must be a directory without links');
  if (!ownedByCurrentUser(stat)) fail('directory must be owned by the current user');
  if (modeOf(stat) !== 0o700) fail('directory has an insecure mode');
  // /var on Darwin is a symlink to /private/var. Canonicalise after rejecting a
  // final symlink so the returned absolute paths name the real private tree.
  const canonical = realpathSync(absolute);
  requireOutsideRepository(canonical);
  return canonical;
}

function databasePath(directory: string): string {
  const filename = join(directory, 'relay.sqlite');
  if (dirname(filename) !== directory) fail('relay.sqlite must live directly under the private directory');
  if (pathExists(filename)) requirePrivateFile(filename, 'relay.sqlite', Number.MAX_SAFE_INTEGER);
  return filename;
}

// Capture is chosen explicitly by port. A configured smtp.json means the
// directory already belongs to SMTP mode, so capture refuses to open at all.
function captureSettings(profile: BusinessProfile, port: unknown, smtpPath: string): MailSettings {
  if (pathExists(smtpPath)) fail('smtp.json is configured; capture mode cannot open');
  const fields = checkedModeFields({ mode: 'capture', host: LOOPBACK, port, from: profile.from });
  requireMailPolicy({ mode: 'capture', host: fields.host, from: fields.from });
  return { ...fields, subject: profile.subject };
}

function liveSettings(directory: string, profile: BusinessProfile): MailSettings {
  const path = join(directory, 'smtp.json');
  if (!pathExists(path)) fail('no mail mode configured');

  const record = plainRecord(readPrivateJson(path, 'smtp.json'), 'smtp.json');
  closedFields(record, SMTP_FIELDS, 'smtp.json');

  const fields = checkedModeFields({
    mode: 'smtp',
    host: record.host,
    port: record.port,
    from: profile.from,
    username: record.username,
    password: record.password,
  });
  requireMailPolicy({ mode: 'smtp', host: fields.host, from: fields.from });
  return { ...fields, subject: profile.subject };
}

function transportSettings(settings: BusinessTransportSettings): BusinessTransportSettings {
  if (typeof settings !== 'object' || settings === null) fail('transport settings are required');
  const fields = checkedModeFields(settings);
  const filename = absolutePath(settings.filename, 'database path');
  const subject = requireCleanSubject(settings.subject);
  return { ...fields, subject, filename };
}

// Initialise a brand new private business directory from trusted admin
// configuration. Nothing is created before the profile validates.
export function initBusiness(directory: string, profilePath: string): void {
  const requested = absolutePath(directory, 'directory');
  const source = absolutePath(profilePath, 'profile path');

  const sourceStat = lstatSync(source);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    fail('profile path must be a regular file without links');
  }
  if (sourceStat.size > MAX_CONFIG_BYTES) fail('profile path is too large');

  let text: string;
  try {
    text = readFileSync(source, 'utf8');
  } catch {
    fail('profile path is unreadable');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('profile path is not valid JSON');
  }
  const business = validateBusiness(raw);

  const parent = dirname(requested);
  let parentStat: Stats;
  try {
    parentStat = lstatSync(parent);
  } catch {
    fail('parent directory must exist');
  }
  if (!parentStat.isDirectory()) fail('parent must be a directory');

  // Canonicalise the parent first: on Darwin a temp path under /var is really
  // /private/var, and the repository check must compare real paths.
  const target = join(realpathSync(parent), basename(requested));
  requireOutsideRepository(target);
  if (pathExists(target)) fail('target already exists');

  mkdirSync(target, { mode: 0o700 });
  chmodSync(target, 0o700);

  try {
    const profileFile = join(target, 'profile.json');
    writeFileSync(profileFile, `${JSON.stringify(business, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(profileFile, 0o600);

    const keysFile = join(target, 'keys.json');
    writeFileSync(keysFile, `${JSON.stringify(newKeys(), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(keysFile, 0o600);

    const mail = join(target, 'mail');
    mkdirSync(mail, { mode: 0o700 });
    chmodSync(mail, 0o700);
  } catch (error) {
    // Only the paths this call has just created are removed.
    for (const name of ['profile.json', 'keys.json']) {
      try {
        rmSync(join(target, name), { force: true });
      } catch {
        // Best effort cleanup; the original error is what matters.
      }
    }
    try {
      rmSync(join(target, 'mail'), { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
    try {
      rmSync(target, { force: true });
    } catch {
      // Best effort cleanup.
    }
    throw error;
  }
}

// Load the private deployment configuration. Every file, mode, owner and link
// is checked before the database path is handed out, and the database itself
// is only opened read-only at send time.
export function loadBusinessRuntime(directory: string, capturePort?: number): BusinessRuntime {
  const base = openPrivateDirectory(directory);
  const business = validateBusiness(readPrivateJson(join(base, 'profile.json'), 'profile.json'));
  const keys = loadKeys(join(base, 'keys.json'));
  requirePrivateDirectory(join(base, 'mail'), 'mail directory');
  const filename = databasePath(base);

  const mail =
    capturePort === undefined
      ? liveSettings(base, business)
      : captureSettings(business, capturePort, join(base, 'smtp.json'));

  const settings: BusinessTransportSettings = { ...mail, filename };
  const transport = makeTransport(settings, (recipient) =>
    createSmtpTransport({
      mode: settings.mode,
      host: settings.host,
      port: settings.port,
      from: settings.from,
      subject: settings.subject,
      recipient,
      ...(settings.username === undefined ? {} : { username: settings.username }),
      ...(settings.password === undefined ? {} : { password: settings.password }),
    }),
  );

  return {
    business,
    mailMode: mail.mode,
    filename,
    signingKey: keys.signingKey,
    secret: keys.secret,
    readKey: keys.readKey,
    transport,
  };
}

// Load the configuration an admin/staff operation needs. It validates the same
// private directory, profile, keys and existing database as the full runtime,
// but never reads smtp.json, never derives a transport from the environment and
// never connects. The inert transport throws if anything tries to send through
// a staff process, so offline data access carries no mail capability at all.
export function loadStaffRuntime(directory: string, mode: MailMode): BusinessRuntime {
  if (mode !== 'capture' && mode !== 'smtp') fail('invalid mail mode');
  const base = openPrivateDirectory(directory);
  const business = validateBusiness(readPrivateJson(join(base, 'profile.json'), 'profile.json'));
  const keys = loadKeys(join(base, 'keys.json'));
  const filename = databasePath(base);
  // A staff command must never create a database (or pin identity) by typo.
  if (!pathExists(filename)) fail('relay.sqlite must already exist');

  const transport = (): TransportResult => {
    throw new Error('staff runtime has no mail transport');
  };

  return {
    business,
    mailMode: mode,
    filename,
    signingKey: keys.signingKey,
    secret: keys.secret,
    readKey: keys.readKey,
    transport,
  };
}

export interface CustomerSiteSettings {
  brand: { name: string; services: Array<{ id: string; label: string }> };
  secret: Buffer;
}

// Customer-only website settings: exactly the public brand data the browser
// may see and the one relay secret the server-side submit bridge needs. It
// validates the same private directory, profile and keys as the full runtime,
// refuses every SMTP/live configuration, and returns nothing else: no signing
// key, read key, transport, database path or mail settings.
export function loadCustomerSiteSettings(directory: string): CustomerSiteSettings {
  const base = openPrivateDirectory(directory);
  const business = validateBusiness(readPrivateJson(join(base, 'profile.json'), 'profile.json'));
  const keys = loadKeys(join(base, 'keys.json'));

  if (pathExists(join(base, 'smtp.json'))) {
    fail('smtp.json is configured; the customer site is capture-only');
  }
  // Capture policy is the bridge to the real environment: it rejects live
  // flags and any sender outside .test without needing a port or a transport.
  requireMailPolicy({ mode: 'capture', host: LOOPBACK, from: business.from });

  const services = Object.entries(business.services).map(([id, service]) => ({
    id,
    label: service.label,
  }));
  return {
    brand: { name: business.name, services },
    secret: keys.secret,
  };
}

// Resolve one recipient from persisted intake state at send time. The database
// is opened read-only, the lookup is a single bound query on the primary key,
// the email is read only with explicit consent, and the handle is closed
// promptly on every path.
export function resolveRecipient(filename: string, intakeId: string, mode: MailMode): string {
  const path = absolutePath(filename, 'database path');
  if (mode !== 'capture' && mode !== 'smtp') fail('invalid mail mode');
  if (
    typeof intakeId !== 'string' ||
    intakeId.length === 0 ||
    intakeId.length > MAX_ID_CHARS ||
    !SAFE_ID.test(intakeId)
  ) {
    fail('invalid intake id');
  }

  let db: DatabaseSync | undefined;
  try {
    try {
      db = new DatabaseSync(path, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000;');
    } catch {
      fail('intake database is unavailable');
    }

    let row: { raw_json?: unknown } | undefined;
    try {
      row = db.prepare('SELECT raw_json FROM intake_events WHERE intake_id = ?').get(intakeId) as
        | { raw_json?: unknown }
        | undefined;
    } catch {
      fail('intake lookup failed');
    }
    if (!row || typeof row.raw_json !== 'string') fail('intake not found');

    let envelope: unknown;
    try {
      envelope = JSON.parse(row.raw_json);
    } catch {
      fail('intake record is invalid');
    }
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
      fail('intake record is invalid');
    }
    const payload = (envelope as Record<string, unknown>).payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      fail('intake record is invalid');
    }
    const record = payload as Record<string, unknown>;
    if (record.consent !== true) fail('recipient consent is required');
    const email = record.email;
    if (!isCleanAddress(email)) fail('recipient address is invalid');
    if (mode === 'capture' && !domainOf(email).endsWith('.test')) {
      fail('capture recipient must be a .test address');
    }
    return email;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // A failed close is not a reason to leak the handle again.
      }
    }
  }
}

// Rebuild the job from the fields the transport may see. Anything else on the
// caller object (a recipient, cc, credential) is dropped, never forwarded.
// The recipient is resolved exactly once per call; the SMTP adapter reuses the
// same cached value instead of querying the intake database again.
function prepareJob(
  settings: BusinessTransportSettings,
  job: any,
  resolveOnce: (intakeId: string) => string,
): Record<string, unknown> {
  if (typeof job !== 'object' || job === null || Array.isArray(job)) fail('job must be an object');
  if (job.destination !== 'smtp') fail('job destination must be smtp');
  if (job.mode !== settings.mode) fail('job mode does not match the runtime');

  const outboxId = job.outbox_id;
  const intakeId = job.intake_id;
  if (
    typeof outboxId !== 'string' ||
    outboxId.length === 0 ||
    outboxId.length > MAX_ID_CHARS ||
    !SAFE_ID.test(outboxId)
  ) {
    fail('invalid outbox id');
  }
  if (
    typeof intakeId !== 'string' ||
    intakeId.length === 0 ||
    intakeId.length > MAX_ID_CHARS ||
    !SAFE_ID.test(intakeId)
  ) {
    fail('invalid intake id');
  }

  const payload = job.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail('job payload must be an object');
  }
  const reply = (payload as Record<string, unknown>).reply;
  if (typeof reply !== 'string' || Buffer.byteLength(reply, 'utf8') > MAX_REPLY_BYTES) {
    fail('job reply must be bounded text');
  }

  const recipient = resolveOnce(intakeId);
  requireMailPolicy({ mode: settings.mode, host: settings.host, from: settings.from, recipient });

  return {
    outbox_id: outboxId,
    intake_id: intakeId,
    destination: 'smtp',
    mode: settings.mode,
    payload: { reply },
  };
}

function makeTransport(
  settings: BusinessTransportSettings,
  createInner: (recipient: (intakeId: string) => string) => InnerTransport,
): (job: any) => TransportResult {
  const config = transportSettings(settings);
  let cached: { intakeId: string; email: string } | undefined;

  const resolveOnce = (intakeId: string): string => {
    if (cached === undefined || cached.intakeId !== intakeId) {
      cached = { intakeId, email: resolveRecipient(config.filename, intakeId, config.mode) };
    }
    return cached.email;
  };

  const inner = createInner(resolveOnce);
  if (typeof inner !== 'function') fail('transport must be a function');

  return (job: any): TransportResult => {
    cached = undefined;
    let safeJob: Record<string, unknown>;
    try {
      safeJob = prepareJob(config, job, resolveOnce);
    } catch {
      return 'fatal';
    }
    try {
      const result = inner(safeJob);
      return RESULTS.has(result as TransportResult) ? (result as TransportResult) : 'timeout';
    } catch {
      // An exception after the attempt started is ambiguous: never report it as
      // retryable, because that could send the same mail twice.
      return 'timeout';
    }
  };
}

// Wrap one transport with the runtime's own gates. The transport is re-checked
// on every call, independently of whatever the adapter does, so a changed
// environment or a mismatched job never reaches the network.
export function createBusinessTransport(
  settings: BusinessTransportSettings,
  inner: InnerTransport,
): (job: any) => TransportResult {
  if (typeof inner !== 'function') fail('transport must be a function');
  return makeTransport(settings, () => inner);
}
