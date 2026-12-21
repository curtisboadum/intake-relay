import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {extractPdf} from '../src/adapters/pdf.ts';
const quote=readFileSync('fixtures/synthetic-pdfs/quote.pdf');
const scan=readFileSync('fixtures/synthetic-pdfs/scan.pdf');

test('extractPdf handles valid quote PDF', () => {
  const result = extractPdf(quote);
  assert.ok(result.ok, 'Expected ok to be true for valid quote');
  assert.match(result.text, /Water heater replacement/, 'Text should include Water heater replacement');
  assert.match(result.text, /Jordan Miles/, 'Text should include Jordan Miles');
  assert.match(result.text, /urgent quote/, 'Text should include urgent quote');
});

test('extractPdf handles image-only scan PDF', () => {
  const result = extractPdf(scan);
  assert.strictEqual(result.ok, false, 'Expected ok to be false for image-only scan');
  assert.strictEqual(result.code, 'OCR_UNSUPPORTED', 'Expected code to be OCR_UNSUPPORTED');
  assert.strictEqual(result.text, '', 'Expected text to be empty');
});

test('extractPdf handles invalid non-PDF buffer', () => {
  const result = extractPdf(Buffer.from('not a document'));
  assert.strictEqual(result.ok, false, 'Expected ok to be false for invalid input');
  assert.strictEqual(result.code, 'INVALID_PDF', 'Expected code to be INVALID_PDF');
  assert.strictEqual(result.text, '', 'Expected text to be empty');
});

test('extractPdf handles corrupt PDF header', () => {
  const result = extractPdf(Buffer.from('%PDF-1.4\nFake text must not be extracted'));
  assert.strictEqual(result.ok, false, 'Expected ok to be false for corrupt PDF');
  assert.strictEqual(result.code, 'INVALID_PDF', 'Expected code to be INVALID_PDF');
  assert.strictEqual(result.text, '', 'Expected text to be empty');
});

test('extractPdf handles oversized attachment', () => {
  const result = extractPdf(Buffer.alloc(10485761));
  assert.strictEqual(result.ok, false, 'Expected ok to be false for oversized file');
  assert.strictEqual(result.code, 'OVERSIZE_ATTACHMENT', 'Expected code to be OVERSIZE_ATTACHMENT');
  assert.strictEqual(result.text, '', 'Expected text to be empty');
});