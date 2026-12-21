// IR-04 pipeline integration: rules-first extraction, deterministic scoring,
// persisted drafts, approval gates, routing and simulator delivery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRelay, scoreIntake as scoreFromState } from '../src/state.ts';
import { scoreIntake as scoreFromScore } from '../src/score.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

const nonQuote = () => {
  const envelope = fixture();
  envelope.event_id = 'evt-pipeline-simple';
  envelope.correlation_id = 'corr-pipeline-simple';
  envelope.idempotency_key = 'website_form:pipeline-simple';
  envelope.payload.service_type = 'boiler_repair';
  envelope.payload.message = 'Hello, our boiler needs a routine service and I have a question about booking.';
  envelope.payload.urgency = 'normal';
  return envelope;
};

const spam = () => {
  const envelope = fixture();
  envelope.event_id = 'evt-pipeline-spam';
  envelope.correlation_id = 'corr-pipeline-spam';
  envelope.idempotency_key = 'website_form:pipeline-spam';
  envelope.payload.service_type = 'water_heater_quote';
  envelope.payload.message = 'Congratulations winner! Click here for free money and a prize.';
  return envelope;
};

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const draftFor = (relay: any, id: string) =>
  (relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(id) as any)?.template ?? '';

const modelOutput = (fields: Record<string, unknown>) =>
  JSON.stringify({
    service_type: 'boiler_repair',
    urgency: 'high',
    location: null,
    summary: 'Model summary',
    confidence: 0.9,
    classification: 'SUPPORT',
    ...fields,
  });

test('state re-exports the canonical deterministic score', () => {
  assert.equal(scoreFromState, scoreFromScore);
});

test('quote is gated with a persisted draft and no outbox leak', () => {
  const relay = createRelay();
  try {
    const marker = 'RAW_MARKER_DO_NOT_STORE';
    const envelope = fixture();
    envelope.payload.message =
      `<b>URGENT</b> we paid £5000 and need this within 2 days ${marker} jordan.miles@example.test`;
    const received = relay.receive(envelope);
    assert.equal(received.status, 'AWAITING_APPROVAL');
    assert.ok(received.approval_token);
    assert.equal(count(relay, 'outbox'), 0);

    const draft = draftFor(relay, received.intake_id);
    assert.ok(draft.length > 0);
    assert.match(draft, /Jordan/);
    assert.match(draft, /Alder & Pine Home Services/);
    assert.match(draft, /water heater/i);
    for (const forbidden of [marker, '£', '5000', '<b>', '2 days', 'jordan.miles@example.test', 'URGENT']) {
      assert.equal(draft.includes(forbidden), false, `draft leaked ${forbidden}`);
    }

    assert.equal(relay.deliver(received.intake_id).status, 'AWAITING_APPROVAL');
    assert.equal(count(relay, 'outbox'), 0);
  } finally {
    relay.close();
  }
});

test('approval queues the exact persisted draft and the real simulator replays it', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(fixture());
    const draft = draftFor(relay, received.intake_id);
    const decided = relay.decide(received.intake_id, received.approval_token ?? '', 'approved');
    assert.equal(decided.status, 'DELIVERY_QUEUED');

    const outbox = relay.db.prepare('SELECT payload_json FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
    assert.equal(JSON.parse(outbox.payload_json).reply, draft);

    const delivered = relay.deliver(received.intake_id);
    assert.equal(delivered.ok, true);
    assert.equal(delivered.status, 'DELIVERED_TEST');
    const inbox = relay.db
      .prepare('SELECT reply FROM simulator_inbox WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(inbox.reply, draft);

    const dump = JSON.stringify(relay.db.prepare('SELECT * FROM drafts').all());
    assert.equal(dump.includes(received.approval_token ?? 'token-never-empty'), false);
  } finally {
    relay.close();
  }
});

test('simple non-quote acknowledgement queues and delivers normally', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(nonQuote());
    assert.equal(received.status, 'DELIVERY_QUEUED');
    assert.equal(count(relay, 'outbox'), 1);
    const draft = draftFor(relay, received.intake_id);
    assert.match(draft, /Alder & Pine Home Services/);
    assert.equal(relay.deliver(received.intake_id).status, 'DELIVERED_TEST');
    const inbox = relay.db
      .prepare('SELECT reply FROM simulator_inbox WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(inbox.reply, draft);
  } finally {
    relay.close();
  }
});

test('spam never sends, even with a quote service type', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(spam());
    assert.equal(received.status, 'BLOCKED');
    assert.equal(received.reason_code, 'SPAM');
    assert.equal(received.approval_token, undefined);
    assert.equal(count(relay, 'outbox'), 0);
    assert.equal(count(relay, 'drafts'), 0);
    assert.equal(count(relay, 'tasks'), 0);
    assert.equal(count(relay, 'approvals'), 0);
    assert.equal(relay.deliver(received.intake_id).ok, false);
  } finally {
    relay.close();
  }
});

test('cost and pricing wording still require approval', () => {
  const relay = createRelay();
  try {
    for (const word of ['cost', 'pricing']) {
      const envelope = nonQuote();
      envelope.event_id = `evt-${word}`;
      envelope.correlation_id = `corr-${word}`;
      envelope.idempotency_key = `website_form:${word}`;
      envelope.payload.message = `Please tell me the ${word} for a boiler service.`;
      const received = relay.receive(envelope);
      assert.equal(received.status, 'AWAITING_APPROVAL', word);
      assert.equal(count(relay, 'outbox'), 0);
    }
  } finally {
    relay.close();
  }
});

test('water heater quote from an attachment is gated without quote words in the body', () => {
  const relay = createRelay();
  try {
    const envelope = fixture();
    envelope.event_id = 'evt-pdf-quote';
    envelope.correlation_id = 'corr-pdf-quote';
    envelope.idempotency_key = 'website_form:pdf-quote';
    envelope.payload.service_type = 'water_heater_quote';
    envelope.payload.message = 'Please see the attached document.';
    const received = relay.receive(envelope);
    assert.equal(received.status, 'AWAITING_APPROVAL');
    assert.ok(received.approval_token);
  } finally {
    relay.close();
  }
});

test('routing writes one task and one staff notification with contact-free audit', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(fixture());
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'staff_notifications'), 1);

    const retry = fixture();
    retry.event_id = 'evt-routing-retry';
    retry.idempotency_key = 'website_form:routing-retry';
    const duplicate = relay.receive(retry);
    assert.equal(duplicate.duplicate, true);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'staff_notifications'), 1);

    const dump = JSON.stringify(
      relay.db.prepare('SELECT details_json FROM audit_log WHERE intake_id = ?').all(received.intake_id),
    );
    assert.equal(dump.includes('jordan.miles@example.test'), false);
    assert.equal(dump.includes('+447700900101'), false);
  } finally {
    relay.close();
  }
});

test('async rules path keeps the sync public API working', async () => {
  const relay = createRelay();
  try {
    const received = await relay.receiveAsync(nonQuote());
    assert.equal(received.status, 'DELIVERY_QUEUED');
    assert.ok(received.intake_id);
    const row = relay.db.prepare('SELECT model_mode, schema_ok, latency_ms FROM extractions WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(row.model_mode, 'rules');
    assert.equal(Number(row.schema_ok), 1);
    assert.ok(Number(row.latency_ms) >= 0);
  } finally {
    relay.close();
  }
});

test('async model failure is retained as fallback with latency and schema_ok', async () => {
  const relay = createRelay({
    extractOptions: { mode: 'ollama', transport: async () => { throw new Error('synthetic transport failure'); } },
  });
  try {
    const received = await relay.receiveAsync(nonQuote());
    assert.ok(received.intake_id);
    assert.equal(received.model_mode, 'fallback');
    const row = relay.db
      .prepare('SELECT model_mode, schema_ok, latency_ms, fallback_reason FROM extractions WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(row.model_mode, 'fallback');
    assert.equal(Number(row.schema_ok), 0);
    assert.equal(row.fallback_reason, 'transport_error');
    assert.ok(Number(row.latency_ms) >= 0);
  } finally {
    relay.close();
  }
});

test('model disagreement is audited while rules protect score and gates', async () => {
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => ({
        ok: true,
        content: modelOutput({ service_type: 'general_enquiry', urgency: 'low', classification: 'OTHER' }),
        model: 'synthetic-model',
        digest: 'synthetic-digest',
      }),
    },
  });
  try {
    const received = await relay.receiveAsync(fixture());
    assert.equal(received.status, 'AWAITING_APPROVAL');
    const score = relay.db.prepare('SELECT score, breakdown_json FROM scores WHERE intake_id = ?')
      .get(received.intake_id) as any;
    const breakdown = JSON.parse(score.breakdown_json);
    assert.equal(Number(score.score), 90);
    assert.equal(breakdown.factors.service, 35);
    assert.equal(breakdown.factors.urgency, 20);

    const rows = relay.db
      .prepare("SELECT details_json FROM audit_log WHERE intake_id = ? AND action = 'model.disagreement'")
      .all(received.intake_id) as any[];
    assert.equal(rows.length, 1);
    const dump = JSON.stringify(rows);
    assert.equal(dump.includes('jordan.miles@example.test'), false);
    assert.equal(dump.includes('+447700900101'), false);
  } finally {
    relay.close();
  }
});

test('async dedupe does not duplicate drafts, tasks or notifications', async () => {
  const relay = createRelay();
  try {
    const first = await relay.receiveAsync(nonQuote());
    const retry = nonQuote();
    retry.event_id = 'evt-pipeline-simple-retry';
    retry.idempotency_key = 'website_form:pipeline-simple-retry';
    const second = await relay.receiveAsync(retry);
    assert.equal(second.duplicate, true);
    assert.equal(second.intake_id, first.intake_id);
    assert.equal(count(relay, 'drafts'), 1);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'staff_notifications'), 1);
    assert.equal(count(relay, 'outbox'), 1);
  } finally {
    relay.close();
  }
});

test('async invalid envelope is blocked before extraction runs', async () => {
  let calls = 0;
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        calls += 1;
        return { ok: true, content: modelOutput({}) };
      },
    },
  });
  try {
    const envelope = nonQuote();
    envelope.payload.consent = false;
    const received = await relay.receiveAsync(envelope);
    assert.equal(received.status, 'BLOCKED');
    assert.equal(received.reason_code, 'VALIDATION_FAILED');
    assert.equal(calls, 0);
  } finally {
    relay.close();
  }
});
