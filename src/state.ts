// IR-02 intake relay API surface.
// Part A stub: no behaviour, no fake successes. Every operation returns an
// empty shaped result until the red tests in part A are reviewed.
import { DatabaseSync } from 'node:sqlite';

export interface ReceiveResult {
  intake_id: string;
  status: string;
  duplicate: boolean;
  approval_token?: string;
  model_mode?: string;
  reason_code?: string;
}

export interface RelayResult {
  ok: boolean;
  status: string;
  attempts: number;
  next_attempt_at?: number;
  reason_code?: string;
}

export interface ReconcileEvidence {
  attempt: number;
  outcome: 'delivered' | 'not_delivered';
  observed_at: number;
}

export interface RelayOptions {
  filename?: string;
  now?: () => number;
  signingKey?: Buffer;
  extract?: (payload: any) => string;
  transport?: (job: any) => 'success' | 'timeout' | 'retryable' | 'fatal';
  maxAttempts?: number;
}

export interface Relay {
  receive(envelope: unknown): ReceiveResult;
  decide(id: string, token: string, decision: 'approved' | 'rejected'): RelayResult;
  deliver(id: string): RelayResult;
  reconcile(id: string, evidence: ReconcileEvidence): RelayResult;
  get(id: string): RelayResult;
  db: DatabaseSync;
  close(): void;
}

export function createRelay(options: RelayOptions = {}): Relay {
  const db = new DatabaseSync(options.filename ?? ':memory:');
  const empty = (): RelayResult => ({ ok: false, status: '', attempts: 0 });
  return {
    db,
    receive: () => ({ intake_id: '', status: '', duplicate: false }),
    decide: () => empty(),
    deliver: () => empty(),
    reconcile: () => empty(),
    get: () => empty(),
    close: () => db.close(),
  };
}
