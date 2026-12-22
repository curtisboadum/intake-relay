// IR-10 release correction (CR-06/SR-03): the deterministic approval policy
// is persisted on the intake and is authoritative for the SCORED handoff, and
// committed duplicates or identity conflicts resolve before any model work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import { transition } from '../src/db.ts';
import { buildMetrics } from '../src/metrics.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

const routine = () => {
  const envelope = fixture();
  Object.assign(envelope.payload, {
    service_type: 'boiler_repair',
    message: 'Please book a service visit.',
    urgency: 'normal',
  });
  return envelope;
};

const gated = () => {
  const envelope = fixture();
  Object.assign(envelope.payload, {
    service_type: 'general_enquiry',
    message: 'Could you quote me for a new radiator?',
    urgency: 'normal',
  });
  return envelope;
};

const retag = (envelope: Record<string, any>, tag: string) => {
  envelope.event_id = `evt-${tag}`;
  envelope.correlation_id = `corr-${tag}`;
  envelope.idempotency_key = `website_form:${tag}`;
  return envelope;
};

const count = (relay: any, table: string) =>
  Number((relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);

const modelOutput = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    service_type: 'boiler_repair',
    urgency: 'normal',
    location: null,
    summary: 'Synthetic model summary',
    confidence: 0.9,
    classification: 'NEW_ENQUIRY',
    ...fields,
  });

function scoredRow(relay: any, requiresApproval: number, tag: string): string {
  const id = `int_scored_${tag}`;
  const at = '2026-12-21T10:00:00.000Z';
  relay.db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, ?, ?, ?, 'website_form', '{}', 'rawhash', 'SCORED', '1.0', ?, ?, NULL, ?)`,
  ).run(id, `evt_scored_${tag}`, `idem_scored_${tag}`, at, `corr_scored_${tag}`, requiresApproval, at);
  return id;
}

const receivedAt = Date.parse('2026-12-21T10:00:00Z');

for (const mode of ['sync', 'async'] as const) {
  test(`routine delivery persists requires_approval = 0 (${mode})`, async () => {
    const relay = createRelay();
    try {
      const received = mode === 'sync' ? relay.receive(routine()) : await relay.receiveAsync(routine());
      assert.equal(received.status, 'DELIVERY_QUEUED');
      const row = relay.db
        .prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?')
        .get(received.intake_id) as any;
      assert.equal(row.status, 'DELIVERY_QUEUED');
      assert.equal(Number(row.requires_approval), 0);
    } finally {
      relay.close();
    }
  });

  test(`quote delivery persists requires_approval = 1 and still approves (${mode})`, async () => {
    const relay = createRelay();
    try {
      const received = mode === 'sync' ? relay.receive(gated()) : await relay.receiveAsync(gated());
      assert.equal(received.status, 'AWAITING_APPROVAL');
      const row = relay.db
        .prepare('SELECT requires_approval FROM intake_events WHERE intake_id = ?')
        .get(received.intake_id) as any;
      assert.equal(Number(row.requires_approval), 1);
      const decided = relay.decide(received.intake_id, received.approval_token as string, 'approved');
      assert.equal(decided.ok, true);
      assert.equal(relay.get(received.intake_id).status, 'DELIVERY_QUEUED');
    } finally {
      relay.close();
    }
  });
}

for (const [first, retry, expected] of [
  [routine, gated, 0],
  [gated, routine, 1],
] as const) {
  test(`duplicate intake keeps the original requires_approval = ${expected}`, () => {
    const relay = createRelay();
    try {
      const original = relay.receive(first());
      const originalStatus = relay.get(original.intake_id).status;
      const duplicate = relay.receive(retag(retry(), `duplicate-${expected}`));
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.intake_id, original.intake_id);
      const row = relay.db
        .prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?')
        .get(original.intake_id) as any;
      assert.equal(row.status, originalStatus);
      assert.equal(Number(row.requires_approval), expected);
    } finally {
      relay.close();
    }
  });
}

test('stored approval requirement cannot be bypassed with a forged or missing flag', () => {
  const relay = createRelay();
  try {
    const id = scoredRow(relay, 1, 'gated');
    const auditBefore = count(relay, 'audit_log');
    for (const requiresApproval of [false, undefined]) {
      assert.throws(
        () =>
          transition(relay.db, id, {
            from: 'SCORED',
            to: 'DELIVERY_QUEUED',
            event: 'delivery.requested',
            ...(requiresApproval === undefined ? {} : { requiresApproval }),
            nowMs: receivedAt,
          }),
        /approval_required/,
      );
    }
    const row = relay.db
      .prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?')
      .get(id) as any;
    assert.equal(row.status, 'SCORED');
    assert.equal(Number(row.requires_approval), 1);
    assert.equal(count(relay, 'audit_log'), auditBefore);
  } finally {
    relay.close();
  }
});

test('a stored routine decision allows only the explicit delivery transition', () => {
  const relay = createRelay();
  try {
    const id = scoredRow(relay, 0, 'routine');
    assert.throws(
      () =>
        transition(relay.db, id, {
          from: 'SCORED',
          to: 'DELIVERY_QUEUED',
          event: 'delivery.requested',
          requiresApproval: true,
          nowMs: receivedAt,
        }),
      /transition_invalid:guard_failed/,
    );
    assert.throws(
      () =>
        transition(relay.db, id, {
          from: 'SCORED',
          to: 'DELIVERY_QUEUED',
          event: 'delivery.requested',
          nowMs: receivedAt,
        }),
      /transition_invalid:guard_required/,
    );
    const before = relay.db
      .prepare('SELECT status, requires_approval FROM intake_events WHERE intake_id = ?')
      .get(id) as any;
    assert.equal(before.status, 'SCORED');
    assert.equal(Number(before.requires_approval), 0);

    transition(relay.db, id, {
      from: 'SCORED',
      to: 'DELIVERY_QUEUED',
      event: 'delivery.requested',
      requiresApproval: false,
      nowMs: receivedAt,
    });
    const after = relay.db.prepare('SELECT status FROM intake_events WHERE intake_id = ?').get(id) as any;
    assert.equal(after.status, 'DELIVERY_QUEUED');
  } finally {
    relay.close();
  }
});

test('committed async duplicate returns before the counted model stub', async () => {
  let calls = 0;
  let relay: any;
  relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        calls += 1;
        assert.equal(relay.db.isTransaction, false, 'model call must run outside a transaction');
        return { ok: true, content: modelOutput(), model: 'synthetic-model', digest: 'synthetic-digest' };
      },
    },
  });
  try {
    const first = await relay.receiveAsync(routine());
    assert.equal(calls, 1);
    const duplicate = await relay.receiveAsync(retag(routine(), 'async-committed-duplicate'));
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.intake_id, first.intake_id);
    assert.equal(calls, 1);
    assert.equal(count(relay, 'intake_events'), 1);
    assert.equal(count(relay, 'extractions'), 1);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'drafts'), 1);
    assert.equal(count(relay, 'staff_notifications'), 1);
    assert.equal(count(relay, 'outbox'), 1);
    assert.equal(buildMetrics(relay.db).duplicates, 1);
  } finally {
    relay.close();
  }
});

test('committed async identity conflict returns before the counted model stub', async () => {
  let calls = 0;
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        calls += 1;
        return { ok: true, content: modelOutput(), model: 'synthetic-model', digest: 'synthetic-digest' };
      },
    },
  });
  try {
    const first = await relay.receiveAsync(routine());
    assert.equal(calls, 1);
    const conflict = retag(routine(), 'async-identity-conflict');
    conflict.payload.email = 'intruder@example.test';
    const second = await relay.receiveAsync(conflict);
    assert.equal(second.status, 'BLOCKED');
    assert.equal(second.reason_code, 'IDENTITY_CONFLICT');
    assert.equal(second.intake_id, '');
    assert.equal(calls, 1);
    const audits = relay.db
      .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'identity.conflict'")
      .all(first.intake_id) as any[];
    assert.equal(audits.length, 1);
    const dump = JSON.stringify(audits);
    assert.equal(dump.includes('intruder@example.test'), false);
    assert.equal(dump.includes('+447700900101'), false);
  } finally {
    relay.close();
  }
});

test('concurrent async calls still recheck inside the commit transaction', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        calls += 1;
        await gate;
        return { ok: true, content: modelOutput(), model: 'synthetic-model', digest: 'synthetic-digest' };
      },
    },
  });
  try {
    const first = relay.receiveAsync(routine());
    const second = relay.receiveAsync(retag(routine(), 'async-concurrent'));
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
    // Both in-flight calls reach the model before either commits; the commit
    // transaction, not the pre-check, is what guarantees one intake.
    assert.equal(calls, 2);
    assert.equal(count(relay, 'intake_events'), 1);
    assert.equal(count(relay, 'extractions'), 1);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'drafts'), 1);
    assert.equal(count(relay, 'outbox'), 1);
    assert.equal(buildMetrics(relay.db).duplicates, 1);
  } finally {
    relay.close();
  }
});

test('async intake uses the envelope snapshot taken before the model call', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        await gate;
        return { ok: true, content: modelOutput(), model: 'synthetic-model', digest: 'synthetic-digest' };
      },
    },
  });
  try {
    const envelope = routine();
    const originalEmail = envelope.payload.email;
    const originalEvent = envelope.event_id;
    const pending = relay.receiveAsync(envelope);
    envelope.payload.email = 'changed@example.test';
    envelope.event_id = 'evt-changed';
    release();
    const received = await pending;
    const row = relay.db
      .prepare('SELECT event_id, raw_json FROM intake_events WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(row.event_id, originalEvent);
    const stored = JSON.parse(row.raw_json);
    assert.equal(stored.payload.email, originalEmail);
    assert.equal(row.raw_json.includes('changed@example.test'), false);
  } finally {
    relay.close();
  }
});
