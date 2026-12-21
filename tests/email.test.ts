// IR-04 email adapter: synthetic inbound mail only. No mailbox, network or model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adaptEmail } from '../src/adapters/email.ts';
import { loadContract, validateEnvelope } from '../src/contract.ts';
import { createRelay } from '../src/state.ts';

const inbox = JSON.parse(readFileSync('fixtures/synthetic-inbox/inbox.json', 'utf8'));
const quoteMessage = inbox.messages[0];
const htmlMessage = inbox.messages[1];
const quotePdf = readFileSync('fixtures/synthetic-pdfs/quote.pdf');
const scanPdf = readFileSync('fixtures/synthetic-pdfs/scan.pdf');
const pdf = (base64: string, over: Record<string, unknown> = {}) => ({
  filename: 'quote.pdf',
  content_type: 'application/pdf',
  base64,
  ...over,
});
const message = (over: Record<string, unknown> = {}) => ({ ...quoteMessage, ...over });

test('adapts a synthetic inbound email with a selectable PDF into a valid envelope', () => {
  const result = adaptEmail(quoteMessage);
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  const envelope = result.envelope!;
  assert.deepEqual(validateEnvelope(envelope), { ok: true, errors: [] });
  assert.equal(envelope.event_id, quoteMessage.event_id);
  assert.equal(envelope.event_type, 'intake.received');
  assert.equal(envelope.schema_version, loadContract().version);
  assert.equal(envelope.occurred_at, quoteMessage.occurred_at);
  assert.equal(envelope.producer, 'email-adapter');
  assert.equal(envelope.payload.source, 'email');
  assert.equal(envelope.payload.email, quoteMessage.email);
  assert.equal(envelope.payload.phone, quoteMessage.phone);
  assert.equal(envelope.payload.service_type, 'water_heater_quote');
  assert.equal(envelope.payload.urgency, 'high');
  assert.equal(envelope.payload.message, quoteMessage.text);
  assert.deepEqual(Object.keys(envelope).sort(), [
    'correlation_id', 'event_id', 'event_type', 'idempotency_key', 'occurred_at', 'payload', 'producer', 'schema_version',
  ]);
  assert.equal(result.provenance!.body_type, 'text');
  assert.equal(result.provenance!.name, 'quote.pdf');
  assert.equal(result.provenance!.source, 'email');
  assert.match(result.provenance!.hash, /^[a-f0-9]{64}$/);
});

test('html is stripped without rendering or fetching embedded script and style', () => {
  const result = adaptEmail(htmlMessage);
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.envelope!.payload.message, 'My boiler is broken.');
  assert.equal(result.envelope!.payload.service_type, 'boiler_repair');
  assert.equal(result.provenance!.body_type, 'html');
  assert.equal(JSON.stringify(result).includes('steal'), false);
  assert.equal(JSON.stringify(result).includes('display:none'), false);
});

test('rejects unknown fields, malformed bodies and over-limit text', () => {
  const codes = [
    [message({ bcc: 'someone@example.test' }), 'INVALID_EMAIL'],
    [message({ attachments: [pdf(quotePdf.toString('base64'), { path: '/tmp/quote.pdf' })] }), 'INVALID_ATTACHMENT'],
    [message({ text: undefined }), 'INVALID_EMAIL'],
    [message({ html: '<p>both</p>' }), 'INVALID_EMAIL'],
    [message({ text: '   ' }), 'INVALID_EMAIL'],
    [message({ html: '<script>only()</script><style>.x{}</style>' }), 'INVALID_EMAIL'],
    [message({ text: 'x'.repeat(loadContract().limits.max_message_chars + 1) }), 'OVERSIZE_MESSAGE'],
  ];
  for (const [input, code] of codes) {
    const result = adaptEmail(input);
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal('envelope' in result, false);
  }
});

test('rejects non-canonical, oversized and unsupported attachments without ignoring failures', () => {
  const encoded = quotePdf.toString('base64');
  const maxEncoded = Math.ceil(loadContract().limits.max_attachment_bytes / 3) * 4;
  const cases: Array<[Record<string, unknown>, string]> = [
    [message({ attachments: [pdf(`${encoded.slice(0, 8)}\n${encoded.slice(8)}`)] }), 'INVALID_ATTACHMENT'],
    [message({ attachments: [pdf(encoded.replace(/=+$/, ''))] }), 'INVALID_ATTACHMENT'],
    [message({ attachments: [pdf('A'.repeat(maxEncoded + 4))] }), 'OVERSIZE_ATTACHMENT'],
    [message({ attachments: [pdf(encoded), pdf(encoded)] }), 'INVALID_ATTACHMENT'],
    [message({ attachments: [pdf(encoded, { content_type: 'text/plain' })] }), 'INVALID_ATTACHMENT'],
    [message({ attachments: [pdf(encoded, { filename: '../quote.pdf' })] }), 'INVALID_ATTACHMENT'],
    [message({ attachments: [pdf(Buffer.from('%PDF-1.4\nnot a real document').toString('base64'))] }), 'INVALID_PDF'],
    [message({ attachments: [pdf(scanPdf.toString('base64'), { filename: 'scan.pdf' })] }), 'OCR_UNSUPPORTED'],
  ];
  for (const [input, code] of cases) {
    const result = adaptEmail(input);
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal('provenance' in result, false);
  }
});

test('rejects invalid contact, consent and timestamp through the contract', () => {
  const cases = [
    message({ consent: false }),
    message({ email: '', phone: '' }),
    message({ email: 'not-an-email' }),
    message({ phone: 'not-a-phone' }),
    message({ occurred_at: '2026-12-21 09:00' }),
  ];
  for (const input of cases) {
    const result = adaptEmail(input);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_ENVELOPE');
  }
});

test('replayed synthetic mailbox mail deduplicates through the relay', (t) => {
  const relay = createRelay();
  t.after(() => relay.close());
  const first = adaptEmail(quoteMessage);
  assert.equal(first.ok, true);
  const one = relay.receive(first.envelope);
  const two = relay.receive(first.envelope);
  assert.equal(one.duplicate, false);
  assert.equal(two.duplicate, true);
  assert.equal(two.intake_id, one.intake_id);
});
