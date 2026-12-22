#!/usr/bin/env node
// Record one continuous 1320x990 v2 local-capture take, with browser actions
// scheduled against the ElevenLabs caption timeline. No password is printed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const takeDir = resolve(root, '.test-tmp-walkthrough/take');
const evidencePath = resolve(root, 'docs/evidence/v2/walkthrough-run.json');
const profile = resolve(root, 'config/pilot-alder-pine.json');
const env = { ...process.env, DEVELOPER_DIR: process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools' };
const workspace = mkdtempSync(join(tmpdir(), 'intake-relay-v2-take-'));
const envFile = join(workspace, 'pilot.env');
const dbPath = join(workspace, 'workspace', 'pilot.sqlite');
const SIZE = { width: 1320, height: 990 };
const FPS = 25;

const customer = {
  name: 'Jordan Miles', email: 'jordan.miles@example.test', phone: '07700 900101',
  serviceType: 'leak_repair', message: 'There is a leak under the kitchen sink and the cupboard is filling with water.',
  contactPreference: 'email', appointmentPreference: 'Weekday mornings',
};
const newMessage = 'The radiator in the front room is cold and noisy.';

function runNode(args, options = {}) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `node ${args.join(' ')} failed`);
  return result.stdout;
}
function freePort() {
  return new Promise((res, rej) => {
    const server = createServer();
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => res(port));
    });
  });
}
async function ready(base) {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('pilot server did not become ready');
}
function databaseCounts(db) {
  const n = (sql) => Number(db.prepare(sql).get().n);
  return { jobs: n('SELECT COUNT(*) AS n FROM jobs'), deliveries: n('SELECT COUNT(*) AS n FROM deliveries'), requests: n('SELECT COUNT(*) AS n FROM requests'), requestAliases: n('SELECT COUNT(*) AS n FROM request_aliases') };
}
function msBetween(a, b) { const value = Date.parse(b) - Date.parse(a); return Number.isFinite(value) ? value : null; }

let server;
let browser;
let context;
let db;
let video;
const cleanup = () => {
  try { db?.close(); } catch { /* closed */ }
  try { server?.kill('SIGTERM'); } catch { /* stopped */ }
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* best effort */ }
};

try {
  rmSync(takeDir, { recursive: true, force: true });
  mkdirSync(takeDir, { recursive: true });
  chmodSync(workspace, 0o700);
  runNode(['scripts/pilot.ts', 'init', join(workspace, 'workspace'), profile, '--mode', 'local-capture']);
  const password = randomBytes(24).toString('base64url');
  const hash = runNode(['scripts/pilot.ts', 'hash-password'], { input: password }).trim();
  writeFileSync(envFile, `PILOT_STAFF_PASSWORD_HASH=${hash}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/pilot.ts', 'serve', join(workspace, 'workspace'), '--mode', 'local-capture', '--port', String(port), '--env', envFile], { cwd: root, env, stdio: ['ignore', 'ignore', 'ignore'] });
  await ready(base);

  browser = await chromium.launch();
  context = await browser.newContext({
    viewport: SIZE, deviceScaleFactor: 1, locale: 'en-GB', reducedMotion: 'reduce', colorScheme: 'light',
    recordVideo: { dir: takeDir, size: SIZE },
  });
  const page = await context.newPage();
  video = page.video();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(base + '/');
  await page.evaluate(() => document.fonts.ready);
  await page.getByRole('heading', { name: 'Tell us what you need' }).waitFor();

  // Pre-roll marker, then voice timeline t=0 begins on the frame after it disappears.
  await page.evaluate(() => {
    const marker = document.createElement('div');
    marker.id = '__t0_marker';
    marker.style.cssText = 'position:fixed;left:0;top:0;width:24px;height:24px;background:#ff00ff;z-index:2147483647';
    document.documentElement.appendChild(marker);
  });
  await page.waitForTimeout(280);
  await page.evaluate(() => document.getElementById('__t0_marker')?.remove());
  const t0 = Date.now();
  const actions = [];
  const action = async (name, target, fn) => {
    actions.push({ name, target, at: new Date().toISOString() });
    await fn();
    actions.at(-1).finishedAt = new Date().toISOString();
  };
  const at = async (seconds, name) => {
    const wait = t0 + seconds * 1000 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    const late = Math.round((Date.now() - (t0 + seconds * 1000)) * 10) / 10;
    actions.push({ name, target: seconds, lateMs: late, startedAt: new Date().toISOString() });
    if (late > 500) console.warn(`timing warning: ${name} started ${late} ms late`);
  };
  const done = (extra = {}) => { Object.assign(actions.at(-1), extra); };
  const scrollLocator = async (locator, block = 'center') => {
    await locator.evaluate((node, pos) => node.scrollIntoView({ behavior: 'smooth', block: pos }), block);
    await page.waitForTimeout(550);
  };
  const scrollTop = async () => { await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' })); await page.waitForTimeout(450); };
  const scrollBottom = async () => { await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' })); await page.waitForTimeout(550); };

  let reference = '';
  let resendReference = '';
  let newReference = '';
  let countsAfterReplay = null;

  // 1. Customer form: fill once during the "customer fills in the form" phrase.
  await at(13.0, 'type-name');
  await page.getByLabel('Full name').pressSequentially(customer.name, { delay: 20 });
  await page.getByLabel('Email address').pressSequentially(customer.email, { delay: 9 });
  await page.getByLabel('Phone number').pressSequentially(customer.phone, { delay: 16 });
  await page.getByLabel('What do you need?').selectOption(customer.serviceType);
  await page.getByLabel('What has happened?').pressSequentially(customer.message, { delay: 10 });
  done();

  await at(16.15, 'fill-appointment');
  await page.getByLabel('Appointment preference').fill(customer.appointmentPreference);
  await scrollBottom();
  done();

  await at(17.02, 'send-first-enquiry');
  const firstResponsePromise = page.waitForResponse((response) => response.url() === base + '/api/enquiries' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  const firstResponse = await firstResponsePromise;
  const firstBody = await firstResponse.json();
  if (firstResponse.status() !== 201) throw new Error(`first submit returned ${firstResponse.status()}`);
  reference = firstBody.requestId;
  await page.getByRole('heading', { name: 'Enquiry received' }).waitFor();
  await page.locator('#form-status code').waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
  done({ reference });

  // 2. Protected staff inbox.
  await at(19.25, 'open-staff-login');
  await page.goto(base + '/staff/login');
  await page.getByLabel('Staff password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/staff\/jobs$/);
  await page.evaluate(() => document.fonts.ready);
  done();

  await at(22.12, 'open-job');
  await page.getByRole('link', { name: customer.name }).first().click();
  await page.getByRole('heading', { name: 'Customer request' }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  done();

  // 3. Staff review and exact-wording approval.
  await at(29.25, 'scroll-to-approval');
  const approve = page.getByRole('button', { name: 'Approve and queue reply' });
  await scrollLocator(approve, 'center');
  done();

  await at(29.95, 'approve-exact-reply');
  await approve.click();
  await page.getByRole('heading', { name: 'Customer request' }).waitFor();
  await page.waitForTimeout(1300);
  let accepted = false;
  for (let i = 0; i < 8; i += 1) {
    await page.reload();
    if (await page.locator('.pill.status-accepted').count()) { accepted = true; break; }
    await page.waitForTimeout(250);
  }
  if (!accepted) throw new Error('local capture delivery was not accepted');
  const deliveryHeading = page.getByRole('heading', { name: 'Delivery' });
  await scrollLocator(deliveryHeading, 'start');
  done();

  // 4. Local record and closed job.
  await at(37.65, 'scroll-to-close');
  const closeNote = page.getByLabel('Closing note');
  await scrollLocator(closeNote, 'center');
  done();

  await at(39.25, 'type-closing-note');
  await closeNote.pressSequentially('Reply saved locally for testing; no customer email sent.', { delay: 9 });
  done();

  await at(40.35, 'close-job');
  await page.getByRole('button', { name: 'Close job' }).click();
  await page.locator('.detail-head .pill.status-closed').waitFor();
  await scrollTop();
  done();

  // 5. Immediate resend returns the original reference and keeps one job.
  await at(41.18, 'reopen-form-for-resend');
  await page.goto(base + '/');
  await page.getByLabel('Full name').fill(customer.name);
  await page.getByLabel('Email address').fill(customer.email);
  await page.getByLabel('Phone number').fill(customer.phone);
  await page.getByLabel('What do you need?').selectOption(customer.serviceType);
  await page.getByLabel('What has happened?').fill(customer.message);
  await page.getByLabel('Appointment preference').fill(customer.appointmentPreference);
  await scrollBottom();
  done();

  await at(43.34, 'send-immediate-resend');
  const resendResponsePromise = page.waitForResponse((response) => response.url() === base + '/api/enquiries' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  const resendResponse = await resendResponsePromise;
  const resendBody = await resendResponse.json();
  resendReference = resendBody.requestId;
  await page.getByRole('heading', { name: 'Enquiry received' }).waitFor();
  await page.locator('#form-status code').waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
  done({ status: resendResponse.status(), returnedReference: resendReference });

  await at(45.55, 'highlight-same-reference');
  await page.locator('#form-status code').evaluate((node) => { node.style.background = '#f5dfaa'; node.style.padding = '2px 7px'; node.style.borderRadius = '6px'; });
  done();

  await at(46.75, 'show-one-job');
  await page.goto(base + '/staff/jobs');
  await page.locator('tbody tr').first().waitFor();
  const liveDb = new DatabaseSync(dbPath, { readOnly: true });
  countsAfterReplay = databaseCounts(liveDb);
  liveDb.close();
  done({ countsAfterReplay });

  // 6. A repeat customer can still ask for something new.
  await at(48.0, 'open-form-for-new-request');
  await page.goto(base + '/');
  await page.getByLabel('Full name').fill(customer.name);
  await page.getByLabel('Email address').fill(customer.email);
  await page.getByLabel('Phone number').fill(customer.phone);
  await page.getByLabel('What do you need?').selectOption(customer.serviceType);
  await page.getByLabel('What has happened?').fill(newMessage);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' }));
  done();

  await at(49.36, 'send-repeat-new-request');
  const newResponsePromise = page.waitForResponse((response) => response.url() === base + '/api/enquiries' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  const newResponse = await newResponsePromise;
  const newBody = await newResponse.json();
  newReference = newBody.requestId;
  if (newResponse.status() !== 201) throw new Error(`repeat new request returned ${newResponse.status()}`);
  await page.getByRole('heading', { name: 'Enquiry received' }).waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
  done({ status: newResponse.status(), returnedReference: newReference });

  await at(50.35, 'show-two-jobs');
  await page.goto(base + '/staff/jobs');
  await page.locator('tbody tr').nth(1).waitFor();
  done();

  await at(51.55, 'stop-take');
  const recordingStartedAt = new Date(t0 - 280).toISOString();
  await context.close();
  context = null;
  const rawVideo = await video.path();
  const takePath = join(takeDir, 'take.webm');
  renameSync(rawVideo, takePath);

  // Evidence from the exact recorded workspace.
  db = new DatabaseSync(dbPath, { readOnly: true });
  const job1 = db.prepare('SELECT * FROM jobs WHERE request_id = ?').get(reference);
  const delivery1 = db.prepare('SELECT * FROM deliveries WHERE job_id = ?').get(job1.id);
  const job2 = db.prepare('SELECT * FROM jobs WHERE request_id = ?').get(newReference);
  const countsAfterNew = databaseCounts(db);
  const events1 = db.prepare('SELECT action, created_at FROM job_events WHERE job_id = ? ORDER BY id').all(job1.id).map((e) => e.action);
  const captureFiles = existsSync(join(workspace, 'workspace', 'capture')) ? readdirSync(join(workspace, 'workspace', 'capture')).length : 0;
  if (job1.status !== 'closed' || delivery1.state !== 'accepted') throw new Error('original job did not close with accepted local delivery');
  if (resendReference !== reference) throw new Error('resend did not return the original reference');
  if (countsAfterReplay.jobs !== 1 || countsAfterReplay.deliveries !== 1 || countsAfterReplay.requests !== 1) throw new Error(`replay counts wrong: ${JSON.stringify(countsAfterReplay)}`);
  if (newReference === reference || job2.status !== 'awaiting_review') throw new Error('repeat customer new request did not open a separate job');
  if (countsAfterNew.jobs !== 2 || countsAfterNew.deliveries !== 1 || countsAfterNew.requests !== 2) throw new Error(`new-request counts wrong: ${JSON.stringify(countsAfterNew)}`);
  if (pageErrors.length) throw new Error('page errors: ' + pageErrors.join('; '));

  const evidence = {
    generatedAt: new Date().toISOString(),
    captureStartedAt: recordingStartedAt,
    commit: runNode(['-e', "const {execFileSync}=require('node:child_process');process.stdout.write(execFileSync('/Library/Developer/CommandLineTools/usr/bin/git',['rev-parse','HEAD'],{encoding:'utf8'}).trim())"]),
    synthetic: true, automatedCapture: true, humanUsabilityStudy: false, liveEmail: false, mode: 'local-capture',
    business: 'Alder & Pine Home Services',
    customer: { name: customer.name, email: customer.email, phone: customer.phone },
    reference,
    outcome: 'customer form -> staff sign-in -> one job -> exact reply approved -> local capture accepted -> closed -> immediate resend stayed one reference and one job -> same contact opened a separate job for a new request',
    persisted: {
      createdAt: job1.created_at, firstStaffActionAt: job1.first_staff_action_at, approvedAt: job1.approved_at,
      deliveryAcceptedAt: delivery1.accepted_at, closedAt: job1.closed_at,
      deliveryState: delivery1.state, deliveryAttempts: Number(delivery1.attempt_count),
    },
    measuredMs: {
      createdAtToFirstStaffAction: msBetween(job1.created_at, job1.first_staff_action_at),
      createdAtToClosed: msBetween(job1.created_at, job1.closed_at),
      approvedToDeliveryAccepted: msBetween(job1.approved_at, delivery1.accepted_at),
      deliveryAcceptedToClosed: msBetween(delivery1.accepted_at, job1.closed_at),
    },
    replay: {
      sameReference: { status: resendResponse.status(), returnedReference: resendReference, matchedOriginal: resendReference === reference },
      countsAfterReplay,
      localCaptureFiles: captureFiles,
    },
    repeatNewRequest: {
      requestReference: newReference,
      jobId: job2.id,
      jobStatus: job2.status,
      separateFromOriginal: newReference !== reference,
      countsAfterNewRequest: countsAfterNew,
    },
    auditActions: events1,
    sourceTake: { file: '.test-tmp-walkthrough/take/take.webm', bytes: statSync(takePath).size, sha256: createHash('sha256').update(readFileSync(takePath)).digest('hex'), viewport: '1320x990', recordedActions: actions },
    limits: 'One automated synthetic loopback run. Local capture only: the reply was saved locally for testing, not sent to a customer. No live delayed-reply test was run. Not a human usability study, provider acceptance, inbox receipt or customer outcome.',
  };
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  writeFileSync(join(takeDir, 'actions.json'), JSON.stringify(actions, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, reference, resendReference, newReference, countsAfterReplay, countsAfterNew, measuredMs: evidence.measuredMs, take: evidence.sourceTake.file, actions: actions.length }));
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
} finally {
  try { await context?.close(); } catch { /* closed */ }
  try { await browser?.close(); } catch { /* closed */ }
  cleanup();
}
