import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLocally } from '../scripts/n8n_job.mjs';

test('shuts down both resources after an action fails', async () => {
  const events = [];
  const startInstance = async () => ({ close: async () => events.push('instance') });
  const startGateway = async () => ({ close: async () => events.push('gateway') });
  const action = async () => {
    throw new Error('check failed');
  };

  await assert.rejects(runLocally({ startInstance, startGateway, action }), /check failed/);
  assert.deepEqual(events, ['gateway', 'instance']);
});
test('closes n8n when the gateway cannot bind', async () => {
  let closed = 0;
  const startInstance = async () => ({
    close: async () => {
      closed++;
    },
  });
  const startGateway = async () => {
    throw new Error('bind failed');
  };
  await assert.rejects(
    runLocally({ startInstance, startGateway, action: () => assert.fail('unexpected action') }),
    /bind failed/,
  );
  assert.equal(closed, 1);
});
