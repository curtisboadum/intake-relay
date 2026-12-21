// IR-07 C: render the static operator metrics page from a benchmark report.
// The module only reads its own templates at render time and never touches the
// network. The CLI reads docs/benchmark.json and writes docs/metrics.html, or
// byte-compares the existing page with --check.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TEMPLATE_URL = new URL('./report/metrics.html', import.meta.url);
const CSS_URL = new URL('./report/report.css', import.meta.url);
const PLOT_URL = new URL('./report/plot.js.in', import.meta.url);

const TOKENS = [
  'DATE', 'SAMPLE', 'CPU', 'MODEL', 'DELIVERED', 'BLOCKED', 'DUPLICATES',
  'VALID', 'EXTRACTED', 'FALLBACKS', 'MATCHES', 'ADVISORY', 'SLA_BREACHES',
  'DEAD', 'DELAY_MS', 'DELAY_BREACHES', 'TABLE', 'CSS', 'PLOT',
];

const LABEL = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODE = /^[a-z][a-z0-9_]{0,31}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T/;
const DIGEST = /^[0-9a-f]{64}$/;

function fail(message) {
  throw new Error(`metrics page: ${message}`);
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

function millis(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${label} must be a non-negative finite number`);
  }
  return value;
}

function summary(value, label) {
  const data = record(value, label);
  const n = count(data.n, `${label}.n`);
  if (n === 0) {
    if (data.p50 !== null || data.p95 !== null) fail(`${label} has percentiles without samples`);
    return { n, p50: null, p95: null };
  }
  const p50 = millis(data.p50, `${label}.p50`);
  const p95 = millis(data.p95, `${label}.p95`);
  if (p50 > p95) fail(`${label} percentiles are out of order`);
  return { n, p50, p95 };
}

function time(value, label) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) fail(`${label} is missing or invalid`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${label} is missing or invalid`);
  return parsed;
}

function label(value, what) {
  if (typeof value !== 'string' || !LABEL.test(value)) fail(`${what} label is invalid`);
  return value;
}

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function display(value) {
  if (value === null) return 'n/a';
  const [whole, fraction] = String(value).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

function readAsset(url, label) {
  try {
    return readFileSync(url, 'utf8');
  } catch {
    return fail(`cannot read ${label}`);
  }
}

function occurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function validateRows(run, sampleSize, name) {
  if (!Array.isArray(run.rows)) fail(`${name}.rows is missing`);
  if (run.rows.length !== sampleSize) fail(`${name}.rows does not match sample_size`);
  const seen = new Set();
  const delivered = [];
  let blocked = 0;

  for (const raw of run.rows) {
    const row = record(raw, `${name} row`);
    const index = count(row.index, `${name} row index`);
    if (index === 0) fail(`${name} row index must be positive`);
    if (seen.has(index)) fail(`${name} row index is repeated`);
    seen.add(index);
    label(row.expected, `${name} row ${index} expected`);

    if (row.status === 'BLOCKED') {
      blocked += 1;
      if (
        row.mode !== null || row.rule !== null || row.advisory !== null ||
        row.schema_ok !== null || row.fallback_reason !== null
      ) {
        fail(`${name} blocked row ${index} has model fields`);
      }
      continue;
    }

    if (row.status !== 'DELIVERED_TEST') fail(`${name} row ${index} status is invalid`);
    if (typeof row.mode !== 'string' || !MODE.test(row.mode)) {
      fail(`${name} row ${index} mode is invalid`);
    }
    label(row.rule, `${name} row ${index} rule`);
    if (row.advisory !== null) label(row.advisory, `${name} row ${index} advisory`);
    if (typeof row.schema_ok !== 'boolean') fail(`${name} row ${index} schema_ok is invalid`);
    if (row.fallback_reason !== null && typeof row.fallback_reason !== 'string') {
      fail(`${name} row ${index} fallback_reason is invalid`);
    }

    const timeline = record(row.timeline, `${name} row ${index} timeline`);
    const received = time(timeline.received_at, `${name} row ${index} received time`);
    const responded = time(timeline.first_response_recorded_at, `${name} row ${index} first response time`);
    const ms = responded - received;
    if (ms < 0) fail(`${name} row ${index} first response precedes receipt`);
    delivered.push({ index, expected: row.expected, ms, mode: row.mode, advisory: row.advisory });
  }

  return { blocked, delivered };
}

function validateRun(value, sampleSize, name) {
  const run = record(value, `${name} run`);
  const metrics = record(run.metrics, `${name} metrics`);
  const deliveries = count(run.deliveries, `${name} deliveries`);
  const blocked = count(run.blocked, `${name} blocked`);
  const advisoryCount = count(run.advisory_count, `${name} advisory_count`);
  const advisoryMatches = count(run.advisory_matches, `${name} advisory_matches`);
  count(run.rule_matches, `${name} rule_matches`);

  const pipeline = summary(metrics.pipeline_ms, `${name} pipeline_ms`);
  const approval = summary(metrics.approval_wait_ms, `${name} approval_wait_ms`);
  const total = summary(metrics.total_ms, `${name} total_ms`);
  const slaBreaches = count(metrics.sla_breaches, `${name} sla_breaches`);
  count(metrics.pending_over_sla, `${name} pending_over_sla`);
  const responseCount = count(metrics.response_count, `${name} response_count`);
  count(metrics.clock_anomalies, `${name} clock_anomalies`);
  count(metrics.duplicates, `${name} duplicates`);
  count(metrics.dead_letters, `${name} dead_letters`);
  count(metrics.unresolved_dead_letters, `${name} unresolved_dead_letters`);
  const extractions = count(metrics.extractions, `${name} extractions`);
  const schemaValid = count(metrics.schema_valid, `${name} schema_valid`);
  const fallbacks = count(metrics.fallbacks, `${name} fallbacks`);
  record(metrics.model_modes, `${name} model_modes`);

  const rows = validateRows(run, sampleSize, name);
  if (blocked !== rows.blocked) fail(`${name} blocked count does not match rows`);
  if (deliveries !== rows.delivered.length) fail(`${name} deliveries count does not match rows`);
  if (deliveries + blocked !== sampleSize) fail(`${name} row statuses do not match sample_size`);
  if (responseCount !== deliveries) fail(`${name} response_count does not match deliveries`);
  if (total.n !== deliveries) fail(`${name} total_ms samples do not match deliveries`);
  if (pipeline.n > deliveries) fail(`${name} pipeline_ms has more samples than deliveries`);
  if (approval.n > deliveries) fail(`${name} approval_wait_ms has more samples than deliveries`);
  if (slaBreaches > total.n) fail(`${name} sla_breaches exceeds total samples`);
  if (extractions !== deliveries) fail(`${name} extractions do not match deliveries`);
  if (schemaValid > extractions) fail(`${name} schema_valid exceeds extractions`);
  if (fallbacks > extractions) fail(`${name} fallbacks exceeds extractions`);

  const advisoryRows = rows.delivered.filter((row) => row.advisory !== null);
  if (advisoryCount !== advisoryRows.length) fail(`${name} advisory_count does not match rows`);
  if (advisoryMatches > advisoryCount) fail(`${name} advisory_matches exceeds advisory_count`);
  for (const row of advisoryRows) {
    if (row.mode !== 'ollama') fail(`${name} row ${row.index} has an advisory without model mode`);
  }

  const fromRows = {};
  for (const row of rows.delivered) fromRows[row.mode] = (fromRows[row.mode] ?? 0) + 1;
  const declared = metrics.model_modes;
  const declaredKeys = Object.keys(declared).sort();
  const rowKeys = Object.keys(fromRows).sort();
  if (declaredKeys.join(',') !== rowKeys.join(',')) fail(`${name} model_modes do not match rows`);
  for (const key of declaredKeys) {
    const n = count(declared[key], `${name} model_modes entry`);
    if (n === 0 || n !== fromRows[key]) fail(`${name} model_modes do not match rows`);
  }

  return {
    run,
    metrics,
    deliveries,
    blocked,
    advisoryCount,
    advisoryMatches,
    modelModes: fromRows,
    delivered: rows.delivered,
  };
}

function validateDelay(value) {
  const delay = record(value, 'delay_scenario');
  const total = summary(delay.total_ms, 'delay_scenario.total_ms');
  if (total.n === 0 || total.p50 === null) fail('delay_scenario.total_ms has no samples');
  const breaches = count(delay.sla_breaches, 'delay_scenario.sla_breaches');
  if (breaches > total.n) fail('delay_scenario.sla_breaches exceeds total samples');
  return { totalP50: total.p50, breaches };
}

function tableRow(name, values) {
  return `<tr><th scope="row">${name}</th><td>${values.n}</td><td>${display(values.p50)}</td><td>${display(values.p95)}</td></tr>`;
}

function plotRows(rows) {
  return rows.map((row) => ({ index: row.index, expected: row.expected, ms: row.ms }));
}

export function render(report) {
  const data = record(report, 'report');
  if (data.synthetic !== true) fail('report is not synthetic');
  const recordedAt = time(data.recorded_at, 'recorded_at');
  const sampleSize = count(data.sample_size, 'sample_size');
  if (sampleSize === 0) fail('sample_size must be positive');

  const hardware = record(data.hardware, 'hardware');
  const cpu = text(hardware.cpu, 'hardware.cpu');

  const model = record(data.model, 'model');
  const modelName = text(model.name, 'model.name');
  if (typeof model.digest !== 'string' || !DIGEST.test(model.digest)) fail('model.digest is invalid');

  const runs = record(data.runs, 'runs');
  const rules = validateRun(runs.rules, sampleSize, 'rules');
  const ollama = validateRun(runs.ollama, sampleSize, 'ollama');
  if (ollama.advisoryCount === 0) fail('ollama run has no advisory results');
  if ((ollama.modelModes.ollama ?? 0) === 0) fail('ollama run has no model mode successes');

  const delay = validateDelay(data.delay_scenario);

  const template = readAsset(TEMPLATE_URL, 'metrics template');
  const css = readAsset(CSS_URL, 'report stylesheet');
  const plotTemplate = readAsset(PLOT_URL, 'plot script');
  if (occurrences(plotTemplate, '@@DATA@@') !== 1) fail('plot template must contain @@DATA@@ exactly once');

  const plotJson = JSON.stringify({
    rules: plotRows(rules.delivered),
    ollama: plotRows(ollama.delivered),
  }).replaceAll('<', '\\u003c');

  const values = {
    DATE: escapeHtml(new Date(recordedAt).toISOString()),
    SAMPLE: String(sampleSize),
    CPU: escapeHtml(cpu),
    MODEL: escapeHtml(modelName),
    DELIVERED: String(ollama.deliveries),
    BLOCKED: String(ollama.blocked),
    DUPLICATES: String(ollama.metrics.duplicates),
    VALID: String(ollama.metrics.schema_valid),
    EXTRACTED: String(ollama.metrics.extractions),
    FALLBACKS: String(ollama.metrics.fallbacks),
    MATCHES: String(ollama.advisoryMatches),
    ADVISORY: String(ollama.advisoryCount),
    SLA_BREACHES: String(ollama.metrics.sla_breaches),
    DEAD: String(ollama.metrics.dead_letters),
    DELAY_MS: display(delay.totalP50),
    DELAY_BREACHES: String(delay.breaches),
    TABLE: [
      tableRow('Rules · To draft', rules.metrics.pipeline_ms),
      tableRow('Rules · Approval wait', rules.metrics.approval_wait_ms),
      tableRow('Rules · Total', rules.metrics.total_ms),
      tableRow('Local model · To draft', ollama.metrics.pipeline_ms),
      tableRow('Local model · Approval wait', ollama.metrics.approval_wait_ms),
      tableRow('Local model · Total', ollama.metrics.total_ms),
    ].join('\n'),
    CSS: css,
    PLOT: plotTemplate.split('@@DATA@@').join(plotJson),
  };

  // Validate the token contract before substituting so a value can never be
  // mistaken for a template placeholder.
  for (const token of TOKENS) {
    const marker = `@@${token}@@`;
    if (occurrences(template, marker) !== 1) fail(`template must contain ${marker} exactly once`);
  }
  let output = template;
  for (const token of TOKENS) {
    output = output.split(`@@${token}@@`).join(values[token]);
  }
  if (/@@[A-Z_]+@@/.test(output)) fail('template contains an unknown token');
  return output;
}

function readJson(path, label) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return fail(`${label} is missing`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fail(`${label} is not valid JSON`);
  }
}

function generate() {
  const report = readJson(resolve('docs/benchmark.json'), 'docs/benchmark.json');
  const html = render(report);
  try {
    writeFileSync(resolve('docs/metrics.html'), html, 'utf8');
  } catch {
    fail('cannot write docs/metrics.html');
  }
}

function check() {
  const report = readJson(resolve('docs/benchmark.json'), 'docs/benchmark.json');
  const expected = Buffer.from(render(report), 'utf8');
  let actual;
  try {
    actual = readFileSync(resolve('docs/metrics.html'));
  } catch {
    return fail('docs/metrics.html is missing');
  }
  if (!expected.equals(actual)) fail('docs/metrics.html is stale');
}

function main(argv) {
  if (argv.length === 0) {
    generate();
    return;
  }
  if (argv.length === 1 && argv[0] === '--check') {
    check();
    return;
  }
  console.error('metrics_page: unknown argument');
  process.exitCode = 1;
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'metrics_page: failed');
    process.exitCode = 1;
  }
}
