// IR-10 AV-01: one deterministic pricing policy drives both the intent label
// and the approval gate. A bill already paid never cancels a new price request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';
import { buildQuoteRequestedEvent } from '../src/adapters/crm_sync.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8')));

const envelope = (message: string) => {
  const e = fixture();
  Object.assign(e.payload, {
    message,
    source: 'email',
    service_type: 'general_enquiry',
    urgency: 'normal',
  });
  return e;
};

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const classification = (relay: any, id: string) =>
  (relay.db.prepare('SELECT classification FROM extractions WHERE intake_id = ?').get(id) as any)
    ?.classification;

const queue = (relay: any, id: string) =>
  (relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any)?.owner_queue;

// Every row contains a forward-looking price request. The label may stay
// billing when the same message also concerns money already paid, but the
// request must always wait for a human before any quote handoff.
const gated = [
  // Exact reproductions of the finding.
  {
    name: 'current call-out charges',
    message: 'Could you tell me what your current call-out charges are right now?',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'paid bill then boiler swap price',
    message: 'I have already paid an invoice from before. How much would a boiler swap cost?',
    classification: 'INVOICE_QUERY',
  },
  // Unseen prospective paraphrases, singular and plural.
  {
    name: 'plural call-out charges',
    message: 'What are your current call-out charges?',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'singular service charge',
    message: 'Could you tell me your service charge for a boiler swap?',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'replacement boiler cost',
    message: 'How much would a replacement boiler cost?',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'charge for a callout',
    message: 'What do you charge for a callout?',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'price for fitting',
    message: 'Please give me a price for fitting a new radiator.',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'cost of a service',
    message: 'I would like to know the cost of a boiler service.',
    classification: 'QUOTE_REQUEST',
  },
  {
    name: 'standard hourly rate',
    message: "What's your standard hourly rate?",
    classification: 'QUOTE_REQUEST',
  },
  // A new price request after, or beside, a bill that is already settled.
  {
    name: 'paid bill then charge to replace',
    message: "I paid last month's bill, what would you charge to replace the boiler?",
    classification: 'INVOICE_QUERY',
  },
  {
    name: 'settled invoice then quote',
    message: 'My invoice is settled. Could you quote me for a new radiator?',
    classification: 'INVOICE_QUERY',
  },
  {
    name: 'receipt then how much',
    message: 'I have a receipt for the deposit, how much for a full boiler service?',
    classification: 'INVOICE_QUERY',
  },
  {
    name: 'last invoice paid then current charge',
    message: 'The last invoice was paid. What is your call-out charge now?',
    classification: 'INVOICE_QUERY',
  },
];

// Pure retrospective billing stays routine: billing queue, no approval, no
// quote proposal and no human wait.
const routine = [
  'I queried the cost listed on my last invoice.',
  'What did you charge me on that invoice?',
  'Can you explain the payment amount on my bill?',
  'I was charged twice for the same visit, so I am disputing the payment and want a refund.',
  'What was the call-out charge on my previous invoice?',
  'How much did the boiler repair cost?',
  'I have already paid the invoice for the boiler service.',
];

for (const mode of ['sync', 'async'] as const) {
  test(`forward pricing always awaits approval before a quote handoff (${mode})`, async (t) => {
    for (const item of gated) {
      await t.test(item.name, async () => {
        const calls: unknown[] = [];
        const relay = createRelay({
          transport: (job) => {
            calls.push(job);
            return 'success';
          },
        });
        try {
          const received =
            mode === 'sync' ? relay.receive(envelope(item.message)) : await relay.receiveAsync(envelope(item.message));
          const id = received.intake_id as string;
          assert.ok(id);
          assert.equal(received.status, 'AWAITING_APPROVAL');
          assert.ok(received.approval_token);
          assert.equal(count(relay, 'approvals'), 1);
          assert.equal(count(relay, 'outbox'), 0);
          assert.equal(queue(relay, id), 'quote_approval');
          assert.equal(buildQuoteRequestedEvent(relay.db, id), null);
          assert.equal(relay.deliver(id).ok, false);
          assert.equal(calls.length, 0);
          assert.equal(relay.decide(id, received.approval_token as string, 'approved').ok, true);
          assert.equal(relay.decide(id, received.approval_token as string, 'approved').ok, false);
          assert.equal(classification(relay, id), item.classification);
          const handoff = buildQuoteRequestedEvent(relay.db, id);
          if (item.classification === 'QUOTE_REQUEST') {
            assert.equal(handoff?.event_type, 'quote.requested');
          } else {
            assert.equal(handoff, null);
          }
          assert.equal(relay.deliver(id).status, 'DELIVERED_TEST');
          assert.equal(calls.length, 1);
        } finally {
          relay.close();
        }
      });
    }
  });

  test(`historical invoice charges stay routine billing (${mode})`, async (t) => {
    for (const message of routine) {
      await t.test(message, async () => {
        const calls: unknown[] = [];
        const relay = createRelay({
          transport: (job) => {
            calls.push(job);
            return 'success';
          },
        });
        try {
          const received =
            mode === 'sync' ? relay.receive(envelope(message)) : await relay.receiveAsync(envelope(message));
          const id = received.intake_id as string;
          assert.equal(received.status, 'DELIVERY_QUEUED');
          assert.equal(received.approval_token, undefined);
          assert.equal(classification(relay, id), 'INVOICE_QUERY');
          assert.equal(queue(relay, id), 'billing');
          assert.equal(count(relay, 'approvals'), 0);
          assert.equal(buildQuoteRequestedEvent(relay.db, id), null);
          assert.equal(relay.deliver(id).status, 'DELIVERED_TEST');
          assert.equal(calls.length, 1);
        } finally {
          relay.close();
        }
      });
    }
  });
}
