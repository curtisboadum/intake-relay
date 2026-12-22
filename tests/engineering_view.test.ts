// IR-10: the engineering view data layer is checked against the real
// workflow, benchmark and recorded walkthrough text. Every fixture is cloned
// before a test perturbs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadView } from '../scripts/engineering_view.mjs';

const WORKFLOW = JSON.parse(
  readFileSync(new URL('../workflows/intake-relay.json', import.meta.url), 'utf8'),
);
const BENCHMARK = JSON.parse(
  readFileSync(new URL('../docs/benchmark.json', import.meta.url), 'utf8'),
);
// docs/demo.md now records the business capture run, so the legacy quote
// walkthrough is kept here as the historical measured line.
const DEMO =
  'The measured columns for this one run are 1167 ms pipeline, 22803 ms approval wait and 23997 ms first response.';

const QUOTE_PATH = [
  'Webhook - signed intake',
  'Relay core - receive intake',
  'Respond receipt (no secrets)',
  'If - fresh awaiting approval',
  'Wait - approval resume',
  'If - resumed delivery queued',
  'HTTP - deliver to test core',
  'If - crm command',
  'HTTP - dry-run CRM sync',
];

function clone(value: any): any {
  return structuredClone(value);
}

function renameNode(workflow: any, id: string, name: string): void {
  const node = workflow.nodes.find((entry: any) => entry.id === id);
  const previous = node.name;
  node.name = name;
  workflow.connections[name] = workflow.connections[previous];
  delete workflow.connections[previous];
  for (const entry of Object.values(workflow.connections) as any[]) {
    for (const branch of entry.main) {
      for (const target of branch) {
        if (target.node === previous) target.node = name;
      }
    }
  }
}

function clocks(view: any): number[] {
  return [view.draftMs, view.waitMs, view.totalMs];
}

test('the real workflow, benchmark and walkthrough produce the documented view', () => {
  const view = loadView(WORKFLOW, BENCHMARK, DEMO);
  assert.deepEqual(view, {
    path: QUOTE_PATH,
    matched: 14,
    eligible: 18,
    rules: 18,
    sample: 21,
    mismatch: { expected: 'INVOICE_QUERY', advisory: 'SUPPORT' },
    draftMs: 1167,
    waitMs: 22803,
    totalMs: 23997,
  });
  assert.deepEqual(Object.keys(view).sort(), [
    'draftMs',
    'eligible',
    'matched',
    'mismatch',
    'path',
    'rules',
    'sample',
    'totalMs',
    'waitMs',
  ]);
  assert.deepEqual(Object.keys(view.mismatch).sort(), ['advisory', 'expected']);
});

test('the quote path is traversed from the connections, not from a name list', () => {
  const workflow = clone(WORKFLOW);
  renameNode(workflow, 'waitApproval', 'Wait - renamed approval');
  const view = loadView(workflow, BENCHMARK, DEMO);
  assert.deepEqual(view.path, [
    ...QUOTE_PATH.slice(0, 4),
    'Wait - renamed approval',
    ...QUOTE_PATH.slice(5),
  ]);
});

test('a broken quote connection is refused', () => {
  const workflow = clone(WORKFLOW);
  workflow.connections['Wait - approval resume'].main = [
    [{ node: 'HTTP - deliver to test core', type: 'main', index: 0 }],
  ];
  assert.throws(() => loadView(workflow, BENCHMARK, DEMO), /Wait - approval resume/);
});

test('a missing node is refused', () => {
  const workflow = clone(WORKFLOW);
  workflow.nodes = workflow.nodes.filter((node: any) => node.id !== 'ifCrmCommand');
  assert.throws(() => loadView(workflow, BENCHMARK, DEMO), /ifCrmCommand/);
});

test('a node with the wrong type is refused', () => {
  const workflow = clone(WORKFLOW);
  const wait = workflow.nodes.find((node: any) => node.id === 'waitApproval');
  wait.type = 'n8n-nodes-base.if';
  assert.throws(() => loadView(workflow, BENCHMARK, DEMO), /waitApproval/);
});

test('a changed model suggestion is re-counted against expected and rules', () => {
  const benchmark = clone(BENCHMARK);
  const row = benchmark.runs.ollama.rows.find((entry: any) => entry.index === 7);
  row.advisory = 'OTHER';
  const view = loadView(WORKFLOW, benchmark, DEMO);
  assert.equal(view.matched, 15);
  assert.deepEqual(view.mismatch, { expected: 'INVOICE_QUERY', advisory: 'SUPPORT' });
});

test('a delivered row without a model suggestion is refused', () => {
  const benchmark = clone(BENCHMARK);
  benchmark.runs.ollama.rows.find((entry: any) => entry.index === 7).advisory = null;
  assert.throws(() => loadView(WORKFLOW, benchmark, DEMO), /advisory/);
});

test('a row count that disagrees with sample_size is refused', () => {
  const benchmark = clone(BENCHMARK);
  benchmark.runs.ollama.rows.pop();
  assert.throws(() => loadView(WORKFLOW, benchmark, DEMO), /sample_size/);
});

test('a rule that disagrees with expected is refused', () => {
  const benchmark = clone(BENCHMARK);
  benchmark.runs.ollama.rows.find((entry: any) => entry.index === 2).rule = 'SUPPORT';
  assert.throws(() => loadView(WORKFLOW, benchmark, DEMO), /row 2/);
});

test('the recorded clocks come from the walkthrough text', () => {
  const view = loadView(WORKFLOW, BENCHMARK, DEMO);
  assert.deepEqual(clocks(view), [1167, 22803, 23997]);
  const changed = DEMO.replace(
    '1167 ms pipeline, 22803 ms approval wait and 23997 ms first response',
    '2,000 ms pipeline, 7,000 ms approval wait and 10,000 ms first response',
  );
  assert.notEqual(changed, DEMO);
  assert.deepEqual(clocks(loadView(WORKFLOW, BENCHMARK, changed)), [2000, 7000, 10000]);
});

test('walkthrough text without the measured clocks is refused', () => {
  const changed = `The run is described below.\n${DEMO}`.replace(/The measured columns[^\n]*/, '');
  assert.notEqual(changed, DEMO);
  assert.throws(() => loadView(WORKFLOW, BENCHMARK, changed), /timing|measured/);
});

test('a total shorter than its measured parts is refused', () => {
  const changed = DEMO.replace(
    '1167 ms pipeline, 22803 ms approval wait and 23997 ms first response',
    '1167 ms pipeline, 22803 ms approval wait and 100 ms first response',
  );
  assert.throws(() => loadView(WORKFLOW, BENCHMARK, changed), /total/);
});
