import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, hashHex } from '../src/db.ts';
import { verifyPost } from '../src/adapters/signed_post.ts';
import { syncCrm, buildQuoteRequestedEvent } from '../src/adapters/crm_sync.ts';

const AT = '2026-12-21T10:00:00.000Z';

interface IntakeOptions {
  status?: string;
  consent?: boolean;
  email?: string;
  phone?: string;
  name?: string;
  company?: string;
  serviceType?: string;
  score?: number;
  label?: string;
}

function insertIntake(db: DatabaseSync, intakeId: string, options: IntakeOptions = {}): void {
  const {
    status = 'DELIVERED_TEST',
    consent = true,
    email = 'jordan.miles@example.test',
    phone = '+447700900101',
    name = 'Jordan Miles',
    company = 'Alder & Pine Home Services',
    serviceType = 'water_heater_quote',
    score = 72,
    label = 'hot',
  } = options;
  const envelope = {
    event_id: `evt_${intakeId}`,
    event_type: 'intake.received',
    schema_version: '1.0',
    occurred_at: AT,
    correlation_id: `corr_${intakeId}`,
    idempotency_key: `website_form:${email}:${phone}`,
    producer: 'website_form',
    payload: {
      name,
      email,
      phone,
      company,
      source: 'website_form',
      service_type: serviceType,
      message: 'Synthetic water heater enquiry.',
      urgency: 'high',
      consent,
    },
  };
  const raw = JSON.stringify(envelope);
  db.prepare(
    `INSERT INTO intake_events
     (intake_id, event_id, idempotency_key, received_at, source, raw_json, raw_hash, status, contract_version,
      correlation_id, requires_approval, reason_code, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    intakeId,
    envelope.event_id,
    hashHex(`idem:${intakeId}`),
    AT,
    'website_form',
    raw,
    hashHex(raw),
    status,
    '1.0',
    envelope.correlation_id,
    1,
    null,
    AT,
  );
  db.prepare(
    'INSERT INTO scores (intake_id, score, label, breakdown_json, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(intakeId, score, label, '{}', AT);
}

type Handler = (body: string, req: IncomingMessage, res: ServerResponse, index: number) => void;

async function startReceiver(handler: Handler) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push(body);
      handler(body, req, res, requests.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('receiver_address_missing');
  return {
    url: `http://127.0.0.1:${address.port}/doPost`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function signedSuccess(secret: Buffer, received: Array<{ event: any; signed: any }>): Handler {
  return (body, _req, res) => {
    try {
      const signed = JSON.parse(body);
      assert.equal(verifyPost(signed, secret, Date.now(), new Set()), true);
      const event = JSON.parse(signed.body);
      assert.equal(signed.event_id, undefined);
      received.push({ event, signed });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, event_id: event.event_id, external_id: 'ext-lead-1' }));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    }
  };
}

function signedDistinctIds(secret: Buffer, received: Array<{ event: any; signed: any }>): Handler {
  return (body, _req, res) => {
    try {
      const signed = JSON.parse(body);
      assert.equal(verifyPost(signed, secret, Date.now(), new Set()), true);
      const event = JSON.parse(signed.body);
      received.push({ event, signed });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, event_id: event.event_id, external_id: `ext-${event.event_type}` }));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    }
  };
}

test('dry_run persists stable events, qualifies the lead and never uses the network', async () => {
  const db = openDatabase();
  const receiver = await startReceiver((_body, _req, res) => {
    res.writeHead(500);
    res.end();
  });
  try {
    insertIntake(db, 'int_dry');
    const nowMs = Date.now();
    const first = await syncCrm(db, 'int_dry', { url: receiver.url, nowMs });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'DRY_RUN');
    assert.deepEqual(first.events.map((event) => event.event_type), ['lead.created', 'lead.qualified']);
    for (const event of first.events) {
      const row = db.prepare('SELECT payload_json FROM crm_events WHERE event_id = ?').get(event.event_id) as any;
      assert.equal(row.payload_json, JSON.stringify(event));
    }
    assert.equal(receiver.requests.length, 0);
    const lead = db.prepare('SELECT status, email FROM crm_leads WHERE intake_id = ?').get('int_dry') as any;
    assert.equal(lead.status, 'qualified');
    assert.equal(lead.email, 'jordan.miles@example.test');
    const sync = db.prepare("SELECT status FROM crm_sync WHERE intake_id = 'int_dry' AND sink = 'dry_run'").get() as any;
    assert.equal(sync.status, 'DRY_RUN');
    const second = await syncCrm(db, 'int_dry', { nowMs: nowMs + 1000 });
    assert.deepEqual(second, first);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('blocked, unknown, unapproved and unconsented intakes never issue events', async () => {
  const db = openDatabase();
  try {
    insertIntake(db, 'int_awaiting', { status: 'AWAITING_APPROVAL' });
    insertIntake(db, 'int_blocked', { status: 'BLOCKED' });
    insertIntake(db, 'int_unknown', { status: 'UNKNOWN' });
    insertIntake(db, 'int_noconsent', { consent: false });
    for (const intakeId of ['int_awaiting', 'int_blocked', 'int_unknown', 'int_noconsent']) {
      const result = await syncCrm(db, intakeId);
      assert.equal(result.status, 'BLOCKED');
      assert.deepEqual(result.events, []);
      const sync = db.prepare('SELECT COUNT(*) AS n FROM crm_sync WHERE intake_id = ?').get(intakeId) as any;
      assert.equal(sync.n, 0);
      const events = db.prepare('SELECT COUNT(*) AS n FROM crm_events WHERE intake_id = ?').get(intakeId) as any;
      assert.equal(events.n, 0);
    }
    const missing = await syncCrm(db, 'int_missing');
    assert.equal(missing.status, 'BLOCKED');
  } finally {
    db.close();
  }
});

test('a shared contact with different identity is a persisted conflict, not an overwrite', async () => {
  const db = openDatabase();
  try {
    insertIntake(db, 'int_a', { email: 'shared@example.test', phone: '+447700900200', name: 'Jordan Miles' });
    insertIntake(db, 'int_b', {
      email: 'SHARED@example.test',
      phone: '+447700900201',
      name: 'Someone Else',
      company: 'Other Co',
    });
    const first = await syncCrm(db, 'int_a');
    assert.equal(first.status, 'DRY_RUN');
    const conflict = await syncCrm(db, 'int_b');
    assert.equal(conflict.status, 'CONFLICT');
    assert.deepEqual(conflict.events, []);
    const leads = db.prepare('SELECT intake_id, name FROM crm_leads').all() as any[];
    assert.equal(leads.length, 1);
    assert.equal(leads[0].name, 'Jordan Miles');
    const dead = db.prepare("SELECT reason_code FROM dead_letters WHERE intake_id = 'int_b'").get() as any;
    assert.equal(dead.reason_code, 'CRM_IDENTITY_CONFLICT');
    const audits = db.prepare(
      "SELECT details_json FROM audit_log WHERE intake_id = 'int_b' AND action = 'crm.sync.conflict'",
    ).all() as any[];
    assert.equal(audits.length, 1);
    assert.equal(audits[0].details_json.includes('shared@example.test'), false);
  } finally {
    db.close();
  }
});

test('signed_webhook posts exact signed events once and memoizes success', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 9);
  const received: Array<{ event: any; signed: any }> = [];
  const receiver = await startReceiver(signedSuccess(secret, received));
  try {
    insertIntake(db, 'int_signed');
    const nowMs = Date.now();
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs,
    };
    const first = await syncCrm(db, 'int_signed', options);
    assert.equal(first.ok, true);
    assert.equal(first.status, 'SYNCED');
    assert.deepEqual(received.map((entry) => entry.event.event_type), ['lead.created', 'lead.qualified']);
    assert.deepEqual(received.map((entry) => entry.event), first.events);
    assert.equal(receiver.requests.length, 2);
    const second = await syncCrm(db, 'int_signed', { ...options, nowMs: nowMs + 1000 });
    assert.deepEqual(second, first);
    assert.equal(receiver.requests.length, 2);
    const sync = db.prepare("SELECT status FROM crm_sync WHERE intake_id = 'int_signed'").get() as any;
    assert.equal(sync.status, 'SYNCED');
    const lead = db.prepare("SELECT status FROM crm_leads WHERE intake_id = 'int_signed'").get() as any;
    assert.equal(lead.status, 'qualified');
  } finally {
    await receiver.close();
    db.close();
  }
});

test('signed_webhook requires explicit opt-in, a buffer secret and the exact loopback URL', async () => {
  const db = openDatabase();
  try {
    insertIntake(db, 'int_gate');
    const base = {
      mode: 'signed_webhook' as const,
      url: 'http://127.0.0.1:43123/doPost',
      secret: Buffer.alloc(32, 1),
      nowMs: Date.now(),
    };
    const variants: Array<Record<string, unknown>> = [
      {},
      { allowSigned: false },
      { allowSigned: true, secret: undefined },
      { allowSigned: true, secret: Buffer.alloc(16, 1) },
      { allowSigned: true, url: 'http://127.0.0.1:43123/doPost?x=1' },
      { allowSigned: true, url: 'http://127.0.0.1:43123/doPost#frag' },
      { allowSigned: true, url: 'http://localhost:43123/doPost' },
      { allowSigned: true, url: 'http://127.0.0.1:80/doPost' },
      { allowSigned: true, url: 'http://user:pass@127.0.0.1:43123/doPost' },
      { allowSigned: true, url: 'http://2130706433:43123/doPost' },
      { allowSigned: true, url: 'https://127.0.0.1:43123/doPost' },
    ];
    for (const variant of variants) {
      const result = await syncCrm(db, 'int_gate', { ...base, ...variant } as any);
      assert.equal(result.status, 'BLOCKED');
      assert.deepEqual(result.events, []);
    }
    const sync = db.prepare("SELECT COUNT(*) AS n FROM crm_sync WHERE intake_id = 'int_gate'").get() as any;
    assert.equal(sync.n, 0);
  } finally {
    db.close();
  }
});

test('a 409 stores conflict and stops before the second event', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 3);
  const receiver = await startReceiver((_body, _req, res) => {
    res.writeHead(409, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  try {
    insertIntake(db, 'int_409');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
    };
    const result = await syncCrm(db, 'int_409', options);
    assert.equal(result.status, 'CONFLICT');
    assert.equal(receiver.requests.length, 1);
    const sync = db.prepare("SELECT status FROM crm_sync WHERE intake_id = 'int_409'").get() as any;
    assert.equal(sync.status, 'CONFLICT');
    const repeat = await syncCrm(db, 'int_409', options);
    assert.equal(repeat.status, 'CONFLICT');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('a stale acknowledgement is unknown and is never resent', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 4);
  const receiver = await startReceiver((_body, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, event_id: 'evt_wrong', external_id: 'ext-1' }));
  });
  try {
    insertIntake(db, 'int_stale');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
    };
    const result = await syncCrm(db, 'int_stale', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
    const sync = db.prepare("SELECT status FROM crm_sync WHERE intake_id = 'int_stale'").get() as any;
    assert.equal(sync.status, 'UNKNOWN');
    const repeat = await syncCrm(db, 'int_stale', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('a timeout is unknown and blocks re-entry sends', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 5);
  const receiver = await startReceiver(() => {});
  try {
    insertIntake(db, 'int_timeout');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
      timeoutMs: 600,
    };
    const result = await syncCrm(db, 'int_timeout', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
    const repeat = await syncCrm(db, 'int_timeout', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('idempotent events survive reopening the database', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.crm-restart-'));
  const file = join(dir, 'relay.db');
  try {
    const db = openDatabase(file);
    insertIntake(db, 'int_restart');
    const first = await syncCrm(db, 'int_restart', { nowMs: Date.now() });
    db.close();
    const reopened = openDatabase(file);
    const second = await syncCrm(reopened, 'int_restart', { nowMs: Date.now() + 1000 });
    assert.deepEqual(second, first);
    const events = reopened.prepare('SELECT COUNT(*) AS n FROM crm_events').get() as any;
    assert.equal(events.n, 2);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quote.requested is built only from a human approval, never from extracted intent', () => {
  const db = openDatabase();
  try {
    insertIntake(db, 'int_quote', { status: 'DELIVERY_QUEUED' });
    db.prepare(
      `INSERT INTO extractions
       (intake_id, model_mode, payload_json, schema_ok, classification, reported_classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('int_quote', 'rules', '{}', 1, 'QUOTE_REQUEST', 'QUOTE_REQUEST', AT);
    assert.equal(buildQuoteRequestedEvent(db, 'int_quote'), null);
    db.prepare(
      `INSERT INTO approvals
       (approval_id, intake_id, status, token_hash, expires_at, decided_at, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('apr_quote', 'int_quote', 'approved', hashHex('token'), AT, AT, 'operator:approval', AT);
    const first = buildQuoteRequestedEvent(db, 'int_quote');
    const second = buildQuoteRequestedEvent(db, 'int_quote');
    assert.equal(first?.event_type, 'quote.requested');
    assert.deepEqual(first, second);
  } finally {
    db.close();
  }
});

test('signed_webhook rejects differing external ids across events and never resends', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.crm-ext-'));
  const file = join(dir, 'relay.db');
  const secret = Buffer.alloc(32, 6);
  const received: Array<{ event: any; signed: any }> = [];
  const receiver = await startReceiver(signedDistinctIds(secret, received));
  try {
    const db = openDatabase(file);
    insertIntake(db, 'int_ext_ids');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
    };
    const result = await syncCrm(db, 'int_ext_ids', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 2);
    const leads = db.prepare('SELECT COUNT(*) AS n FROM crm_leads').get() as any;
    assert.equal(leads.n, 0);
    const repeat = await syncCrm(db, 'int_ext_ids', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 2);
    db.close();
    const reopened = openDatabase(file);
    const afterReopen = await syncCrm(reopened, 'int_ext_ids', options);
    assert.equal(afterReopen.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 2);
    reopened.close();
  } finally {
    await receiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('signed_webhook rejects application/jsonp acknowledgements', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 7);
  const receiver = await startReceiver((body, _req, res) => {
    const signed = JSON.parse(body);
    const event = JSON.parse(signed.body);
    res.writeHead(200, { 'content-type': 'application/jsonp' });
    res.end(JSON.stringify({ ok: true, event_id: event.event_id, external_id: 'ext-lead-1' }));
  });
  try {
    insertIntake(db, 'int_jsonp');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
    };
    const result = await syncCrm(db, 'int_jsonp', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
    const repeat = await syncCrm(db, 'int_jsonp', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('an acknowledgement with extra fields is unknown and is never resent', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 9);
  const receiver = await startReceiver((body, _req, res) => {
    const signed = JSON.parse(body);
    const event = JSON.parse(signed.body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      event_id: event.event_id,
      external_id: 'ext-lead-1',
      override: 'ALLOW',
    }));
  });
  try {
    insertIntake(db, 'int_extra_ack_field');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
    };
    const result = await syncCrm(db, 'int_extra_ack_field', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(result.ok, false);
    assert.equal(receiver.requests.length, 1);
    const sync = db.prepare("SELECT status FROM crm_sync WHERE intake_id = 'int_extra_ack_field'").get() as any;
    assert.equal(sync.status, 'UNKNOWN');
    const leads = db.prepare('SELECT COUNT(*) AS n FROM crm_leads').get() as any;
    assert.equal(leads.n, 0);
    const repeat = await syncCrm(db, 'int_extra_ack_field', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('a timeout while reading the acknowledgement is unknown and not resent', async () => {
  const db = openDatabase();
  const secret = Buffer.alloc(32, 8);
  const receiver = await startReceiver((_body, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":true,');
  });
  try {
    insertIntake(db, 'int_read_timeout');
    const options = {
      mode: 'signed_webhook' as const,
      url: receiver.url,
      secret,
      allowSigned: true,
      nowMs: Date.now(),
      timeoutMs: 600,
    };
    const result = await syncCrm(db, 'int_read_timeout', options);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
    const repeat = await syncCrm(db, 'int_read_timeout', options);
    assert.equal(repeat.status, 'UNKNOWN');
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    db.close();
  }
});

test('shared email or phone with a different contact field is a conflict and repeats are protected', async () => {
  const scenarios = [
    {
      first: { email: 'same@example.test', phone: '+447700900300' },
      second: { email: 'SAME@example.test', phone: '+447700900301' },
    },
    {
      first: { email: 'first@example.test', phone: '+447700900400' },
      second: { email: 'second@example.test', phone: '+447700900400' },
    },
  ];
  for (const scenario of scenarios) {
    const db = openDatabase();
    try {
      insertIntake(db, 'int_first', { ...scenario.first, name: 'Same Person', company: 'Same Co' });
      insertIntake(db, 'int_second', { ...scenario.second, name: 'Same Person', company: 'Same Co' });
      const first = await syncCrm(db, 'int_first');
      assert.equal(first.status, 'DRY_RUN');
      const conflict = await syncCrm(db, 'int_second');
      assert.equal(conflict.status, 'CONFLICT');
      const repeat = await syncCrm(db, 'int_second');
      assert.equal(repeat.status, 'CONFLICT');
      const leads = db.prepare('SELECT intake_id FROM crm_leads').all() as any[];
      assert.equal(leads.length, 1);
      assert.equal(leads[0].intake_id, 'int_first');
      const dead = db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE intake_id = 'int_second'").get() as any;
      assert.equal(dead.n, 1);
    } finally {
      db.close();
    }
  }
});

test('quote.requested requires deterministic classification, consent, approval and status', () => {
  const db = openDatabase();
  const seed = (id: string, options: IntakeOptions, classification: string, reported: string) => {
    insertIntake(db, id, options);
    db.prepare(
      `INSERT INTO extractions
       (intake_id, model_mode, payload_json, schema_ok, classification, reported_classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, 'rules', '{}', 1, classification, reported, AT);
    db.prepare(
      `INSERT INTO approvals
       (approval_id, intake_id, status, token_hash, expires_at, decided_at, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`apr_${id}`, id, 'approved', hashHex(`token:${id}`), AT, AT, 'operator:approval', AT);
  };
  try {
    seed('int_invoice', { status: 'DELIVERY_QUEUED', serviceType: 'boiler_repair' }, 'INVOICE_QUERY', 'QUOTE_REQUEST');
    assert.equal(buildQuoteRequestedEvent(db, 'int_invoice'), null);
    seed('int_quote_noconsent', { status: 'DELIVERY_QUEUED', consent: false }, 'QUOTE_REQUEST', 'QUOTE_REQUEST');
    assert.equal(buildQuoteRequestedEvent(db, 'int_quote_noconsent'), null);
    seed('int_quote_status', { status: 'AWAITING_APPROVAL' }, 'QUOTE_REQUEST', 'QUOTE_REQUEST');
    assert.equal(buildQuoteRequestedEvent(db, 'int_quote_status'), null);
    seed('int_quote_delivered', { status: 'DELIVERED_TEST' }, 'QUOTE_REQUEST', 'QUOTE_REQUEST');
    assert.equal(buildQuoteRequestedEvent(db, 'int_quote_delivered')?.event_type, 'quote.requested');
  } finally {
    db.close();
  }
});
