import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHmac } from 'node:crypto';
import { signPost, verifyPost } from '../src/adapters/signed_post.ts';
const key = randomBytes(32);
const now = 1712345678987;
const body = '{"price":"£30"}';
const p = signPost(body, key, now);
test('signPost returns correct structure and nonce uniqueness', () => {
  assert.strictEqual(p.nonce.length, 32);
  assert.strictEqual(p.signature.length, 64);
  assert.strictEqual(
    createHmac('sha256', key)
      .update(p.timestamp + '.' + p.nonce + '.' + body)
      .digest('hex'),
    p.signature,
  );
  const p2 = signPost(body, key, now);
  assert.notStrictEqual(p.nonce, p2.nonce);
});
test('verifyPost validates body and signature strictly', () => {
  const s = new Set<string>();
  assert.strictEqual(verifyPost({ ...p, body: 'changed' }, key, now, s), false);
  assert.strictEqual(verifyPost(p, key, now, s), true);
  assert.strictEqual(verifyPost(p, key, now, s), false);
});
test('verifyPost accepts timestamp delta within 5 minutes', () => {
  for (const delta of [-300000, 300000]) {
    assert.strictEqual(verifyPost(p, key, now + delta, new Set()), true);
  }
});
test('verifyPost rejects timestamp delta outside 5 minutes', () => {
  for (const delta of [-300001, 300001]) {
    assert.strictEqual(verifyPost(p, key, now + delta, new Set()), false);
  }
});
test('verifyPost rejects malformed inputs', () => {
  const s = new Set<string>();
  assert.strictEqual(verifyPost(null as any, key, now, s), false);
  assert.strictEqual(verifyPost({}, key, now, s), false);
  assert.strictEqual(verifyPost({ ...p, extra: true }, key, now, s), false);
  assert.strictEqual(verifyPost({ ...p, signature: 'garbage' }, key, now, s), false);
  assert.strictEqual(verifyPost({ ...p, nonce: '' }, key, now, s), false);
});
test('signPost throws on invalid key or body size', () => {
  assert.throws(() => signPost(body, key.slice(0, 31), now), TypeError);
  assert.throws(() => signPost('£'.repeat(40000), key, now), TypeError);
});
test('verifyPost with wrong key returns false', () => {
  const wrongKey = randomBytes(32);
  assert.strictEqual(verifyPost(p, wrongKey, now, new Set()), false);
});
test('invalid clock, key and body types fail closed', () => {
  assert.equal(verifyPost(p, key, now, new Set()), true);
  assert.equal(verifyPost(p, key, NaN, new Set()), false);
  assert.equal(verifyPost(p, key, 0, new Set()), false);
  assert.equal(verifyPost(p, null as any, now, new Set()), false);
  assert.equal(verifyPost(p, Buffer.from(randomBytes(31)), now, new Set()), false);
  assert.throws(() => signPost(Buffer.from(body) as any, key, now), TypeError);
});
