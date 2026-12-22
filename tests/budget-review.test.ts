// Pricing intake bypass: a question about budgeting for work is a price
// request and must wait for a human, while a plain budget statement or a
// question about money already billed stays routine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRelay } from '../src/state.ts';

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

// Every message asks what to budget or put aside for work. None names a
// price cue, so the bounded budget-question rule is what must gate them.
const gated = [
  'Roughly what should I budget for this?',
  'What would we need to budget for a new kitchen?',
  'What sort of budget should I allow?',
  'Can you tell me what I should budget for repairs?',
  'I paid the invoice but what should I budget this time?',
  'What kind of budget would I need for this?',
  'What do I need to budget for a replacement?',
  'Any idea what to budget for the repair?',
  'What should we put aside for the visit?',
];

// Budget already stated, already limited, already spent or already billed.
// These are not requests to price new work and must stay routine.
const routine = [
  'My budget is £250',
  'I have a budget of £50',
  'We have a limited budget',
  'What is our budget balance from the old invoice?',
  'We exceeded the budget last month',
  'My budget is £300, can you come round on Tuesday?',
  'The bill went over budget last month, could you resend my receipt?',
];

for (const mode of ['sync', 'async'] as const) {
  test(`budget questions for work await approval before any delivery (${mode})`, async (t) => {
    for (const message of gated) {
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
          assert.equal(received.status, 'AWAITING_APPROVAL');
          assert.ok(received.approval_token);
          assert.equal(count(relay, 'approvals'), 1);
          assert.equal(count(relay, 'outbox'), 0);
          assert.equal(queue(relay, id), 'quote_approval');
          assert.equal(relay.deliver(id).ok, false);
          assert.equal(calls.length, 0);
          assert.equal(relay.decide(id, received.approval_token as string, 'approved').ok, true);
          // A settled bill beside a new budget question keeps its billing
          // label; the forward request still had to wait for the human.
          if (message.startsWith('I paid the invoice')) {
            assert.equal(classification(relay, id), 'INVOICE_QUERY');
          } else {
            assert.equal(classification(relay, id), 'QUOTE_REQUEST');
          }
          assert.equal(relay.deliver(id).status, 'DELIVERED_TEST');
          assert.equal(calls.length, 1);
        } finally {
          relay.close();
        }
      });
    }
  });

  test(`budget statements and historical budget questions stay routine (${mode})`, async (t) => {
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
          assert.equal(count(relay, 'approvals'), 0);
          assert.notEqual(queue(relay, id), 'quote_approval');
          assert.equal(count(relay, 'outbox'), 1);
          assert.equal(relay.deliver(id).status, 'DELIVERED_TEST');
          assert.equal(calls.length, 1);
        } finally {
          relay.close();
        }
      });
    }
  });
}
