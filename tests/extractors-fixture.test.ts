// IR-04: synthetic email intent table (Ollama-authored examples).
// Object keys are the expected labels; values are the message strings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyEnquiry, extractWithRules } from '../src/extract.ts';

const table = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/synthetic-enquiries/email-intents.json'), 'utf8'),
) as Record<string, string>;

test('synthetic email intent table classifies every example', () => {
  for (const [expected, message] of Object.entries(table)) {
    const payload = { source: 'email', service_type: 'general_enquiry', message, consent: true };
    assert.equal(classifyEnquiry(payload), expected, message);
    assert.equal(extractWithRules(payload).classification, expected, message);
  }
});
