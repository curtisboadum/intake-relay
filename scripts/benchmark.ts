// IR-07 B: reproducible benchmark runner. The default run is deterministic
// rules-only and offline. --ollama additionally measures the real local model,
// but only with ALLOW_REAL_MODEL=1 outside CI. JSON goes to stdout; nothing is
// written to disk, so `make -s benchmark > docs/benchmark.json` is safe.
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { createRelay } from '../src/state.ts';
import { buildMetrics, readTimeline } from '../src/metrics.ts';
import type { Metrics } from '../src/metrics.ts';
import { OLLAMA_MODEL } from '../src/adapters/ollama.ts';
import { benchmarkSamples } from './benchmark_samples.ts';

const SLA_MS = 300_000;

interface Row {
  index: number;
  expected: string;
  status: string;
  mode: string | null;
  rule: string | null;
  advisory: string | null;
  schema_ok: boolean | null;
  fallback_reason: string | null;
  timeline: Record<string, string | null>;
}

interface Run {
  metrics: Metrics;
  blocked: number;
  deliveries: number;
  rule_matches: number;
  advisory_matches: number;
  advisory_count: number;
  rows: Row[];
}

type Sample = { envelope: any; expected: string };

async function modelDigest(): Promise<string> {
  const response = await fetch('http://127.0.0.1:11434/api/tags', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Failed to fetch models');
  const body = await response.json();
  const d = body.models.find((m: any) => m.name === OLLAMA_MODEL)?.digest;
  if (typeof d !== 'string' || !/^[0-9a-f]{64}$/.test(d)) throw new Error('Missing local model digest');
  return d;
}

function hardware(): { cpu: string; platform: string; arch: string; ram_gib: number; node: string } {
  return {
    cpu: os.cpus()[0]?.model ?? 'unknown',
    platform: os.platform(),
    arch: os.arch(),
    ram_gib: Math.round(os.totalmem() / 1024 ** 3),
    node: process.version,
  };
}

function timelineFor(db: DatabaseSync, intakeId: string): Record<string, string | null> {
  const row = readTimeline(db).find((entry) => entry.intake_id === intakeId);
  if (!row) throw new Error('timeline missing');
  const { intake_id, ...timeline } = row;
  return timeline;
}

async function measure(mode: 'rules' | 'ollama', allowRealModel: boolean): Promise<Run> {
  const samples = benchmarkSamples();
  const relay = createRelay({
    extractOptions: { mode, allowRealModel, timeoutMs: 60_000 },
  });
  const rows: Row[] = [];
  let blocked = 0;
  let deliveries = 0;
  let ruleMatches = 0;
  let advisoryMatches = 0;
  let advisoryCount = 0;

  try {
    const first = samples[0];
    if (!first) throw new Error('no samples');
    const firstEnvelope = structuredClone(first.envelope);

    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index] as Sample;
      const received = await relay.receiveAsync(sample.envelope);

      if (received.status === 'BLOCKED') {
        if (received.reason_code !== 'SPAM') throw new Error('unexpected blocked intake');
        blocked += 1;
        rows.push({
          index: index + 1,
          expected: sample.expected,
          status: received.status,
          mode: null,
          rule: null,
          advisory: null,
          schema_ok: null,
          fallback_reason: null,
          timeline: timelineFor(relay.db, received.intake_id),
        });
        continue;
      }

      if (received.status === 'AWAITING_APPROVAL') {
        if (!received.approval_token) throw new Error('approval token missing');
        const decided = relay.decide(received.intake_id, received.approval_token, 'approved');
        if (!decided.ok) throw new Error(`approval failed: ${decided.reason_code ?? decided.status}`);
      } else if (received.status !== 'DELIVERY_QUEUED') {
        throw new Error(`unexpected intake status: ${received.status}`);
      }

      const delivered = relay.deliver(received.intake_id);
      if (!delivered.ok || delivered.status !== 'DELIVERED_TEST' || delivered.attempts !== 1) {
        throw new Error(`delivery failed: ${delivered.status} attempts=${delivered.attempts}`);
      }
      deliveries += 1;

      const extraction = relay.db
        .prepare(
          'SELECT classification, reported_classification, model_mode, schema_ok, fallback_reason FROM extractions WHERE intake_id = ?',
        )
        .get(received.intake_id) as any;
      if (!extraction) throw new Error('extraction missing');

      const actualMode = String(extraction.model_mode);
      const rule = String(extraction.classification);
      const advisory =
        actualMode === 'ollama' && extraction.reported_classification !== null
          ? String(extraction.reported_classification)
          : null;
      if (rule === sample.expected) ruleMatches += 1;
      if (advisory !== null) {
        advisoryCount += 1;
        if (advisory === sample.expected) advisoryMatches += 1;
      }

      rows.push({
        index: index + 1,
        expected: sample.expected,
        status: delivered.status,
        mode: actualMode,
        rule,
        advisory,
        schema_ok: Number(extraction.schema_ok) === 1,
        fallback_reason:
          extraction.fallback_reason === null ? null : String(extraction.fallback_reason),
        timeline: timelineFor(relay.db, received.intake_id),
      });
    }

    const duplicate = relay.receive(firstEnvelope);
    if (!duplicate.duplicate) throw new Error('expected a duplicate intake');
    const metrics = buildMetrics(relay.db);
    if (metrics.duplicates !== 1) throw new Error('duplicate metric mismatch');
    if (deliveries !== samples.length - blocked) throw new Error('delivery count mismatch');

    return {
      metrics,
      blocked,
      deliveries,
      rule_matches: ruleMatches,
      advisory_matches: advisoryMatches,
      advisory_count: advisoryCount,
      rows,
    };
  } finally {
    relay.close();
  }
}

async function delayScenario(samples: Sample[]): Promise<Metrics> {
  let nowMs = Date.now();
  const relay = createRelay({ now: () => nowMs });
  try {
    const sample = samples.find((entry) => entry.expected === 'QUOTE_REQUEST');
    if (!sample) throw new Error('quote sample missing');
    const received = await relay.receiveAsync(sample.envelope);
    if (received.status !== 'AWAITING_APPROVAL' || !received.approval_token) {
      throw new Error('quote sample was not gated');
    }
    nowMs += 360_000;
    const decided = relay.decide(received.intake_id, received.approval_token, 'approved');
    if (!decided.ok) throw new Error('delay approval failed');
    const delivered = relay.deliver(received.intake_id);
    if (!delivered.ok || delivered.status !== 'DELIVERED_TEST') throw new Error('delay delivery failed');

    const metrics = buildMetrics(relay.db, SLA_MS, nowMs);
    if (metrics.sla_breaches !== 1) throw new Error('expected exactly one SLA breach');
    if (buildMetrics(relay.db, 360_000, nowMs).sla_breaches !== 0) {
      throw new Error('SLA boundary is not strict');
    }
    return metrics;
  } finally {
    relay.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let ollamaFlags = 0;
  let simulateFlags = 0;
  for (const arg of args) {
    if (arg === '--ollama') ollamaFlags += 1;
    else if (arg === '--simulate-unavailable') simulateFlags += 1;
    else {
      console.error('benchmark: unknown argument');
      process.exitCode = 1;
      return;
    }
  }
  if (ollamaFlags > 1 || simulateFlags > 1 || (ollamaFlags > 0 && simulateFlags > 0)) {
    console.error('benchmark: choose exactly one mode: --ollama or --simulate-unavailable');
    process.exitCode = 1;
    return;
  }
  const withOllama = ollamaFlags === 1;
  const simulated = simulateFlags === 1;
  const ci = Boolean(process.env.CI);
  if (withOllama && (ci || process.env.ALLOW_REAL_MODEL !== '1')) {
    console.error(
      ci
        ? 'benchmark: --ollama is not available under CI'
        : 'benchmark: --ollama requires ALLOW_REAL_MODEL=1',
    );
    process.exitCode = 1;
    return;
  }
  const realModel = withOllama;

  let digest: string | null = null;
  if (realModel) digest = await modelDigest();

  const runs: { rules: Run; ollama?: Run } = { rules: await measure('rules', false) };
  if (withOllama) runs.ollama = await measure('ollama', true);
  if (simulated) runs.ollama = await measure('ollama', false);

  if (realModel) {
    const after = await modelDigest();
    if (after !== digest) throw new Error('model digest changed during benchmark');
    if ((runs.ollama?.advisory_count ?? 0) === 0) {
      throw new Error('--ollama produced no real model successes');
    }
  }

  const output = {
    recorded_at: new Date().toISOString(),
    command: realModel
      ? 'make -s benchmark-ollama'
      : simulated
        ? 'node scripts/benchmark.ts --simulate-unavailable'
        : 'make -s benchmark',
    hardware: hardware(),
    sample_size: benchmarkSamples().length,
    synthetic: true,
    model: digest === null ? null : { name: OLLAMA_MODEL, digest },
    runs,
    delay_scenario: await delayScenario(benchmarkSamples()),
  };
  console.log(JSON.stringify(output, null, 2));
}

void main().catch((error: unknown) => {
  console.error(`benchmark: ${error instanceof Error ? error.message : 'failed'}`);
  process.exitCode = 1;
});
