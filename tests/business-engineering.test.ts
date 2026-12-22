// The business capture run follows the direct SMTP path: no approval wait and
// no CRM call. Every fixture is cloned before a test perturbs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadView } from '../scripts/engineering_view.mjs';
import { renderView } from '../scripts/engineering_template.mjs';

const WORKFLOW = JSON.parse(
  readFileSync(new URL('../workflows/intake-relay.json', import.meta.url), 'utf8'),
);
const BENCHMARK = JSON.parse(
  readFileSync(new URL('../docs/benchmark.json', import.meta.url), 'utf8'),
);

const CAPTURE =
  'The desk took 3022 ms to prepare the draft and 3216 ms to reach local SMTP acceptance.';

const DIRECT_PATH = [
  'Webhook - signed intake',
  'Relay core - receive intake',
  'Respond receipt (no secrets)',
  'If - fresh awaiting approval',
  'If - fresh queued delivery',
  'HTTP - deliver to test core',
  'If - crm command',
  'Stop - no delivery route',
];

function clone(value: any): any {
  return structuredClone(value);
}

function section(html: string, id: string): string {
  const start = html.indexOf(`<section id="${id}"`);
  assert.notEqual(start, -1);
  const end = html.indexOf('</section>', start);
  assert.notEqual(end, -1);
  return html.slice(start, end);
}

test('the capture sentence produces the direct SMTP view', () => {
  const view = loadView(WORKFLOW, BENCHMARK, CAPTURE);
  assert.deepEqual(view, {
    path: DIRECT_PATH,
    matched: 14,
    eligible: 18,
    rules: 18,
    sample: 21,
    mismatch: { expected: 'INVOICE_QUERY', advisory: 'SUPPORT' },
    draftMs: 3022,
    waitMs: 0,
    totalMs: 3216,
    capture: true,
  });
});

test('changed capture timing is read from the sentence', () => {
  const changed = CAPTURE.replace('3022', '4000').replace('3216', '4500');
  assert.notEqual(changed, CAPTURE);
  const view = loadView(WORKFLOW, BENCHMARK, changed);
  assert.deepEqual([view.draftMs, view.waitMs, view.totalMs], [4000, 0, 4500]);
  assert.equal(view.capture, true);
});

test('a capture total shorter than the draft is refused', () => {
  const changed = CAPTURE.replace('3216', '100');
  assert.throws(() => loadView(WORKFLOW, BENCHMARK, changed), /total/);
});

test('a direct path that skips a node is refused', () => {
  const workflow = clone(WORKFLOW);
  workflow.connections['If - fresh awaiting approval'].main[1] = [
    { node: 'HTTP - deliver to test core', type: 'main', index: 0 },
  ];
  assert.throws(
    () => loadView(workflow, BENCHMARK, CAPTURE),
    /If - fresh awaiting approval|branch 1/,
  );
});

test('a direct connection to an unknown node is refused', () => {
  const workflow = clone(WORKFLOW);
  workflow.connections['If - crm command'].main[1] = [
    { node: 'Stop - missing route', type: 'main', index: 0 },
  ];
  assert.throws(() => loadView(workflow, BENCHMARK, CAPTURE), /If - crm command|branch 1/);
});

test('the capture page describes the business run without scripted approval', () => {
  const html = renderView(loadView(WORKFLOW, BENCHMARK, CAPTURE));
  const flow = section(html, 'flow');
  assert.match(flow, /kitchen sink leak/);
  assert.match(flow, /consent/);
  assert.match(flow, /SQLite/);
  assert.match(flow, /SUPPORT/);
  assert.match(flow, /plumbing queue/);
  assert.match(flow, /test inbox/);
  assert.match(flow, /price question is held separately/);
  assert.match(flow, /qwen3:4b via Ollama/);
  assert.match(flow, /14 of 18/);
  assert.match(flow, /If - fresh awaiting approval/);
  const prose = flow.replace(/<details[\s\S]*<\/details>/, '');
  assert.doesNotMatch(prose, /\bscript(?:ed)?\b|approv|await/i);

  const timing = section(html, 'timing');
  assert.match(timing, /3\.022/);
  assert.match(timing, /0\.194/);
  assert.match(timing, /3\.216/);
  assert.match(timing, /SMTP acceptance/);
  assert.doesNotMatch(timing, /awaiting approval|first reply|script approved/i);

  assert.match(html, /id="flow"/);
  assert.match(html, /id="model"/);
  assert.match(html, /id="timing"/);
});
