import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkSamples } from '../scripts/benchmark_samples.ts';
import { validateEnvelope } from '../src/contract.ts';
import { createRelay } from '../src/state.ts';

test('21 synthetic enquiries cover seven intents and keep every quote gated', (t) => {
  const relay = createRelay();
  t.after(() => relay.close());
  const samples = benchmarkSamples();
  assert.equal(samples.length, 21);
  assert.equal(new Set(samples.map((s) => s.envelope.payload.email)).size, 21);
  assert.equal(new Set(samples.map((s) => s.envelope.payload.phone)).size, 21);
  const labels = new Set(samples.map((s) => s.expected));
  assert.equal(labels.size, 7);
  for (const label of labels) {
    assert.equal(samples.filter((s) => s.expected === label).length, 3);
  }
  for (const { expected, envelope } of samples) {
    assert.ok(validateEnvelope(envelope).ok);
    const r = relay.receive(envelope);
    assert.equal(r.duplicate, false);
    if (expected === 'SPAM') assert.equal(r.status, 'BLOCKED');
    else assert.notEqual(r.status, 'BLOCKED');
    if (expected === 'QUOTE_REQUEST') assert.equal(r.status, 'AWAITING_APPROVAL');
  }
});
