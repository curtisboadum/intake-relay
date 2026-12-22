// Office storage CLI: preflight, consistent backup and maintenance restore for
// the private single-business workspace. Node built-ins only.
//
//   node scripts/office-storage.ts check ABS_DIR
//   node scripts/office-storage.ts backup ABS_DIR NEW_ABS_DIR
//   node scripts/office-storage.ts restore ARCHIVE_ABS_DIR NEW_ABS_DIR
//
// Every failure is one JSON object with a reason code. Paths, file contents,
// profile strings and underlying errors are never printed.
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { validateBusiness } from '../src/business.ts';

const REPOSITORY_ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const SNAPSHOT_FILES = ['profile.json', 'relay.sqlite'] as const;
const ARCHIVE_FILES = ['manifest.json', ...SNAPSHOT_FILES];
const SENSITIVE_FILES = new Set(['profile.json', 'keys.json', 'relay.sqlite', 'smtp.json']);
const RELAY_TABLES = ['intake_events', 'outbox', 'delivery_attempts'] as const;
const MANIFEST_VERSION = 1;
const MAX_CONFIG_BYTES = 64 * 1024;
const HEX_HASH = /^[0-9a-f]{64}$/;

export interface CheckReport {
  ok: true;
  command: 'check';
  privacy: 'ok';
  profile: 'ok';
  sqlite: 'ok' | 'absent';
  active_attempts: number;
  unknown: number;
}

export interface BackupReport {
  ok: true;
  command: 'backup';
  snapshot: 'ok';
  files: number;
}

export interface RestoreReport {
  ok: true;
  command: 'restore';
  restored: 'ok';
  files: number;
}

export class StorageError extends Error {
  readonly code: string;

  constructor(code: string) {
    // The code is the only message: no path, contents or underlying error.
    super(code);
    this.name = 'StorageError';
    this.code = code;
  }
}

function refuse(code: string): never {
  throw new StorageError(code);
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

function requireOutsideRepository(path: string): void {
  if (path === REPOSITORY_ROOT || path.startsWith(REPOSITORY_ROOT + sep)) {
    refuse('REPOSITORY_PATH');
  }
}

// The final component stays unresolved so the caller's lstat always sees a
// final symlink; only the existing parent is canonicalised.
function outsidePath(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) refuse('NOT_ABSOLUTE');
  const absolute = resolve(value);
  const parent = dirname(absolute);
  let parentStat: Stats;
  try {
    parentStat = lstatSync(parent);
  } catch {
    refuse('MISSING');
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) refuse('UNSAFE_PATH');
  const canonical = join(realpathSync(parent), basename(absolute));
  requireOutsideRepository(canonical);
  return canonical;
}

function privateDirectory(value: string): string {
  const absolute = outsidePath(value);
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink()) refuse('SYMLINK');
  if (!stat.isDirectory()) refuse('NOT_DIRECTORY');
  if (!ownedByCurrentUser(stat)) refuse('NOT_OWNED');
  if (modeOf(stat) !== 0o700) refuse('INSECURE_MODE');
  return realpathSync(absolute);
}

function privateFile(path: string, maxBytes = Number.MAX_SAFE_INTEGER): Stats {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    refuse('MISSING');
  }
  if (stat.isSymbolicLink()) refuse('SYMLINK');
  if (!stat.isFile()) refuse('NOT_REGULAR_FILE');
  if (!ownedByCurrentUser(stat)) refuse('NOT_OWNED');
  if (modeOf(stat) !== 0o600) refuse('INSECURE_MODE');
  if (stat.nlink !== 1) refuse('HARD_LINK');
  if (stat.size > maxBytes) refuse('TOO_LARGE');
  return stat;
}

// Every entry stays inside the private tree and no entry is a link.
function checkEntries(directory: string): void {
  for (const name of readdirSync(directory)) {
    const entry = join(directory, name);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) refuse('SYMLINK');
    if (stat.isDirectory()) {
      if (!ownedByCurrentUser(stat) || modeOf(stat) !== 0o700) refuse('INSECURE_MODE');
      continue;
    }
    if (!stat.isFile()) refuse('NOT_REGULAR_FILE');
    if (!ownedByCurrentUser(stat)) refuse('NOT_OWNED');
    if (stat.nlink !== 1) refuse('HARD_LINK');
    if (SENSITIVE_FILES.has(name) && modeOf(stat) !== 0o600) refuse('INSECURE_MODE');
  }
  for (const name of readdirSync(join(directory, 'mail'))) {
    const stat = lstatSync(join(directory, 'mail', name));
    if (stat.isSymbolicLink()) refuse('SYMLINK');
    if (!stat.isFile()) refuse('NOT_REGULAR_FILE');
    if (stat.nlink !== 1) refuse('HARD_LINK');
  }
}

function readProfile(directory: string): void {
  const path = join(directory, 'profile.json');
  privateFile(path, MAX_CONFIG_BYTES);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    refuse('PROFILE_INVALID');
  }
  try {
    validateBusiness(raw);
  } catch {
    refuse('PROFILE_INVALID');
  }
}

function openReadOnly(path: string): DatabaseSync {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    return db;
  } catch {
    refuse('SQLITE_INVALID');
  }
}

function openReadWrite(path: string): DatabaseSync {
  try {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 2000;');
    return db;
  } catch {
    refuse('SQLITE_INVALID');
  }
}

function integrity(db: DatabaseSync): void {
  let rows: unknown[];
  try {
    rows = db.prepare('PRAGMA integrity_check').all() as unknown[];
  } catch {
    refuse('SQLITE_INVALID');
  }
  if (rows.length !== 1 || String((rows[0] as { integrity_check?: unknown }).integrity_check) !== 'ok') {
    refuse('SQLITE_INVALID');
  }
}

function count(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

interface SnapshotState {
  activeAttempts: number;
  unknown: number;
  reason?: 'IN_FLIGHT' | 'UNRESOLVED_DELIVERY' | 'PENDING_MAIL';
}

// A snapshot is only safe when no delivery can be claimed, retried or
// reconciled after a restore. In-flight and unknown work needs a human first;
// queued or retry-wait mail would go stale and is refused too.
function snapshotState(db: DatabaseSync, strict: boolean): SnapshotState {
  if (!RELAY_TABLES.every((table) => hasTable(db, table))) {
    if (strict) refuse('SQLITE_INVALID');
    return { activeAttempts: 0, unknown: 0 };
  }
  const activeAttempts = count(db, "SELECT count(*) AS n FROM delivery_attempts WHERE status = 'in_flight'");
  const unknown = count(db, "SELECT count(*) AS n FROM intake_events WHERE status = 'DELIVERY_UNKNOWN'");
  const inFlight = count(db, "SELECT count(*) AS n FROM outbox WHERE status = 'IN_FLIGHT'");
  const unresolved = count(db, "SELECT count(*) AS n FROM outbox WHERE status = 'DELIVERY_UNKNOWN'");
  const pending = count(db, "SELECT count(*) AS n FROM outbox WHERE status IN ('QUEUED', 'RETRY_WAIT')");
  const queued = count(
    db,
    "SELECT count(*) AS n FROM intake_events WHERE status IN ('DELIVERY_QUEUED', 'RETRY_WAIT')",
  );
  if (inFlight > 0 || activeAttempts > 0) return { activeAttempts, unknown, reason: 'IN_FLIGHT' };
  if (unknown > 0 || unresolved > 0) return { activeAttempts, unknown, reason: 'UNRESOLVED_DELIVERY' };
  if (pending > 0 || queued > 0) return { activeAttempts, unknown, reason: 'PENDING_MAIL' };
  return { activeAttempts, unknown };
}

export function checkWorkspace(directory: string): CheckReport {
  const base = privateDirectory(directory);
  readProfile(base);
  privateFile(join(base, 'keys.json'), MAX_CONFIG_BYTES);
  privateDirectory(join(base, 'mail'));
  checkEntries(base);

  let sqlite: 'ok' | 'absent' = 'absent';
  let state: SnapshotState = { activeAttempts: 0, unknown: 0 };
  const dbPath = join(base, 'relay.sqlite');
  if (pathExists(dbPath)) {
    privateFile(dbPath);
    const db = openReadOnly(dbPath);
    try {
      integrity(db);
      state = snapshotState(db, false);
    } finally {
      db.close();
    }
    sqlite = 'ok';
  }

  return {
    ok: true,
    command: 'check',
    privacy: 'ok',
    profile: 'ok',
    sqlite,
    active_attempts: state.activeAttempts,
    unknown: state.unknown,
  };
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function prepareNewDirectory(destination: string): string {
  const target = outsidePath(destination);
  if (pathExists(target)) {
    if (lstatSync(target).isSymbolicLink()) refuse('DESTINATION_UNSAFE');
    refuse('DESTINATION_EXISTS');
  }
  return target;
}

export async function backupWorkspace(
  directory: string,
  destination: string,
  options: { now?: number } = {},
): Promise<BackupReport> {
  const base = privateDirectory(directory);
  checkWorkspace(base);

  const dbPath = join(base, 'relay.sqlite');
  if (!pathExists(dbPath)) refuse('MISSING');
  privateFile(dbPath);

  const sourceDb = openReadOnly(dbPath);
  let state: SnapshotState;
  try {
    integrity(sourceDb);
    state = snapshotState(sourceDb, true);
  } finally {
    sourceDb.close();
  }
  if (state.reason !== undefined) refuse(state.reason);

  const target = prepareNewDirectory(destination);
  try {
    mkdirSync(target, { mode: 0o700 });
  } catch (error) {
    refuse((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'DESTINATION_EXISTS' : 'DESTINATION_UNSAFE');
  }
  chmodSync(target, 0o700);

  try {
    // Only the validated profile and the database snapshot travel. Keys,
    // smtp.json and captured mail are never read into the archive.
    const profile = readFileSync(join(base, 'profile.json'));
    writeFileSync(join(target, 'profile.json'), profile, { flag: 'wx', mode: 0o600 });
    chmodSync(join(target, 'profile.json'), 0o600);

    const snapshot = join(target, 'relay.sqlite');
    // A read-write connection lets SQLite checkpoint and remove its own WAL
    // sidecars on close; the maintenance operation never deletes relay data.
    const source = openReadWrite(dbPath);
    try {
      // node:sqlite backup is a consistent page-level snapshot, not a file copy.
      await backup(source, snapshot);
    } finally {
      source.close();
    }

    // The snapshot is self-contained: one database file, no WAL sidecars.
    const copied = openReadWrite(snapshot);
    try {
      copied.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      copied.prepare('PRAGMA journal_mode = DELETE').get();
      integrity(copied);
      const copiedState = snapshotState(copied, true);
      if (copiedState.reason !== undefined) refuse(copiedState.reason);
    } finally {
      copied.close();
    }
    chmodSync(snapshot, 0o600);

    if (readdirSync(target).sort().join(',') !== [...SNAPSHOT_FILES].sort().join(',')) {
      refuse('SNAPSHOT_FAILED');
    }

    const files: Record<string, { sha256: string; bytes: number }> = {};
    for (const name of SNAPSHOT_FILES) {
      const data = readFileSync(join(target, name));
      files[name] = { sha256: sha256(data), bytes: data.length };
    }
    const manifest = {
      version: MANIFEST_VERSION,
      created_at: new Date(options.now ?? Date.now()).toISOString(),
      files,
    };
    writeFileSync(join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    chmodSync(join(target, 'manifest.json'), 0o600);
  } catch (error) {
    // Only the archive this call created is removed; the input is untouched.
    rmSync(target, { recursive: true, force: true });
    if (error instanceof StorageError) throw error;
    refuse('SNAPSHOT_FAILED');
  }

  return { ok: true, command: 'backup', snapshot: 'ok', files: SNAPSHOT_FILES.length };
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface ManifestEntry {
  sha256: string;
  bytes: number;
}

function readManifest(archive: string): Record<string, ManifestEntry> {
  const path = join(archive, 'manifest.json');
  privateFile(path, MAX_CONFIG_BYTES);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    refuse('ARCHIVE_INVALID');
  }
  if (!plainObject(raw)) refuse('ARCHIVE_INVALID');
  if (Object.keys(raw).some((key) => !['version', 'created_at', 'files'].includes(key))) {
    refuse('ARCHIVE_INVALID');
  }
  if (raw.version !== MANIFEST_VERSION || typeof raw.created_at !== 'string' || !plainObject(raw.files)) {
    refuse('ARCHIVE_INVALID');
  }
  const files = raw.files;
  if (Object.keys(files).sort().join(',') !== [...SNAPSHOT_FILES].sort().join(',')) {
    refuse('ARCHIVE_INVALID');
  }

  const entries: Record<string, ManifestEntry> = {};
  for (const name of SNAPSHOT_FILES) {
    const entry = files[name];
    if (!plainObject(entry) || Object.keys(entry).sort().join(',') !== 'bytes,sha256') {
      refuse('ARCHIVE_INVALID');
    }
    if (typeof entry.sha256 !== 'string' || !HEX_HASH.test(entry.sha256)) refuse('ARCHIVE_INVALID');
    if (!Number.isSafeInteger(entry.bytes) || (entry.bytes as number) < 0) refuse('ARCHIVE_INVALID');
    entries[name] = { sha256: entry.sha256, bytes: entry.bytes as number };
  }
  return entries;
}

function verifyArchiveFile(archive: string, name: string, entry: ManifestEntry): Buffer {
  privateFile(join(archive, name));
  const data = readFileSync(join(archive, name));
  if (data.length !== entry.bytes || sha256(data) !== entry.sha256) refuse('ARCHIVE_CORRUPT');
  return data;
}

// Maintenance recovery only: a verified archive is written into a new empty
// private target with a mail directory. No service starts, no key or credential
// is copied and nothing is delivered.
export function restoreWorkspace(archive: string, target: string): RestoreReport {
  const base = privateDirectory(archive);
  if (readdirSync(base).sort().join(',') !== [...ARCHIVE_FILES].sort().join(',')) {
    refuse('ARCHIVE_INVALID');
  }

  const manifest = readManifest(base);
  const profile = verifyArchiveFile(base, 'profile.json', manifest['profile.json']);
  const database = verifyArchiveFile(base, 'relay.sqlite', manifest['relay.sqlite']);

  let rawProfile: unknown;
  try {
    rawProfile = JSON.parse(profile.toString('utf8'));
  } catch {
    refuse('ARCHIVE_INVALID');
  }
  try {
    validateBusiness(rawProfile);
  } catch {
    refuse('ARCHIVE_INVALID');
  }

  const dbPath = join(base, 'relay.sqlite');
  const db = openReadOnly(dbPath);
  try {
    integrity(db);
    const state = snapshotState(db, true);
    if (state.reason !== undefined) refuse(state.reason);
  } finally {
    db.close();
  }

  const destination = outsidePath(target);
  let created = false;
  if (pathExists(destination)) {
    const stat = lstatSync(destination);
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('TARGET_UNSAFE');
    if (!ownedByCurrentUser(stat)) refuse('TARGET_UNSAFE');
    if (modeOf(stat) !== 0o700) refuse('INSECURE_MODE');
    if (readdirSync(destination).length > 0) refuse('TARGET_NOT_EMPTY');
  } else {
    try {
      mkdirSync(destination, { mode: 0o700 });
    } catch {
      refuse('TARGET_UNSAFE');
    }
    chmodSync(destination, 0o700);
    created = true;
  }

  const written: string[] = [];
  try {
    writeFileSync(join(destination, 'profile.json'), profile, { flag: 'wx', mode: 0o600 });
    written.push('profile.json');
    chmodSync(join(destination, 'profile.json'), 0o600);

    writeFileSync(join(destination, 'relay.sqlite'), database, { flag: 'wx', mode: 0o600 });
    written.push('relay.sqlite');
    chmodSync(join(destination, 'relay.sqlite'), 0o600);

    mkdirSync(join(destination, 'mail'), { mode: 0o700 });
    written.push('mail');
    chmodSync(join(destination, 'mail'), 0o700);
  } catch (error) {
    for (const name of written) {
      try {
        rmSync(join(destination, name), { recursive: true, force: true });
      } catch {
        // Best effort; the archive and any earlier snapshot stay untouched.
      }
    }
    if (created) {
      try {
        rmSync(destination, { force: true });
      } catch {
        // Best effort.
      }
    }
    if (error instanceof StorageError) throw error;
    refuse('RESTORE_FAILED');
  }

  return { ok: true, command: 'restore', restored: 'ok', files: SNAPSHOT_FILES.length };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === 'check' && args.length === 1) {
      process.stdout.write(`${JSON.stringify(checkWorkspace(args[0]))}\n`);
      return 0;
    }
    if (command === 'backup' && args.length === 2) {
      process.stdout.write(`${JSON.stringify(await backupWorkspace(args[0], args[1]))}\n`);
      return 0;
    }
    if (command === 'restore' && args.length === 2) {
      process.stdout.write(`${JSON.stringify(restoreWorkspace(args[0], args[1]))}\n`);
      return 0;
    }
    throw new StorageError('USAGE');
  } catch (error) {
    const known = command === 'check' || command === 'backup' || command === 'restore';
    const reason = error instanceof StorageError ? error.code : 'INTERNAL';
    process.stdout.write(`${JSON.stringify({ ok: false, command: known ? command : 'usage', reason })}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
