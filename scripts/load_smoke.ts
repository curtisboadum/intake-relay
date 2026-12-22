#!/usr/bin/env node
// Bounded synthetic load smoke for the v2 public intake route. Local only.
// This records one machine's observed latency and has no SLA authority.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { openPilotDatabase, createPilotService, validatePilotBusiness } from '../src/v2/domain.ts';
import { hashPassword, createStaffAuth, ensureAuthTables } from '../src/v2/auth.ts';
import { startPilotServer } from '../src/v2/server.ts';

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
const requests = arg('--requests', 120);
const concurrency = Math.min(arg('--concurrency', 12), requests);
const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-load-'));
const profile = JSON.parse(readFileSync(resolve('config/pilot-alder-pine.json'), 'utf8'));
const business = validatePilotBusiness(profile);
const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
ensureAuthTables(db);
const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
const auth = createStaffAuth({ db, passwordHash: hashPassword('load-smoke-password-2026') });
const running = await startPilotServer({
  service, auth, business, mode: 'local-capture', host: '127.0.0.1', port: 0,
  cookieSecure: false, trustProxy: false, acceptTestEmailsOnly: true, intakeLimit: 10_000,
});
const latencies: number[] = [];
const statuses: Record<string, number> = {};
let next = 0;
const started = performance.now();
async function worker() {
  while (true) {
    const index = next++;
    if (index >= requests) return;
    const suffix = String(index).padStart(6, '0');
    const payload = {
      requestId: `req-load-${suffix}-${randomUUID()}`.slice(0, 78),
      name: `Load Customer ${suffix}`,
      email: `load.${suffix}@example.test`,
      phone: `07700 ${String(800000 + index)}`,
      serviceType: 'plumbing',
      message: `Synthetic load enquiry ${suffix}: there is a leak under the kitchen sink and the cupboard is filling.`,
      contactPreference: 'email',
    };
    const before = performance.now();
    try {
      const response = await fetch(running.url + '/api/enquiries', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      await response.text();
      statuses[String(response.status)] = (statuses[String(response.status)] ?? 0) + 1;
    } catch {
      statuses.network_error = (statuses.network_error ?? 0) + 1;
    }
    latencies.push(performance.now() - before);
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
const elapsedMs = performance.now() - started;
await running.close();
const jobs = service.listJobs().length;
const dbBytes = statSync(join(dir, 'pilot.sqlite')).size;
db.close();
rmSync(dir, { recursive: true, force: true });
latencies.sort((a, b) => a - b);
const pick = (p: number) => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)] * 100) / 100;
const cpu = cpus()[0];
console.log(JSON.stringify({
  generatedAt: new Date().toISOString(), synthetic: true, requests, concurrency,
  statuses, jobsCreated: jobs, elapsedMs: Math.round(elapsedMs * 100) / 100,
  requestsPerSecond: Math.round((requests / elapsedMs) * 100000) / 100,
  latencyMs: { min: pick(0.001), p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1) },
  databaseBytes: dbBytes,
  environment: {
    node: process.version, platform: process.platform, arch: process.arch,
    cpu: cpu?.model ?? 'unknown', logicalCpus: cpus().length, totalMemBytes: totalmem(),
  },
  limits: 'One local machine and one synthetic run. No SLA, hosted capacity or real-customer claim.',
}, null, 2));
