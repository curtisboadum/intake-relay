#!/usr/bin/env node
// Reproducible synthetic screenshots for the v2 local capture journey.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const port = 15982;
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['tests/browser/test-server.ts'], {
  env: { ...process.env, PILOT_TEST_PORT: String(port) }, stdio: 'ignore',
});
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('screenshot fixture did not start');
}
try {
  await waitReady();
  mkdirSync('docs/media/v2', { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' });
  const suffix = Date.now().toString(36);
  await page.goto(base + '/');
  await page.screenshot({ path: 'docs/media/v2/01-customer-form.png', fullPage: true });
  await page.getByLabel('Full name').fill(`Jordan Miles ${suffix}`);
  await page.getByLabel('Email address').fill(`jordan.${suffix}@example.test`);
  await page.getByLabel('Phone number').fill('07700 900301');
  await page.getByLabel('What do you need?').selectOption('leak_repair');
  await page.getByLabel('What has happened?').fill('There is a leak under the kitchen sink and the cupboard is filling with water.');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await page.getByRole('heading', { name: 'Enquiry received' }).waitFor();
  await page.screenshot({ path: 'docs/media/v2/02-receipt.png', fullPage: true });
  await page.goto(base + '/staff/login');
  await page.getByLabel('Staff password').fill(['browser', 'test', 'access', '2026'].join('-'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: `Jordan Miles ${suffix}` }).click();
  await page.screenshot({ path: 'docs/media/v2/03-staff-review.png', fullPage: true });
  await page.getByRole('button', { name: 'Approve and queue reply' }).click();
  for (let i = 0; i < 40; i++) {
    await page.reload();
    if (await page.locator('.pill').filter({ hasText: /^Accepted$/ }).count()) break;
    await page.waitForTimeout(100);
  }
  await page.screenshot({ path: 'docs/media/v2/04-delivery-accepted.png', fullPage: true });
  await page.getByLabel('Closing note').fill('Reply accepted and visit recorded in the staff inbox.');
  await page.getByRole('button', { name: 'Close job' }).click();
  await page.locator('.detail-head .pill').filter({ hasText: /^Closed$/ }).waitFor();
  await page.screenshot({ path: 'docs/media/v2/05-job-closed.png', fullPage: true });

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await mobile.goto(base + '/');
  await mobile.screenshot({ path: 'docs/media/v2/06-mobile-form.png', fullPage: true });
  await browser.close();
  console.log(JSON.stringify({ ok: true, screenshots: 6, directory: 'docs/media/v2' }));
} finally {
  server.kill('SIGTERM');
}
