import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateEnvelope, validateModelOutput, validateTransition, validateIdempotency, validateApproval, validateAttachment } from '../src/contract.ts';

const validBaseline = JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'));

test('negative: malformed envelope - empty email object', () => {
  const result = validateEnvelope({ ...validBaseline, payload: { ...validBaseline.payload, email: {} } });
  assert.equal(result.ok, false);
});

test('negative: malformed envelope - invalid phone type', () => {
  const result = validateEnvelope({ ...validBaseline, payload: { ...validBaseline.payload, phone: 123 } });
  assert.equal(result.ok, false);
});

test('negative: malformed envelope - empty urgency array', () => {
  const result = validateEnvelope({ ...validBaseline, payload: { ...validBaseline.payload, urgency: [] } });
  assert.equal(result.ok, false);
});

test('negative: malformed envelope - invalid company type', () => {
  const result = validateEnvelope({ ...validBaseline, payload: { ...validBaseline.payload, company: 42 } });
  assert.equal(result.ok, false);
});

test('negative: malformed envelope - message with excessive whitespace', () => {
  const result = validateEnvelope({ ...validBaseline, payload: { ...validBaseline.payload, message: '    ' } });
  assert.equal(result.ok, false);
});

test('negative: unexpected envelope field', () => {
  const result = validateEnvelope({ ...validBaseline, unknown: true });
  assert.equal(result.ok, false);
});

test('negative: wrong event type', () => {
  const result = validateEnvelope({ ...validBaseline, event_type: 'approval.approved' });
  assert.equal(result.ok, false);
});

test('negative: invalid occurred_at date format', () => {
  const result = validateEnvelope({ ...validBaseline, occurred_at: '2024' });
  assert.equal(result.ok, false);
});

test('negative: duplicate idempotency key', () => {
  const result = validateIdempotency([validBaseline, validBaseline]);
  assert.equal(result.ok, false);
});

test('negative: model output with wrong types', () => {
  const result = validateModelOutput(JSON.stringify({ service_type: [], urgency: 42, location: {}, summary: false, confidence: 0.9, model_mode: 'ollama' }));
  assert.equal(result.ok, false);
});

test('negative: unsupported state transition - DELIVERY_UNKNOWN to RETRY_WAIT', () => {
  const result = validateTransition({ from: 'DELIVERY_UNKNOWN', event: 'retry.scheduled', to: 'RETRY_WAIT' });
  assert.equal(result.ok, false);
});

test('negative: required approval bypass', () => {
  const result = validateTransition({ from: 'SCORED', event: 'delivery.requested', to: 'DELIVERY_QUEUED', requires_approval: true });
  assert.equal(result.ok, false);
});

test('negative: reject without reason provided', () => {
  const result = validateTransition({ from: 'AWAITING_APPROVAL', event: 'approval.rejected', to: 'REJECTED' });
  assert.equal(result.ok, false);
});

test('negative: invalid attachment filename path traversal', () => {
  const result = validateAttachment({ filename: 'a/b.pdf', content_type: 'application/pdf', bytes: 9 });
  assert.equal(result.ok, false);
});

test('positive: valid envelope baseline', () => {
  const result = validateEnvelope(validBaseline);
  assert.equal(result.ok, true);
});

test('positive: supported non-retry transition RECEIVED to VALIDATED', () => {
  const result = validateTransition({ from: 'RECEIVED', event: 'validation.passed', to: 'VALIDATED' });
  assert.equal(result.ok, true);
});

test('positive: valid attachment filename', () => {
  const result = validateAttachment({ filename: 'quote.pdf', content_type: 'application/pdf', bytes: 1024 });
  assert.equal(result.ok, true);
});

const valid = JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json','utf8'));

test('validateEnvelope rejects invalid Gregorian date', () => {
    const result = validateEnvelope({...valid,occurred_at: '2026-02-30T10:00:00Z'});
    assert.strictEqual(result.ok, false);
});

test('validateEnvelope accepts valid leap day date', () => {
    const result = validateEnvelope({...valid,occurred_at: '2024-02-29T10:00:00Z'});
    assert.strictEqual(result.ok, true);
});

test('validateEnvelope rejects massive metadata', () => {
    const result = validateEnvelope({...valid,producer:'X'.repeat(100000)});
    assert.strictEqual(result.ok, false);
});

test('validateEnvelope rejects malformed contact', () => {
    const result = validateEnvelope({...valid,payload:{...valid.payload,phone:false}});
    assert.strictEqual(result.ok, false);
});

test('validateTransition rejects contradictory evidence', () => {
    const result = validateTransition({from:'DELIVERY_UNKNOWN', event:'delivery.succeeded',to:'DELIVERED_TEST',evidence:{fresh:true,confirmed_delivered:true,confirmed_not_delivered:true}});
    assert.strictEqual(result.ok, false);
});

test('validateTransition accepts positive control', () => {
    const result = validateTransition({from:'DELIVERY_UNKNOWN', event:'delivery.succeeded',to:'DELIVERED_TEST',evidence:{fresh:true,confirmed_delivered:true,confirmed_not_delivered:false}});
    assert.strictEqual(result.ok, true);
});

test('validateApproval rejects extraneous field with bypass', () => {
    const result = validateApproval({approval_id:'a',intake_id:'i',decision:'approved',expires_at:'2099-01-01T00:00:00Z',token_hash:'a'.repeat(64),bypass:true});
    assert.strictEqual(result.ok, false);
});

test('validateApproval accepts without bypass', () => {
    const result = validateApproval({approval_id:'a',intake_id:'i',decision:'approved',expires_at:'2099-01-01T00:00:00Z',token_hash:'a'.repeat(64)});
    assert.strictEqual(result.ok, true);
});