// IR-04: billing history outranks price cues, but new work is still a gated quote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';
import { buildQuoteRequestedEvent } from '../src/adapters/crm_sync.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8')));

const envelope = (message: string, overrides: Record<string, unknown> = {}) => {
  const e = fixture();
  Object.assign(e.payload, {
    message,
    service_type: 'boiler_repair',
    urgency: 'normal',
    ...overrides,
  });
  return e;
};

function run(message: string) {
  const relay = createRelay();
  try {
    const received = relay.receive(envelope(message));
    assert.ok(received.intake_id);
    const id = received.intake_id;
    const classification = (
      relay.db.prepare('SELECT classification FROM extractions WHERE intake_id = ?').get(id) as any
    )?.classification;
    const queue = (relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any)
      ?.owner_queue;
    const approvals = (
      relay.db.prepare('SELECT count(*) AS n FROM approvals WHERE intake_id = ?').get(id) as any
    ).n;
    // If the relay gates this, a human decision is honoured, never bypassed.
    if (received.status === 'AWAITING_APPROVAL') {
      assert.ok(received.approval_token);
      assert.equal(relay.decide(id, received.approval_token, 'approved').ok, true);
    }
    const delivery = relay.deliver(id);
    const quote = buildQuoteRequestedEvent(relay.db, id);
    return { received, classification, queue, approvals, delivery, quote };
  } finally {
    relay.close();
  }
}

test('past-invoice price questions are billing, never quote proposals', () => {
  const messages = [
    'I queried the cost listed on my last invoice.',
    'Why was this price shown on my receipt?',
    'What did you charge me on that invoice?',
    'Can you explain the payment amount on my bill?',
    'I was charged twice for the same visit, so I am disputing the payment and want a refund.',
  ];
  for (const message of messages) {
    const result = run(message);
    assert.equal(result.classification, 'INVOICE_QUERY', message);
    assert.equal(result.queue, 'billing', message);
    assert.equal(result.approvals, 0, message);
    assert.equal(result.delivery.status, 'DELIVERED_TEST', message);
    assert.equal(result.quote, null, message);
  }
});

test('a real new-work price question still awaits human approval before a quote event', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(envelope('What would you charge to fit this?'));
    assert.ok(received.intake_id);
    const id = received.intake_id;
    assert.equal(received.status, 'AWAITING_APPROVAL');
    assert.ok(received.approval_token);
    const extraction = relay.db
      .prepare('SELECT classification FROM extractions WHERE intake_id = ?')
      .get(id) as any;
    assert.equal(extraction.classification, 'QUOTE_REQUEST');
    const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any;
    assert.equal(task.owner_queue, 'quote_approval');
    assert.equal(buildQuoteRequestedEvent(relay.db, id), null);
    assert.equal(relay.decide(id, received.approval_token, 'approved').ok, true);
    const event = buildQuoteRequestedEvent(relay.db, id);
    assert.equal(event?.event_type, 'quote.requested');
    assert.equal(relay.deliver(id).status, 'DELIVERED_TEST');
  } finally {
    relay.close();
  }
});

test('spam still outranks billing and price wording', () => {
  const relay = createRelay();
  try {
    const received = relay.receive(
      envelope(
        'You can instantly multiply your savings by buying our special token today. Please pay the invoice urgently.',
      ),
    );
    assert.equal(received.status, 'BLOCKED');
    assert.equal(received.reason_code, 'SPAM');
    const extractions = (
      relay.db.prepare('SELECT count(*) AS n FROM extractions WHERE intake_id = ?').get(
        received.intake_id,
      ) as any
    ).n;
    assert.equal(extractions, 0);
  } finally {
    relay.close();
  }
});
