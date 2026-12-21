import {test, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {scoreIntake} from '../src/score.ts';

const base = {
  service_type: 'water_heater_quote',
  urgency: 'high',
  email: 'a@example.test',
  phone: '+447700900105',
  message: 'The cylinder has failed',
  source: 'website_form',
  consent: true
};

test('base case: 90 HIGH_INTENT, factors sum check', () => {
  const payload = { ...base };
  const result = scoreIntake(payload);

  assert.equal(result.score, 90);
  assert.equal(result.label, 'HIGH_INTENT');

  // Check breakdown factors sum to 90 and are non-negative integers
  assert.equal(result.breakdown.deterministic, true);
  assert.equal(result.breakdown.factors.service, 35);
  assert.equal(result.breakdown.factors.urgency, 20);
  assert.equal(result.breakdown.factors.contacts, 15); // both email and phone
  assert.equal(result.breakdown.factors.budget, 0);
  assert.equal(result.breakdown.factors.source, 5);

  const sum = result.breakdown.factors.service +
              result.breakdown.factors.urgency +
              result.breakdown.factors.contacts +
              result.breakdown.factors.budget +
              result.breakdown.factors.source +
              result.breakdown.factors.consent;
  assert.equal(sum, 90);
});

test('pound sign amount: score 100', () => {
  const payload = { ...base, message: 'Need repair for £900' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 100);
  assert.equal(result.label, 'HIGH_INTENT');
  assert.equal(result.breakdown.factors.budget, 10);
});

test('GBP amount: score 100', () => {
  const payload = { ...base, message: 'Repair quote GBP 900' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 100);
  assert.equal(result.label, 'HIGH_INTENT');
  assert.equal(result.breakdown.factors.budget, 10);
});

test('normal urgency: 70 NURTURE', () => {
  const payload = { ...base, urgency: 'medium' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 70);
  assert.equal(result.label, 'NURTURE');
});

test('only phone with email source normal urgency: 58 NURTURE', () => {
  const payload = { ...base, email: '', source: 'email', urgency: 'normal' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 58);
  assert.equal(result.label, 'NURTURE');
});

test('unsupported service: 55 NEEDS_REVIEW', () => {
  const payload = { ...base, service_type: 'unknown_service' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 55);
  assert.equal(result.label, 'NEEDS_REVIEW');
});

test('missing consent and both contacts empty: 0 UNQUALIFIED', () => {
  const payload = { ...base, consent: false, email: '', phone: '' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 0);
  assert.equal(result.label, 'UNQUALIFIED');
});

test('missing consent only: 0 UNQUALIFIED', () => {
  const payload = { ...base, consent: false };
  const result = scoreIntake(payload);

  assert.equal(result.score, 0);
  assert.equal(result.label, 'UNQUALIFIED');
});

test('both contacts empty only: 0 UNQUALIFIED', () => {
  const payload = { ...base, email: '', phone: '' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 0);
  assert.equal(result.label, 'UNQUALIFIED');
});

test('ignoring caller model fields: score=1 label=arbitrary confidence=0', () => {
  const payload = { ...base, model_confidence: 0.99, supplied_score: 85, score: 1, confidence: 0, label: 'arbitrary' };
  const result = scoreIntake(payload);

  assert.equal(result.score, 90);
  assert.equal(result.label, 'HIGH_INTENT');
});

test('empty payload is unqualified', () => {
  const payload = {};
  const result = scoreIntake(payload);

  assert.equal(result.score, 0);
  assert.equal(result.label, 'UNQUALIFIED');
});

describe('scoreIntake budget factors', () => {

  it('should return 10 for valid currency messages', () => {
    const validMessages = ['£1,299', 'GBP 780.40', '£ 343', 'GBP 900', '£30'];
    for (const message of validMessages) {
      assert.equal(scoreIntake({ ...base, message }).breakdown.factors.budget, 10);
    }
  });

  it('should return 0 for invalid currency messages', () => {
    const invalidMessages = ['£', 'GBP', 'invoice 2026', 'USD 42', 'price on application'];
    for (const message of invalidMessages) {
      assert.equal(scoreIntake({ ...base, message }).breakdown.factors.budget, 0);
    }
  });
});
