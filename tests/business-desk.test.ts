// The business desk is a text-only view over the relay's SQLite state and
// captured test mail. These are its interaction rules, checked offline against
// the pure functions exported by demo/desk.js. No browser, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  emptyDesk,
  enquiryBody,
  humanise,
  jobFacts,
  latestJob,
  modelView,
  normaliseDesk,
  normaliseReceipt,
  pollDelay,
  priceHold,
  repeatNotice,
  resolveSelectedJob,
  serviceEntries,
  shortId,
  shouldPoll,
  statusView,
  validateEnquiry,
} from '../demo/desk.js';

const read = (name: string): string =>
  readFileSync(new URL(`../demo/${name}`, import.meta.url), 'utf8');

const SERVICES = {
  leak_repair: { label: 'Leak repair', queue: 'leak-repair', review: false },
  boiler_repair: { label: 'Boiler repair', queue: 'boiler-repair', review: true },
};

const FIELDS = {
  name: 'Jordan Miles',
  company: 'Alder & Pine Home Services',
  email: 'jordan.miles@example.test',
  phone: '+447700900101',
  service_type: 'leak_repair',
  urgency: 'normal',
  message: 'There is a leak under my kitchen sink. Could someone come and have a look?',
  consent: true,
};

const REQUEST_ID = '9f1c2b3a-4d5e-4f60-8a1b-2c3d4e5f6071';

function job(overrides: Record<string, unknown> = {}) {
  return {
    intake_id: 'int_0123456789abcdef',
    service_type: 'leak_repair',
    queue: 'leak-repair',
    status: 'AWAITING_APPROVAL',
    score: 34,
    classification: 'LEAK_REPAIR',
    advisory: 'LEAK_REPAIR',
    model: 'qwen3:4b',
    model_mode: 'ollama',
    created_at: '2026-12-22T09:14:00.000Z',
    name: 'Jordan Miles',
    message: 'There is a leak under my kitchen sink.',
    draft: 'Thanks for the details. We will confirm a visit time.',
    execution_id: '48213',
    ...overrides,
  };
}

test('every relay status shown by the desk has a label and a polling rule', () => {
  const allowed = [
    'SMTP_ACCEPTED',
    'DELIVERY_QUEUED',
    'AWAITING_APPROVAL',
    'DEAD_LETTER',
    'DELIVERY_UNKNOWN',
    'RETRY_WAIT',
    'BLOCKED',
  ];
  const views = Object.fromEntries(allowed.map((status) => [status, statusView(status)]));

  assert.equal(views.SMTP_ACCEPTED.label, 'Accepted by the test mail server');
  assert.equal(views.SMTP_ACCEPTED.waiting, true);
  assert.equal(views.DELIVERY_QUEUED.waiting, true);
  assert.equal(views.AWAITING_APPROVAL.label, 'Awaiting approval');
  assert.equal(views.AWAITING_APPROVAL.tone, 'review');
  assert.equal(views.AWAITING_APPROVAL.waiting, false);
  assert.equal(views.DELIVERY_UNKNOWN.waiting, true);
  assert.equal(views.RETRY_WAIT.waiting, true);
  assert.equal(views.DEAD_LETTER.tone, 'danger');
  assert.equal(views.BLOCKED.waiting, false);
  for (const status of allowed) assert.equal(views[status].code, status);

  assert.deepEqual(statusView('RECEIVED'), {
    code: 'RECEIVED',
    label: 'Received',
    tone: 'neutral',
    waiting: false,
  });
  assert.equal(humanise('AWAITING_APPROVAL'), 'Awaiting approval');
  assert.equal(humanise(''), 'Unknown');
});

test('a desk snapshot is cleaned, ordered and never invented', () => {
  assert.deepEqual(normaliseDesk(null), {
    business: { name: '', services: {} },
    jobs: [],
    inbox: [],
    duplicates: 0,
  });

  const desk = normaliseDesk({
    business: { name: '  Alder & Pine  ', services: SERVICES },
    jobs: [
      job(),
      job({
        intake_id: 'int_latest',
        created_at: '2026-12-22T10:00:00.000Z',
        status: 'DELIVERY_QUEUED',
      }),
      { intake_id: '' },
      null,
    ],
    inbox: [
      {
        from: 'relay@example.test',
        to: 'jordan.miles@example.test',
        subject: 'Test reply',
        body: 'Hello',
        messageId: '<m1@example.test>',
      },
      'nope',
      { from: '' },
    ],
    duplicates: 2.9,
  });

  assert.equal(desk.business.name, 'Alder & Pine');
  assert.deepEqual(desk.jobs.map((entry) => entry.intake_id), ['int_latest', 'int_0123456789abcdef']);
  assert.deepEqual(desk.jobs[1], job());
  assert.equal(desk.jobs[0].status, 'DELIVERY_QUEUED');
  assert.deepEqual(desk.inbox, [
    {
      from: 'relay@example.test',
      to: 'jordan.miles@example.test',
      subject: 'Test reply',
      body: 'Hello',
      messageId: '<m1@example.test>',
    },
  ]);
  assert.equal(desk.duplicates, 2);
});

test('bad profile, job and mail values fall back without polluting prototypes', () => {
  const profile = JSON.parse(
    '{"name":7,"services":{"leak_repair":{"label":"","queue":7,"review":"yes"},"__proto__":{"label":"polluted"},"constructor":{"label":"polluted"},"ok":{"label":"OK","queue":"q","review":true}}}',
  );
  const desk = normaliseDesk({ business: profile, jobs: 'no', inbox: {}, duplicates: -4 });

  assert.deepEqual(desk.business.services, {
    leak_repair: { label: 'leak_repair', queue: '', review: false },
    ok: { label: 'OK', queue: 'q', review: true },
  });
  assert.equal(Object.getPrototypeOf(desk.business.services), Object.prototype);
  assert.equal(desk.business.name, '');
  assert.deepEqual(desk.jobs, []);
  assert.deepEqual(desk.inbox, []);
  assert.equal(desk.duplicates, 0);

  const dirtyJob = normaliseDesk({
    jobs: [{ intake_id: 'int_x', score: '90', advisory: 7, model: false, execution_id: 12 }],
  }).jobs[0];
  assert.equal(dirtyJob.score, 0);
  assert.equal(dirtyJob.advisory, null);
  assert.equal(dirtyJob.model, null);
  assert.equal(dirtyJob.execution_id, null);
  assert.equal(dirtyJob.name, '');
});

test('service choices come only from the validated business profile', () => {
  assert.deepEqual(serviceEntries({ services: SERVICES }), [
    { key: 'leak_repair', label: 'Leak repair', queue: 'leak-repair', review: false },
    { key: 'boiler_repair', label: 'Boiler repair', queue: 'boiler-repair', review: true },
  ]);
  assert.deepEqual(serviceEntries({ services: {} }), []);
  assert.deepEqual(serviceEntries(null), []);
});

test('the selected job falls back to the latest job', () => {
  const desk = normaliseDesk({
    jobs: [
      job({ intake_id: 'int_new', created_at: '2026-12-22T10:00:00.000Z' }),
      job({ intake_id: 'int_old', created_at: '2026-12-22T09:00:00.000Z' }),
    ],
  });
  assert.equal(latestJob(desk)?.intake_id, 'int_new');
  assert.equal(resolveSelectedJob(desk, 'int_old')?.intake_id, 'int_old');
  assert.equal(resolveSelectedJob(desk, 'int_missing')?.intake_id, 'int_new');
  assert.equal(resolveSelectedJob(desk, null)?.intake_id, 'int_new');
  assert.equal(resolveSelectedJob(emptyDesk(), null), null);
});

test('the model suggestion is shown next to the routing decision', () => {
  assert.deepEqual(modelView(job()), {
    model: 'qwen3:4b',
    mode: 'Ollama',
    modeCode: 'ollama',
    suggestion: 'LEAK_REPAIR',
    decision: 'LEAK_REPAIR',
    note: 'Suggestion agrees with the routing decision.',
  });
  assert.deepEqual(modelView(job({ model: null, model_mode: 'rules', advisory: null })), {
    model: 'Rules engine',
    mode: 'Rules',
    modeCode: 'rules',
    suggestion: 'No model suggestion',
    decision: 'LEAK_REPAIR',
    note: 'Routing used the deterministic rules.',
  });
  assert.equal(
    modelView(job({ advisory: 'GENERAL_ENQUIRY' })).note,
    'The model suggested a different category. The routing rules made the decision.',
  );
  assert.equal(modelView(job({ model: null, model_mode: 'fallback', advisory: null })).mode, 'Rules after fallback');
  assert.equal(
    modelView(job({ model: null, model_mode: 'fallback', advisory: null })).note,
    'The local model was unavailable; rules decided.',
  );
  assert.equal(modelView(null), null);
});

test('the job facts keep the exact queue, execution id and record id', () => {
  assert.deepEqual(jobFacts(job(), { services: SERVICES }), [
    { label: 'Status', value: 'Awaiting approval' },
    { label: 'Service queue', value: 'leak-repair' },
    { label: 'Routing decision', value: 'LEAK_REPAIR' },
    { label: 'Model suggestion', value: 'LEAK_REPAIR' },
    { label: 'Model', value: 'qwen3:4b · Ollama' },
    { label: 'Score', value: '34 / 100' },
    { label: 'n8n execution', value: '48213' },
    { label: 'SQLite record', value: 'int_0123456789abcdef' },
  ]);

  const sparse = jobFacts(job({ queue: '', execution_id: null, score: 0 }), { services: SERVICES });
  assert.equal(sparse[1].value, 'leak-repair');
  assert.equal(sparse[5].value, '0 / 100');
  assert.equal(sparse[6].value, 'Not linked');
  assert.equal(jobFacts(null, { services: SERVICES }).length, 0);
});

test('the hold note is truthful and only names a price when one is quoted', () => {
  assert.equal(
    priceHold('AWAITING_APPROVAL', job()),
    'The team needs to check this reply first. This enquiry is on hold.',
  );
  assert.equal(
    priceHold('AWAITING_APPROVAL', job({ draft: 'The visit costs £120.' })),
    'This is a price enquiry. The team needs to review the acknowledgement before it can go out.',
  );
  assert.equal(
    priceHold('AWAITING_APPROVAL'),
    'The team needs to check this reply first. This enquiry is on hold.',
  );
  assert.equal(priceHold('DELIVERY_QUEUED', job()), null);
  assert.equal(priceHold('BLOCKED', job()), null);
});

test('repeat notices are short, caption-friendly and never claim a second job', () => {
  assert.equal(shortId('int_0123456789abcdef'), '…89abcdef');
  assert.equal(shortId('int_abc'), 'int_abc');
  assert.equal(shortId(''), 'unknown');
  assert.equal(
    repeatNotice({ intake_id: 'int_0123456789abcdef', duplicate: true }),
    'One repeat blocked · already on file as …89abcdef. No second job was created.',
  );
  assert.equal(
    repeatNotice({ intake_id: 'int_0123456789abcdef', duplicate: false }),
    'New job · logged as …89abcdef.',
  );
});

test('an enquiry is validated against the profile before it is posted', () => {
  const fields = { ...FIELDS };
  const result = validateEnquiry(fields, SERVICES);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.payload, { ...FIELDS, source: 'website_form' });
  assert.deepEqual(fields, FIELDS, 'validation must not rewrite the form values');

  const injected = validateEnquiry({ ...FIELDS, source: 'partner_webhook' }, SERVICES);
  assert.equal(injected.payload?.source, 'website_form');
});

test('each invalid field gets its own message and nothing is posted', () => {
  const result = validateEnquiry(
    {
      name: ' ',
      email: 'jordan.miles@example.com',
      phone: '',
      service_type: 'gas_safety',
      message: '',
      urgency: 'now',
      consent: false,
    },
    SERVICES,
  );
  assert.equal(result.ok, false);
  assert.equal(result.payload, undefined);
  assert.deepEqual(Object.keys(result.errors).sort(), [
    'consent',
    'email',
    'message',
    'name',
    'service_type',
    'urgency',
  ]);
  assert.match(result.errors.email, /\.test/);
  assert.match(result.errors.service_type, /business profile/);

  assert.equal(validateEnquiry({ ...FIELDS, email: '', phone: '' }, SERVICES).errors.contact, 'Add an email address or phone number.');
  assert.match(validateEnquiry({ ...FIELDS, phone: '0770' }, SERVICES).errors.phone, /international/);
  assert.match(validateEnquiry({ ...FIELDS, message: 'x'.repeat(5001) }, SERVICES).errors.message, /5000/);
  assert.match(validateEnquiry({ ...FIELDS, service_type: '__proto__' }, SERVICES).errors.service_type, /business profile/);
  assert.match(validateEnquiry(FIELDS, {}).errors.service_type, /business profile/);
});

test('the posted body is exactly a request id and an editable payload', () => {
  const built = enquiryBody(REQUEST_ID, FIELDS, SERVICES);
  assert.deepEqual(built, {
    ok: true,
    body: { request_id: REQUEST_ID, payload: { ...FIELDS, source: 'website_form' } },
  });

  assert.deepEqual(enquiryBody('', FIELDS, SERVICES), {
    ok: false,
    errors: { request_id: 'Request id must be a UUID.' },
  });

  const rejected = enquiryBody(REQUEST_ID, { ...FIELDS, consent: false }, SERVICES);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.body, undefined);
});

test('a receipt is cleaned before it is shown or kept', () => {
  assert.deepEqual(
    normaliseReceipt({
      intake_id: 'int_1',
      duplicate: true,
      status: 'AWAITING_APPROVAL',
      model_mode: 'ollama',
      approval_token: 'not displayed',
    }),
    {
      intake_id: 'int_1',
      duplicate: true,
      status: 'AWAITING_APPROVAL',
      model_mode: 'ollama',
    },
  );
  assert.deepEqual(normaliseReceipt(null), {
    intake_id: '',
    duplicate: false,
    status: '',
    model_mode: undefined,
  });
  assert.deepEqual(normaliseReceipt({ intake_id: 7, duplicate: 'yes', status: 9, model_mode: null }), {
    intake_id: '',
    duplicate: false,
    status: '',
    model_mode: undefined,
  });
});

test('polling is bounded and backs off while a job is in flight', () => {
  assert.equal(shouldPoll('SMTP_ACCEPTED', 0), true);
  assert.equal(shouldPoll('RETRY_WAIT', 9), true);
  assert.equal(shouldPoll('RETRY_WAIT', 10), false);
  assert.equal(shouldPoll('AWAITING_APPROVAL', 0), false);
  assert.equal(shouldPoll('BLOCKED', 0), false);
  assert.equal(shouldPoll('NOT_A_STATUS', 0), false);

  assert.deepEqual([0, 1, 2, 3, 4, 9].map((attempt) => pollDelay(attempt)), [
    1000, 2000, 4000, 8000, 8000, 8000,
  ]);
});

test('the desk page loads only self-hosted assets and no inline code', () => {
  const html = read('desk.html');
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="[^"]*default-src 'self'/);
  assert.match(html, /href="desk\.css"/);
  assert.match(html, /<script type="module" src="desk\.js"><\/script>/);
  assert.doesNotMatch(html, /\sstyle="/);
  assert.doesNotMatch(html, /\son[a-z]+="/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
});

test('the desk styles reuse the shared fonts and nothing remote', () => {
  const css = read('desk.css');
  assert.match(css, /font-family: 'Public Sans'/);
  assert.match(css, /url\('fonts\/public-sans\.woff2'\)/);
  assert.match(css, /url\('fonts\/fraunces\.woff2'\)/);
  assert.doesNotMatch(css, /@import|https?:/);
});

test('the desk script writes data as text, never as markup', () => {
  const js = read('desk.js');
  assert.doesNotMatch(js, /\.innerHTML\b|insertAdjacentHTML|document\.write/);
});

test('a phone number alone is not enough: this workspace requires a .test email', () => {
  const phoneOnly = validateEnquiry({ ...FIELDS, email: '' }, SERVICES);
  assert.equal(phoneOnly.ok, false);
  assert.match(phoneOnly.errors.email, /\.test/);
  assert.equal(phoneOnly.payload, undefined);

  const liveEmail = validateEnquiry({ ...FIELDS, email: 'jordan.miles@example.com' }, SERVICES);
  assert.equal(liveEmail.ok, false);
  assert.match(liveEmail.errors.email, /\.test/);

  assert.equal(validateEnquiry({ ...FIELDS, phone: '' }, SERVICES).ok, true, 'phone stays optional');
});

test('a blocked receipt is reported as blocked, never as a new job', () => {
  const blocked = repeatNotice({
    intake_id: '',
    duplicate: false,
    status: 'BLOCKED',
    reason_code: 'IDENTITY_CONFLICT',
  });
  assert.match(blocked, /^Blocked/);
  assert.match(blocked, /Identity conflict/);
  assert.doesNotMatch(blocked, /New job/);
  assert.doesNotMatch(blocked, /logged as/);

  assert.deepEqual(
    normaliseReceipt({
      intake_id: '',
      duplicate: false,
      status: 'BLOCKED',
      reason_code: 'IDENTITY_CONFLICT',
      approval_token: 'not displayed',
    }),
    {
      intake_id: '',
      duplicate: false,
      status: 'BLOCKED',
      model_mode: undefined,
      reason_code: 'IDENTITY_CONFLICT',
    },
  );
});

test('the desk page presents the branded office layout and one original illustration', () => {
  const html = read('desk.html');
  assert.match(html, /Website enquiry/);
  assert.match(html, /Service desk/);
  assert.match(html, /<h1[^>]*>How can we help\?<\/h1>/);
  assert.match(
    html,
    /Choose a service and describe what you need\. Your enquiry will appear in the work queue\./,
  );
  assert.doesNotMatch(html, /Request a visit/);
  assert.match(html, /TEST MODE · LOCAL MAIL/);
  assert.match(html, /jordan\.miles@example\.test/);
  assert.match(html, /id="business-name"/);
  assert.doesNotMatch(html, /Alder &amp; Pine/);
  assert.equal((html.match(/<svg[\s>]/g) ?? []).length, 1);
  assert.match(html, /<svg[^>]*role="img"/);
  assert.doesNotMatch(html, /<img\b/);
  assert.doesNotMatch(html, /IR-11/);
});

test('the desk styles keep the branded palette, readable type and no viewport trap', () => {
  const css = read('desk.css');
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(css, /#123e35/i);
  assert.match(css, /#e3ebe2/i);
  assert.match(css, /font-size:\s*16px/);
  assert.match(css, /font-size:\s*13px/);
  assert.doesNotMatch(css, /overflow:\s*hidden/);
  assert.doesNotMatch(css, /height:\s*100dvh/);
  assert.doesNotMatch(css, /IR-11/);
});

test('the desk script keeps identity and operator copy data-driven', () => {
  const js = read('desk.js');
  assert.doesNotMatch(js, /IR-11/);
  assert.doesNotMatch(js, /Alder & Pine/);
  assert.match(js, /One repeat blocked/);
  assert.match(js, /Blocked/);
});
