// IR-07 A: aggregate operator metrics from durable SQLite state and events.
// The response is JSON-safe aggregate data only: no identifiers or input values.
import type { DatabaseSync } from 'node:sqlite';

export interface DurationSummary {
  n: number;
  p50: number | null;
  p95: number | null;
}

export interface TimelineRow {
  intake_id: string;
  received_at: string | null;
  validated_at: string | null;
  extracted_at: string | null;
  drafted_at: string | null;
  approval_requested_at: string | null;
  approved_at: string | null;
  first_response_recorded_at: string | null;
}

export interface Metrics {
  sla_ms: number;
  pipeline_ms: DurationSummary;
  approval_wait_ms: DurationSummary;
  total_ms: DurationSummary;
  sla_breaches: number;
  pending_over_sla: number;
  response_count: number;
  clock_anomalies: number;
  duplicates: number;
  dead_letters: number;
  unresolved_dead_letters: number;
  extractions: number;
  schema_valid: number;
  schema_valid_rate: number | null;
  fallbacks: number;
  fallback_rate: number | null;
  model_modes: Record<string, number>;
}

const CLOSED_STATES = ['DELIVERED_TEST', 'SMTP_ACCEPTED', 'REJECTED', 'DEAD_LETTER', 'BLOCKED', 'DUPLICATE'] as const;

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function millisBetween(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null;
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return to - from;
}

function summary(values: number[]): DurationSummary {
  const n = values.length;
  if (n === 0) return { n: 0, p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = (percent: number): number => {
    const index = Math.min(n - 1, Math.max(0, Math.ceil(percent * n) - 1));
    return sorted[index] as number;
  };
  return { n, p50: nearestRank(0.5), p95: nearestRank(0.95) };
}

function count(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

// One row per intake, one SQL statement, no per-intake queries.
export function readTimeline(db: DatabaseSync): TimelineRow[] {
  const rows = db.prepare(`
    SELECT
      i.intake_id AS intake_id,
      i.received_at AS received_at,
      MIN(CASE WHEN a.action = 'validation.passed' THEN a.created_at END) AS validated_at,
      MIN(CASE WHEN a.action = 'extraction.completed' THEN a.created_at END) AS extracted_at,
      d.created_at AS drafted_at,
      MIN(CASE WHEN a.action = 'approval.requested' THEN a.created_at END) AS approval_requested_at,
      MIN(CASE WHEN a.action = 'approval.approved' THEN a.created_at END) AS approved_at,
      MIN(CASE WHEN a.action IN ('delivery.succeeded', 'smtp.accepted') THEN a.created_at END) AS first_response_recorded_at
    FROM intake_events i
    LEFT JOIN audit_log a ON a.intake_id = i.intake_id
    LEFT JOIN drafts d ON d.intake_id = i.intake_id
    GROUP BY i.intake_id, i.received_at, d.created_at
    ORDER BY i.received_at, i.intake_id
  `).all() as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    intake_id: String(row.intake_id),
    received_at: isoOrNull(row.received_at),
    validated_at: isoOrNull(row.validated_at),
    extracted_at: isoOrNull(row.extracted_at),
    drafted_at: isoOrNull(row.drafted_at),
    approval_requested_at: isoOrNull(row.approval_requested_at),
    approved_at: isoOrNull(row.approved_at),
    first_response_recorded_at: isoOrNull(row.first_response_recorded_at),
  }));
}

export function buildMetrics(db: DatabaseSync, sla_ms = 300_000, nowMs = Date.now()): Metrics {
  if (typeof sla_ms !== 'number' || !Number.isFinite(sla_ms) || sla_ms <= 0) {
    throw new RangeError('sla_ms must be a positive finite number');
  }

  const timeline = readTimeline(db);
  const pipeline: number[] = [];
  const approvalWait: number[] = [];
  const total: number[] = [];
  const responded = new Set<string>();

  let clockAnomalies = 0;
  for (const row of timeline) {
    if (row.first_response_recorded_at !== null) responded.add(row.intake_id);
    const times = [
      row.received_at,
      row.validated_at,
      row.extracted_at,
      row.drafted_at,
      row.approval_requested_at,
      row.approved_at,
      row.first_response_recorded_at,
    ]
      .filter((value): value is string => value !== null)
      .map((value) => Date.parse(value));
    if (times.some((time, index) => index > 0 && time < times[index - 1])) {
      clockAnomalies += 1;
      continue;
    }
    const pipelineMs = millisBetween(row.received_at, row.drafted_at);
    if (pipelineMs !== null) pipeline.push(pipelineMs);

    const approvalMs = millisBetween(row.approval_requested_at, row.approved_at);
    if (approvalMs !== null) approvalWait.push(approvalMs);

    const totalMs = millisBetween(row.received_at, row.first_response_recorded_at);
    if (totalMs !== null) {
      total.push(totalMs);
    }
  }

  const placeholders = CLOSED_STATES.map(() => '?').join(', ');
  const openRows = db
    .prepare(`SELECT intake_id, received_at FROM intake_events WHERE status NOT IN (${placeholders})`)
    .all(...CLOSED_STATES) as Array<{ intake_id: string; received_at: string }>;
  let pendingOverSla = 0;
  for (const row of openRows) {
    if (responded.has(String(row.intake_id))) continue;
    const received = Date.parse(String(row.received_at));
    if (Number.isFinite(received) && nowMs - received > sla_ms) pendingOverSla += 1;
  }

  const duplicates = count(db, "SELECT count(*) AS n FROM audit_log WHERE action = 'duplicate.detected'");
  const deadLetters = count(db, 'SELECT count(*) AS n FROM dead_letters');
  const unresolvedDeadLetters = count(db, 'SELECT count(*) AS n FROM dead_letters WHERE resolved_at IS NULL');
  const extractionCounts = db
    .prepare(
      `
    SELECT
      count(*) AS n,
      coalesce(sum(CASE WHEN schema_ok = 1 THEN 1 ELSE 0 END), 0) AS schema_valid,
      coalesce(sum(CASE WHEN fallback_reason IS NOT NULL THEN 1 ELSE 0 END), 0) AS fallbacks
    FROM extractions
  `,
    )
    .get() as { n: unknown; schema_valid: unknown; fallbacks: unknown };
  const extractions = Number(extractionCounts.n);
  const schemaValid = Number(extractionCounts.schema_valid);
  const fallbacks = Number(extractionCounts.fallbacks);
  const modelRows = db
    .prepare('SELECT model_mode, count(*) AS n FROM extractions GROUP BY model_mode ORDER BY model_mode')
    .all() as Array<{ model_mode: string; n: unknown }>;

  return {
    sla_ms,
    pipeline_ms: summary(pipeline),
    approval_wait_ms: summary(approvalWait),
    total_ms: summary(total),
    sla_breaches: total.filter((value) => value > sla_ms).length,
    pending_over_sla: pendingOverSla,
    response_count: responded.size,
    clock_anomalies: clockAnomalies,
    duplicates,
    dead_letters: deadLetters,
    unresolved_dead_letters: unresolvedDeadLetters,
    extractions,
    schema_valid: schemaValid,
    schema_valid_rate: extractions === 0 ? null : schemaValid / extractions,
    fallbacks,
    fallback_rate: extractions === 0 ? null : fallbacks / extractions,
    model_modes: Object.fromEntries(modelRows.map((row) => [String(row.model_mode), Number(row.n)])),
  };
}
