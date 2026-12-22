// Staff authentication for the v2 pilot. One operator, a scrypt verifier, opaque
// server-side sessions stored only as SHA-256 hashes, and a persistent login
// throttle. Browser cookies and CSRF values are opaque random tokens.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;
const SESSION_MS = 8 * 60 * 60 * 1000;
const LOGIN_CHALLENGE_MS = 10 * 60 * 1000;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const VERIFIER = /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/;

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sameHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}


interface ParsedVerifier { N: number; r: number; p: number; salt: Buffer; hash: Buffer; }
function parseVerifier(verifier: string): ParsedVerifier | undefined {
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier)) return undefined;
  const parts = verifier.split('$');
  const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
  if (N !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P) return undefined;
  try {
    const salt = Buffer.from(parts[4], 'base64url');
    const hash = Buffer.from(parts[5], 'base64url');
    if (salt.length !== 16 || hash.length !== KEY_BYTES) return undefined;
    if (salt.toString('base64url') !== parts[4] || hash.toString('base64url') !== parts[5]) return undefined;
    return { N, r, p, salt, hash };
  } catch { return undefined; }
}

function derivedCsrf(token: string, purpose: 'staff' | 'login'): string {
  return sha(`${purpose}-csrf:${token}`);
}

export function hashPassword(password: string): string {
  if (typeof password !== 'string' || password.length < 12 || password.length > 512) {
    throw new Error('staff password must be 12 to 512 characters');
  }
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_BYTES, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(password: string, verifier: string): boolean {
  if (typeof password !== 'string' || password.length > 512) return false;
  const parsed = parseVerifier(verifier);
  if (!parsed) return false;
  try {
    const actual = scryptSync(password, parsed.salt, KEY_BYTES, { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: 64 * 1024 * 1024 });
    return timingSafeEqual(actual, parsed.hash);
  } catch {
    return false;
  }
}

export function ensureAuthTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_sessions (
      token_hash TEXT PRIMARY KEY,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      last_seen_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS staff_login_challenges (
      token_hash TEXT PRIMARY KEY,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS staff_login_failures (
      key_hash TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      window_started_ms INTEGER NOT NULL,
      locked_until_ms INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export interface StaffIdentity {
  tokenHash: string;
  csrfToken: string;
  expiresAtMs: number;
}

export interface StaffAuth {
  login(password: string, clientKey: string): { ok: true; sessionToken: string; csrfToken: string; expiresAtMs: number } | { ok: false; reason: 'invalid' | 'locked' };
  issueLoginChallenge(): { challengeToken: string; csrfToken: string };
  verifyLoginChallenge(challengeToken: string | undefined, csrfToken: string | undefined): boolean;
  consumeLoginChallenge(challengeToken: string): void;
  authenticate(sessionToken: string | undefined): StaffIdentity | undefined;
  verifyCsrf(identity: StaffIdentity, csrfToken: string | undefined): boolean;
  logout(sessionToken: string | undefined): void;
}

export function createStaffAuth(options: { db: DatabaseSync; passwordHash: string; now?: () => number }): StaffAuth {
  if (!options?.db) throw new Error('staff auth database required');
  if (!parseVerifier(options.passwordHash)) {
    throw new Error('valid staff password hash required');
  }
  const db = options.db;
  const now = options.now ?? (() => Date.now());
  ensureAuthTables(db);

  function cleanup(at: number): void {
    db.prepare('DELETE FROM staff_sessions WHERE expires_at_ms <= ?').run(at);
    db.prepare('DELETE FROM staff_login_challenges WHERE expires_at_ms <= ?').run(at);
    db.prepare('DELETE FROM staff_login_failures WHERE window_started_ms < ? AND locked_until_ms < ?').run(at - FAILURE_WINDOW_MS, at);
  }

  function login(password: string, clientKey: string) {
    const at = now();
    cleanup(at);
    const keyHash = sha(`login:${String(clientKey).slice(0, 200)}`);
    const failure = db.prepare('SELECT * FROM staff_login_failures WHERE key_hash = ?').get(keyHash) as any;
    if (failure && Number(failure.locked_until_ms) > at) return { ok: false as const, reason: 'locked' as const };
    const valid = verifyPassword(password, options.passwordHash);
    if (!valid) {
      const freshWindow = !failure || at - Number(failure.window_started_ms) > FAILURE_WINDOW_MS;
      const failures = freshWindow ? 1 : Number(failure.failures) + 1;
      const lockedUntil = failures >= MAX_FAILURES ? at + LOCK_MS : 0;
      db.prepare(
        `INSERT INTO staff_login_failures(key_hash, failures, window_started_ms, locked_until_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key_hash) DO UPDATE SET failures = excluded.failures,
           window_started_ms = excluded.window_started_ms, locked_until_ms = excluded.locked_until_ms`,
      ).run(keyHash, failures, freshWindow ? at : Number(failure.window_started_ms), lockedUntil);
      return { ok: false as const, reason: 'invalid' as const };
    }
    db.prepare('DELETE FROM staff_login_failures WHERE key_hash = ?').run(keyHash);
    const sessionToken = randomBytes(32).toString('base64url');
    const expiresAtMs = at + SESSION_MS;
    db.prepare(
      'INSERT INTO staff_sessions(token_hash, created_at_ms, expires_at_ms, last_seen_ms) VALUES (?, ?, ?, ?)',
    ).run(sha(sessionToken), at, expiresAtMs, at);
    return {
      ok: true as const, sessionToken, csrfToken: derivedCsrf(sessionToken, 'staff'), expiresAtMs,
    };
  }

  function issueLoginChallenge() {
    const at = now();
    cleanup(at);
    const challengeToken = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO staff_login_challenges(token_hash, expires_at_ms) VALUES (?, ?)')
      .run(sha(challengeToken), at + LOGIN_CHALLENGE_MS);
    return { challengeToken, csrfToken: derivedCsrf(challengeToken, 'login') };
  }

  function verifyLoginChallenge(challengeToken: string | undefined, csrfToken: string | undefined): boolean {
    if (typeof challengeToken !== 'string' || !TOKEN.test(challengeToken) || typeof csrfToken !== 'string') return false;
    const row = db.prepare('SELECT expires_at_ms FROM staff_login_challenges WHERE token_hash = ?').get(sha(challengeToken)) as any;
    if (!row || Number(row.expires_at_ms) <= now()) return false;
    return sameHex(derivedCsrf(challengeToken, 'login'), csrfToken);
  }

  function consumeLoginChallenge(challengeToken: string): void {
    if (typeof challengeToken === 'string') db.prepare('DELETE FROM staff_login_challenges WHERE token_hash = ?').run(sha(challengeToken));
  }

  function authenticate(sessionToken: string | undefined): StaffIdentity | undefined {
    if (typeof sessionToken !== 'string' || !TOKEN.test(sessionToken)) return undefined;
    const row = db.prepare('SELECT * FROM staff_sessions WHERE token_hash = ?').get(sha(sessionToken)) as any;
    if (!row) return undefined;
    const at = now();
    if (Number(row.expires_at_ms) <= at) {
      db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(sha(sessionToken));
      return undefined;
    }
    db.prepare('UPDATE staff_sessions SET last_seen_ms = ? WHERE token_hash = ?').run(at, sha(sessionToken));
    return { tokenHash: sha(sessionToken), csrfToken: derivedCsrf(sessionToken, 'staff'), expiresAtMs: Number(row.expires_at_ms) };
  }

  function verifyCsrf(identity: StaffIdentity, csrfToken: string | undefined): boolean {
    return typeof csrfToken === 'string' && sameHex(identity.csrfToken, csrfToken);
  }

  function logout(sessionToken: string | undefined): void {
    if (typeof sessionToken === 'string') db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(sha(sessionToken));
  }

  return { login, issueLoginChallenge, verifyLoginChallenge, consumeLoginChallenge, authenticate, verifyCsrf, logout };
}
