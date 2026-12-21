// Dead-letter persistence for terminal delivery failures.
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from './db.ts';

export interface DeadLetterInput {
  intakeId: string;
  stage: string;
  reasonCode: string;
  payload: Record<string, unknown>;
  nowMs: number;
}

export function recordDeadLetter(db: DatabaseSync, input: DeadLetterInput): number {
  const existing = db.prepare(
    'SELECT id FROM dead_letters WHERE intake_id = ? AND stage = ? AND reason_code = ? AND resolved_at IS NULL',
  ).get(input.intakeId, input.stage, input.reasonCode) as any;
  if (existing) return Number(existing.id);
  const info = db.prepare(
    `INSERT INTO dead_letters (intake_id, stage, reason_code, payload_json, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.intakeId,
    input.stage,
    input.reasonCode,
    JSON.stringify(input.payload),
    nowIso(input.nowMs),
  );
  return Number(info.lastInsertRowid);
}
