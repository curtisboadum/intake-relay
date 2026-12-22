#!/usr/bin/env node
// One synthetic v2 operator journey through the real HTTP surface and capture
// transport. This is an automated operator run, not a human usability study or
// a real customer outcome.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { openPilotDatabase, createPilotService, validatePilotBusiness } from '../src/v2/domain.ts';
import { hashPassword, createStaffAuth, ensureAuthTables } from '../src/v2/auth.ts';
import { startPilotServer } from '../src/v2/server.ts';
import { summarizePilotMetrics } from '../src/v2/operations.ts';

const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-journey-'));
const profile = JSON.parse(readFileSync(resolve('config/pilot-alder-pine.json'), 'utf8'));
const business = validatePilotBusiness(profile);
const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
ensureAuthTables(db);
const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
const staffCode = randomUUID();
const auth = createStaffAuth({ db, passwordHash: hashPassword(staffCode) });
const running = await startPilotServer({
  service, auth, business, mode: 'local-capture', host: '127.0.0.1', port: 0,
  cookieSecure: false, trustProxy: false, acceptTestEmailsOnly: true, intakeLimit: 100,
});
const worker = setInterval(() => service.runDueDeliveries(), 50);
const milestones: Record<string, number> = {};
const started = performance.now();
const mark = (name: string) => { milestones[name] = Math.round((performance.now() - started) * 100) / 100; };
function cookieFrom(response: Response, name: string): string {
  const raw = response.headers.getSetCookie?.() ?? [String(response.headers.get('set-cookie') ?? '')];
  const match = raw.map((item) => item.split(';')[0]).find((item) => item.startsWith(name + '='));
  if (!match) throw new Error(`missing cookie ${name}`);
  return match;
}
function csrf(html: string): string {
  const match = html.match(/name="csrf" value="([^"]+)"/);
  if (!match) throw new Error('missing csrf');
  return match[1];
}
async function main() {
  const enquiry = {
    requestId: `req-journey-${randomUUID()}`.slice(0, 78), name: 'Jordan Miles',
    email: 'jordan.miles@example.test', phone: '07700 900101', serviceType: 'leak_repair',
    message: 'There is a leak under the kitchen sink and the cupboard is filling with water.',
    contactPreference: 'email',
  };
  const submit = await fetch(running.url + '/api/enquiries', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(enquiry),
  });
  if (submit.status !== 201) throw new Error(`submit failed ${submit.status}`);
  const receipt = await submit.json();
  mark('customerAccepted');

  const loginPage = await fetch(running.url + '/staff/login');
  const challengeCookie = cookieFrom(loginPage, 'ir_staff_login');
  const loginHtml = await loginPage.text();
  const login = await fetch(running.url + '/staff/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: challengeCookie },
    body: new URLSearchParams({ csrf: csrf(loginHtml), password: staffCode }),
  });
  if (login.status !== 303) throw new Error(`login failed ${login.status}`);
  const sessionCookie = cookieFrom(login, 'ir_staff_session');
  mark('staffSignedIn');

  const list = await (await fetch(running.url + '/staff/jobs', { headers: { cookie: sessionCookie } })).text();
  const href = list.match(/href="(\/staff\/jobs\/[^"]+)"/)?.[1];
  if (!href) throw new Error('job link missing');
  const jobId = href.split('/').pop()!;
  const detail = await (await fetch(running.url + href, { headers: { cookie: sessionCookie } })).text();
  const token = csrf(detail);
  const approve = await fetch(running.url + href + '/approve', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: token }),
  });
  if (approve.status !== 303) throw new Error(`approve failed ${approve.status}`);
  mark('staffApproved');

  let accepted = false;
  for (let i = 0; i < 80; i++) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    const html = await (await fetch(running.url + href, { headers: { cookie: sessionCookie } })).text();
    if (/class="pill status-accepted">Accepted/.test(html)) { accepted = true; break; }
  }
  if (!accepted) throw new Error('delivery was not accepted');
  mark('deliveryAccepted');

  const close = await fetch(running.url + href + '/close', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: token, reason: 'Reply accepted and visit recorded in the staff inbox.' }),
  });
  if (close.status !== 303) throw new Error(`close failed ${close.status}`);
  mark('jobClosed');
  const job = service.getJob(jobId);
  if (job.status !== 'closed') throw new Error('job was not closed');
  clearInterval(worker);
  await running.close();
  const output = {
    generatedAt: new Date().toISOString(), synthetic: true, automatedOperator: true,
    humanUsabilityStudy: false, liveEmail: false,
    reference: receipt.requestId, jobStatus: job.status,
    outcome: 'submitted -> authenticated staff review -> approved -> capture delivery accepted -> closed',
    clientMilestonesMs: milestones,
    persistedJob: { firstStaffActionAt: job.firstStaffActionAt, approvedAt: job.approvedAt, closedAt: job.closedAt },
    auditActions: job.events.map((event: any) => event.action),
    delivery: job.deliveries[0], captureFiles: readdirSync(join(dir, 'capture')).length,
    metrics: summarizePilotMetrics(db),
    limits: 'One synthetic loopback run. Capture transport only; not provider delivery, inbox receipt, human usability or a customer outcome.',
  };
  console.log(JSON.stringify(output, null, 2));
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
main().catch(async (error) => {
  clearInterval(worker);
  await running.close().catch(() => {});
  db.close();
  rmSync(dir, { recursive: true, force: true });
  console.error(error);
  process.exitCode = 1;
});
