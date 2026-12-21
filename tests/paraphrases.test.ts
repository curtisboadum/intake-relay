import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';
const cases = JSON.parse(readFileSync('fixtures/synthetic-enquiries/secondary.json', 'utf8'));
const fixture = JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'));
for (const [label, body] of Object.entries(cases)) {
  test(label, async () => {
    const r = createRelay();
    try {
      const e = structuredClone(fixture);
      Object.assign(e.payload, {
        message: body,
        source: 'email',
        service_type: 'general_enquiry',
        urgency: 'normal',
      });
      const x = r.receive(e);
      if (label === 'SPAM') {
        assert.strictEqual(x.status, 'BLOCKED');
        assert.strictEqual(x.reason_code, 'SPAM');
        const res = r.db.prepare('SELECT count(*) AS n FROM outbox').get();
        assert.strictEqual(res.n, 0);
        return;
      }
      const row = r.db
        .prepare('select classification from extractions where intake_id=?')
        .get(x.intake_id) as any;
      assert.strictEqual(row.classification, label);
      if (label === 'QUOTE_REQUEST') {
        assert.strictEqual(x.status, 'AWAITING_APPROVAL');
        const res = r.deliver(x.intake_id);
        assert.strictEqual(res.ok, false);
      }
    } finally {
      r.close();
    }
  });
}

test('blocked spam does not reach any model', async () => {
  const e = structuredClone(fixture);
  Object.assign(e.payload, { source: 'email', service_type: 'general_enquiry', message: cases.SPAM });
  let calls = 0;
  const r = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        calls++;
        throw Error('should not run');
      },
    },
  });
  try {
    const x = await r.receiveAsync(e);
    assert.equal(x.status, 'BLOCKED');
    assert.equal(x.reason_code, 'SPAM');
    assert.equal(calls, 0);
  } finally {
    r.close();
  }
});
