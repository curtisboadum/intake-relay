import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openPilotDatabase, createPilotService,
} from '../src/v2/domain.ts';
import { hashPassword, createStaffAuth, ensureAuthTables } from '../src/v2/auth.ts';
import { startPilotServer } from '../src/v2/server.ts';

const business = {
  name: 'Alder & Pine Home Services',
  replyTo: 'hello@alderpine.example.test',
  staffRecipient: 'operator@alderpine.example.test',
  services: { plumbing: { label: 'Plumbing', queue: 'general', review: false } },
  dedupeWindowMinutes: 30,
} as const;
const good = {
  requestId: 'req-0000000000000001', name: 'Jordan Miles', email: 'jordan.miles@example.test',
  phone: '+447700900101', serviceType: 'plumbing',
  message: 'There is a leak under the kitchen sink and the cupboard is filling.',
  contactPreference: 'email',
};

async function setup(log?: (line: string) => void, options: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-server-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  ensureAuthTables(db);
  const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase') });
  const running = await startPilotServer({
    service, auth, business, mode: 'local-capture', port: 0, host: '127.0.0.1',
    cookieSecure: false, trustProxy: false, ...(log ? { log } : {}), ...options,
  });
  return { dir, db, service, running, base: running.url, close: async () => { await running.close(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function cookieFrom(response: Response): string {
  return String(response.headers.get('set-cookie') ?? '').split(';')[0];
}
function csrfFrom(html: string): string {
  const match = html.match(/name="csrf" value="([^"]+)"/);
  assert.ok(match, 'csrf field missing');
  return match[1];
}
async function login(base: string) {
  const page = await fetch(base + '/staff/login');
  const html = await page.text();
  const csrf = csrfFrom(html);
  const cookie = cookieFrom(page);
  const res = await fetch(base + '/staff/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ csrf, password: 'a long staff passphrase' }),
  });
  assert.equal(res.status, 303);
  const setCookie = String(res.headers.get('set-cookie') ?? '');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  return cookieFrom(res);
}

test('unauthenticated staff routes reveal no jobs and login challenges are single-use', async () => {
  const s = await setup();
  try {
    const submit = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good),
    });
    assert.equal(submit.status, 201);
    const hidden = await fetch(s.base + '/staff/jobs', { redirect: 'manual' });
    assert.equal(hidden.status, 303);
    assert.equal(hidden.headers.get('location'), '/staff/login');
    assert.equal((await hidden.text()).includes('Jordan'), false);
    const loginPage = await fetch(s.base + '/staff/login');
    const html = await loginPage.text();
    assert.match(html, /name="csrf"/);
    assert.match(String(loginPage.headers.get('content-security-policy')), /default-src 'none'/);
    const challengeCookie = cookieFrom(loginPage);
    const challengeCsrf = csrfFrom(html);
    const bad = await fetch(base(s), {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: challengeCookie },
      body: new URLSearchParams({ csrf: challengeCsrf, password: 'wrong' }),
    });
    assert.equal(bad.status, 401);
    assert.equal((await bad.text()).includes('Jordan'), false);
    const replay = await fetch(base(s), {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: challengeCookie },
      body: new URLSearchParams({ csrf: challengeCsrf, password: 'a long staff passphrase' }),
    });
    assert.equal(replay.status, 403);
  } finally { await s.close(); }
});

function base(s: any) { return s.base + '/staff/login'; }

test('valid login reaches the protected job list and a mutation without CSRF is rejected', async () => {
  const s = await setup();
  try {
    const submit = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good),
    });
    const body = await submit.json();
    assert.equal(body.status, 'received');
    assert.equal(body.jobId, undefined);
    const cookie = await login(s.base);
    const list = await fetch(s.base + '/staff/jobs', { headers: { cookie } });
    assert.equal(list.status, 200);
    const html = await list.text();
    assert.match(html, /Jordan Miles/);
    assert.match(html, /awaiting review/i);
    assert.equal(list.headers.get('cache-control'), 'no-store');
    const jobLink = html.match(/href="(\/staff\/jobs\/[^"]+)"/);
    assert.ok(jobLink);
    const detail = await fetch(s.base + jobLink[1], { headers: { cookie } });
    const detailHtml = await detail.text();
    assert.equal(detail.status, 200);
    assert.match(detailHtml, /leak under the kitchen sink/);
    const noCsrf = await fetch(s.base + jobLink[1] + '/approve', {
      method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: 'bad' }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(s.service.listDeliveries(jobLink[1].split('/').pop()).length, 0);
  } finally { await s.close(); }
});

test('the protected approval form queues and records one capture delivery, then the job closes', async () => {
  const s = await setup();
  try {
    const res = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good),
    });
    assert.equal((await res.json()).jobId, undefined);
    const jobId = s.service.listJobs()[0].id;
    const cookie = await login(s.base);
    const detail = await (await fetch(s.base + `/staff/jobs/${jobId}`, { headers: { cookie } })).text();
    const csrf = csrfFrom(detail);
    const approve = await fetch(s.base + `/staff/jobs/${jobId}/approve`, {
      method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }),
    });
    assert.equal(approve.status, 303);
    const again = await fetch(s.base + `/staff/jobs/${jobId}/approve`, {
      method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }),
    });
    assert.equal(again.status, 303);
    assert.equal(s.service.listDeliveries(jobId).length, 1);
    s.service.runDueDeliveries();
    const after = await (await fetch(s.base + `/staff/jobs/${jobId}`, { headers: { cookie } })).text();
    assert.match(after, /accepted/i);
    assert.match(after, /delivery\.accepted/);
    const close = await fetch(s.base + `/staff/jobs/${jobId}/close`, {
      method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, reason: 'Replied and booked.' }),
    });
    assert.equal(close.status, 303);
    assert.equal(s.service.getJob(jobId).status, 'closed');
  } finally { await s.close(); }
});

test('customer endpoint returns field errors and handles created, replay and conflict with the same request id', async () => {
  const s = await setup();
  try {
    const invalid = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...good, email: 'not-an-email', phone: '123' }),
    });
    assert.equal(invalid.status, 400);
    const errors = await invalid.json();
    assert.equal(errors.error, 'VALIDATION_FAILED');
    assert.match(errors.fields.email, /valid email/i);
    assert.ok(errors.fields.phone);

    const created = await fetch(s.base + '/api/enquiries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good) });
    assert.equal(created.status, 201);
    const first = await created.json();
    assert.equal(first.status, 'received');
    assert.equal(first.requestId, good.requestId);
    assert.equal(first.jobId, undefined);
    const replay = await fetch(s.base + '/api/enquiries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good) });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).requestId, good.requestId);
    const duplicate = await fetch(s.base + '/api/enquiries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...good, requestId: 'req-0000000000000002' }) });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).requestId, good.requestId);
    const conflict = await fetch(s.base + '/api/enquiries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...good, message: 'This is a different request entirely.' }) });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'REQUEST_ID_REUSED');
    assert.equal(s.service.listJobs().length, 1);
  } finally { await s.close(); }
});

test('the customer form, shared validation module and static assets are served without authentication', async () => {
  const s = await setup();
  try {
    const page = await fetch(s.base + '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /enquiry/i);
    assert.match(html, /src="\/assets\/form\.js"/);
    assert.equal(html.includes('jordan.miles'), false);
    const validation = await fetch(s.base + '/assets/validation.js');
    assert.equal(validation.status, 200);
    assert.match(await validation.text(), /export function validateEnquiry/);
    const traversal = await fetch(s.base + '/assets/..%2F..%2Fpackage.json');
    assert.equal(traversal.status, 404);
  } finally { await s.close(); }
});

test('structured request logs contain no customer fields, credentials, cookies or raw job ids', async () => {
  const lines: string[] = [];
  const s = await setup((line) => lines.push(line));
  try {
    const res = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'ir_staff_session=should-not-appear' }, body: JSON.stringify(good),
    });
    assert.equal(res.status, 201);
    const cookie = await login(s.base);
    const jobId = s.service.listJobs()[0].id;
    await fetch(s.base + `/staff/jobs/${jobId}`, { headers: { cookie } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(lines.length >= 3);
    const joined = lines.join('\n');
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.event, 'http.request');
      assert.ok(['method', 'route', 'status', 'durationMs', 'ts'].every((key) => key in parsed));
    }
    for (const secret of ['Jordan', 'jordan.miles@example.test', '+447700900101', '07700 900101', 'leak under', 'should-not-appear', 'a long staff passphrase', jobId]) {
      assert.equal(joined.includes(secret), false, `log leaked ${secret}`);
    }
    assert.match(joined, /"route":"\/staff\/jobs\/:job"/);
  } finally { await s.close(); }
});

test('intake rate limit returns 429 with Retry-After', async () => {
  const s = await setup(undefined, { intakeLimit: 2, intakeWindowMs: 60_000 });
  try {
    for (let i = 0; i < 2; i++) {
      const res = await fetch(s.base + '/api/enquiries', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...good, requestId: `req-000000000000000${i + 1}`, email: `rate${i}@example.test`, phone: `+44770090020${i}`, message: `A distinct rate-limit enquiry number ${i} from the same script.` }),
      });
      assert.equal(res.status, 201);
    }
    const limited = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...good, requestId: 'req-0000000000000003', email: 'rate3@example.test', phone: '+447700900203', message: 'A third distinct enquiry that should be rate limited before storage.' }),
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal(s.service.listJobs().length, 2);
  } finally { await s.close(); }
});

test('oversized JSON bodies are rejected before parsing', async () => {
  const s = await setup();
  try {
    const oversized = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70_000),
    });
    assert.equal(oversized.status, 413);
    assert.equal(s.service.listJobs().length, 0);
  } finally { await s.close(); }
});

test('staging labels the form noindex, warns against real data and defaults staff cookies to Secure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-staging-label-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  ensureAuthTables(db);
  const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase') });
  const staging = await startPilotServer({ service, auth, business, mode: 'staging', port: 0, host: '127.0.0.1' });
  try {
    const page = await fetch(staging.url + '/');
    const html = await page.text();
    assert.match(html, /Test deployment/);
    assert.match(html, /noindex,nofollow/);
    assert.match(html, /Do not enter real personal or customer information/);
    const loginPage = await fetch(staging.url + '/staff/login');
    assert.match(String(loginPage.headers.get('set-cookie')), /; Secure/);
    const staff = await fetch(staging.url + '/staff/jobs', { redirect: 'manual' });
    assert.equal(staff.status, 303);
  } finally {
    await staging.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('jsonp media type is rejected and local-capture refuses a non-loopback bind', async () => {
  const s = await setup();
  try {
    const res = await fetch(s.base + '/api/enquiries', {
      method: 'POST', headers: { 'content-type': 'application/jsonp' }, body: JSON.stringify(good),
    });
    assert.equal(res.status, 415);
    assert.equal(s.service.listJobs().length, 0);
    await assert.rejects(() => startPilotServer({
      service: s.service, auth: createStaffAuth({ db: s.db, passwordHash: hashPassword('a long staff passphrase') }),
      business, mode: 'local-capture', host: '0.0.0.0', port: 0,
    }), /loopback/);
  } finally { await s.close(); }
});
