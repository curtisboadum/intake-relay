// Business handoff: the shipped Alder & Pine and North Studio profiles send
// each real service to its configured queue, hold pricing work for approval,
// and acknowledge with a concise receipt. Node built-ins only; every mail path
// is an in-process transport, never a provider or a real recipient.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';
import { validateBusiness } from '../src/business.ts';
import type { BusinessProfile } from '../src/business.ts';

const SIGNING_KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');

function shippedProfile(name: string): BusinessProfile {
  const raw = JSON.parse(readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));
  return validateBusiness(raw);
}

const ALDER_PINE = shippedProfile('alder-pine');
const NORTH_STUDIO = shippedProfile('north-studio');

let sequence = 0;

function enquiry(service: string, payload: Record<string, unknown> = {}): any {
  sequence += 1;
  return {
    event_id: `evt-handoff-${sequence}`,
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: '2026-12-21T10:00:00Z',
    correlation_id: `corr-handoff-${sequence}`,
    idempotency_key: `website_form:handoff-${sequence}`,
    producer: 'website_form',
    payload: {
      name: 'Jordan Miles',
      email: `jordan.${sequence}@example.test`,
      phone: `+4477009${String(sequence).padStart(5, '0')}`,
      source: 'website_form',
      service_type: service,
      message: 'Please take a look when you can.',
      consent: true,
      ...payload,
    },
  };
}

function relayFor(t: TestContext, business: BusinessProfile): any {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay = createRelay({
    filename: join(dir, 'relay.sqlite'),
    business,
    mailMode: 'capture',
    signingKey: Buffer.from(SIGNING_KEY),
    transport: () => 'success',
    now: () => START,
  });
  t.after(() => relay.close());
  return relay;
}

const queueOf = (relay: any, id: string): string =>
  String((relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any).owner_queue);

const draftOf = (relay: any, id: string): string =>
  String((relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(id) as any).template);

test('Alder & Pine sends each home-service lead to the right queue', (t) => {
  const relay = relayFor(t, ALDER_PINE);
  const expected: Record<string, string> = {
    boiler_repair: 'heating',
    heating_repair: 'heating',
    leak_repair: 'plumbing',
    drain_unblocking: 'plumbing',
    plumbing: 'plumbing',
    general: 'general',
  };
  for (const [service, queue] of Object.entries(expected)) {
    const received = relay.receive(enquiry(service));
    assert.equal(received.status, 'DELIVERY_QUEUED', service);
    assert.equal(queueOf(relay, received.intake_id), queue, service);
  }
  const quote = relay.receive(enquiry('water_heater_quote', { message: 'Please replace our water heater.' }));
  assert.equal(quote.status, 'AWAITING_APPROVAL');
  assert.equal(queueOf(relay, quote.intake_id), 'quote_approval');
});

test('North Studio sends bookings to its desk and holds the print quote', (t) => {
  const relay = relayFor(t, NORTH_STUDIO);
  const session = relay.receive(enquiry('portrait_session', { message: 'I would like to book a session.' }));
  assert.equal(session.status, 'DELIVERY_QUEUED');
  assert.equal(queueOf(relay, session.intake_id), 'bookings');
  assert.match(
    draftOf(relay, session.intake_id),
    /Thanks for getting in touch with North Studio\. We've received your request\./,
  );
  assert.match(draftOf(relay, session.intake_id), /^Service: Portrait session$/m);

  const print = relay.receive(enquiry('print_quote', { message: 'Two prints please.' }));
  assert.equal(print.status, 'AWAITING_APPROVAL');
  assert.ok(print.approval_token);
  assert.equal(queueOf(relay, print.intake_id), 'quote_approval');
});

test('a price request is held for approval on a routine service', (t) => {
  const relay = relayFor(t, ALDER_PINE);
  const received = relay.receive(
    enquiry('boiler_repair', { message: 'How much will the repair cost? QUOTE_MARKER_7731' }),
  );
  assert.equal(received.status, 'AWAITING_APPROVAL');
  assert.ok(received.approval_token);
  assert.equal(queueOf(relay, received.intake_id), 'quote_approval');
  const draft = draftOf(relay, received.intake_id);
  assert.match(draft, /We'll review your request and get back to you\./);
  assert.doesNotMatch(draft, /[£$]|\b(?:price|prices|pricing|cost)\b/i);
  assert.equal(draft.includes('QUOTE_MARKER_7731'), false);
});

test('the acknowledgement is one greeting, one receipt and no signature or price', (t) => {
  const relay = relayFor(t, ALDER_PINE);
  const received = relay.receive(enquiry('leak_repair'));
  const draft = draftOf(relay, received.intake_id);
  assert.match(draft, /^Dear Jordan,/);
  assert.equal(draft.match(/Jordan/g)?.length, 1);
  assert.equal(draft.match(/Alder & Pine Home Services/g)?.length, 1);
  assert.match(draft, /^Service: Leak repair$/m);
  assert.match(draft, /Our team will get back to you\./);
  assert.doesNotMatch(draft, /Kind regards|regards,|[£$]/i);
});
