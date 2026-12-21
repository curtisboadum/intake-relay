// IR-07 B: the benchmark runner is exercised as a real child process. The
// test reads only JSON from stdout and never writes to docs/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpus, arch, platform, totalmem } from 'node:os';

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
  }
  return spawnSync(process.execPath, ['scripts/benchmark.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15000,
    env: childEnv as NodeJS.ProcessEnv,
  });
}

function runJson(args: string[], env: Record<string, string | undefined> = {}): any {
  const result = run(args, env);
  assert.equal(result.status, 0, result.stderr);
  const text = result.stdout.trim();
  assert.ok(text.startsWith('{'), 'stdout must be JSON only');
  return JSON.parse(text);
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ROW_KEYS = [
  'index', 'expected', 'status', 'mode', 'rule', 'advisory', 'schema_ok', 'fallback_reason', 'timeline',
];
const TIMELINE_KEYS = [
  'received_at', 'validated_at', 'extracted_at', 'drafted_at',
  'approval_requested_at', 'approved_at', 'first_response_recorded_at',
];

function checkPercentiles(summary: any): void {
  assert.equal(typeof summary.n, 'number');
  if (summary.n === 0) {
    assert.equal(summary.p50, null);
    assert.equal(summary.p95, null);
    return;
  }
  assert.equal(typeof summary.p50, 'number');
  assert.equal(typeof summary.p95, 'number');
  assert.ok(summary.p50 <= summary.p95);
}

test('default benchmark is deterministic, offline and reports one measured rules run', () => {
  const data = runJson([], { ALLOW_REAL_MODEL: undefined, CI: undefined });
  assert.match(data.recorded_at, ISO);
  assert.ok(Math.abs(Date.now() - Date.parse(data.recorded_at)) < 60_000);
  assert.equal(data.command, 'make -s benchmark');
  assert.equal(data.sample_size, 21);
  assert.equal(data.synthetic, true);
  assert.equal(data.model, null);
  assert.deepEqual(Object.keys(data.runs), ['rules']);

  assert.equal(data.hardware.cpu, cpus()[0]?.model);
  assert.equal(data.hardware.platform, platform());
  assert.equal(data.hardware.arch, arch());
  assert.equal(data.hardware.ram_gib, Math.round(totalmem() / 1024 ** 3));
  assert.equal(data.hardware.node, process.version);

  const run = data.runs.rules;
  assert.equal(run.blocked, 3);
  assert.equal(run.deliveries, 18);
  assert.equal(run.rule_matches, 18);
  assert.equal(run.advisory_matches, 0);
  assert.equal(run.advisory_count, 0);
  assert.equal(run.rows.length, 21);
  assert.deepEqual(run.rows.map((row: any) => row.index), Array.from({ length: 21 }, (_, i) => i + 1));
  assert.equal(run.rows.filter((row: any) => row.status === 'BLOCKED').length, 3);

  for (const row of run.rows) {
    assert.deepEqual(Object.keys(row), ROW_KEYS);
    assert.deepEqual(Object.keys(row.timeline), TIMELINE_KEYS);
    for (const value of Object.values(row.timeline)) {
      assert.ok(value === null || (typeof value === 'string' && ISO.test(value)));
    }
    if (row.status === 'BLOCKED') {
      assert.equal(row.mode, null);
      assert.equal(row.rule, null);
      assert.equal(row.advisory, null);
      assert.equal(row.schema_ok, null);
      assert.equal(row.fallback_reason, null);
    } else {
      assert.equal(row.status, 'DELIVERED_TEST');
      assert.equal(row.mode, 'rules');
      assert.equal(row.rule, row.expected);
      assert.equal(row.advisory, null);
      assert.equal(row.schema_ok, true);
      assert.equal(row.fallback_reason, null);
    }
  }

  const metrics = run.metrics;
  assert.equal(metrics.sla_ms, 300_000);
  assert.equal(metrics.duplicates, 1);
  assert.equal(metrics.response_count, 18);
  assert.equal(metrics.pending_over_sla, 0);
  assert.equal(metrics.sla_breaches, 0);
  assert.equal(metrics.dead_letters, 0);
  assert.equal(metrics.extractions, 18);
  assert.equal(metrics.schema_valid, 18);
  assert.equal(metrics.fallbacks, 0);
  assert.deepEqual(metrics.model_modes, { rules: 18 });
  assert.equal(metrics.pipeline_ms.n, 18);
  assert.equal(metrics.total_ms.n, 18);
  checkPercentiles(metrics.pipeline_ms);
  checkPercentiles(metrics.approval_wait_ms);
  checkPercentiles(metrics.total_ms);

  assert.equal(data.delay_scenario.sla_ms, 300_000);
  assert.equal(data.delay_scenario.sla_breaches, 1);
  assert.equal(data.delay_scenario.total_ms.n, 1);
  assert.ok((data.delay_scenario.total_ms.p95 ?? 0) > 300_000);
  checkPercentiles(data.delay_scenario.approval_wait_ms);

  const text = JSON.stringify(data);
  for (const forbidden of ['@example.test', '+4477', 'int_', 'evt-bench', 'approval_token', process.cwd()]) {
    assert.ok(!text.includes(forbidden), `output must not contain ${forbidden}`);
  }
});

test('--ollama under CI is rejected even with ALLOW_REAL_MODEL=1', () => {
  const result = run(['--ollama'], { CI: '1', ALLOW_REAL_MODEL: '1' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), '');
  assert.match(result.stderr, /--ollama/);
});

test('--simulate-unavailable measures ollama mode with the model explicitly disabled', () => {
  const data = runJson(['--simulate-unavailable'], { CI: '1', ALLOW_REAL_MODEL: '1' });
  assert.equal(data.command, 'node scripts/benchmark.ts --simulate-unavailable');
  assert.equal(data.model, null);
  const run = data.runs.ollama;
  assert.ok(run);
  assert.equal(run.blocked, 3);
  assert.equal(run.deliveries, 18);
  assert.equal(run.advisory_count, 0);
  assert.equal(run.advisory_matches, 0);
  assert.equal(run.metrics.fallbacks, 18);
  assert.deepEqual(run.metrics.model_modes, { fallback: 18 });
  for (const row of run.rows) {
    if (row.status === 'BLOCKED') continue;
    assert.equal(row.mode, 'fallback');
    assert.equal(row.advisory, null);
    assert.equal(row.schema_ok, false);
    assert.equal(row.fallback_reason, 'real_model_disabled');
  }

  // The same explicit simulation outside CI ignores an available opt-in.
  const outsideCi = runJson(['--simulate-unavailable'], { CI: undefined, ALLOW_REAL_MODEL: '1' });
  assert.equal(outsideCi.model, null);
  assert.equal(outsideCi.runs.ollama.advisory_count, 0);
  assert.equal(outsideCi.runs.ollama.metrics.fallbacks, 18);
  for (const row of outsideCi.runs.ollama.rows) {
    if (row.status === 'BLOCKED') continue;
    assert.equal(row.mode, 'fallback');
    assert.equal(row.fallback_reason, 'real_model_disabled');
  }
});

test('--ollama without the environment opt-in fails before any model call', () => {
  const result = run(['--ollama'], { ALLOW_REAL_MODEL: undefined, CI: undefined });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /ALLOW_REAL_MODEL/);
});

test('unknown flags are rejected without echoing the input', () => {
  const result = run(['--bogus-<script>'], { ALLOW_REAL_MODEL: undefined, CI: undefined });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /unknown argument/);
  assert.ok(!result.stderr.includes('--bogus'));
  assert.ok(!result.stderr.includes('<script>'));
});

test('multiple or conflicting flags are rejected', () => {
  for (const args of [
    ['--ollama', '--ollama'],
    ['--simulate-unavailable', '--simulate-unavailable'],
    ['--ollama', '--simulate-unavailable'],
  ]) {
    const result = run(args, { ALLOW_REAL_MODEL: undefined, CI: undefined });
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /exactly one mode/);
  }
});
