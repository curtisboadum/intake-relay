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

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-server-'));
  const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
  ensureAuthTables(db);
  const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
  const auth = createStaffAuth({ db, passwordHash: hashPassword('a long staff passphrase') });
  const running = await startPilotServer({
    service, auth, business, mode: 'local-capture', port: 0, host: '127.0.0.1',
    cookieSecure: false, trustProxy: false,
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
  return cookieFrom(res);
}

test('unauthenticated staff routes reveal no jobs and login sets a hardened session cookie', async () => {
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
    const bad = await fetch(base(s), {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieFrom(loginPage) },
      body: new URLSearchParams({ csrf: csrfFrom(html), password: 'wrong' }),
    });
    assert.equal(bad.status, 401);
    assert.equal((await bad.text()).includes('Jordan'), false);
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
