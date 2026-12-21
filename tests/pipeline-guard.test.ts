// IR-04 review guards: async atomicity, deterministic routing, template
// allowlist safety and explicit-service quote classification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createRelay } from '../src/state.ts';

const fixture = () =>
  structuredClone(JSON.parse(readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8')));

const simple = () => {
  const envelope = fixture();
  envelope.event_id = 'evt-guard-simple';
  envelope.correlation_id = 'corr-guard-simple';
  envelope.idempotency_key = 'website_form:guard-simple';
  envelope.payload.service_type = 'boiler_repair';
  envelope.payload.message = 'Book a service please.';
  envelope.payload.urgency = 'normal';
  return envelope;
};

const tagged = (envelope: Record<string, any>, tag: string) => {
  envelope.event_id = `evt-guard-${tag}`;
  envelope.correlation_id = `corr-guard-${tag}`;
  envelope.idempotency_key = `website_form:guard-${tag}`;
  return envelope;
};

const count = (relay: any, table: string) =>
  (relay.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const taskQueue = (relay: any, id: string) =>
  (relay.db.prepare('SELECT owner_queue FROM tasks WHERE intake_id = ?').get(id) as any)?.owner_queue;

const draftFor = (relay: any, id: string) =>
  (relay.db.prepare('SELECT template FROM drafts WHERE intake_id = ?').get(id) as any)?.template ?? '';

const modelOutput = (fields: Record<string, unknown>) =>
  JSON.stringify({
    service_type: 'general_enquiry',
    urgency: 'low',
    location: null,
    summary: 'Model summary',
    confidence: 0.9,
    classification: 'OTHER',
    ...fields,
  });

const modelTransport = (fields: Record<string, unknown>) =>
  async () => ({ ok: true, content: modelOutput(fields), model: 'synthetic-model', digest: 'synthetic-digest' });

test('async transport sees no committed partial state while pending', async () => {
  let relay: any;
  let pendingCount = -1;
  relay = createRelay({
    extractOptions: {
      mode: 'ollama',
      transport: async () => {
        pendingCount = count(relay, 'intake_events');
        return { ok: true, content: modelOutput({}), model: 'synthetic-model', digest: 'synthetic-digest' };
      },
    },
  });
  try {
    const received = await relay.receiveAsync(simple());
    assert.equal(pendingCount, 0);
    assert.ok(received.intake_id);
    assert.equal(count(relay, 'intake_events'), 1);
    assert.equal(count(relay, 'tasks'), 1);
  } finally {
    relay.close();
  }
});

test('interrupted async transport leaves no orphan and replay completes once on disk', () => {
  const dir = mkdtempSync(join(process.cwd(), '.guard-'));
  try {
    const dbPath = join(dir, 'relay.db');
    const envelopePath = join(dir, 'envelope.json');
    const childPath = join(dir, 'child.ts');
    writeFileSync(envelopePath, JSON.stringify(fixture()));
    writeFileSync(
      childPath,
      [
        "import { readFileSync } from 'node:fs';",
        `import { createRelay } from ${JSON.stringify(join(process.cwd(), 'src/state.ts'))};`,
        'const [dbPath, envelopePath] = process.argv.slice(2);',
        "const envelope = JSON.parse(readFileSync(envelopePath, 'utf8'));",
        'const relay = createRelay({',
        '  filename: dbPath,',
        "  extractOptions: { mode: 'ollama', transport: async () => { process.exit(37); } },",
        '});',
        'await relay.receiveAsync(envelope);',
        '',
      ].join('\n'),
    );
    const child = spawnSync(process.execPath, [childPath, dbPath, envelopePath], {
      encoding: 'utf8',
      env: process.env,
    });
    assert.equal(child.status, 37, child.stderr);

    const relay = createRelay({ filename: dbPath });
    try {
      assert.equal(count(relay, 'intake_events'), 0);
      const replay = relay.receive(fixture());
      assert.ok(replay.intake_id);
      assert.equal(replay.duplicate, false);
      assert.equal(count(relay, 'intake_events'), 1);
      assert.equal(count(relay, 'tasks'), 1);
      assert.equal(count(relay, 'drafts'), 1);
    } finally {
      relay.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent async calls still create one task and one notification', async () => {
  const relay = createRelay();
  try {
    const [a, b] = await Promise.all([relay.receiveAsync(simple()), relay.receiveAsync(simple())]);
    assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
    assert.equal(count(relay, 'tasks'), 1);
    assert.equal(count(relay, 'drafts'), 1);
    assert.equal(count(relay, 'staff_notifications'), 1);
    assert.equal(count(relay, 'outbox'), 1);
  } finally {
    relay.close();
  }
});

test('conflicting model class cannot change deterministic routing', async () => {
  const cases = [
    { tag: 'invoice', message: 'I have a question about my invoice.', service: 'boiler_repair', modelClass: 'PARTNER', expectedClass: 'INVOICE_QUERY', expected: 'billing' },
    { tag: 'boiler', message: 'Book a service please.', service: 'boiler_repair', modelClass: 'INVOICE_QUERY', expectedClass: 'NEW_ENQUIRY', expected: 'heating' },
    { tag: 'drain', message: 'Please book a drain visit.', service: 'drain_unblocking', modelClass: 'PARTNER', expectedClass: 'NEW_ENQUIRY', expected: 'plumbing' },
  ];
  for (const item of cases) {
    const envelope = tagged(simple(), item.tag);
    envelope.payload.service_type = item.service;
    envelope.payload.message = item.message;

    const syncRelay = createRelay();
    let syncId = '';
    try {
      const received = syncRelay.receive(envelope);
      syncId = received.intake_id;
      assert.equal(taskQueue(syncRelay, syncId), item.expected, `${item.tag} sync`);
    } finally {
      syncRelay.close();
    }

    const asyncRelay = createRelay({
      extractOptions: {
        mode: 'ollama',
        transport: modelTransport({ service_type: item.service, urgency: 'low', classification: item.modelClass }),
      },
    });
    try {
      const received = await asyncRelay.receiveAsync(envelope);
      assert.equal(taskQueue(asyncRelay, received.intake_id), item.expected, `${item.tag} async`);
      const row = asyncRelay.db
        .prepare('SELECT classification, reported_classification FROM extractions WHERE intake_id = ?')
        .get(received.intake_id) as any;
      assert.equal(row.reported_classification, item.modelClass);
      assert.equal(row.classification, item.expectedClass);
    } finally {
      asyncRelay.close();
    }
    assert.ok(syncId);
  }
});

test('support, partner and quote keep their priority routes', async () => {
  const supportEnvelope = tagged(simple(), 'support');
  supportEnvelope.payload.service_type = 'general_enquiry';
  supportEnvelope.payload.message = 'I need help with a problem.';
  const supportRelay = createRelay();
  try {
    const received = supportRelay.receive(supportEnvelope);
    assert.equal(taskQueue(supportRelay, received.intake_id), 'priority_inbox');
  } finally {
    supportRelay.close();
  }

  const partnerEnvelope = tagged(simple(), 'partner');
  partnerEnvelope.payload.service_type = 'general_enquiry';
  partnerEnvelope.payload.message = 'We would like a partnership with your team.';
  const partnerRelay = createRelay();
  try {
    const received = partnerRelay.receive(partnerEnvelope);
    assert.equal(taskQueue(partnerRelay, received.intake_id), 'partners');
  } finally {
    partnerRelay.close();
  }

  const quoteRelay = createRelay();
  try {
    const received = quoteRelay.receive(fixture());
    assert.equal(taskQueue(quoteRelay, received.intake_id), 'quote_approval');
  } finally {
    quoteRelay.close();
  }
});

test('prototype names never leak into the draft template', () => {
  for (const service of ['__proto__', 'constructor', 'toString']) {
    const relay = createRelay();
    try {
      const envelope = tagged(simple(), `proto-${service}`);
      envelope.payload.service_type = service;
      const received = relay.receive(envelope);
      const draft = draftFor(relay, received.intake_id);
      assert.match(draft, /plumbing and heating/);
      for (const forbidden of ['[object Object]', 'function', 'native code', 'Object.prototype']) {
        assert.equal(draft.includes(forbidden), false, `${service} leaked ${forbidden}`);
      }
    } finally {
      relay.close();
    }
  }
});

test('explicit water heater service classifies as a quote even without quote words', () => {
  const relay = createRelay();
  try {
    const envelope = tagged(fixture(), 'attachment-quote');
    envelope.payload.service_type = 'water_heater_quote';
    envelope.payload.message = 'Please see the attached note.';
    const received = relay.receive(envelope);
    assert.equal(received.status, 'AWAITING_APPROVAL');
    assert.ok(received.approval_token);
    const row = relay.db.prepare('SELECT classification FROM extractions WHERE intake_id = ?')
      .get(received.intake_id) as any;
    assert.equal(row.classification, 'QUOTE_REQUEST');
    assert.equal(taskQueue(relay, received.intake_id), 'quote_approval');
    assert.equal(count(relay, 'approvals'), 1);
  } finally {
    relay.close();
  }
});
