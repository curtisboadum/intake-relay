import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  hashPassword, verifyPassword, ensureAuthTables, createStaffAuth,
} from '../src/v2/auth.ts';

test('staff passwords use a salted scrypt verifier and never compare plaintext directly', () => {
  const a = hashPassword('correct horse battery staple');
  const b = hashPassword('correct horse battery staple');
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(a.includes('correct horse'), false);
  assert.equal(verifyPassword('correct horse battery staple', a), true);
  assert.equal(verifyPassword('wrong', a), false);
  assert.equal(verifyPassword('correct horse battery staple', 'broken'), false);
});

test('sessions are stored hashed, verify CSRF and are revoked on logout', () => {
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase'), now: () => 1_000_000 });
  const login = auth.login('a long staff passphrase', '127.0.0.1');
  assert.equal(login.ok, true);
  const raw = db.prepare('SELECT * FROM staff_sessions').get() as any;
  assert.notEqual(raw.token_hash, login.sessionToken);
  assert.equal(JSON.stringify(raw).includes(login.sessionToken), false);
  const session = auth.authenticate(login.sessionToken);
  assert.ok(session);
  assert.equal(auth.verifyCsrf(session, login.csrfToken), true);
  assert.equal(auth.verifyCsrf(session, 'wrong'), false);
  auth.logout(login.sessionToken);
  assert.equal(auth.authenticate(login.sessionToken), undefined);
  db.close();
});

test('repeated wrong staff passwords lock the single operator window even against a later correct password', () => {
  let now = 2_000_000;
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase'), now: () => now });
  for (let i = 0; i < 5; i++) assert.equal(auth.login('wrong', '127.0.0.1').ok, false);
  const locked = auth.login('a long staff passphrase', '127.0.0.1');
  assert.equal(locked.ok, false);
  assert.equal(locked.reason, 'locked');
  now += 15 * 60_000 + 1;
  assert.equal(auth.login('a long staff passphrase', '127.0.0.1').ok, true);
  db.close();
});

test('staff auth refuses missing or malformed verifier configuration', () => {
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  assert.throws(() => createStaffAuth({ db, passwordHash: '' }), /password hash/i);
  assert.throws(() => createStaffAuth({ db, passwordHash: 'plaintext' }), /password hash/i);
  db.close();
});

test('sessions expire by clock and separate logins rotate both session and CSRF tokens', () => {
  let now = 5_000_000;
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase'), now: () => now });
  const one = auth.login('a long staff passphrase', '127.0.0.1');
  const two = auth.login('a long staff passphrase', '127.0.0.1');
  assert.ok(one.ok && two.ok);
  assert.notEqual(one.sessionToken, two.sessionToken);
  assert.notEqual(one.csrfToken, two.csrfToken);
  now += 8 * 60 * 60 * 1000 + 1;
  assert.equal(auth.authenticate(one.sessionToken), undefined);
  db.close();
});

test('malformed verifier variants all fail startup validation', () => {
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  for (const bad of ['scrypt$16384$8$1$aa$bb', 'scrypt$16384$8$1$!!!!$bb', 'scrypt$16384$8$2$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']) {
    assert.throws(() => createStaffAuth({ db, passwordHash: bad }), /password hash/i, bad);
  }
  db.close();
});

test('a sign-in challenge is consumed after one CSRF-valid attempt and cannot be replayed', () => {
  const db = new DatabaseSync(':memory:');
  ensureAuthTables(db);
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase') });
  const challenge = auth.issueLoginChallenge();
  assert.equal(auth.verifyLoginChallenge(challenge.challengeToken, challenge.csrfToken), true);
  auth.consumeLoginChallenge(challenge.challengeToken);
  assert.equal(auth.verifyLoginChallenge(challenge.challengeToken, challenge.csrfToken), false);
  db.close();
});
