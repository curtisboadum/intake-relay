import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';
function fixture() {
  return JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'));
}

test('intake flow with identity conflict', (t) => {
  const relay = createRelay();
  t.after(() => relay.close());

  const a = fixture();
  const ra = relay.receive(a);
  assert.equal(ra.status, 'AWAITING_APPROVAL');
  assert.ok(ra.approval_token);

  const b = fixture();
  b.event_id = 'evt-other';
  b.correlation_id = 'corr-other';
  b.idempotency_key = 'website_form:other';
  b.payload.email = 'hannah@example.test';
  b.payload.phone = '+447700900133';
  const rb = relay.receive(b);
  assert.equal(rb.status, 'AWAITING_APPROVAL');

  assert.notEqual(ra.intake_id, rb.intake_id);

  const before = relay.db.prepare('SELECT * FROM intake_events ORDER BY intake_id').all();

  const c = fixture();
  c.event_id = 'evt-third';
  c.idempotency_key = 'website_form:third';
  c.payload.email = a.payload.email;
  c.payload.phone = b.payload.phone;
  const rc = relay.receive(c);
  assert.equal(rc.status, 'BLOCKED');
  assert.equal(rc.reason_code, 'IDENTITY_CONFLICT');
  assert.ok(!rc.approval_token);

  const after = relay.db.prepare('SELECT * FROM intake_events ORDER BY intake_id').all();
  assert.deepEqual(after, before);

  const auditRows = relay.db
    .prepare("SELECT details_json FROM audit_log WHERE action='identity.conflict'")
    .all();
  assert.equal(auditRows.length, 2);
  for (const row of auditRows) {
    assert.equal(row.details_json.includes(a.payload.email), false);
    assert.equal(row.details_json.includes(b.payload.phone), false);
  }
  assert.equal(relay.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
});
