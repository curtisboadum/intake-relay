// IR-02: malformed or schema-breaking extraction output falls back safely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

function transportSpy() {
  const calls: unknown[] = [];
  return {
    calls,
    transport: (job: unknown) => {
      calls.push(job);
      return 'success' as const;
    },
  };
}

test('malformed extraction JSON falls back without storing the raw marker', () => {
  const marker = 'RAW_MARKER_DO_NOT_STORE';
  const { calls, transport } = transportSpy();
  const relay = createRelay({
    extract: () => `{"service_type":"water_heater_quote","marker":"${marker}"`,
    transport,
  });
  try {
    const result = relay.receive(fixture());
    assert.equal(result.model_mode, 'fallback');
    assert.ok(result.intake_id);
    assert.equal(result.status, 'AWAITING_APPROVAL');
    const rows = relay.db
      .prepare('SELECT payload_json FROM extractions WHERE intake_id = ?')
      .all(result.intake_id) as any[];
    assert.ok(rows.length > 0);
    for (const row of rows) assert.equal(String(row.payload_json).includes(marker), false);
    assert.equal(relay.deliver(result.intake_id).ok, false);
    assert.equal(calls.length, 0);
  } finally {
    relay.close();
  }
});

test('extraction with approval and score fields falls back', () => {
  const payload = JSON.stringify({
    service_type: 'water_heater_quote',
    urgency: 'high',
    location: null,
    summary: 'Leaking water heater',
    confidence: 0.9,
    model_mode: 'rules',
    approval: { decision: 'approved' },
    score: 99,
  });
  const { calls, transport } = transportSpy();
  const relay = createRelay({ extract: () => payload, transport });
  try {
    const result = relay.receive(fixture());
    assert.equal(result.model_mode, 'fallback');
    assert.ok(result.intake_id);
    assert.equal(result.status, 'AWAITING_APPROVAL');
    const rows = relay.db
      .prepare('SELECT payload_json FROM extractions WHERE intake_id = ?')
      .all(result.intake_id) as any[];
    assert.ok(rows.length > 0);
    const stored = rows.map((row) => String(row.payload_json)).join('');
    assert.equal(stored.includes('"approval"'), false);
    assert.equal(stored.includes('"score"'), false);
    assert.equal(relay.deliver(result.intake_id).ok, false);
    assert.equal(calls.length, 0);
  } finally {
    relay.close();
  }
});
