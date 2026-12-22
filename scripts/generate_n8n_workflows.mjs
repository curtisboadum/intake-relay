// Generate the importable n8n 2.50.17 workflows from the canonical contract.
// Deterministic, Node-native modules only; run with --check to verify parity.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACT_PATH = join(root, '01_contract/intake.state.json');
const FRAGMENT_PATH = join(root, 'workflows/contract.fragment.json');
const MAIN_PATH = join(root, 'workflows/intake-relay.json');
const ERROR_PATH = join(root, 'workflows/intake-errors.json');

export const MAIN_ID = 'relayMain0001';
export const ERROR_ID = 'relayErr0001';

const BRIDGE_CREDENTIALS = {
  httpHeaderAuth: { id: 'RelayBridgeLocal', name: 'Relay local bridge' },
};
const INTAKE_ID_PATTERN = '^int_[A-Za-z0-9_-]{1,128}$';
const LOOPBACK_CORE = 'http://127.0.0.1:15861';
const LOOPBACK_GATEWAY = 'http://127.0.0.1:15860';

function requireState(contract, name) {
  if (!Array.isArray(contract.states) || !contract.states.includes(name)) {
    throw new Error(`canonical contract is missing state: ${name}`);
  }
  return name;
}

function statusCondition(id, leftValue, rightValue) {
  return {
    id,
    leftValue,
    rightValue,
    operator: { type: 'string', operation: 'equals' },
  };
}

function falseCondition(id, leftValue) {
  return {
    id,
    leftValue,
    rightValue: '',
    operator: { type: 'boolean', operation: 'false', singleValue: true },
  };
}

function trueExpressionCondition(id, leftValue) {
  return {
    id,
    leftValue,
    rightValue: '',
    operator: { type: 'boolean', operation: 'true', singleValue: true },
  };
}

function regexCondition(id, leftValue, pattern) {
  return {
    id,
    leftValue,
    rightValue: pattern,
    operator: { type: 'string', operation: 'regex' },
  };
}

function ifNode(input) {
  return {
    parameters: {
      conditions: {
        options: {
          caseSensitive: true,
          leftValue: '',
          typeValidation: 'strict',
          version: 2,
        },
        conditions: input.conditions,
        combinator: 'and',
      },
      options: {},
    },
    id: input.id,
    name: input.name,
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    position: input.position,
  };
}

function httpRequestNode(input) {
  return {
    parameters: input.parameters,
    id: input.id,
    name: input.name,
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position: input.position,
    ...(input.credentials ? { credentials: input.credentials } : {}),
  };
}

function link(node, index = 0) {
  return { node, type: 'main', index };
}

export function buildWorkflows(contract, fragmentText) {
  const fragment = JSON.parse(fragmentText);
  const guardSha = createHash('sha256').update(fragmentText).digest('hex');
  const awaiting = requireState(contract, 'AWAITING_APPROVAL');
  const queued = requireState(contract, 'DELIVERY_QUEUED');
  // The resume URL belongs to the legacy approval Wait only: a fresh awaiting
  // receipt without the staff-review marker of a real business profile.
  const resumeEligible =
    `($json.status === '${awaiting}' && $json.duplicate !== true && $json.staffReview !== true)`;

  const webhookName = 'Webhook - signed intake';
  const coreIntakeName = 'Relay core - receive intake';
  const respondName = 'Respond receipt (no secrets)';
  const awaitingName = 'If - fresh awaiting approval';
  const waitName = 'Wait - approval resume';
  const resumeName = 'If - resumed delivery queued';
  const initialName = 'If - fresh queued delivery';
  const deliverName = 'HTTP - deliver to test core';
  const crmIfName = 'If - crm command';
  const crmName = 'HTTP - dry-run CRM sync';
  const stopName = 'Stop - no delivery route';
  const stickyName = 'Contract guard note';

  const stickyContent = [
    'IR-05 pipeline guard',
    'workflows/contract.fragment.json',
    `sha256:${guardSha}`,
    '',
    fragmentText.trimEnd(),
  ].join('\n');

  const mainNodes = [
    {
      parameters: {
        httpMethod: 'POST',
        path: 'intake',
        authentication: 'headerAuth',
        responseMode: 'responseNode',
        options: {},
      },
      id: 'webhookIntake',
      name: webhookName,
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2.1,
      position: [0, 0],
      webhookId: 'relayIntake001',
      credentials: BRIDGE_CREDENTIALS,
    },
    httpRequestNode({
      id: 'coreIntake',
      name: coreIntakeName,
      position: [240, 0],
      parameters: {
        method: 'POST',
        url: `${LOOPBACK_CORE}/intake`,
        sendHeaders: true,
        headerParameters: {
          parameters: [{ name: 'X-N8N-Execution', value: '={{ $execution.id }}' }],
        },
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ $json.body }}',
        options: { timeout: 60000 },
      },
    }),
    {
      parameters: {
        respondWith: 'json',
        responseBody:
          `={{ ({ intake_id: $json.intake_id, status: $json.status, duplicate: $json.duplicate, model_mode: $json.model_mode, reason_code: $json.reason_code, ...(${resumeEligible} ? { resumeUrl: $execution.resumeUrl } : {}) }) }}`,
        options: {},
      },
      id: 'respondReceipt',
      name: respondName,
      type: 'n8n-nodes-base.respondToWebhook',
      typeVersion: 1.4,
      position: [480, 0],
    },
    ifNode({
      id: 'ifAwaiting',
      name: awaitingName,
      position: [720, 0],
      conditions: [
        statusCondition('cAwaitStatus', '={{ $json.status }}', awaiting),
        falseCondition('cAwaitFresh', '={{ $json.duplicate }}'),
        falseCondition('cAwaitStaff', '={{ $json.staffReview === true }}'),
      ],
    }),
    {
      parameters: {
        resume: 'webhook',
        httpMethod: 'POST',
        incomingAuthentication: 'headerAuth',
        responseMode: 'onReceived',
        options: {},
      },
      id: 'waitApproval',
      name: waitName,
      type: 'n8n-nodes-base.wait',
      typeVersion: 1.3,
      position: [960, 0],
      webhookId: 'relayWait00001',
      credentials: BRIDGE_CREDENTIALS,
    },
    ifNode({
      id: 'ifResumeQueue',
      name: resumeName,
      position: [1200, 0],
      conditions: [
        statusCondition('cResStatus', '={{ $json.body.status }}', queued),
        trueExpressionCondition(
          'cResCmd',
          "={{ $json.body.deliveryCommand !== undefined && $json.body.deliveryCommand !== null && typeof $json.body.deliveryCommand === 'object' }}",
        ),
        regexCondition('cResId', '={{ $json.body.intake_id }}', INTAKE_ID_PATTERN),
      ],
    }),
    ifNode({
      id: 'ifInitialQueue',
      name: initialName,
      position: [720, 240],
      conditions: [
        statusCondition('cInitStatus', '={{ $json.status }}', queued),
        falseCondition('cInitFresh', '={{ $json.duplicate }}'),
        trueExpressionCondition(
          'cInitCmd',
          "={{ $json.deliveryCommand !== undefined && $json.deliveryCommand !== null && typeof $json.deliveryCommand === 'object' }}",
        ),
        regexCondition('cInitId', '={{ $json.intake_id }}', INTAKE_ID_PATTERN),
      ],
    }),
    httpRequestNode({
      id: 'deliverReply',
      name: deliverName,
      position: [1440, 0],
      parameters: {
        method: 'POST',
        url: `={{ '${LOOPBACK_CORE}/intake/' + (($json.body ?? $json).intake_id) + '/deliver' }}`,
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ JSON.stringify(($json.body ?? $json).deliveryCommand) }}',
        options: { timeout: 60000 },
      },
    }),
    ifNode({
      id: 'ifCrmCommand',
      name: crmIfName,
      position: [1680, 0],
      conditions: [
        trueExpressionCondition(
          'cCrmCmd',
          "={{ $json.crmCommand !== undefined && $json.crmCommand !== null && typeof $json.crmCommand === 'object' }}",
        ),
        regexCondition('cCrmId', '={{ $json.intake_id }}', INTAKE_ID_PATTERN),
      ],
    }),
    httpRequestNode({
      id: 'crmSync',
      name: crmName,
      position: [1920, 0],
      parameters: {
        method: 'POST',
        url: `={{ '${LOOPBACK_CORE}/intake/' + $json.intake_id + '/crm-sync' }}`,
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ JSON.stringify($json.crmCommand) }}',
        options: { timeout: 60000 },
      },
    }),
    {
      parameters: {},
      id: 'stopNoRoute',
      name: stopName,
      type: 'n8n-nodes-base.noOp',
      typeVersion: 1,
      position: [1440, 260],
    },
    {
      parameters: {
        content: stickyContent,
        height: 720,
        width: 760,
      },
      id: 'stickyContract',
      name: stickyName,
      type: 'n8n-nodes-base.stickyNote',
      typeVersion: 1,
      position: [0, 520],
    },
  ];

  const mainWorkflow = {
    id: MAIN_ID,
    name: 'Intake Relay - Local Pipeline',
    active: false,
    nodes: mainNodes,
    connections: {
      [webhookName]: { main: [[link(coreIntakeName)]] },
      [coreIntakeName]: { main: [[link(respondName)]] },
      [respondName]: { main: [[link(awaitingName)]] },
      [awaitingName]: { main: [[link(waitName)], [link(initialName)]] },
      [waitName]: { main: [[link(resumeName)]] },
      [resumeName]: { main: [[link(deliverName)], [link(stopName)]] },
      [initialName]: { main: [[link(deliverName)], [link(stopName)]] },
      [deliverName]: { main: [[link(crmIfName)]] },
      [crmIfName]: { main: [[link(crmName)], [link(stopName)]] },
    },
    settings: {
      executionOrder: 'v1',
      errorWorkflow: ERROR_ID,
      saveDataSuccessExecution: 'none',
      saveDataErrorExecution: 'all',
      saveManualExecutions: false,
      callerPolicy: 'workflowsFromSameOwner',
      timezone: 'UTC',
    },
    pinData: {},
    meta: {
      pipelineGuard: {
        fragment: 'workflows/contract.fragment.json',
        sha256: guardSha,
      },
      generatedBy: 'scripts/generate_n8n_workflows.mjs',
      contractVersion: contract.version,
    },
    tags: [],
  };

  const errorTriggerName = 'Error Trigger';
  const errorRequestName = 'HTTP - report workflow error';
  const errorWorkflow = {
    id: ERROR_ID,
    name: 'Intake Relay - Workflow Errors',
    active: false,
    nodes: [
      {
        parameters: {},
        id: 'errorTrigger',
        name: errorTriggerName,
        type: 'n8n-nodes-base.errorTrigger',
        typeVersion: 1,
        position: [0, 0],
      },
      httpRequestNode({
        id: 'reportError',
        name: errorRequestName,
        position: [260, 0],
        credentials: BRIDGE_CREDENTIALS,
        parameters: {
          method: 'POST',
          url: `${LOOPBACK_GATEWAY}/bridge/errors`,
          authentication: 'genericCredentialType',
          genericAuthType: 'httpHeaderAuth',
          sendBody: true,
          specifyBody: 'json',
          jsonBody: '={{ JSON.stringify({ execution_id: String($json.execution.id) }) }}',
          options: { timeout: 60000 },
        },
      }),
    ],
    connections: {
      [errorTriggerName]: { main: [[link(errorRequestName)]] },
    },
    settings: {
      executionOrder: 'v1',
      saveDataSuccessExecution: 'none',
      saveDataErrorExecution: 'all',
      saveManualExecutions: false,
      callerPolicy: 'workflowsFromSameOwner',
      timezone: 'UTC',
    },
    pinData: {},
    meta: {
      pipelineGuard: {
        fragment: 'workflows/contract.fragment.json',
        sha256: guardSha,
      },
      generatedBy: 'scripts/generate_n8n_workflows.mjs',
      contractVersion: contract.version,
    },
    tags: [],
  };

  void fragment;
  return { mainWorkflow, errorWorkflow };
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function main() {
  const contract = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));
  const fragmentText = readFileSync(FRAGMENT_PATH, 'utf8');
  const { mainWorkflow, errorWorkflow } = buildWorkflows(contract, fragmentText);
  const mainJson = serialize(mainWorkflow);
  const errorJson = serialize(errorWorkflow);
  if (process.argv.includes('--check')) {
    if (readFileSync(MAIN_PATH, 'utf8') !== mainJson || readFileSync(ERROR_PATH, 'utf8') !== errorJson) {
      console.error('n8n workflows drift: run node scripts/generate_n8n_workflows.mjs');
      process.exit(1);
    }
    console.log('n8n workflows parity: ok');
    return;
  }
  writeFileSync(MAIN_PATH, mainJson);
  writeFileSync(ERROR_PATH, errorJson);
  console.log('wrote workflows/intake-relay.json and workflows/intake-errors.json');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
