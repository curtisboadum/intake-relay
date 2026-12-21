// IR-05 n8n integration: generated workflow topology, contract binding, and
// the signed Wait resume URL guard exercised through the real gateway.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startGateway } from '../src/gateway.ts';
import type { Gateway, GatewayOptions } from '../src/gateway.ts';

const root = process.cwd();
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const readText = (path: string) => readFileSync(join(root, path), 'utf8');
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const BRIDGE_CRED = { httpHeaderAuth: { id: 'RelayBridgeLocal', name: 'Relay local bridge' } };

function nodesOfType(workflow: any, type: string): any[] {
  return workflow.nodes.filter((node: any) => node.type === type);
}

function edges(workflow: any): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (const [from, connection] of Object.entries<any>(workflow.connections ?? {})) {
    for (const branch of connection.main ?? []) {
      for (const link of branch ?? []) result.push([from, link.node]);
    }
  }
  return result;
}

function branchTargets(workflow: any, from: string, output = 0): string[] {
  const branches = workflow.connections?.[from]?.main ?? [];
  return (branches[output] ?? []).map((link: any) => link.node);
}

function allStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(allStrings);
  return [];
}

function assertLoopbackOnly(workflow: any, label: string): void {
  for (const text of allStrings(workflow)) {
    for (const match of text.match(/https?:\/\/[^\s'"`)]+/g) ?? []) {
      assert.match(match, /^http:\/\/127\.0\.0\.1:(15860|15861|15862)(\/|$)/, `${label}: ${match}`);
    }
    assert.equal(text.includes('https://'), false, `${label}: no https destination`);
  }
}

function conditionRightValues(node: any): string[] {
  return (node.parameters?.conditions?.conditions ?? [])
    .map((condition: any) => condition.rightValue)
    .filter((value: any) => typeof value === 'string' && value.length > 0);
}

function conditionLeftValues(node: any): string[] {
  return (node.parameters?.conditions?.conditions ?? [])
    .map((condition: any) => condition.leftValue)
    .filter((value: any) => typeof value === 'string');
}

test('the deterministic n8n workflow generator matches the committed JSON', () => {
  const result = spawnSync(process.execPath, ['scripts/generate_n8n_workflows.mjs', '--check'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /n8n workflows parity: ok/);
});

test('main workflow has the live topology, bindings, settings and loopback limits', () => {
  const workflow = readJson('workflows/intake-relay.json');
  const errors = readJson('workflows/intake-errors.json');
  const contract = readJson('01_contract/intake.state.json');
  const fragmentText = readText('workflows/contract.fragment.json');
  const fragment = JSON.parse(fragmentText);

  assert.match(workflow.id, /^[A-Za-z0-9]{1,16}$/);
  assert.match(errors.id, /^[A-Za-z0-9]{1,16}$/);
  assert.notEqual(workflow.id, errors.id);
  assert.equal(workflow.settings.executionOrder, 'v1');
  assert.equal(workflow.settings.errorWorkflow, errors.id);
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');

  const ids = workflow.nodes.map((node: any) => node.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9]{1,16}$/);
  const names = workflow.nodes.map((node: any) => node.name);
  assert.equal(new Set(names).size, names.length);
  const positions = workflow.nodes.map((node: any) => `${node.position[0]},${node.position[1]}`);
  assert.equal(new Set(positions).size, positions.length);
  for (const node of workflow.nodes) {
    assert.equal(Number.isFinite(node.position[0]) && Number.isFinite(node.position[1]), true);
  }

  const webhook = nodesOfType(workflow, 'n8n-nodes-base.webhook')[0];
  assert.ok(webhook);
  assert.equal(webhook.typeVersion, 2.1);
  assert.equal(webhook.parameters.httpMethod, 'POST');
  assert.equal(webhook.parameters.path, 'intake');
  assert.equal(webhook.parameters.authentication, 'headerAuth');
  assert.equal(webhook.parameters.responseMode, 'responseNode');
  assert.deepEqual(webhook.credentials, BRIDGE_CRED);
  assert.equal(typeof webhook.webhookId, 'string');
  assert.ok(webhook.webhookId.length > 0);

  const http = nodesOfType(workflow, 'n8n-nodes-base.httpRequest');
  const intake = http.find((node) => node.parameters?.url === 'http://127.0.0.1:15861/intake');
  const deliver = http.find((node) => String(node.parameters?.url).includes("'/deliver'"));
  const crm = http.find((node) => String(node.parameters?.url).includes("'/crm-sync'"));
  assert.ok(intake, 'intake HTTP Request');
  assert.ok(deliver, 'deliver HTTP Request');
  assert.ok(crm, 'crm-sync HTTP Request');
  for (const node of http) {
    assert.equal(node.typeVersion, 4.2);
    assert.equal(node.parameters.method, 'POST');
    assert.equal(node.onError, undefined);
    assert.notEqual(node.parameters.options?.ignoreErrors, true);
  }

  assert.equal(intake.parameters.sendBody, true);
  assert.equal(intake.parameters.specifyBody, 'json');
  assert.equal(intake.parameters.jsonBody, '={{ $json.body }}');
  assert.equal(intake.parameters.options.timeout, 60000);
  assert.deepEqual(
    intake.parameters.headerParameters.parameters.find((header: any) => header.name === 'X-N8N-Execution'),
    { name: 'X-N8N-Execution', value: '={{ $execution.id }}' },
  );
  assert.equal('credentials' in intake, false);

  assert.equal(deliver.parameters.sendBody, true);
  assert.equal(deliver.parameters.specifyBody, 'json');
  assert.match(String(deliver.parameters.url), /http:\/\/127\.0\.0\.1:15861\/intake\//);
  assert.match(String(deliver.parameters.url), /intake_id/);
  assert.match(String(deliver.parameters.url), /deliver/);
  assert.match(String(deliver.parameters.jsonBody), /deliveryCommand/);
  assert.equal(String(deliver.parameters.jsonBody).includes('approval_token'), false);
  assert.equal(String(deliver.parameters.jsonBody).includes('token'), false);
  assert.equal('credentials' in deliver, false);

  assert.equal(crm.parameters.sendBody, true);
  assert.equal(crm.parameters.specifyBody, 'json');
  assert.match(String(crm.parameters.url), /http:\/\/127\.0\.0\.1:15861\/intake\//);
  assert.match(String(crm.parameters.url), /crm-sync/);
  assert.match(String(crm.parameters.jsonBody), /crmCommand/);
  assert.equal('credentials' in crm, false);

  const respond = nodesOfType(workflow, 'n8n-nodes-base.respondToWebhook')[0];
  assert.ok(respond);
  assert.equal(respond.typeVersion, 1.4);
  assert.equal(respond.parameters.respondWith, 'json');
  const responseBody = String(respond.parameters.responseBody);
  for (const field of ['intake_id', 'status', 'duplicate', 'model_mode', 'reason_code', '$execution.resumeUrl']) {
    assert.equal(responseBody.includes(field), true, `response field ${field}`);
  }
  assert.equal(responseBody.includes('deliveryCommand'), false);
  assert.equal(responseBody.includes('token'), false);
  assert.equal(responseBody.includes('signature'), false);
  assert.equal('credentials' in respond, false);

  const wait = nodesOfType(workflow, 'n8n-nodes-base.wait')[0];
  assert.ok(wait);
  assert.equal(wait.typeVersion, 1.3);
  assert.equal(wait.parameters.resume, 'webhook');
  assert.equal(wait.parameters.httpMethod, 'POST');
  assert.equal(wait.parameters.incomingAuthentication, 'headerAuth');
  assert.equal(wait.parameters.responseMode, 'onReceived');
  assert.deepEqual(wait.parameters.options, {});
  assert.deepEqual(wait.credentials, BRIDGE_CRED);
  assert.equal(typeof wait.webhookId, 'string');
  assert.ok(wait.webhookId.length > 0);

  const ifs = nodesOfType(workflow, 'n8n-nodes-base.if');
  assert.ok(ifs.length >= 4);
  for (const node of ifs) {
    assert.equal(node.parameters.conditions.options.typeValidation, 'strict');
  }
  const awaitingIf = ifs.find((node) => conditionRightValues(node).includes('AWAITING_APPROVAL'));
  const initialIf = ifs.find(
    (node) => conditionRightValues(node).includes('DELIVERY_QUEUED') &&
      conditionLeftValues(node).some((value) => value.includes('$json.status')),
  );
  const resumeIf = ifs.find(
    (node) => conditionRightValues(node).includes('DELIVERY_QUEUED') &&
      conditionLeftValues(node).some((value) => value.includes('$json.body.status')),
  );
  const crmIf = ifs.find((node) =>
    conditionLeftValues(node).some((value) => value.includes('$json.crmCommand')));
  assert.ok(awaitingIf && initialIf && resumeIf && crmIf);
  assert.deepEqual(
    conditionRightValues(awaitingIf).filter((value) => contract.states.includes(value)),
    ['AWAITING_APPROVAL'],
  );
  assert.equal(
    (awaitingIf.parameters.conditions.conditions ?? []).some(
      (condition: any) => condition.operator?.type === 'boolean' && condition.operator?.operation === 'false',
    ),
    true,
  );
  const usedStatusLiterals = ifs.flatMap(conditionRightValues).filter((value) => /^[A-Z][A-Z_]{2,}$/.test(value));
  assert.ok(usedStatusLiterals.includes('AWAITING_APPROVAL'));
  assert.ok(usedStatusLiterals.includes('DELIVERY_QUEUED'));
  for (const literal of usedStatusLiterals) {
    assert.equal(contract.states.includes(literal), true, `status literal ${literal}`);
  }
  for (const node of [initialIf, resumeIf]) {
    assert.equal(
      conditionRightValues(node).some((value) => /^\^int_\[A-Za-z0-9_-\]\{1,128\}\$$/.test(value)),
      true,
      'intake id guard',
    );
    assert.equal(
      conditionLeftValues(node).some((value) => value.includes('deliveryCommand')),
      true,
      'delivery command presence',
    );
  }

  const connectionEdges = edges(workflow).map(([from, to]) => `${from} -> ${to}`);
  assert.ok(connectionEdges.includes(`${webhook.name} -> ${intake.name}`));
  assert.ok(connectionEdges.includes(`${intake.name} -> ${respond.name}`));
  assert.ok(connectionEdges.includes(`${respond.name} -> ${awaitingIf.name}`));
  assert.deepEqual(branchTargets(workflow, awaitingIf.name, 0), [wait.name]);
  assert.deepEqual(branchTargets(workflow, awaitingIf.name, 1), [initialIf.name]);
  assert.deepEqual(branchTargets(workflow, wait.name, 0), [resumeIf.name]);
  const stopNodes = nodesOfType(workflow, 'n8n-nodes-base.noOp');
  assert.equal(stopNodes.length, 1);
  assert.deepEqual(branchTargets(workflow, initialIf.name, 0), [deliver.name]);
  assert.deepEqual(branchTargets(workflow, initialIf.name, 1), [stopNodes[0].name]);
  assert.deepEqual(branchTargets(workflow, resumeIf.name, 0), [deliver.name]);
  assert.deepEqual(branchTargets(workflow, resumeIf.name, 1), [stopNodes[0].name]);
  assert.deepEqual(branchTargets(workflow, deliver.name, 0), [crmIf.name]);
  assert.deepEqual(branchTargets(workflow, crmIf.name, 0), [crm.name]);
  assert.deepEqual(branchTargets(workflow, crmIf.name, 1), [stopNodes[0].name]);

  const credentialNodes = workflow.nodes.filter((node: any) => 'credentials' in node).map((node: any) => node.name).sort();
  assert.deepEqual(credentialNodes, [wait.name, webhook.name].sort());
  for (const node of workflow.nodes.filter((item: any) => 'credentials' in item)) {
    assert.deepEqual(node.credentials, BRIDGE_CRED);
  }

  const sticky = nodesOfType(workflow, 'n8n-nodes-base.stickyNote')[0];
  assert.ok(sticky, 'visible contract sticky note');
  const content = String(sticky.parameters.content);
  assert.equal(content.includes(sha256(fragmentText)), true);
  const embedded = JSON.parse(content.slice(content.indexOf('{')));
  assert.deepEqual(embedded, fragment);
  assert.equal(workflow.meta.pipelineGuard.fragment, 'workflows/contract.fragment.json');
  assert.equal(workflow.meta.pipelineGuard.sha256, sha256(fragmentText));

  const mainText = readText('workflows/intake-relay.json');
  assert.equal(mainText.includes('X-Relay-Bridge'), false);
  assert.equal(mainText.includes('example.test'), false);
  assert.equal(mainText.includes('+447700900101'), false);
  assert.equal(JSON.stringify(workflow).includes('"data"'), false);
  assertLoopbackOnly(workflow, 'main');
});

test('error workflow uses the Error Trigger and an authenticated loopback bridge call', () => {
  const workflow = readJson('workflows/intake-errors.json');
  const fragmentText = readText('workflows/contract.fragment.json');
  assert.match(workflow.id, /^[A-Za-z0-9]{1,16}$/);
  assert.equal(workflow.settings.executionOrder, 'v1');
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
  assert.equal(new Set(workflow.nodes.map((node: any) => node.id)).size, workflow.nodes.length);
  for (const node of workflow.nodes) assert.match(node.id, /^[A-Za-z0-9]{1,16}$/);

  const trigger = nodesOfType(workflow, 'n8n-nodes-base.errorTrigger')[0];
  const request = nodesOfType(workflow, 'n8n-nodes-base.httpRequest')[0];
  assert.ok(trigger && request);
  assert.equal(trigger.typeVersion, 1);
  assert.equal(request.typeVersion, 4.2);
  assert.equal(request.parameters.method, 'POST');
  assert.equal(request.parameters.url, 'http://127.0.0.1:15860/bridge/errors');
  assert.equal(request.parameters.authentication, 'genericCredentialType');
  assert.equal(request.parameters.genericAuthType, 'httpHeaderAuth');
  assert.deepEqual(request.credentials, BRIDGE_CRED);
  assert.equal(request.parameters.sendBody, true);
  assert.equal(request.parameters.specifyBody, 'json');
  const jsonBody = String(request.parameters.jsonBody);
  assert.equal(jsonBody.includes('execution_id'), true);
  assert.equal(jsonBody.includes('$json.execution.id'), true);
  assert.equal(jsonBody.includes('String('), true);
  assert.equal(request.parameters.options?.timeout, 60000);
  assert.equal(request.onError, undefined);
  assert.notEqual(request.parameters.options?.ignoreErrors, true);
  assert.deepEqual(branchTargets(workflow, trigger.name, 0), [request.name]);
  assert.deepEqual(
    workflow.nodes.filter((node: any) => 'credentials' in node).map((node: any) => node.name),
    [request.name],
  );
  assert.equal(workflow.meta.pipelineGuard.fragment, 'workflows/contract.fragment.json');
  assert.equal(workflow.meta.pipelineGuard.sha256, sha256(fragmentText));
  assert.equal(readText('workflows/intake-errors.json').includes('X-Relay-Bridge'), false);
  assertLoopbackOnly(workflow, 'errors');
});

interface CallResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any;
}

function call(
  base: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<CallResult> {
  const target = new URL(base);
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined && headers['content-length'] === undefined) {
    headers['content-length'] = String(Buffer.byteLength(options.body));
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port),
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try { json = JSON.parse(text); } catch { json = undefined; }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(10_000, () => req.destroy(new Error('test request timeout')));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const jsonPost = (base: string, path: string, value: unknown, headers: Record<string, string> = {}) =>
  call(base, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  });

const apiPost = (gateway: Gateway, path: string, value: unknown) =>
  jsonPost(gateway.url, path, value, { origin: gateway.url, 'x-relay-demo': '1' });

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

interface FakeN8n {
  port: number;
  intakeCalls: Array<{ executionId: string; wrapper: any }>;
  waitingCalls: Array<{ executionId: string; validSignature: boolean; body: any }>;
  receiptMutation: ((receipt: Record<string, any>, executionId: string, port: number) => void) | null;
  omitExecution: boolean;
  close(): Promise<void>;
}

async function startSignedFakeN8n(bridgeKey: string, coreUrl: () => string): Promise<FakeN8n> {
  let sequence = 0;
  const fake: FakeN8n = {
    port: 0,
    intakeCalls: [],
    waitingCalls: [],
    receiptMutation: null,
    omitExecution: false,
    close: async () => {},
  };
  const signatureFor = (executionId: string) =>
    createHash('sha256').update(`${bridgeKey}:${executionId}`).digest('hex');
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const raw = await readRequestBody(req);
      if (url.pathname === '/webhook/intake') {
        if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        if (req.headers['x-relay-bridge'] !== bridgeKey) return send(res, 401, { error: 'UNAUTHORIZED' });
        let wrapper: any;
        try { wrapper = JSON.parse(raw); } catch { return send(res, 400, { error: 'INVALID_JSON' }); }
        const executionId = fake.omitExecution ? '' : String(7000 + ++sequence);
        fake.intakeCalls.push({ executionId, wrapper });
        const forwarded = await call(coreUrl(), {
          method: 'POST',
          path: '/intake',
          headers: {
            'content-type': 'application/json',
            ...(executionId ? { 'x-n8n-execution': executionId } : {}),
          },
          body: raw,
        });
        if (forwarded.status !== 200) return send(res, forwarded.status, forwarded.json ?? { error: 'UPSTREAM_FAILED' });
        const receipt: Record<string, any> = {};
        for (const key of ['intake_id', 'status', 'duplicate', 'model_mode', 'reason_code']) {
          if (forwarded.json && key in forwarded.json) receipt[key] = forwarded.json[key];
        }
        if (!receipt.duplicate && receipt.status === 'AWAITING_APPROVAL' && executionId) {
          receipt.resumeUrl = `http://127.0.0.1:${fake.port}/webhook-waiting/${executionId}?signature=${signatureFor(executionId)}`;
        }
        fake.receiptMutation?.(receipt, executionId || '7000', fake.port);
        return send(res, 200, receipt);
      }
      const waiting = /^\/webhook-waiting\/(\d{1,32})$/.exec(url.pathname);
      if (waiting) {
        if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        if (req.headers['x-relay-bridge'] !== bridgeKey) return send(res, 401, { error: 'UNAUTHORIZED' });
        let body: any;
        try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'INVALID_JSON' }); }
        const executionId = waiting[1];
        const validSignature = url.search === `?signature=${signatureFor(executionId)}`;
        fake.waitingCalls.push({ executionId, validSignature, body });
        return send(res, validSignature ? 200 : 400, validSignature ? { ok: true } : { error: 'INVALID_SIGNATURE' });
      }
      send(res, 404, { error: 'NOT_FOUND' });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL' });
      else res.destroy();
    });
  });
  fake.port = await listen(server);
  fake.close = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return fake;
}

const fixture = () => readJson('fixtures/valid/website-water-heater-quote.json');

function quoteBody() {
  return {
    request_id: randomUUID(),
    payload: structuredClone(fixture().payload),
  };
}

async function setup(t: TestContext, options: { omitExecution?: boolean; receiptMutation?: FakeN8n['receiptMutation'] } = {}) {
  const bridgeKey = randomBytes(32).toString('hex');
  let coreUrl = '';
  const n8n = await startSignedFakeN8n(bridgeKey, () => coreUrl);
  n8n.omitExecution = options.omitExecution === true;
  n8n.receiptMutation = options.receiptMutation ?? null;
  let gateway: Gateway;
  try {
    gateway = await startGateway({
      port: 0,
      corePort: 0,
      n8nPort: n8n.port,
      bridgeKey,
    } satisfies GatewayOptions);
  } catch (error) {
    await n8n.close();
    throw error;
  }
  coreUrl = gateway.core.url;
  t.after(async () => {
    await gateway.close();
    await n8n.close();
  });
  return { bridgeKey, n8n, gateway };
}

test('gateway retains a signed Wait resume URL, resumes with it and never leaks it', async (t) => {
  const { gateway, n8n, bridgeKey } = await setup(t);
  const body = quoteBody();
  const created = await apiPost(gateway, '/api/enquiries', body);
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.status, 'AWAITING_APPROVAL');
  assert.equal(created.json.duplicate, false);
  assert.equal(typeof created.json.approval_token, 'string');
  assert.equal('resumeUrl' in created.json, false);
  assert.equal('deliveryCommand' in created.json, false);
  assert.equal(created.text.includes('resumeUrl'), false);
  assert.equal(created.text.includes('signature'), false);
  assert.equal(created.text.includes('/webhook-waiting/'), false);
  assert.equal(created.text.includes(bridgeKey), false);
  const token = created.json.approval_token;
  const id = created.json.intake_id;

  const status = await apiPost(gateway, '/api/status', { intake_id: id });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.intent.deterministic, 'QUOTE_REQUEST');
  assert.equal(status.json.intent.advisory, 'QUOTE_REQUEST');
  for (const forbidden of [body.payload.email, body.payload.phone, body.payload.message, token, bridgeKey]) {
    assert.equal(status.text.includes(forbidden), false);
  }
  for (const forbidden of ['resumeUrl', 'signature', '/webhook-waiting/', 'approval_token', 'deliveryCommand']) {
    assert.equal(status.text.includes(forbidden), false, forbidden);
  }

  const decided = await apiPost(gateway, '/api/decision', { intake_id: id, token, decision: 'approved' });
  assert.equal(decided.status, 200, decided.text);
  assert.deepEqual(decided.json, { intake_id: id, status: 'DELIVERY_QUEUED' });
  assert.equal(decided.text.includes(token), false);
  assert.equal(decided.text.includes('signature'), false);
  assert.equal(n8n.waitingCalls.length, 1);
  assert.equal(n8n.waitingCalls[0].executionId, n8n.intakeCalls[0].executionId);
  assert.equal(n8n.waitingCalls[0].validSignature, true);
  assert.equal(n8n.waitingCalls[0].body.intake_id, id);
  assert.equal(n8n.waitingCalls[0].body.status, 'DELIVERY_QUEUED');
  assert.equal('signature' in n8n.waitingCalls[0].body, false);
});

test('gateway rejects missing, unsigned, foreign and malformed resume URLs and paths', async (t) => {
  const sig = (bridgeKey: string, executionId: string) =>
    createHash('sha256').update(`${bridgeKey}:${executionId}`).digest('hex');
  const cases: Array<{
    name: string;
    mutate: (receipt: Record<string, any>, executionId: string, port: number, bridgeKey: string) => void;
  }> = [
    { name: 'missing', mutate: (receipt) => { delete receipt.resumeUrl; } },
    {
      name: 'unsigned',
      mutate: (receipt, executionId, port) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}`;
      },
    },
    {
      name: 'wrong host',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://localhost:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}`;
      },
    },
    {
      name: 'wrong port',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port + 1}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}`;
      },
    },
    {
      name: 'https scheme',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `https://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}`;
      },
    },
    {
      name: 'credentials',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://user:pass@127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}`;
      },
    },
    {
      name: 'hash fragment',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}#frag`;
      },
    },
    {
      name: 'extra query',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId)}&next=x`;
      },
    },
    {
      name: 'reordered query',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?x=1&signature=${sig(key, executionId)}`;
      },
    },
    {
      name: 'uppercase signature',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId).toUpperCase()}`;
      },
    },
    {
      name: 'short signature',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}?signature=${sig(key, executionId).slice(0, 63)}`;
      },
    },
    {
      name: 'wrong execution digits',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}9?signature=${sig(key, `${executionId}9`)}`;
      },
    },
    {
      name: 'extra path segment',
      mutate: (receipt, executionId, port, key) => {
        receipt.resumeUrl = `http://127.0.0.1:${port}/webhook-waiting/${executionId}/extra?signature=${sig(key, executionId)}`;
      },
    },
  ];

  for (const item of cases) {
    const { gateway, n8n, bridgeKey } = await setup(t);
    n8n.receiptMutation = (receipt, executionId, port) => item.mutate(receipt, executionId, port, bridgeKey);
    const result = await apiPost(gateway, '/api/enquiries', quoteBody());
    assert.equal(result.status, 502, item.name);
    assert.deepEqual(result.json, { error: 'UPSTREAM_INVALID' }, item.name);
    assert.equal('approval_token' in result.json, false, item.name);
    assert.equal(result.text.includes('signature'), false, item.name);
    assert.equal(result.text.includes('resumeUrl'), false, item.name);
    assert.equal(n8n.waitingCalls.length, 0, item.name);
  }
});

test('a receipt without an execution id still cannot be decided', async (t) => {
  const { gateway, n8n } = await setup(t, { omitExecution: true });
  const created = await apiPost(gateway, '/api/enquiries', quoteBody());
  assert.equal(created.status, 200, created.text);
  assert.equal(typeof created.json.approval_token, 'string');
  assert.equal('resumeUrl' in created.json, false);
  const decided = await apiPost(gateway, '/api/decision', {
    intake_id: created.json.intake_id,
    token: created.json.approval_token,
    decision: 'approved',
  });
  assert.equal(decided.status, 400);
  assert.equal(n8n.waitingCalls.length, 0);
});
