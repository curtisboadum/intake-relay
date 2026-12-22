// Pure mail-domain policy: the single decision shared by intake, private
// business configuration and the SMTP adapter. No transport is constructed here.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isReservedMailbox, isReservedMailDomain } from '../src/mail-policy.ts';

test('numeric domains are reserved', () => {
  for (const domain of ['127.0.0.1', '10.0.0.5', '0.0.0.0', '192.168.1.1']) {
    assert.equal(isReservedMailDomain(domain), true, domain);
  }
});

test('reserved names and suffixes are case-insensitive', () => {
  for (const domain of [
    'TEST',
    'LocalHost',
    'MAIL.INVALID',
    'Desk.Example',
    'smtp.local',
    'intake.internal',
  ]) {
    assert.equal(isReservedMailDomain(domain), true, domain);
  }
});

test('ordinary domains stay deliverable', () => {
  for (const domain of [
    'example.org',
    'mail.example.com',
    'alderpine.co.uk',
    'sub.domain.io',
  ]) {
    assert.equal(isReservedMailDomain(domain), false, domain);
  }
});

test('mailbox helper applies the same policy to the domain part', () => {
  assert.equal(isReservedMailbox('owner@127.0.0.1'), true);
  assert.equal(isReservedMailbox('owner@Example.Test'), true);
  assert.equal(isReservedMailbox('owner@example.org'), false);
  assert.equal(isReservedMailbox('not-a-mailbox'), false);
});
