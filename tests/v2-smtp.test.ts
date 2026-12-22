import test from 'node:test';
import assert from 'node:assert/strict';
import { createV2SmtpTransport, mapSmtpOutcome } from '../src/v2/smtp.ts';

test('staging SMTP wrapper rejects unsafe hosts and blocks any recipient outside the one test mailbox', () => {
  assert.throws(() => createV2SmtpTransport({ host: 'localhost', from: 'a@gmail.com', username: 'a', password: 'x', testRecipient: 'b@gmail.com' }), /host/);
  const send = createV2SmtpTransport({ host: 'smtp.gmail.com', from: 'a@gmail.com', username: 'a', password: 'x', testRecipient: 'b@gmail.com' });
  assert.deepEqual(send({ deliveryId: 'del_1', idempotencyKey: 'k', recipient: 'other@gmail.com', replyTo: 'a@gmail.com', subject: 'Test', body: 'Hello' }), { outcome: 'fatal' });
});

test('SMTP adapter outcomes map safely to the v2 delivery ledger', () => {
  assert.deepEqual(mapSmtpOutcome('success'), { outcome: 'accepted' });
  assert.deepEqual(mapSmtpOutcome('timeout'), { outcome: 'timeout' });
  assert.deepEqual(mapSmtpOutcome('retryable'), { outcome: 'retryable' });
  assert.deepEqual(mapSmtpOutcome('fatal'), { outcome: 'fatal' });
  assert.deepEqual(mapSmtpOutcome('anything-else'), { outcome: 'fatal' });
});
