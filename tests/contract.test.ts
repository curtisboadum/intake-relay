// IR-01 contract TDD. Exercises the reusable validator in src/contract.ts.
// Node built-ins only (node:test, node:assert); no external packages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadContract, validateEnvelope, validateIdempotency, validateModelOutput, validateApproval, validateTransition, validateAttachment } from '../src/contract.ts';
import { buildFragment } from '../scripts/generate_workflow_contract.mjs';

const root = process.cwd();
const CONTRACT = join(root, '01_contract/intake.state.json');
const validDir = join(root, 'fixtures/valid');
const invalidDir = join(root, 'fixtures/invalid');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const jsonFiles = (p: string) => (existsSync(p) ? readdirSync(p).filter((f) => f.endsWith('.json')) : []);

const STATES = ['RECEIVED', 'VALIDATED', 'DUPLICATE', 'EXTRACTED', 'CLASSIFIED', 'SCORED', 'AWAITING_APPROVAL', 'APPROVED', 'REJECTED', 'DELIVERY_QUEUED', 'DELIVERED_TEST', 'DELIVERY_UNKNOWN', 'RETRY_WAIT', 'DEAD_LETTER', 'BLOCKED'];
const EVENTS = ['intake.received', 'validation.passed', 'validation.failed', 'duplicate.detected', 'extraction.completed', 'extraction.failed', 'classification.completed', 'scoring.completed', 'approval.requested', 'approval.approved', 'approval.rejected', 'delivery.requested', 'delivery.succeeded', 'delivery.unknown', 'retry.scheduled', 'dead_lettered'];
const DELIVERY = ['DELIVERY_QUEUED', 'DELIVERED_TEST', 'DELIVERY_UNKNOWN', 'RETRY_WAIT'];
const INVALID_CASES = ['extra_field', 'missing_consent', 'invalid_email', 'invalid_phone', 'invalid_source', 'duplicate_key', 'invalid_model_json', 'expired_token', 'stale_transition', 'oversize_attachment', 'missing_contact'];
const FIELDS = {
  envelope: ['event_id', 'event_type', 'schema_version', 'occurred_at', 'correlation_id', 'idempotency_key', 'producer', 'payload'],
  lead: ['name', 'email', 'phone', 'source', 'service_type', 'message', 'consent'],
  extraction: ['service_type', 'urgency', 'location', 'summary', 'confidence', 'model_mode'],
  approval: ['approval_id', 'intake_id', 'decision', 'expires_at', 'token_hash'],
  delivery: ['intake_id', 'attempt', 'destination', 'mode', 'status'],
};

const envelope = (payload: any = {}) => ({
  event_id: 'evt-0001', event_type: 'intake.received', schema_version: '1.0',
  occurred_at: '2026-12-21T10:00:00Z', correlation_id: 'corr-0001',
  idempotency_key: 'idem-0001', producer: 'website_form',
  payload: {
    name: 'Jordan Miles', email: 'jordan.miles@example.test', phone: '+447700900101',
    company: 'Alder & Pine Home Services', source: 'website_form',
    service_type: 'water_heater_quote', message: 'Water heater is leaking; please quote a replacement.',
    urgency: 'high', consent: true, ...payload,
  },
});

test('contract exists, parses and declares the canonical structure', () => {
  assert.ok(existsSync(CONTRACT), '01_contract/intake.state.json must exist');
  const c = readJson(CONTRACT);
  assert.equal(c.contract, 'intake-relay.state');
  assert.equal(c.version, '1.0');
  for (const s of STATES) assert.ok(c.states?.includes(s), `missing state ${s}`);
  for (const e of EVENTS) assert.ok(c.events?.includes(e), `missing event ${e}`);
  for (const [group, fields] of Object.entries(FIELDS)) {
    assert.ok(Array.isArray(c.required_fields?.[group]), `required_fields.${group} must be an array`);
    for (const f of fields) assert.ok(c.required_fields[group].includes(f), `required_fields.${group} missing ${f}`);
  }
  assert.ok(c.allowed_sources.includes('website_form'));
  assert.deepEqual([...c.contact_policy.require_any].sort(), ['email', 'phone']);
  assert.ok(c.optional_fields.lead.includes('company') && c.optional_fields.lead.includes('urgency'));
  assert.equal(typeof c.limits.max_attachment_bytes, 'number');
  assert.ok(Array.isArray(c.invariants) && c.invariants.length >= 9, 'invariants must be declared');
});

test('transitions are safe and reference declared states and events', () => {
  const c = readJson(CONTRACT);
  assert.ok(Array.isArray(c.transitions) && c.transitions.length > 0, 'transitions must be declared');
  const seen = new Set<string>();
  for (const t of c.transitions) {
    const id = `${t.from}->${t.to}:${t.event}`;
    assert.ok(c.states.includes(t.from), `${id}: unknown from state`);
    assert.ok(c.states.includes(t.to), `${id}: unknown to state`);
    assert.ok(c.events.includes(t.event), `${id}: unknown event`);
    assert.notEqual(t.from, t.to, `${id}: self transition`);
    assert.ok(!seen.has(id), `${id}: duplicate transition`);
    seen.add(id);
    if (['REJECTED', 'BLOCKED'].includes(t.from)) assert.ok(!DELIVERY.includes(t.to), `${id}: rejected/blocked cannot enter delivery`);
  }
  assert.ok(!c.transitions.some((t: any) => t.from === 'DELIVERY_UNKNOWN' && t.to === 'DELIVERY_QUEUED'), 'uncertain delivery must not auto-retry');
  const reachable = new Set(['RECEIVED']);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of c.transitions) if (reachable.has(t.from) && !reachable.has(t.to)) { reachable.add(t.to); grew = true; }
  }
  for (const s of c.states) assert.ok(reachable.has(s), `unreachable state ${s}`);
});

test('fixtures cover a valid enquiry and every required invalid case', () => {
  const c = loadContract();
  assert.ok(jsonFiles(validDir).length >= 3, 'at least three valid fixtures required');
  const codes = new Set<string>();
  for (const f of jsonFiles(invalidDir)) for (const e of fixtureErrors(readJson(join(invalidDir, f)), c)) codes.add(e.code);
  for (const k of INVALID_CASES) assert.ok(codes.has(k), `no invalid fixture produced ${k}`);
});

test('valid fixtures pass and invalid fixtures fail for their intended reason', () => {
  const c = loadContract();
  assert.ok(jsonFiles(validDir).length > 0 && jsonFiles(invalidDir).length > 0, 'both fixture sets are required');
  for (const f of jsonFiles(validDir)) {
    const r = validateEnvelope(readJson(join(validDir, f)), c);
    assert.equal(r.ok, true, `${f}: ${JSON.stringify(r.errors)}`);
  }
  for (const f of jsonFiles(invalidDir)) {
    const fx = readJson(join(invalidDir, f));
    const errs = fixtureErrors(fx, c);
    assert.ok(errs.length > 0, `${f}: must fail`);
    assert.ok(errs.some((e: any) => e.code === fx.expect_error), `${f}: expected ${fx.expect_error}, got ${errs.map((e: any) => e.code)}`);
  }
});

test('contact policy accepts either email or phone and rejects malformed provided values', () => {
  const c = loadContract();
  for (const p of [{ email: '', phone: '+447700900101' }, { email: 'jordan.miles@example.test', phone: '' }, { email: 'jordan.miles@example.test', phone: '+447700900101' }]) {
    assert.equal(validateEnvelope(envelope(p), c).ok, true, `should accept ${JSON.stringify(p)}`);
  }
  for (const [p, code] of [[{ email: '', phone: '' }, 'missing_contact'], [{ email: 'jordan.miles@example.test', phone: '07700 900101' }, 'invalid_phone'], [{ email: 'jordan.miles@', phone: '+447700900101' }, 'invalid_email']] as any[]) {
    assert.ok(validateEnvelope(envelope(p), c).errors.some((e: any) => e.code === code), `expected ${code} for ${JSON.stringify(p)}`);
  }
});

test('optional form fields come from the contract optional list only', () => {
  const c = loadContract();
  const bare = envelope();
  delete bare.payload.company;
  delete bare.payload.urgency;
  assert.equal(validateEnvelope(bare, c).ok, true, 'company and urgency are optional');
  assert.equal(validateEnvelope(envelope({ company: 'Alder & Pine Home Services', urgency: 'high' }), c).ok, true);
  assert.ok(validateEnvelope(envelope({ nickname: 'JM' }), c).errors.some((e: any) => e.code === 'extra_field'));
});

test('generated workflow contract fragment matches the canonical contract', () => {
  const c = loadContract();
  const fragment = buildFragment(c);
  assert.deepEqual(readJson(join(root, 'workflows/contract.fragment.json')), fragment);
  assert.deepEqual(fragment, c, 'fragment must carry the full contract');
  for (const k of Object.keys(c)) assert.deepEqual(fragment[k], c[k], `parity drift: ${k}`);
});

test('payload and attachment sizes are bounded by the contract limits', () => {
  const c = loadContract();
  assert.ok(validateEnvelope(envelope({ message: 'x'.repeat(c.limits.max_message_chars + 1) }), c).errors.some((e: any) => e.code === 'oversize_message'));
  assert.ok(validateAttachment({ filename: 'quote.pdf', content_type: 'application/pdf', bytes: c.limits.max_attachment_bytes + 1 }, c).errors.some((e: any) => e.code === 'oversize_attachment'));
});

test('approval and reconciliation guards are explicit on both sides', () => {
  const c = loadContract();
  const queued = { from: 'SCORED', to: 'DELIVERY_QUEUED', event: 'delivery.requested' };
  assert.equal(validateTransition({ ...queued, requires_approval: false }, c).ok, true);
  assert.equal(validateTransition({ ...queued, requires_approval: true }, c).ok, false);
  assert.equal(validateTransition(queued, c).ok, false, 'requires_approval must never default to false');

  const reconcile = { from: 'DELIVERY_UNKNOWN', to: 'RETRY_WAIT', event: 'delivery.reconciled' };
  assert.equal(validateTransition({ ...reconcile, evidence: { confirmed_not_delivered: true, fresh: true } }, c).ok, true);
  assert.equal(validateTransition({ ...reconcile, evidence: { confirmed_not_delivered: true, fresh: false } }, c).ok, false);
  assert.equal(validateTransition({ ...reconcile, evidence: { confirmed_not_delivered: false, fresh: true } }, c).ok, false);
  assert.equal(validateTransition({ ...reconcile, evidence: { confirmed_not_delivered: true, fresh: true, confirmed_delivered: true } }, c).ok, false);

  const delivered = { from: 'DELIVERY_UNKNOWN', to: 'DELIVERED_TEST', event: 'delivery.succeeded' };
  assert.equal(validateTransition({ ...delivered, evidence: { confirmed_delivered: true } }, c).ok, true);
  assert.equal(validateTransition(delivered, c).ok, false);

  for (const t of c.transitions.filter((t: any) => t.reason_required)) {
    const base = { from: t.from, to: t.to, event: t.event };
    assert.equal(validateTransition({ ...base, reason: 'recorded reason' }, c).ok, true, `${t.from}->${t.to} accepts a reason`);
    assert.equal(validateTransition(base, c).ok, false, `${t.from}->${t.to} requires a reason`);
  }
});

function fixtureErrors(fx: any, c: any) {
  const errors: any[] = [];
  if (fx.envelope) errors.push(...validateEnvelope(fx.envelope, c).errors);
  if (fx.envelopes) errors.push(...validateIdempotency(fx.envelopes).errors);
  if (fx.model_output !== undefined) errors.push(...validateModelOutput(fx.model_output, c).errors);
  if (fx.approval) errors.push(...validateApproval(fx.approval, c, fx.now ?? fx.approval.decided_at).errors);
  if (fx.transition) errors.push(...validateTransition(fx.transition, c).errors);
  if (fx.attachment) errors.push(...validateAttachment(fx.attachment, c).errors);
  return errors;
}
