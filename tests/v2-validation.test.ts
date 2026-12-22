import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEmail, normalizePhone, isReservedEmail, validateEnquiry,
} from '../src/v2/public/validation.js';

test('shared validation normalizes supported emails and UK/international phones deterministically', () => {
  assert.equal(normalizeEmail('  Jordan.Miles@Example.TEST '), 'jordan.miles@example.test');
  assert.equal(isReservedEmail('jordan.miles@example.test'), true);
  assert.equal(isReservedEmail('jordan@example.com'), false);
  assert.equal(normalizePhone('07700 900101'), '+447700900101');
  assert.equal(normalizePhone('+44 (0)7700 900101'), '');
  assert.equal(normalizePhone('+1 415 555 0132'), '+14155550132');
  assert.equal(normalizePhone('123'), '');
});

test('one enquiry validator returns field-level errors and normalized values', () => {
  const bad = validateEnquiry({ name: 'J', email: 'x', phone: '123', serviceType: 'nope', message: 'short' }, { services: ['plumbing'] });
  assert.deepEqual(Object.keys(bad.errors ?? {}).sort(), ['email', 'message', 'name', 'phone', 'serviceType']);
  const good = validateEnquiry({
    name: '  Jordan   Miles ', email: 'Jordan@Example.test', phone: '07700 900101', serviceType: 'plumbing',
    message: 'There is a leak under the sink.', contactPreference: '', appointmentPreference: '',
  }, { services: ['plumbing'] });
  assert.equal(good.value?.name, 'Jordan Miles');
  assert.equal(good.value?.email, 'jordan@example.test');
  assert.equal(good.value?.phone, '+447700900101');
  assert.equal(good.value?.contactPreference, 'email');
});

test('capture mode applies the same reserved-test-domain rule on the client and server', () => {
  const base = { name: 'Jordan Miles', email: 'jordan@example.com', phone: '07700 900101', serviceType: 'plumbing', message: 'There is a leak under the sink.' };
  const capture = validateEnquiry(base, { services: ['plumbing'], capture: true });
  assert.match(capture.errors?.email ?? '', /\.test only/);
  const staging = validateEnquiry(base, { services: ['plumbing'], capture: false });
  assert.equal(staging.errors, undefined);
});
