import { readFileSync } from 'node:fs';
export function benchmarkSamples(): Array<{ envelope: any; expected: string }> {
  const names = ['email-intents', 'secondary', 'additional'];
  let rows: Array<{ envelope: any; expected: string }> = [];
  for (const name of names) {
    const entries = JSON.parse(
      readFileSync('fixtures/synthetic-enquiries/' + name + '.json', 'utf8'),
    ) as Record<string, string>;
    for (const [expected, message] of Object.entries(entries)) {
      const envelope = JSON.parse(readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'));
      const n = rows.length + 1;
      envelope.event_id = 'evt-bench-' + n;
      envelope.correlation_id = 'corr-bench-' + n;
      envelope.idempotency_key = 'website_form:bench:' + n;
      envelope.payload.email = 'bench' + n + '@example.test';
      envelope.payload.phone = '+447700900' + String(n).padStart(3, '0');
      envelope.payload.service_type = 'general_enquiry';
      envelope.payload.message = message;
      envelope.payload.urgency = 'normal';
      rows.push({ envelope, expected });
    }
  }
  return rows;
}
