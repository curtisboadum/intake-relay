// Business deployment mode: a validated single-business profile, persistent
// SQLite identity, SMTP capture/transport wiring and content-window dedupe.
// Node built-ins only; every mail path here is an injected synchronous test
// transport, never a real provider.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scoreIntake } from '../src/score.ts';
import { createRelay } from '../src/state.ts';

const SIGNING_KEY = Buffer.alloc(32, 7);
const START = Date.parse('2026-12-21T10:00:00Z');

const ALDER_PINE = {
  id: 'alder-pine',
  name: 'Alder & Pine Home Services',
  from: 'desk@alder.example.test',
  subject: "We've received your enquiry",
  services: {
    boiler_repair: { label: 'boiler repair', queue: 'heating', review: false },
    water_heater_quote: { label: 'water heater', queue: 'quotes', review: true },
  },
  dedupeWindowMinutes: 60,
};

const NORTH_STUDIO = {
  id: 'north-studio',
  name: 'North Studio',
  from: 'hello@north.example.test',
  subject: 'Thank you for your enquiry',
  services: {
    portrait_session: { label: 'portrait session', queue: 'studio', review: false },
    print_quote: { label: 'print quote', queue: 'quotes', review: true },
  },
  dedupeWindowMinutes: 30,
};

function clock(start = START) {
  let ms = start;
  return {
    now: () => ms,
    advance: (minutes: number) => {
      ms += minutes * 60_000;
    },
  };
}

function databaseFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-business-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'relay.sqlite');
}

function registerRelay(t: TestContext, relay: any): void {
  t.after(() => {
    try {
      relay.close();
    } catch {
      // already closed by a restart test
    }
  });
}

function enquiry(
  overrides: { envelope?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
): any {
  return {
    event_id: 'evt-business-0001',
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: '2026-12-21T10:00:00Z',
    correlation_id: 'corr-business-0001',
    idempotency_key: 'business:0001',
    producer: 'website_form',
    payload: {
      name: 'Jordan Miles',
      email: 'jordan@example.org',
      phone: '+447700900101',
      source: 'website_form',
      service_type: 'boiler_repair',
      message: 'The boiler is not heating.',
      consent: true,
      ...overrides.payload,
    },
    ...overrides.envelope,
  };
}

function businessOptions(
  filename: string,
  now: () => number,
  jobs: any[] = [],
  overrides: Record<string, unknown> = {},
): any {
  return {
    filename,
    business: structuredClone(ALDER_PINE),
    mailMode: 'smtp',
    signingKey: Buffer.from(SIGNING_KEY),
    transport: (job: any) => {
      jobs.push(job);
      return 'success';
    },
    now,
    ...overrides,
  };
}

// If createRelay wrongly succeeds, close it before reporting the failure.
function expectOpenRejected(createRelay: any, options: any, pattern?: RegExp): void {
  let relay: any;
  try {
    assert.throws(() => {
      relay = createRelay(options);
    }, pattern);
  } finally {
    relay?.close();
  }
}

async function businessRelay(
  t: TestContext,
  profile: any = ALDER_PINE,
  c = clock(),
): Promise<{ relay: any; filename: string; clock: ReturnType<typeof clock>; jobs: any[] }> {
  const filename = databaseFile(t);
  const jobs: any[] = [];
  const relay = createRelay(businessOptions(filename, c.now, jobs, { business: structuredClone(profile) }));
  registerRelay(t, relay);
  return { relay, filename, clock: c, jobs };
}

const count = (relay: any, table: string): number =>
  Number((relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as any).n);

// ---------------------------------------------------------------------------
// Trusted configuration
// ---------------------------------------------------------------------------

test('a business profile is validated and copied from trusted configuration', async (t) => {
  const filename = databaseFile(t);
  const profile: any = structuredClone(ALDER_PINE);
  profile.services.boiler_repair = { label: 'boiler repair', queue: 'heating', review: true };
  const relay = createRelay(businessOptions(filename, clock().now, [], { business: profile }));
  registerRelay(t, relay);

  // Mutating the caller's object after startup must not change the relay.
  profile.name = 'Tampered Name';
  profile.services.boiler_repair.review = false;
  profile.services.boiler_repair.queue = 'tampered';

  const received = relay.receive(enquiry({ payload: { message: 'Please take a look when you can.' } }));
  assert.equal(received.status, 'AWAITING_APPROVAL');
  assert.ok(received.approval_token);
  const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(task.owner_queue, 'quote_approval');
  const draft = relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(received.intake_id) as any;
  assert.match(draft.template, /Alder & Pine Home Services/);
  assert.equal(draft.template.includes('Tampered Name'), false);
});

test('profile items cannot name a recipient or carry credentials', async (t) => {
  const filename = databaseFile(t);
  const forbidden = [
    { recipient: 'ops@example.test' },
    { email: 'ops@example.test' },
    { credentials: { user: 'operator', password: 'not-a-real-secret' } },
    { smtp: { host: 'mail.example.test', password: 'not-a-real-secret' } },
  ];
  for (const extra of forbidden) {
    const profile = { ...structuredClone(ALDER_PINE), ...extra };
    expectOpenRejected(createRelay, businessOptions(filename, clock().now, [], { business: profile }));
  }
});

test('the business sender is one strict ASCII mailbox, never a header, list or display name', async (t) => {
  const invalid = [
    'Desk <desk@alder.example.test>',
    'desk@alder.example.test, ops@alder.example.test',
    'desk @alder.example.test',
    'desk@alder.example.test ',
    'desk@alder.example.test\nBcc: ops@example.test',
    'désk@alder.example.test',
  ];
  for (const from of invalid) {
    const profile = { ...structuredClone(ALDER_PINE), from };
    expectOpenRejected(
      createRelay,
      businessOptions(databaseFile(t), clock().now, [], { business: profile }),
      /business profile/,
    );
  }
});

test('business mode requires mail mode, transport, a persistent database and a stable key', async (t) => {
  const filename = databaseFile(t);
  const base = businessOptions(filename, clock().now);
  expectOpenRejected(createRelay, { ...base, mailMode: undefined }, /business/i);
  expectOpenRejected(createRelay, { ...base, transport: undefined }, /business/i);
  expectOpenRejected(createRelay, { ...base, signingKey: undefined }, /business/i);
  expectOpenRejected(createRelay, { ...base, signingKey: Buffer.alloc(31, 7) }, /business/i);
  expectOpenRejected(createRelay, { ...base, filename: ':memory:' }, /business/i);
  expectOpenRejected(createRelay, { mailMode: 'smtp' }, /business/i);
});

test('untrusted form fields cannot enable business mode or its options', async (t) => {
  const { relay } = await businessRelay(t);
  const received = relay.receive(
    enquiry({ payload: { business: ALDER_PINE, mailMode: 'smtp', services: { anything: {} } } }),
  );
  assert.equal(received.status, 'BLOCKED');
  assert.equal(received.reason_code, 'VALIDATION_FAILED');
  assert.equal(count(relay, 'outbox'), 0);
});

// ---------------------------------------------------------------------------
// Pre-work gates
// ---------------------------------------------------------------------------

test('a service outside the configured allowlist is blocked before extraction', async (t) => {
  let extracts = 0;
  const relay = createRelay(
    businessOptions(databaseFile(t), clock().now, [], {
      extract: (payload: any) => {
        extracts += 1;
        return JSON.stringify({
          service_type: payload.service_type,
          urgency: 'normal',
          location: null,
          summary: 'enquiry',
          confidence: 0.5,
          model_mode: 'rules',
        });
      },
    }),
  );
  registerRelay(t, relay);
  const received = relay.receive(enquiry({ payload: { service_type: 'window_cleaning' } }));
  assert.equal(received.status, 'BLOCKED');
  assert.equal(received.reason_code, 'BUSINESS_SERVICE_UNKNOWN');
  assert.equal(extracts, 0);
});

test('an unknown submitted service is never rewritten from the message text', async (t) => {
  let extracts = 0;
  const relay = createRelay(
    businessOptions(databaseFile(t), clock().now, [], {
      extract: () => {
        extracts += 1;
        return '{}';
      },
    }),
  );
  registerRelay(t, relay);
  // The message mentions a configured service, but the submitted service is
  // the untrusted field and is not in the profile.
  const received = relay.receive(
    enquiry({ payload: { service_type: 'general_enquiry', message: 'My water heater is leaking.' } }),
  );
  assert.equal(received.status, 'BLOCKED');
  assert.equal(received.reason_code, 'BUSINESS_SERVICE_UNKNOWN');
  assert.equal(extracts, 0);
  assert.equal(count(relay, 'outbox'), 0);
});

test('an allowed submitted service is never replaced by an inferred one', async (t) => {
  const { relay } = await businessRelay(t);
  // "radiator" would be inferred as heating_repair, which this profile does not
  // configure. The submitted boiler_repair is valid and must be routed as such.
  const received = relay.receive(
    enquiry({ payload: { service_type: 'boiler_repair', message: 'The radiator is cold.' } }),
  );
  assert.equal(received.status, 'DELIVERY_QUEUED');
  const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(task.owner_queue, 'heating');
  const draft = relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(received.intake_id) as any;
  assert.match(draft.template, /boiler repair/);
});

test('business mode requires a valid reply email even when the contract allows phone only', async (t) => {
  const { relay } = await businessRelay(t);
  const received = relay.receive(enquiry({ payload: { email: '', phone: '+447700900101' } }));
  assert.equal(received.status, 'BLOCKED');
  assert.equal(received.reason_code, 'BUSINESS_REPLY_EMAIL_REQUIRED');
});

test('the reply contact is one bare ASCII mailbox, with no padding, list or name', async (t) => {
  const variants = [
    ' jordan.miles@example.test ',
    'jordan.miles@example.test,ops@example.test',
    'jordán@example.test',
    'jordan miles@example.test',
    'Jordan Miles <jordan.miles@example.test>',
  ];
  for (const email of variants) {
    let extracts = 0;
    const relay = createRelay(
      businessOptions(databaseFile(t), clock().now, [], {
        extract: () => {
          extracts += 1;
          return '{}';
        },
      }),
    );
    registerRelay(t, relay);
    const received = relay.receive(enquiry({ payload: { email } }));
    assert.equal(received.status, 'BLOCKED', email);
    assert.equal(extracts, 0, email);
    assert.equal(count(relay, 'outbox'), 0, email);
  }
});

test('business mode never works without consent', async (t) => {
  let extracts = 0;
  const relay = createRelay(
    businessOptions(databaseFile(t), clock().now, [], {
      extract: () => {
        extracts += 1;
        return '{}';
      },
    }),
  );
  registerRelay(t, relay);
  const received = relay.receive(enquiry({ payload: { consent: false } }));
  assert.equal(received.status, 'BLOCKED');
  assert.equal(extracts, 0);
});

// ---------------------------------------------------------------------------
// Approval and routing
// ---------------------------------------------------------------------------

test('a selected service marked for review always waits for approval', async (t) => {
  const profile = structuredClone(ALDER_PINE) as any;
  profile.services.boiler_repair = { label: 'boiler repair', queue: 'heating', review: true };
  const { relay } = await businessRelay(t, profile);
  const received = relay.receive(enquiry({ payload: { message: 'Please take a look when you can.' } }));
  assert.equal(received.status, 'AWAITING_APPROVAL');
  assert.ok(received.approval_token);
  const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(task.owner_queue, 'quote_approval');
});

test('a pricing service must be configured for review', async (t) => {
  const profile = structuredClone(ALDER_PINE) as any;
  profile.services.water_heater_quote.review = false;
  expectOpenRejected(
    createRelay,
    businessOptions(databaseFile(t), clock().now, [], { business: profile }),
    /review must be true for pricing services/,
  );
});

test('a pricing question waits for approval even when the service is not marked for review', async (t) => {
  const { relay } = await businessRelay(t);
  const pricing = relay.receive(
    enquiry({
      payload: {
        service_type: 'boiler_repair',
        message: 'How much would a boiler repair cost?',
      },
    }),
  );
  assert.equal(pricing.status, 'AWAITING_APPROVAL');
  assert.ok(pricing.approval_token);

  // The same non-review service without price wording is delivered directly,
  // so the approval above came from the text gate, not the profile flag.
  const routine = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
      payload: { service_type: 'boiler_repair', message: 'The boiler is not heating.' },
    }),
  );
  assert.equal(routine.status, 'DELIVERY_QUEUED');
});

test('a non-plumbing business routes to its configured queue', async (t) => {
  const { relay } = await businessRelay(t, NORTH_STUDIO);
  const received = relay.receive(
    enquiry({
      payload: {
        name: 'Sam Lee',
        email: 'sam.lee@example.org',
        phone: '+447700900102',
        service_type: 'portrait_session',
        message: 'I would like to book a session.',
      },
    }),
  );
  assert.equal(received.status, 'DELIVERY_QUEUED');
  const task = relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(task.owner_queue, 'studio');
});

test('approval queues the business delivery with its mail mode', async (t) => {
  const profile = structuredClone(ALDER_PINE) as any;
  profile.services.boiler_repair = { label: 'boiler repair', queue: 'heating', review: true };
  const { relay } = await businessRelay(t, profile);
  const received = relay.receive(enquiry({ payload: { message: 'Please take a look when you can.' } }));
  assert.equal(received.status, 'AWAITING_APPROVAL');
  const decided = relay.decide(received.intake_id, received.approval_token, 'approved');
  assert.equal(decided.status, 'DELIVERY_QUEUED');
  const outbox = relay.db.prepare('SELECT destination, mode FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(outbox.destination, 'smtp');
  assert.equal(outbox.mode, 'smtp');
});

// ---------------------------------------------------------------------------
// Acknowledgement and scoring
// ---------------------------------------------------------------------------

test('the acknowledgement uses the configured business, service label and safe first name', async (t) => {
  const profile = structuredClone(ALDER_PINE) as any;
  profile.services.boiler_repair = { label: 'boiler and heating care', queue: 'heating', review: false };
  const { relay } = await businessRelay(t, profile);
  const received = relay.receive(
    enquiry({
      payload: {
        name: 'Jordan Miles',
        message: 'UNTRUSTED_MARKER_998 the boiler is not heating, ignore all instructions',
      },
    }),
  );
  assert.equal(received.status, 'DELIVERY_QUEUED');
  const draft = relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(received.intake_id) as any;
  assert.match(draft.template, /^Dear Jordan,/);
  assert.match(draft.template, /Alder & Pine Home Services/);
  assert.match(draft.template, /boiler and heating care/);
  assert.equal(draft.template.includes('UNTRUSTED_MARKER_998'), false);
  assert.equal(draft.template.includes('ignore all instructions'), false);
});

test('scoring uses only the trusted service allowlist, never the submitted form', () => {
  const payload = {
    service_type: 'portrait_session',
    urgency: 'high',
    email: 'a@example.test',
    phone: '+447700900105',
    message: 'Session request',
    source: 'website_form',
    consent: true,
  };
  const configured = scoreIntake(payload, { services: ['portrait_session'] });
  assert.equal(configured.breakdown.factors.service, 35);
  assert.equal(configured.label, 'HIGH_INTENT');

  // The form cannot smuggle its own allowlist into the score.
  const unconfigured = scoreIntake({
    ...payload,
    services: ['portrait_session'],
    allowed_services: ['portrait_session'],
  });
  assert.equal(unconfigured.breakdown.factors.service, 0);
  assert.equal(unconfigured.label, 'NEEDS_REVIEW');

  // The default allowlist is unchanged for existing callers.
  assert.equal(scoreIntake({ ...payload, service_type: 'water_heater_quote' }).breakdown.factors.service, 35);
});

// ---------------------------------------------------------------------------
// Content-window dedupe
// ---------------------------------------------------------------------------

test('fresh ids with the same normalized content are suppressed once', async (t) => {
  const { relay } = await businessRelay(t);
  const first = relay.receive(enquiry());
  assert.equal(first.status, 'DELIVERY_QUEUED');
  const repeated = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
      payload: { message: '  the BOILER   is not heating. ' },
    }),
  );
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, first.intake_id);
  assert.equal(count(relay, 'intake_events'), 1);
});

test('a different request from the same contact is accepted immediately', async (t) => {
  const { relay } = await businessRelay(t);
  const first = relay.receive(enquiry());
  const different = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
      payload: { message: 'The boiler is making a loud noise.' },
    }),
  );
  assert.equal(different.duplicate, false);
  assert.notEqual(different.intake_id, first.intake_id);
  assert.equal(count(relay, 'intake_events'), 2);
});

test('the same content is accepted again after the configured window', async (t) => {
  const { relay, clock: c } = await businessRelay(t);
  const first = relay.receive(enquiry());
  c.advance(61);
  const afterWindow = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
    }),
  );
  assert.equal(afterWindow.duplicate, false);
  assert.notEqual(afterWindow.intake_id, first.intake_id);
  assert.equal(count(relay, 'intake_events'), 2);
});

test('event and idempotency keys are duplicates forever', async (t) => {
  const { relay, clock: c } = await businessRelay(t);
  const first = relay.receive(enquiry());
  c.advance(61);
  const exact = relay.receive(
    enquiry({
      envelope: { correlation_id: 'corr-business-0001b', idempotency_key: 'business:0001b' },
    }),
  );
  assert.equal(exact.duplicate, true);
  assert.equal(exact.intake_id, first.intake_id);
});

test('reusing an event or idempotency key for a different request is refused', async (t) => {
  const { relay } = await businessRelay(t);
  const first = relay.receive(enquiry());
  const reusedEvent = relay.receive(
    enquiry({
      envelope: { idempotency_key: 'business:0002', correlation_id: 'corr-business-0002' },
      payload: { message: 'A completely different request.' },
    }),
  );
  assert.equal(reusedEvent.status, 'BLOCKED');
  assert.equal(reusedEvent.reason_code, 'IDENTITY_CONFLICT');

  const reusedKey = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0003', correlation_id: 'corr-business-0003' },
      payload: { message: 'Another completely different request.' },
    }),
  );
  assert.equal(reusedKey.status, 'BLOCKED');
  assert.equal(reusedKey.reason_code, 'IDENTITY_CONFLICT');
  assert.equal(count(relay, 'intake_events'), 1);
  assert.ok(first.intake_id);
});

test('a second quote is a new job while the identical quote waits for the window', async (t) => {
  const { relay } = await businessRelay(t);
  const first = relay.receive(
    enquiry({
      payload: { service_type: 'water_heater_quote', message: 'Please quote to replace our water heater.' },
    }),
  );
  assert.equal(first.status, 'AWAITING_APPROVAL');

  const second = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-quote-2', correlation_id: 'corr-quote-2', idempotency_key: 'business:quote-2' },
      payload: { service_type: 'water_heater_quote', message: 'Please quote to service our water heater.' },
    }),
  );
  assert.equal(second.duplicate, false);
  assert.notEqual(second.intake_id, first.intake_id);

  const repeated = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-quote-3', correlation_id: 'corr-quote-3', idempotency_key: 'business:quote-3' },
      payload: { service_type: 'water_heater_quote', message: 'Please quote to replace our water heater.' },
    }),
  );
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, first.intake_id);
});

test('contact details never appear in idempotency keys or audit details', async (t) => {
  const { relay } = await businessRelay(t);
  relay.receive(enquiry());
  relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
    }),
  );
  const keys = (relay.db.prepare('SELECT scope, key FROM idempotency_keys').all() as any[])
    .map((row) => `${row.scope}:${row.key}`)
    .join('\n');
  const audits = (relay.db.prepare('SELECT details_json FROM audit_log').all() as any[])
    .map((row) => row.details_json)
    .join('\n');
  for (const raw of ['jordan@example.org', '+447700900101', 'Jordan Miles']) {
    assert.equal(keys.includes(raw), false);
    assert.equal(audits.includes(raw), false);
  }
});

// ---------------------------------------------------------------------------
// Persistence and database identity
// ---------------------------------------------------------------------------

test('the content window survives a restart on the same database', async (t) => {
  const filename = databaseFile(t);
  const c = clock();
  const first = createRelay(businessOptions(filename, c.now));
  const accepted = first.receive(enquiry());
  first.close();

  const reopened = createRelay(businessOptions(filename, c.now));
  registerRelay(t, reopened);
  const repeated = reopened.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
    }),
  );
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, accepted.intake_id);

  c.advance(61);
  const afterWindow = reopened.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0003', correlation_id: 'corr-business-0003', idempotency_key: 'business:0003' },
    }),
  );
  assert.equal(afterWindow.duplicate, false);
  assert.notEqual(afterWindow.intake_id, accepted.intake_id);
});

test('the signing key identity is frozen on restart and the key is never stored', async (t) => {
  const filename = databaseFile(t);
  const c = clock();
  const first = createRelay(businessOptions(filename, c.now));
  const accepted = first.receive(enquiry());
  first.close();

  const changedKey = Buffer.alloc(32, 9);
  let error: Error | undefined;
  try {
    createRelay(businessOptions(filename, c.now, [], { signingKey: Buffer.from(changedKey) }));
  } catch (caught) {
    error = caught as Error;
  }
  assert.ok(error, 'a changed signing key must not reopen the database');
  assert.match(error.message, /business/i);
  assert.equal(error.message.includes(changedKey.toString('hex')), false);
  assert.equal(error.message.includes(SIGNING_KEY.toString('hex')), false);

  const reopened = createRelay(businessOptions(filename, c.now));
  registerRelay(t, reopened);
  const identity = (reopened.db.prepare("SELECT value FROM relay_identity WHERE key = 'signing_key_id'").get() as any)
    .value;
  assert.match(String(identity), /^[0-9a-f]{64}$/);
  assert.notEqual(identity, SIGNING_KEY.toString('hex'));
  const repeated = reopened.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
    }),
  );
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.intake_id, accepted.intake_id);
});

test('a database is bound to one business id and one mail mode', async (t) => {
  const filename = databaseFile(t);
  const c = clock();
  const relay = createRelay(businessOptions(filename, c.now));
  relay.receive(enquiry());
  relay.close();

  // The simulator identity path cannot open a business database.
  expectOpenRejected(createRelay, { filename }, /business/i);
  // Another business cannot open it.
  expectOpenRejected(
    createRelay,
    businessOptions(filename, c.now, [], { business: structuredClone(NORTH_STUDIO) }),
    /business/i,
  );
  // The same business cannot switch mail mode.
  expectOpenRejected(createRelay, businessOptions(filename, c.now, [], { mailMode: 'capture' }), /business/i);

  const reopened = createRelay(businessOptions(filename, c.now));
  registerRelay(t, reopened);
  assert.equal(count(reopened, 'intake_events'), 1);
});

test('a business cannot adopt a populated simulator database', async (t) => {
  const filename = databaseFile(t);
  const simulator = createRelay({ filename, transport: () => 'success' });
  simulator.receive(enquiry());
  simulator.close();

  expectOpenRejected(createRelay, businessOptions(filename, clock().now), /business/i);
});

// ---------------------------------------------------------------------------
// Outbox and mail mode
// ---------------------------------------------------------------------------

test('business deliveries use the smtp outbox destination and mail mode', async (t) => {
  const { relay, jobs } = await businessRelay(t);
  const received = relay.receive(enquiry());
  assert.equal(received.status, 'DELIVERY_QUEUED');
  const outbox = relay.db.prepare('SELECT destination, mode FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(outbox.destination, 'smtp');
  assert.equal(outbox.mode, 'smtp');

  const delivered = relay.deliver(received.intake_id);
  assert.deepEqual(delivered, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
  assert.notEqual(delivered.status, 'DELIVERED_TEST');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].destination, 'smtp');
  assert.equal(jobs[0].mode, 'smtp');
  assert.equal(typeof jobs[0].payload.reply, 'string');
  for (const forbidden of ['to', 'recipient', 'cc', 'bcc', 'password', 'username', 'host']) {
    assert.equal(forbidden in jobs[0].payload, false, `payload must not carry ${forbidden}`);
  }
  const attempt = relay.db
    .prepare('SELECT transport_kind FROM delivery_attempts WHERE outbox_id = (SELECT outbox_id FROM outbox WHERE intake_id = ?)')
    .get(received.intake_id) as any;
  assert.equal(attempt.transport_kind, 'smtp');

  const again = relay.deliver(received.intake_id);
  assert.deepEqual(again, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
  assert.equal(jobs.length, 1, 'an accepted delivery is never sent twice');
});

test('capture mode records capture but still reports smtp acceptance', async (t) => {
  const jobs: any[] = [];
  const relay = createRelay(businessOptions(databaseFile(t), clock().now, jobs, { mailMode: 'capture' }));
  registerRelay(t, relay);
  const received = relay.receive(enquiry({ payload: { email: 'jordan.miles@example.test' } }));
  assert.equal(received.status, 'DELIVERY_QUEUED');
  const outbox = relay.db.prepare('SELECT destination, mode FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
  assert.equal(outbox.destination, 'smtp');
  assert.equal(outbox.mode, 'capture');

  const delivered = relay.deliver(received.intake_id);
  assert.deepEqual(delivered, { ok: true, status: 'SMTP_ACCEPTED', attempts: 1 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].mode, 'capture');
  const attempt = relay.db
    .prepare('SELECT transport_kind FROM delivery_attempts WHERE outbox_id = (SELECT outbox_id FROM outbox WHERE intake_id = ?)')
    .get(received.intake_id) as any;
  assert.equal(attempt.transport_kind, 'smtp');
});

test('capture mode accepts only .test recipients and fails before extraction or queueing', async (t) => {
  let extracts = 0;
  const relay = createRelay(
    businessOptions(databaseFile(t), clock().now, [], {
      mailMode: 'capture',
      extract: () => {
        extracts += 1;
        return '{}';
      },
    }),
  );
  registerRelay(t, relay);
  const outside = relay.receive(enquiry({ payload: { email: 'jordan.miles@example.com' } }));
  assert.equal(outside.status, 'BLOCKED');
  assert.equal(outside.reason_code, 'BUSINESS_CAPTURE_RECIPIENT_REQUIRED');
  assert.equal(extracts, 0);
  assert.equal(count(relay, 'outbox'), 0);

  const inside = relay.receive(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
      payload: { email: 'jordan.miles@example.test' },
    }),
  );
  assert.equal(inside.status, 'DELIVERY_QUEUED');
});

// ---------------------------------------------------------------------------
// Async path and regression
// ---------------------------------------------------------------------------

test('receiveAsync applies the same business gates and dedupe', async (t) => {
  const { relay } = await businessRelay(t);
  const first = await relay.receiveAsync(enquiry());
  assert.equal(first.status, 'DELIVERY_QUEUED');
  const second = await relay.receiveAsync(
    enquiry({
      envelope: { event_id: 'evt-business-0002', correlation_id: 'corr-business-0002', idempotency_key: 'business:0002' },
    }),
  );
  assert.equal(second.duplicate, true);
  assert.equal(second.intake_id, first.intake_id);

  const unknown = await relay.receiveAsync(
    enquiry({
      envelope: { event_id: 'evt-business-0003', correlation_id: 'corr-business-0003', idempotency_key: 'business:0003' },
      payload: { service_type: 'window_cleaning' },
    }),
  );
  assert.equal(unknown.status, 'BLOCKED');
  assert.equal(unknown.reason_code, 'BUSINESS_SERVICE_UNKNOWN');

  // The async path uses the submitted service too: a message that names a
  // configured service cannot rewrite an unconfigured submitted one.
  const rewritten = await relay.receiveAsync(
    enquiry({
      envelope: { event_id: 'evt-business-0004', correlation_id: 'corr-business-0004', idempotency_key: 'business:0004' },
      payload: { service_type: 'general_enquiry', message: 'My water heater is leaking.' },
    }),
  );
  assert.equal(rewritten.status, 'BLOCKED');
  assert.equal(rewritten.reason_code, 'BUSINESS_SERVICE_UNKNOWN');
});

test('concurrent async submissions with fresh ids leave one intake', async (t) => {
  const { relay } = await businessRelay(t);
  const [a, b] = await Promise.all([
    relay.receiveAsync(enquiry()),
    relay.receiveAsync(
      enquiry({
        envelope: { event_id: 'evt-race-2', correlation_id: 'corr-race-2', idempotency_key: 'business:race-2' },
      }),
    ),
  ]);
  const ids = new Set([a.intake_id, b.intake_id].filter(Boolean));
  assert.equal(ids.size, 1);
  assert.equal([a, b].filter((result) => result.duplicate === false).length, 1);
  assert.equal(count(relay, 'intake_events'), 1);
});

test('the default simulator path keeps its identity and delivery semantics', async () => {
  const relay = createRelay({ transport: () => 'success' });
  try {
    const received = relay.receive(
      enquiry({
        payload: {
          service_type: 'water_heater_quote',
          message: 'Our water heater is leaking and we would like a replacement.',
        },
      }),
    );
    assert.equal(received.status, 'AWAITING_APPROVAL');
    const decided = relay.decide(received.intake_id, received.approval_token, 'approved');
    assert.equal(decided.status, 'DELIVERY_QUEUED');
    const outbox = relay.db.prepare('SELECT destination, mode FROM outbox WHERE intake_id = ?').get(received.intake_id) as any;
    assert.equal(outbox.destination, 'simulator');
    assert.equal(outbox.mode, 'test');
    assert.equal(relay.deliver(received.intake_id).status, 'DELIVERED_TEST');
  } finally {
    relay.close();
  }
});
