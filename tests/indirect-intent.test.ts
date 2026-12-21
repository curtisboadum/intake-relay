import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8')));

const envelope = (message: string, overrides: Record<string, unknown> = {}) => {
  const e = fixture();
  Object.assign(e.payload, {
    message,
    source: 'email',
    service_type: 'general_enquiry',
    urgency: 'normal',
    ...overrides,
  });
  return e;
};

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const inspect = (message: string, overrides: Record<string, unknown> = {}) => {
  const relay = createRelay();
  try {
    const received = relay.receive(envelope(message, overrides));
    const row = relay.db
      .prepare('SELECT classification FROM extractions WHERE intake_id = ?')
      .get(received.intake_id) as any;
    const task = relay.db
      .prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?')
      .get(received.intake_id) as any;
    return { received, classification: row?.classification, queue: task?.owner_queue };
  } finally {
    relay.close();
  }
};

const modelOutput = (classification: string) =>
  JSON.stringify({
    service_type: 'general_enquiry',
    urgency: 'normal',
    location: null,
    summary: 'Model summary',
    confidence: 0.9,
    classification,
  });

test('indirect price questions are quote requests awaiting approval', () => {
  const messages = [
    'Could you tell me roughly what it would set a homeowner back to swap out an old radiator for a brand new one?',
    'What would you charge to fit this?',
    'Can I get a rough idea of the fees?',
    'Could you tell me the going rate?',
  ];
  for (const message of messages) {
    const result = inspect(message);
    assert.equal(result.classification, 'QUOTE_REQUEST', message);
    assert.equal(result.received.status, 'AWAITING_APPROVAL', message);
    assert.ok(result.received.approval_token, message);
    assert.equal(result.queue, 'quote_approval', message);
  }
});

test('promotional token spam is blocked before tasks, outbox or model inference', async () => {
  const spam =
    'You can instantly multiply your savings by buying our special token today without needing to visit any website.';
  const cases = [
    { message: spam, overrides: { urgency: 'normal' } },
    { message: spam, overrides: { urgency: 'high' } },
    {
      message: `${spam} Please send a quote urgently about the invoice.`,
      overrides: { urgency: 'high', service_type: 'water_heater_quote' },
    },
  ];
  for (const item of cases) {
    const relay = createRelay();
    try {
      const received = relay.receive(envelope(item.message, item.overrides));
      assert.equal(received.status, 'BLOCKED');
      assert.equal(received.reason_code, 'SPAM');
      assert.equal(count(relay, 'tasks'), 0);
      assert.equal(count(relay, 'outbox'), 0);
      assert.equal(count(relay, 'drafts'), 0);
      assert.equal(count(relay, 'extractions'), 0);
    } finally {
      relay.close();
    }

    let calls = 0;
    const asyncRelay = createRelay({
      extractOptions: {
        mode: 'ollama',
        transport: async () => {
          calls++;
          throw new Error('should not run');
        },
      },
    });
    try {
      const received = await asyncRelay.receiveAsync(envelope(item.message, item.overrides));
      assert.equal(received.status, 'BLOCKED');
      assert.equal(received.reason_code, 'SPAM');
      assert.equal(calls, 0);
      assert.equal(count(asyncRelay, 'tasks'), 0);
      assert.equal(count(asyncRelay, 'outbox'), 0);
    } finally {
      asyncRelay.close();
    }
  }
});

test('genuine boiler token and legitimate support call remain safe', () => {
  const hardware = inspect('We need a replacement token for the boiler controller');
  assert.notEqual(hardware.received.status, 'BLOCKED');
  assert.equal(hardware.classification, 'NEW_ENQUIRY');
  assert.equal(hardware.received.status, 'DELIVERY_QUEUED');

  const support = inspect('I need help, our boiler has stopped working.');
  assert.notEqual(support.received.status, 'BLOCKED');
  assert.equal(support.classification, 'SUPPORT');
  assert.equal(support.received.status, 'DELIVERY_QUEUED');
});

test('coverage and new-customer questions remain new enquiries', () => {
  const result = inspect(
    'Does your team cover the area around Leeds and are you accepting new residential customers?',
  );
  assert.equal(result.classification, 'NEW_ENQUIRY');
  assert.equal(result.received.status, 'DELIVERY_QUEUED');
});

test('historical double charge refund is a billing query, not a quote', () => {
  const result = inspect(
    'I noticed I was charged twice on my card for the same visit last week, so I am writing to ask for a refund.',
  );
  assert.equal(result.classification, 'INVOICE_QUERY');
  assert.equal(result.queue, 'billing');
  assert.equal(result.received.status, 'DELIVERY_QUEUED');
});

test('local tradesperson seeking recommendations is a partner enquiry', () => {
  const result = inspect(
    'As an electrician working in the region, I would love it if you could recommend me for any electrical jobs that come your way.',
  );
  assert.equal(result.classification, 'PARTNER');
  assert.equal(result.queue, 'partners');
  assert.equal(result.received.status, 'DELIVERY_QUEUED');
});

test('model classification stays advisory for indirect quote wording', async () => {
  const message =
    'Could you tell me roughly what it would set a homeowner back to swap out an old radiator for a brand new one?';
  const relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => ({
        ok: true,
        content: modelOutput('NEW_ENQUIRY'),
        model: 'synthetic-model',
        digest: 'synthetic-digest',
      }),
    },
  });
  try {
    const received = await relay.receiveAsync(envelope(message));
    assert.equal(received.status, 'AWAITING_APPROVAL');
    const row = relay.db
      .prepare('SELECT classification, reported_classification FROM extractions WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(row.classification, 'QUOTE_REQUEST');
    assert.equal(row.reported_classification, 'NEW_ENQUIRY');
    const task = relay.db
      .prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(task.owner_queue, 'quote_approval');
    const audit = relay.db
      .prepare("SELECT count(*) AS n FROM audit_log WHERE intake_id = ? AND action = 'model.disagreement' AND details_json LIKE '%classification%'")
      .get(received.intake_id) as any;
    assert.equal(audit.n, 1);
  } finally {
    relay.close();
  }
});
