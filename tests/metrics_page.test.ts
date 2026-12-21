// IR-07 C: the metrics page is rendered from a synthetic in-memory report.
// Nothing here reads the real benchmark output or writes to docs/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { render } from '../scripts/metrics_page.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/metrics_page.mjs', import.meta.url));
const TEMPLATE = readFileSync(new URL('../scripts/report/metrics.html', import.meta.url), 'utf8');
const DIGEST = 'a'.repeat(64);
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function at(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString();
}

function blocked(index: number, expected = 'SPAM') {
  return {
    index,
    expected,
    status: 'BLOCKED',
    mode: null,
    rule: null,
    advisory: null,
    schema_ok: null,
    fallback_reason: null,
    timeline: {
      received_at: at(index * 1000),
      validated_at: null,
      extracted_at: null,
      drafted_at: null,
      approval_requested_at: null,
      approved_at: null,
      first_response_recorded_at: null,
    },
  };
}

function delivered(index: number, expected: string, mode: string, advisory: string | null, ms: number) {
  return {
    index,
    expected,
    status: 'DELIVERED_TEST',
    mode,
    rule: expected,
    advisory,
    schema_ok: true,
    fallback_reason: null,
    timeline: {
      received_at: at(index * 1000),
      validated_at: at(index * 1000 + 1),
      extracted_at: at(index * 1000 + 2),
      drafted_at: at(index * 1000 + 3),
      approval_requested_at: null,
      approved_at: null,
      first_response_recorded_at: at(index * 1000 + ms),
    },
  };
}

function makeRun(rows: any[], summary: any = {}): any {
  const deliveredRows = rows.filter((row) => row.status === 'DELIVERED_TEST');
  const blockedRows = rows.filter((row) => row.status === 'BLOCKED');
  const modelModes: Record<string, number> = {};
  for (const row of deliveredRows) modelModes[row.mode] = (modelModes[row.mode] ?? 0) + 1;
  const advisoryRows = deliveredRows.filter((row) => row.advisory !== null);
  return {
    metrics: {
      sla_ms: 300_000,
      pipeline_ms: summary.pipeline_ms ?? { n: deliveredRows.length, p50: 100, p95: 200 },
      approval_wait_ms: summary.approval_wait_ms ?? { n: 0, p50: null, p95: null },
      total_ms: summary.total_ms ?? { n: deliveredRows.length, p50: 150, p95: 250 },
      sla_breaches: 0,
      pending_over_sla: 0,
      response_count: deliveredRows.length,
      clock_anomalies: 0,
      duplicates: 1,
      dead_letters: 0,
      unresolved_dead_letters: 0,
      extractions: deliveredRows.length,
      schema_valid: deliveredRows.length,
      schema_valid_rate: 1,
      fallbacks: 0,
      fallback_rate: 0,
      model_modes: modelModes,
    },
    blocked: blockedRows.length,
    deliveries: deliveredRows.length,
    rule_matches: deliveredRows.length,
    advisory_matches: advisoryRows.length,
    advisory_count: advisoryRows.length,
    rows,
  };
}

function makeReport(): any {
  const rulesRows = [
    delivered(1, 'QUOTE_REQUEST', 'rules', null, 120),
    blocked(2),
    delivered(3, 'GENERAL_ENQUIRY', 'rules', null, 250),
  ];
  const ollamaRows = [
    delivered(1, 'QUOTE_REQUEST', 'ollama', 'QUOTE_REQUEST', 110),
    blocked(2),
    delivered(3, 'GENERAL_ENQUIRY', 'ollama', 'QUOTE_REQUEST', 240),
  ];
  return {
    recorded_at: '2026-01-02T03:04:05.000Z',
    command: 'make -s benchmark-ollama',
    hardware: { cpu: 'Synthetic CPU', platform: 'test', arch: 'test', ram_gib: 8, node: 'v26.0.0' },
    sample_size: 3,
    synthetic: true,
    model: { name: 'qwen3:4b', digest: DIGEST },
    runs: {
      rules: makeRun(rulesRows, {
        pipeline_ms: { n: 2, p50: 120, p95: 250 },
        approval_wait_ms: { n: 0, p50: null, p95: null },
        total_ms: { n: 2, p50: 180, p95: 300 },
      }),
      ollama: makeRun(ollamaRows, {
        pipeline_ms: { n: 2, p50: 110, p95: 240 },
        approval_wait_ms: { n: 1, p50: 40, p95: 40 },
        total_ms: { n: 2, p50: 250, p95: 400 },
      }),
    },
    delay_scenario: {
      total_ms: { n: 1, p50: 360_010, p95: 360_010 },
      sla_breaches: 1,
    },
  };
}

function plotData(html: string): any {
  const prefix = 'const runs = ';
  const start = html.indexOf(prefix);
  const end = html.indexOf(';\nconst select', start);
  assert.ok(start >= 0 && end > start, 'plot data must be present');
  return JSON.parse(html.slice(start + prefix.length, end).replaceAll('\\u003c', '<'));
}

// Check a token against the text immediately around it in the current
// template, so edits to the surrounding prose do not weaken the assertion.
function assertSubstitution(html: string, token: string, expected: string): void {
  const marker = `@@${token}@@`;
  const index = TEMPLATE.indexOf(marker);
  assert.ok(index >= 0, marker);
  for (let width = 24; width >= 4; width -= 4) {
    const before = TEMPLATE.slice(Math.max(0, index - width), index);
    const after = TEMPLATE.slice(index + marker.length, index + marker.length + width);
    if (before.includes('@') || after.includes('@')) continue;
    assert.ok(html.includes(before + expected + after), `${token} -> ${expected}`);
    return;
  }
  assert.fail(`no clean template context for ${marker}`);
}

test('render substitutes counts, times and the UTC date', () => {
  const html = render(makeReport());
  assert.doesNotMatch(html, /@@[A-Z_]+@@/);
  const expected: Record<string, string> = {
    DATE: '2026-01-02T03:04:05.000Z',
    SAMPLE: '3',
    CPU: 'Synthetic CPU',
    MODEL: 'qwen3:4b',
    DELIVERED: '2',
    BLOCKED: '1',
    DUPLICATES: '1',
    VALID: '2',
    EXTRACTED: '2',
    FALLBACKS: '0',
    MATCHES: '2',
    ADVISORY: '2',
    SLA_BREACHES: '0',
    DEAD: '0',
    DELAY_MS: '360,010',
    DELAY_BREACHES: '1',
  };
  for (const [token, value] of Object.entries(expected)) assertSubstitution(html, token, value);
  assert.ok(html.includes(readFileSync(new URL('../scripts/report/report.css', import.meta.url), 'utf8')));
});

test('the comparison table has the six labelled rows with n, p50 and p95', () => {
  const html = render(makeReport());
  const body = html.slice(html.indexOf('<tbody>') + '<tbody>'.length, html.indexOf('</tbody>'));
  const rows = [...body.matchAll(/<tr>(.*?)<\/tr>/gs)].map((match) => match[1] as string);
  assert.equal(rows.length, 6);
  const labels = [
    'Rules · To draft',
    'Rules · Approval wait',
    'Rules · Total',
    'Local model · To draft',
    'Local model · Approval wait',
    'Local model · Total',
  ];
  rows.forEach((row, index) => {
    const label = labels[index];
    assert.ok(label);
    assert.ok(row.startsWith(`<th scope="row">${label}</th>`), label);
  });
  assert.match(rows[0] as string, /<td>2<\/td><td>120<\/td><td>250<\/td>$/);
  assert.match(rows[1] as string, /<td>0<\/td><td>n\/a<\/td><td>n\/a<\/td>$/);
  assert.match(rows[3] as string, /<td>2<\/td><td>110<\/td><td>240<\/td>$/);
  assert.match(rows[4] as string, /<td>1<\/td><td>40<\/td><td>40<\/td>$/);
});

test('the mode switch and the delivered-row plot data are present', () => {
  const html = render(makeReport());
  assert.match(html, /<select id="mode"><option value="ollama">Local model<\/option><option value="rules">Rules only<\/option><\/select>/);

  const data = plotData(html);
  assert.deepEqual(data.rules, [
    { index: 1, expected: 'QUOTE_REQUEST', ms: 120 },
    { index: 3, expected: 'GENERAL_ENQUIRY', ms: 250 },
  ]);
  assert.deepEqual(data.ollama, [
    { index: 1, expected: 'QUOTE_REQUEST', ms: 110 },
    { index: 3, expected: 'GENERAL_ENQUIRY', ms: 240 },
  ]);
});

test('render rejects reports that are not a real-model, synthetic run', () => {
  const cases: Array<[string, (report: any) => void, RegExp]> = [
    ['synthetic', (report) => { report.synthetic = false; }, /synthetic/],
    ['model', (report) => { report.model = null; }, /model/],
    ['model name', (report) => { report.model.name = ''; }, /model\.name/],
    ['digest', (report) => { report.model.digest = 'not-a-digest'; }, /digest/],
    ['ollama run', (report) => { delete report.runs.ollama; }, /ollama/],
    ['advisory count', (report) => { report.runs.ollama.advisory_count = 0; }, /advisory/],
    ['model mode', (report) => { report.runs.ollama.metrics.model_modes = { fallback: 2 }; }, /model_modes/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeReport();
    mutate(report);
    assert.throws(() => render(report), pattern, name);
  }
});

test('render rejects counts that disagree with the rows', () => {
  const cases: Array<[string, (report: any) => void]> = [
    ['sample size', (report) => { report.sample_size = 4; }],
    ['deliveries', (report) => { report.runs.ollama.deliveries = 1; }],
    ['blocked', (report) => { report.runs.ollama.blocked = 0; }],
    ['extractions', (report) => { report.runs.ollama.metrics.extractions = 1; }],
    ['advisory', (report) => { report.runs.ollama.advisory_count = 1; }],
    ['mode count', (report) => { report.runs.ollama.metrics.model_modes.ollama = 1; }],
    ['total samples', (report) => { report.runs.ollama.metrics.total_ms.n = 1; }],
  ];
  for (const [name, mutate] of cases) {
    const report = makeReport();
    mutate(report);
    assert.throws(() => render(report), /metrics page: /, name);
  }
});

test('render rejects missing, invalid and negative row times', () => {
  const cases: Array<[string, (report: any) => void, RegExp]> = [
    ['missing', (report) => { report.runs.ollama.rows[0].timeline.first_response_recorded_at = null; }, /time/],
    ['invalid', (report) => { report.runs.ollama.rows[0].timeline.first_response_recorded_at = 'soon'; }, /time/],
    ['negative', (report) => { report.runs.ollama.rows[0].timeline.first_response_recorded_at = '2025-12-31T23:59:59.000Z'; }, /precedes/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeReport();
    mutate(report);
    assert.throws(() => render(report), pattern, name);
  }
});

test('render rejects invalid row labels', () => {
  for (const mutate of [
    (report: any) => { report.runs.ollama.rows[0].expected = '<script>'; },
    (report: any) => { report.runs.ollama.rows[0].advisory = 'Bad Label'; },
    (report: any) => { report.runs.ollama.rows[0].mode = 'Ollama Mode'; },
  ]) {
    const report = makeReport();
    mutate(report);
    assert.throws(() => render(report), /label|mode/);
  }
});

test('render escapes report text instead of emitting markup', () => {
  const report = makeReport();
  report.hardware.cpu = '<script>alert(1)</script>';
  report.model.name = '<img src=x onerror=alert(1)>';
  const html = render(report);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('importing the module has no side effects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir07-page-import-'));
  try {
    const url = pathToFileURL(SCRIPT).href;
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import { render } from ${JSON.stringify(url)}; if (typeof render !== 'function') process.exit(2);`],
      { cwd: dir, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI generates the page, checks it byte for byte and rejects other arguments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir07-page-cli-'));
  try {
    const docs = join(dir, 'docs');
    mkdirSync(docs);
    const report = makeReport();
    writeFileSync(join(docs, 'benchmark.json'), JSON.stringify(report));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', timeout: 15_000 });

    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(docs).sort(), ['benchmark.json', 'metrics.html']);
    const pagePath = join(docs, 'metrics.html');
    assert.equal(readFileSync(pagePath, 'utf8'), render(report));

    result = run('--check');
    assert.equal(result.status, 0, result.stderr);

    writeFileSync(pagePath, `${readFileSync(pagePath, 'utf8')}\n`);
    result = run('--check');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /stale/);

    rmSync(pagePath);
    result = run('--check');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /metrics\.html.*missing|missing.*metrics\.html/);

    rmSync(join(docs, 'benchmark.json'));
    result = run('--check');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /benchmark\.json/);

    result = run('--bogus<script>');
    assert.notEqual(result.status, 0);
    assert.ok(!result.stderr.includes('--bogus'));
    assert.ok(!result.stderr.includes('<script>'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
