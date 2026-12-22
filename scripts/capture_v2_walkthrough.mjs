#!/usr/bin/env node
// Capture one fresh, synthetic v2 local-capture run for the plain-English
// walkthrough. The screenshots and event timings come from this run only.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, '.test-tmp-walkthrough/captures');
const evidencePath = resolve(root, 'docs/evidence/v2/walkthrough-run.json');
const profile = resolve(root, 'config/pilot-alder-pine.json');
const workspace = mkdtempSync(join(tmpdir(), 'intake-relay-walkthrough-'));
const envFile = join(workspace, 'pilot.env');
const dbPath = join(workspace, 'workspace', 'pilot.sqlite');
const baseEnv = { ...process.env, DEVELOPER_DIR: process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools' };

const customer = {
  name: 'Jordan Miles',
  email: 'jordan.miles@example.test',
  phone: '07700 900101',
  serviceType: 'leak_repair',
  message: 'There is a leak under the kitchen sink and the cupboard is filling with water.',
  contactPreference: 'email',
  appointmentPreference: 'Weekday mornings',
};

function runNode(args, options = {}) {
  const result = spawnSync(process.execPath, args, { cwd: root, env: baseEnv, encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `command failed: node ${args.join(' ')}`);
  return result.stdout;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function msBetween(start, end) {
  const value = Date.parse(end) - Date.parse(start);
  return Number.isFinite(value) ? value : null;
}

function shot(page, name, options = {}) {
  return page.screenshot({ path: join(outDir, name), ...options });
}

function shotLocator(locator, name) {
  return locator.screenshot({ path: join(outDir, name) });
}

async function waitForReady(base) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch { /* starting */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error('pilot server did not become ready');
}

let server;
let browser;
let db;
const cleanup = () => {
  try { db?.close(); } catch { /* closed */ }
  try { server?.kill('SIGTERM'); } catch { /* stopped */ }
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* best effort */ }
};

try {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  chmodSync(workspace, 0o700);

  runNode(['scripts/pilot.ts', 'init', join(workspace, 'workspace'), profile, '--mode', 'local-capture']);
  const password = randomBytes(24).toString('base64url');
  const hash = runNode(['scripts/pilot.ts', 'hash-password'], { input: password }).trim();
  writeFileSync(envFile, `PILOT_STAFF_PASSWORD_HASH=${hash}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let logs = '';
  server = spawn(process.execPath, [
    'scripts/pilot.ts', 'serve', join(workspace, 'workspace'), '--mode', 'local-capture', '--port', String(port), '--env', envFile,
  ], { cwd: root, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (chunk) => { logs += chunk; });
  server.stderr.on('data', (chunk) => { logs += chunk; });
  await waitForReady(base);
  const startedAt = new Date().toISOString();

  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
    colorScheme: 'light',
    locale: 'en-GB',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  // Customer form: capture before and after filling with synthetic data.
  await page.goto(base + '/');
  await shot(page, '01-form-empty.png', { fullPage: true });
  await page.getByLabel('Full name').fill(customer.name);
  await page.getByLabel('Email address').fill(customer.email);
  await page.getByLabel('Phone number').fill(customer.phone);
  await page.getByLabel('What do you need?').selectOption(customer.serviceType);
  await page.getByLabel('What has happened?').fill(customer.message);
  await page.getByLabel('Appointment preference').fill(customer.appointmentPreference);
  await shot(page, '02-form-filled.png', { fullPage: true });

  const responsePromise = page.waitForResponse((response) => response.url() === base + '/api/enquiries' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  const submitResponse = await responsePromise;
  const originalRequest = JSON.parse(submitResponse.request().postData() || '{}');
  const submitBody = await submitResponse.json();
  if (submitResponse.status() !== 201) throw new Error(`form submit returned ${submitResponse.status()}`);
  await page.getByRole('heading', { name: 'Enquiry received' }).waitFor();
  await page.locator('#form-status code').waitFor();
  const reference = (await page.locator('#form-status code').textContent()) || '';
  if (!reference.startsWith('req-')) throw new Error('receipt reference missing');
  await shot(page, '03-receipt-full.png', { fullPage: true });
  await shotLocator(page.locator('#form-status'), '04-receipt-panel.png');

  // Protected staff inbox: only the masked sign-in is captured.
  await page.goto(base + '/staff/login');
  await page.getByLabel('Staff password').fill(password);
  await shot(page, '05-staff-login.png', { fullPage: true });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/staff\/jobs$/);
  await shot(page, '06-staff-jobs.png', { fullPage: true });
  await page.getByRole('link', { name: customer.name }).click();
  await page.getByRole('heading', { name: 'Customer request' }).waitFor();
  await shot(page, '07-review-full.png', { fullPage: true });
  await shotLocator(page.locator('.detail-grid').first(), '08-review-top.png');
  const decision = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Decision' }) });
  await shotLocator(decision.locator('.action-row'), '09-approve-action.png');

  await page.getByRole('button', { name: 'Approve and queue reply' }).click();
  const delivery = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Delivery' }) });
  let accepted = false;
  for (let i = 0; i < 80; i += 1) {
    if (await delivery.locator('.pill.status-accepted').count()) { accepted = true; break; }
    await page.waitForTimeout(125);
    await page.reload();
  }
  if (!accepted) throw new Error('local capture delivery was not accepted');
  await shot(page, '10-accepted-full.png', { fullPage: true });
  await shotLocator(page.locator('.detail-head'), '11-accepted-head.png');
  await shotLocator(delivery, '12-delivery-accepted.png');

  await page.getByLabel('Closing note').fill('Reply saved locally for testing; no customer email sent.');
  await page.getByRole('button', { name: 'Close job' }).click();
  await page.locator('.detail-head .pill.status-closed').waitFor();
  await shot(page, '13-closed-full.png', { fullPage: true });
  await shotLocator(page.locator('.detail-head'), '14-closed-head.png');
  await shotLocator(delivery, '15-closed-delivery.png');
  await shotLocator(page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Audit trail' }) }), '16-closed-audit.png');

  // Immediate replay (same request id) and an identical fresh request id.
  const replayResponse = await fetch(base + '/api/enquiries', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(originalRequest),
  });
  const replayBody = await replayResponse.json();
  const duplicateRequest = { ...originalRequest, requestId: `req-video-repeat-${randomUUID()}` };
  const duplicateResponse = await fetch(base + '/api/enquiries', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(duplicateRequest),
  });
  const duplicateBody = await duplicateResponse.json();

  db = new DatabaseSync(dbPath, { readOnly: true });
  const job = db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 1').get();
  const deliveryRow = db.prepare('SELECT * FROM deliveries WHERE job_id = ?').get(job.id);
  const events = db.prepare('SELECT actor, action, created_at FROM job_events WHERE job_id = ? ORDER BY id').all(job.id);
  const counts = {
    jobs: Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n),
    deliveries: Number(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n),
    requests: Number(db.prepare('SELECT COUNT(*) AS n FROM requests').get().n),
    requestAliases: Number(db.prepare('SELECT COUNT(*) AS n FROM request_aliases').get().n),
  };
  const captureFiles = readdirSync(join(workspace, 'workspace', 'capture'));

  if (job.status !== 'closed') throw new Error(`job status is ${job.status}`);
  if (deliveryRow.state !== 'accepted') throw new Error(`delivery state is ${deliveryRow.state}`);
  if (replayResponse.status !== 200 || replayBody.requestId !== reference) throw new Error('same-reference replay did not return the original reference');
  if (duplicateResponse.status !== 200 || duplicateBody.requestId !== reference) throw new Error('identical duplicate did not return the original reference');
  if (counts.jobs !== 1 || counts.deliveries !== 1 || counts.requests !== 1) throw new Error(`replay changed counts: ${JSON.stringify(counts)}`);
  if (captureFiles.length !== 1) throw new Error(`expected one local capture file, found ${captureFiles.length}`);

  const screenshots = readdirSync(outDir)
    .filter((name) => name.endsWith('.png'))
    .sort()
    .map((name) => ({ file: name, bytes: statSync(join(outDir, name)).size, sha256: sha256(join(outDir, name)) }));

  const evidence = {
    generatedAt: new Date().toISOString(),
    captureStartedAt: startedAt,
    commit: runNode(['-e', "const {execFileSync}=require('node:child_process');process.stdout.write(execFileSync('/Library/Developer/CommandLineTools/usr/bin/git',['rev-parse','HEAD'],{encoding:'utf8'}).trim())"]),
    synthetic: true,
    automatedCapture: true,
    humanUsabilityStudy: false,
    liveEmail: false,
    mode: 'local-capture',
    business: 'Alder & Pine Home Services',
    customer: { name: customer.name, email: customer.email, phone: customer.phone },
    reference,
    outcome: 'customer form accepted -> staff sign-in -> staff approved exact reply -> local capture accepted -> closed -> immediate replay stayed one job and one delivery',
    persisted: {
      createdAt: job.created_at,
      firstStaffActionAt: job.first_staff_action_at,
      approvedAt: job.approved_at,
      deliveryAcceptedAt: deliveryRow.accepted_at,
      closedAt: job.closed_at,
      deliveryState: deliveryRow.state,
      deliveryAttempts: Number(deliveryRow.attempt_count),
    },
    measuredMs: {
      createdAtToFirstStaffAction: msBetween(job.created_at, job.first_staff_action_at),
      createdAtToClosed: msBetween(job.created_at, job.closed_at),
      approvedToDeliveryAccepted: msBetween(job.approved_at, deliveryRow.accepted_at),
      deliveryAcceptedToClosed: msBetween(deliveryRow.accepted_at, job.closed_at),
    },
    replay: {
      sameReference: { status: replayResponse.status, returnedReference: replayBody.requestId, matchedOriginal: replayBody.requestId === reference },
      identicalNewReference: { status: duplicateResponse.status, returnedReference: duplicateBody.requestId, matchedOriginal: duplicateBody.requestId === reference },
      countsAfterReplay: counts,
      localCaptureFiles: captureFiles.length,
    },
    auditActions: events.map((event) => event.action),
    browser: { name: 'Chromium', version: browser.version(), viewport: '1440x1000', deviceScaleFactor: 2 },
    screenshots,
    pageErrors,
    limits: 'One automated synthetic loopback run. Local capture only: the reply was saved locally for testing, not sent to a customer. No live delayed-reply test was run. Not a human usability study, provider acceptance, inbox receipt or customer outcome.',
  };
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, reference, jobStatus: job.status, deliveryState: deliveryRow.state, counts, screenshots: screenshots.length, evidence: 'docs/evidence/v2/walkthrough-run.json' }));
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  cleanup();
}
