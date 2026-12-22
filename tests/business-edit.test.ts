// Editing an enquiry must clear only the feedback that the edit made
// obsolete. The rules are pure and the desk's real input/change handlers
// call them, so they are checked here without a browser or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as desk from '../demo/desk.js';

const read = (name: string): string =>
  readFileSync(new URL(`../demo/${name}`, import.meta.url), 'utf8');

const SERVICES = {
  leak_repair: { label: 'Leak repair', queue: 'leak-repair', review: false },
};

const FIELDS = {
  name: 'Jordan Miles',
  company: 'Alder & Pine Home Services',
  email: 'jordan.miles@example.test',
  phone: '+447700900101',
  service_type: 'leak_repair',
  urgency: 'normal',
  message: 'There is a leak under my kitchen sink.',
  consent: true,
};

const RECEIPT = {
  intake_id: 'int_0123456789abcdef',
  duplicate: true,
  status: 'SMTP_ACCEPTED',
};

test('a corrected field drops only its obsolete error', () => {
  const shown = {
    consent: 'Consent is required before sending.',
    name: 'Add the customer name.',
  };
  const invalid = { ...FIELDS, consent: false, name: '' };

  assert.deepEqual(desk.pruneFieldErrors(shown, invalid, SERVICES), shown);
  assert.deepEqual(desk.pruneFieldErrors(shown, { ...invalid, consent: true }, SERVICES), {
    name: 'Add the customer name.',
  });
  assert.deepEqual(shown, {
    consent: 'Consent is required before sending.',
    name: 'Add the customer name.',
  });
});

test('editing never adds an error the customer has not triggered', () => {
  const shown = { message: 'Add a short description of the problem.' };
  const fields = { ...FIELDS, name: '', message: '' };

  assert.deepEqual(desk.pruneFieldErrors(shown, fields, SERVICES), shown);
  assert.deepEqual(desk.pruneFieldErrors(shown, { ...fields, message: 'Leak fixed?' }, SERVICES), {});
});

test('editing after a receipt clears the form note and leaves the receipt alone', () => {
  const receipt = { ...RECEIPT };
  const feedback = desk.editFeedback(
    { consent: 'Consent is required before sending.' },
    FIELDS,
    SERVICES,
    receipt,
  );

  assert.equal(feedback.clearNote, true);
  assert.deepEqual(feedback.errors, {});
  assert.deepEqual(receipt, RECEIPT);
  assert.equal(desk.editFeedback({}, FIELDS, SERVICES, null).clearNote, false);
});

test('the header pill is short while the detailed status stays complete', () => {
  assert.equal(desk.statusPill('SMTP_ACCEPTED'), 'Mail accepted');
  assert.equal(desk.statusView('SMTP_ACCEPTED').label, 'Accepted by the test mail server');
  assert.equal(desk.statusPill('AWAITING_APPROVAL'), 'Awaiting approval');
  assert.deepEqual(desk.statusView('RECEIVED'), {
    code: 'RECEIVED',
    label: 'Received',
    tone: 'neutral',
    waiting: false,
  });
});

test('the job card keeps the price hold and does not repeat the form receipt', () => {
  const js = read('desk.js');
  const card = js.slice(js.indexOf('function jobCard'), js.indexOf('function renderJobs'));

  assert.match(card, /priceHold\(/);
  assert.match(card, /statusPill\(job\.status\)/);
  assert.doesNotMatch(card, /repeatNotice/);
  assert.match(js, /setFormNote\(repeatNotice/);
});

test('the real form handlers prune feedback on input and change', () => {
  const js = read('desk.js');

  assert.match(js, /addEventListener\('input', handleEdit\)/);
  assert.match(js, /addEventListener\('change', handleEdit\)/);
});
