// IR-02 part A: validation gate before any extraction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

test('invalid contact is blocked', () => {
  const relay = createRelay();
  try {
    const envelope = fixture();
    envelope.payload.email = 'not-an-email';
    envelope.payload.phone = '';
    const result = relay.receive(envelope);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.reason_code, 'VALIDATION_FAILED');
    assert.equal(result.approval_token, undefined);
  } finally {
    relay.close();
  }
});

test('missing consent is blocked', () => {
  const relay = createRelay();
  try {
    const envelope = fixture();
    envelope.payload.consent = false;
    const result = relay.receive(envelope);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.reason_code, 'VALIDATION_FAILED');
    assert.equal(result.approval_token, undefined);
  } finally {
    relay.close();
  }
});

test('extra payload fields are blocked before extraction', () => {
  let extractCalls = 0;
  const relay = createRelay({
    extract: () => {
      extractCalls += 1;
      return '{}';
    },
  });
  try {
    const envelope = fixture();
    envelope.payload.budget = 500;
    const result = relay.receive(envelope);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.reason_code, 'VALIDATION_FAILED');
    assert.equal(extractCalls, 0);
  } finally {
    relay.close();
  }
});
