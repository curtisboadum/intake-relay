// IR-10: DOM-free data layer for the engineering view. The caller hands in the
// workflow JSON, the benchmark report and the walkthrough text. The module
// follows the quote path through real connections and returns a plain summary.
// It performs no file access, no network access and no rendering.

const QUOTE_NODES = [
  ['webhookIntake', 'n8n-nodes-base.webhook'],
  ['coreIntake', 'n8n-nodes-base.httpRequest'],
  ['respondReceipt', 'n8n-nodes-base.respondToWebhook'],
  ['ifAwaiting', 'n8n-nodes-base.if'],
  ['waitApproval', 'n8n-nodes-base.wait'],
  ['ifResumeQueue', 'n8n-nodes-base.if'],
  ['deliverReply', 'n8n-nodes-base.httpRequest'],
  ['ifCrmCommand', 'n8n-nodes-base.if'],
  ['crmSync', 'n8n-nodes-base.httpRequest'],
];

const DIRECT_STEPS = [
  ['webhookIntake', 'n8n-nodes-base.webhook', 0],
  ['coreIntake', 'n8n-nodes-base.httpRequest', 0],
  ['respondReceipt', 'n8n-nodes-base.respondToWebhook', 0],
  ['ifAwaiting', 'n8n-nodes-base.if', 0],
  ['ifInitialQueue', 'n8n-nodes-base.if', 1],
  ['deliverReply', 'n8n-nodes-base.httpRequest', 0],
  ['ifCrmCommand', 'n8n-nodes-base.if', 0],
  ['stopNoRoute', 'n8n-nodes-base.noOp', 1],
];

const LABEL = /^[A-Z][A-Z0-9_]{0,63}$/;
const MEASURED =
  /(\d[\d,]*)\s*ms pipeline,\s*(\d[\d,]*)\s*ms approval wait and\s*(\d[\d,]*)\s*ms first response/;
const CAPTURE =
  /The desk took\s+(\d[\d,]*)\s+ms to prepare the draft and\s+(\d[\d,]*)\s+ms to reach local SMTP acceptance\./;

function fail(message) {
  throw new Error(`engineering view: ${message}`);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value, label) {
  if (!isRecord(value)) fail(`${label} is missing`);
  return value;
}

function text(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`${label} is missing`);
  return value;
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${label} must be a non-negative integer`);
  return value;
}

function label(value, what) {
  if (typeof value !== 'string' || !LABEL.test(value)) fail(`${what} is invalid`);
  return value;
}

function nodeIndex(workflow) {
  const data = record(workflow, 'workflow');
  if (!Array.isArray(data.nodes)) fail('workflow nodes are missing');
  const byId = new Map();
  const byName = new Map();
  for (const raw of data.nodes) {
    const node = record(raw, 'workflow node');
    const id = text(node.id, 'workflow node id');
    const name = text(node.name, `workflow node ${id} name`);
    const type = text(node.type, `workflow node ${id} type`);
    if (byId.has(id)) fail(`workflow node ${id} is repeated`);
    if (byName.has(name)) fail(`workflow node ${name} is repeated`);
    byId.set(id, { id, name, type });
    byName.set(name, { id, name, type });
  }
  return { data, byId, byName };
}

function quotePath(workflow) {
  const { data, byId, byName } = nodeIndex(workflow);
  const types = new Map(QUOTE_NODES);
  for (const [id, type] of QUOTE_NODES) {
    const node = byId.get(id);
    if (!node) fail(`workflow node ${id} is missing`);
    if (node.type !== type) fail(`workflow node ${id} is not ${type}`);
  }

  const connections = record(data.connections, 'workflow connections');
  const next = (id, branch) => {
    const source = byId.get(id);
    const entry = record(connections[source.name], `connections from ${source.name}`);
    if (!Array.isArray(entry.main)) fail(`connections from ${source.name} are missing`);
    const targets = entry.main[branch];
    if (!Array.isArray(targets) || targets.length !== 1) {
      fail(`branch ${branch} from ${source.name} must have one target`);
    }
    const target = record(targets[0], `branch ${branch} target from ${source.name}`);
    const name = text(target.node, `branch ${branch} target from ${source.name}`);
    if (!byName.has(name)) fail(`branch ${branch} from ${source.name} reaches an unknown node`);
    return name;
  };

  const path = [];
  for (let index = 0; index < QUOTE_NODES.length; index += 1) {
    const node = byId.get(QUOTE_NODES[index][0]);
    path.push(node.name);
    if (index === QUOTE_NODES.length - 1) break;
    const expected = byId.get(QUOTE_NODES[index + 1][0]).name;
    const actual = next(node.id, 0);
    if (actual !== expected) fail(`quote path leaves ${node.name} for ${actual}`);
  }
  return path;
}

function directPath(workflow) {
  const { data, byId, byName } = nodeIndex(workflow);
  for (const [id, type] of DIRECT_STEPS) {
    const node = byId.get(id);
    if (!node) fail(`workflow node ${id} is missing`);
    if (node.type !== type) fail(`workflow node ${id} is not ${type}`);
  }

  const connections = record(data.connections, 'workflow connections');
  const next = (id, branch) => {
    const source = byId.get(id);
    const entry = record(connections[source.name], `connections from ${source.name}`);
    if (!Array.isArray(entry.main)) fail(`connections from ${source.name} are missing`);
    const targets = entry.main[branch];
    if (!Array.isArray(targets) || targets.length !== 1) {
      fail(`branch ${branch} from ${source.name} must have one target`);
    }
    const target = record(targets[0], `branch ${branch} target from ${source.name}`);
    const name = text(target.node, `branch ${branch} target from ${source.name}`);
    if (!byName.has(name)) fail(`branch ${branch} from ${source.name} reaches an unknown node`);
    return name;
  };

  const path = [];
  for (let index = 0; index < DIRECT_STEPS.length; index += 1) {
    const node = byId.get(DIRECT_STEPS[index][0]);
    path.push(node.name);
    if (index === DIRECT_STEPS.length - 1) break;
    const expected = byId.get(DIRECT_STEPS[index + 1][0]).name;
    const actual = next(node.id, DIRECT_STEPS[index + 1][2]);
    if (actual !== expected) fail(`direct path leaves ${node.name} for ${actual}`);
  }
  return path;
}

function benchmarkSummary(benchmark) {
  const data = record(benchmark, 'benchmark');
  if (data.synthetic !== true) fail('benchmark is not synthetic');
  const sample = count(data.sample_size, 'sample_size');
  if (sample === 0) fail('sample_size must be positive');
  const runs = record(data.runs, 'runs');
  const run = record(runs.ollama, 'ollama run');
  if (!Array.isArray(run.rows)) fail('ollama rows are missing');
  if (run.rows.length !== sample) fail('ollama rows do not match sample_size');

  const seen = new Set();
  let eligible = 0;
  let matchedExpected = 0;
  let matchedRules = 0;
  let mismatch = null;
  for (const raw of run.rows) {
    const row = record(raw, 'ollama row');
    const index = count(row.index, 'ollama row index');
    if (index === 0) fail('ollama row index must be positive');
    if (seen.has(index)) fail(`ollama row ${index} is repeated`);
    seen.add(index);
    if (row.status === 'BLOCKED') {
      if (row.rule !== null || row.advisory !== null) fail(`blocked row ${index} has a suggestion`);
      continue;
    }
    if (row.status !== 'DELIVERED_TEST') fail(`ollama row ${index} status is invalid`);
    const expected = label(row.expected, `row ${index} expected`);
    const rule = label(row.rule, `row ${index} rule`);
    const advisory = label(row.advisory, `row ${index} advisory`);
    if (rule !== expected) fail(`row ${index} rule ${rule} disagrees with expected ${expected}`);
    eligible += 1;
    if (advisory === expected) matchedExpected += 1;
    if (advisory === rule) matchedRules += 1;
    if (advisory !== expected) {
      const invoice = expected === 'INVOICE_QUERY' && mismatch?.expected !== 'INVOICE_QUERY';
      if (mismatch === null || invoice) mismatch = { expected, advisory };
    }
  }
  if (eligible === 0) fail('there are no eligible examples');
  if (matchedExpected !== matchedRules) fail('model agreement against expected and rules differs');
  if (mismatch === null) fail('there is no mismatched example');
  return { matched: matchedExpected, eligible, rules: eligible, sample, mismatch };
}

function demoTiming(demoText) {
  const source = text(demoText, 'demo text');
  const match = MEASURED.exec(source);
  if (!match) fail('recorded timing is missing from the demo text');
  const [draftMs, waitMs, totalMs] = match.slice(1).map((part) => Number(part.replaceAll(',', '')));
  if (!Number.isSafeInteger(draftMs) || draftMs <= 0) fail('recorded draft time is invalid');
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) fail('recorded approval wait is invalid');
  if (!Number.isSafeInteger(totalMs) || totalMs <= 0) fail('recorded total time is invalid');
  if (totalMs < draftMs + waitMs) fail('recorded total is shorter than draft and approval wait');
  return { draftMs, waitMs, totalMs };
}

function captureTiming(demoText) {
  const source = text(demoText, 'demo text');
  if (!source.includes('local SMTP acceptance')) return null;
  const match = CAPTURE.exec(source);
  if (!match) fail('recorded SMTP timing is missing from the demo text');
  const draftMs = Number(match[1].replaceAll(',', ''));
  const totalMs = Number(match[2].replaceAll(',', ''));
  if (!Number.isSafeInteger(draftMs) || draftMs <= 0) fail('recorded draft time is invalid');
  if (!Number.isSafeInteger(totalMs) || totalMs <= 0) fail('recorded total time is invalid');
  if (totalMs <= draftMs) fail('recorded total is not longer than the draft');
  return { draftMs, waitMs: 0, totalMs };
}

export function loadView(workflow, benchmark, demoText) {
  const capture = captureTiming(demoText);
  const path = capture ? directPath(workflow) : quotePath(workflow);
  const model = benchmarkSummary(benchmark);
  const timing = capture ?? demoTiming(demoText);
  const view = {
    path,
    matched: model.matched,
    eligible: model.eligible,
    rules: model.rules,
    sample: model.sample,
    mismatch: model.mismatch,
    draftMs: timing.draftMs,
    waitMs: timing.waitMs,
    totalMs: timing.totalMs,
  };
  if (capture) view.capture = true;
  return view;
}
