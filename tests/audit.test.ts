// IR-02: audit trail fields, token hygiene and immutability triggers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

test('accepted quote audits context and protects rows from update/delete', () => {
  const relay = createRelay();
  try {
    const envelope = fixture();
    const received = relay.receive(envelope);
    assert.ok(received.intake_id, 'accepted quote should create an intake id');

    const events = relay.db
      .prepare('SELECT actor, action, correlation_id, before_hash, after_hash, created_at FROM audit_log WHERE intake_id = ?')
      .all(received.intake_id) as any[];
    assert.ok(events.length > 0);
    for (const event of events) {
      assert.ok(event.actor);
      assert.ok(event.action);
      assert.equal(event.correlation_id, envelope.correlation_id);
      assert.ok(event.before_hash);
      assert.ok(event.after_hash);
      assert.ok(event.created_at);
    }

    assert.ok(received.approval_token);
    const dump = JSON.stringify(relay.db.prepare('SELECT * FROM audit_log').all());
    assert.equal(dump.includes(received.approval_token), false);

    assert.throws(() =>
      relay.db.prepare('UPDATE audit_log SET action = ? WHERE intake_id = ?').run('tampered', received.intake_id),
    );
    assert.throws(() => relay.db.prepare('DELETE FROM audit_log WHERE intake_id = ?').run(received.intake_id));
  } finally {
    relay.close();
  }
});
