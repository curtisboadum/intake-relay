import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startGateway } from '../src/gateway.ts';
import { startInstance } from './n8n_instance.mjs';
import { runLocally } from './n8n_job.mjs';

async function callDemo(url, path, data, expected = 200) {
  const origin = new URL(url).origin;
  assert.equal(origin, 'http://127.0.0.1:15860');

  const response = await fetch(url + '/api/' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: url,
      'X-Relay-Demo': '1',
    },
    body: JSON.stringify(data),
    redirect: 'error',
    signal: AbortSignal.timeout(65000),
  });

  assert.equal(response.status, expected);

  return await response.json();
}

async function until(check) {
  for (let i = 0; i < 70; i++) {
    if (await check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for the workflow');
}

async function checkDelivery(gateway, payload) {
  const url = gateway.url;
  const body = { request_id: randomUUID(), payload };
  const receipt = await callDemo(url, 'enquiries', body);
  assert.equal(receipt.status, 'AWAITING_APPROVAL');
  assert.ok(receipt.approval_token);
  const intake_id = receipt.intake_id;

  const decisionResponse = await callDemo(url, 'decision', {
    intake_id,
    token: receipt.approval_token,
    decision: 'approved',
  });
  assert.equal(decisionResponse.status, 'DELIVERY_QUEUED');

  await until(async () => {
    const record = await callDemo(url, 'status', { intake_id });
    return record.status === 'DELIVERED_TEST' && record.crm_status === 'DRY_RUN';
  });

  const duplicateReceipt = await callDemo(url, 'enquiries', body);
  assert.equal(duplicateReceipt.duplicate, true);
  assert.equal(duplicateReceipt.intake_id, intake_id);
  assert.ok(!('approval_token' in duplicateReceipt));
  const countResult = gateway.core.relay.db.prepare('SELECT count(*) AS n FROM delivery_attempts').get();
  assert.equal(countResult.n, 1);

  const intakeEventsCount = gateway.core.relay.db.prepare('SELECT count(*) AS n FROM intake_events').get().n;
  assert.equal(intakeEventsCount, 1);

  const crmSyncCount = gateway.core.relay.db.prepare('SELECT count(*) AS n FROM crm_sync').get().n;
  assert.equal(crmSyncCount, 1);
  const inboxCount = gateway.core.relay.db.prepare('SELECT count(*) AS n FROM simulator_inbox').get().n;
  assert.equal(inboxCount, 1);
  const counts = { intakes: intakeEventsCount, attempts: countResult.n, crm: crmSyncCount, inbox: inboxCount };
  console.log('SQLite counts after resubmission', JSON.stringify(counts));

  console.log('PASS: approval, Wait, one test delivery, dry-run CRM, duplicate blocked');
}

async function checkFailure(gateway, payload, id) {
  const second = { ...payload, email: 'error-case@example.test', phone: '+447700900177' };
  const result = await callDemo(gateway.url, 'enquiries', { request_id: id, payload: second }, 502);
  assert.equal(result.error, 'BRIDGE_FAILED');
  const db = gateway.core.relay.db;
  await until(
    () =>
      db
        .prepare(
          "SELECT count(*) AS n FROM dead_letters WHERE stage='workflow' AND reason_code='WORKFLOW_ERROR'",
        )
        .get().n === 1,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='error.dead_lettered'").get().n,
    1,
  );
  const deliveryCount = db.prepare('SELECT count(*) AS n FROM delivery_attempts').get().n;
  assert.equal(deliveryCount, 1);
  console.log('PASS: forced workflow failure, one dead letter and one audit record');
}

try {
  const mode = process.argv[2];
  assert(['smoke', 'demo'].includes(mode), 'Mode must be smoke or demo');

  const id = randomUUID();

  await runLocally({
    startInstance,
    startGateway: (instance) =>
      startGateway({
        port: 15860,
        corePort: 15861,
        n8nPort: 15862,
        bridgeKey: instance.bridgeKey,
        filename: join(instance.directory, 'core.sqlite'),
        allowRealModel: process.env.ALLOW_REAL_MODEL === '1' && !process.env.CI,
        smokeFailureEventId: mode === 'smoke' ? `evt-${id}` : undefined,
      }),
    action: async (gateway) => {
      await until(async () => {
        const response = await fetch('http://127.0.0.1:15862/webhook/intake', {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(1800),
        });
        await response.body?.cancel();
        if ([404, 503].includes(response.status)) return false;
        if (response.status === 401 || response.status === 403) return true;
        throw new Error('Unprotected or unexpected intake webhook');
      });
      if (mode === 'demo') {
        console.log('Synthetic demo http://127.0.0.1:15860/ · Ctrl+C to stop');
        await new Promise((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
        return;
      }

      const payload = JSON.parse(
        readFileSync('fixtures/valid/website-water-heater-quote.json', 'utf8'),
      ).payload;
      await checkDelivery(gateway, payload);
      await checkFailure(gateway, payload, id);
    },
  });

  console.log('Local session closed');
} catch (err) {
  console.error('The local n8n check failed. Check the offline n8n cache and ports 15860 to 15863.');
  process.exitCode = 1;
}
