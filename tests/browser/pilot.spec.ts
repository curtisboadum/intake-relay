import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { randomUUID } from 'node:crypto';

const STAFF_CODE = ['browser', 'test', 'access', '2026'].join('-');

let sequence = 0;
function unique(prefix: string): string {
  sequence += 1;
  return `${prefix} ${sequence}-${Date.now().toString(36)}`;
}

async function fillEnquiry(page: any, name: string, email: string, message: string) {
  const phone = '07700 ' + String(100000 + Number.parseInt(randomUUID().replace(/-/g, '').slice(0, 6), 16) % 900000);
  await page.getByLabel('Full name').fill(name);
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Phone number').fill(phone);
  await page.getByLabel('What do you need?').selectOption('leak_repair');
  await page.getByLabel('What has happened?').fill(message);
}

async function axeClean(page: any) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations, JSON.stringify(results.violations.map((v: any) => ({ id: v.id, nodes: v.nodes.map((n: any) => n.target) })))).toEqual([]);
}

async function signIn(page: any) {
  await page.goto('/staff/login');
  await page.getByLabel('Staff password').fill(STAFF_CODE);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/staff\/jobs$/);
}

test('customer validates, submits and an operator approves, delivers and closes the job', async ({ page }) => {
  const name = unique('Jordan Miles');
  const email = `jordan.${randomUUID().slice(0, 8)}@example.test`;
  const message = 'There is a leak under the kitchen sink and the cupboard is filling with water.';

  await page.goto('/');
  await axeClean(page);
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByText('Some fields need attention. Nothing has been sent.')).toBeVisible();
  await expect(page.locator('#name-error')).toContainText('Enter your full name');
  await expect(page.getByLabel('Full name')).toBeFocused();

  await fillEnquiry(page, name, email, message);
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Enquiry received' })).toBeVisible();
  const reference = (await page.locator('#form-status code').textContent()) ?? '';
  expect(reference).toMatch(/^req-/);

  await signIn(page);
  await expect(page.getByRole('link', { name })).toBeVisible();
  await axeClean(page);
  await page.getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { name: 'Customer request' })).toBeVisible();
  await expect(page.getByText(message)).toBeVisible();
  await expect(page.locator('.job-ref')).toContainText(reference);

  await page.getByRole('button', { name: 'Approve and queue reply' }).click();
  await expect.poll(async () => {
    await page.reload();
    return page.locator('.pill').filter({ hasText: /^Accepted$/ }).count();
  }, { timeout: 8_000 }).toBeGreaterThan(0);
  await page.getByLabel('Closing note').fill('Reply accepted and visit booked.');
  await page.getByRole('button', { name: 'Close job' }).click();
  await expect(page.locator('.detail-head .pill').filter({ hasText: /^Closed$/ })).toBeVisible();
  await expect(page.getByText('delivery.accepted')).toBeVisible();
  await expect(page.getByText('job.closed')).toBeVisible();
});

test('retry after 503 keeps the same request id and the same details', async ({ page }) => {
  const name = unique('Retry Customer');
  const ids: string[] = [];
  let calls = 0;
  await page.route('**/api/enquiries', async (route: any) => {
    const body = route.request().postDataJSON();
    ids.push(body.requestId);
    calls += 1;
    if (calls === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }) });
    } else {
      await route.continue();
    }
  });
  await page.goto('/');
  await fillEnquiry(page, name, `retry.${randomUUID().slice(0, 8)}@example.test`, 'The back door lock is stiff and needs checking.');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByText(/temporarily unavailable/i)).toBeVisible();
  await expect(page.getByLabel('Full name')).toHaveValue(name);
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Enquiry received' })).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  await expect(page.locator('#form-status code')).toHaveText(ids[0]);
});

test('a terminal 409 resets the request id before the next send', async ({ page }) => {
  const ids: string[] = [];
  let calls = 0;
  await page.route('**/api/enquiries', async (route: any) => {
    const body = route.request().postDataJSON();
    ids.push(body.requestId);
    calls += 1;
    if (calls === 1) {
      await route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: 'REQUEST_ID_REUSED', message: 'This request reference was already used for different details. Start a new request.' }),
      });
    } else {
      await route.continue();
    }
  });
  await page.goto('/');
  await fillEnquiry(page, unique('Conflict Customer'), `conflict.${randomUUID().slice(0, 8)}@example.test`, 'The radiator in the front room is cold and noisy.');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Start a new request' })).toBeVisible();
  await expect(page.locator('#form-error')).toContainText('already used');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Enquiry received' })).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[1]).not.toBe(ids[0]);
});

test('mobile layouts do not overflow the page, report field errors inline and expose no axe violations', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await fillEnquiry(page, unique('Mobile Customer'), 'not-an-email', 'The outside tap is dripping constantly.');
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.locator('#email-error')).toContainText('valid email');
  const width = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(width.doc).toBeLessThanOrEqual(width.viewport + 1);
  await axeClean(page);
  await page.getByLabel('Email address').fill(`mobile.${randomUUID().slice(0, 8)}@example.test`);
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.getByRole('heading', { name: 'Enquiry received' })).toBeVisible();
  await signIn(page);
  const staffWidth = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(staffWidth.doc).toBeLessThanOrEqual(staffWidth.viewport + 1);
  await axeClean(page);
});

test('a customer can complete the form using only the keyboard', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip-link')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Full name')).toBeFocused();
  await page.keyboard.type(unique('Keyboard Customer'));
  await page.keyboard.press('Tab');
  await page.keyboard.type(`keyboard.${randomUUID().slice(0, 8)}@example.test`);
  await page.keyboard.press('Tab');
  await page.keyboard.type('07700 900405');
  await page.keyboard.press('Tab'); // service select keeps its valid default
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('What has happened?')).toBeFocused();
  await page.keyboard.type('The bathroom tap drips all night and the sink is staining.');
  await page.keyboard.press('Tab'); // checked reply choice
  await page.keyboard.press('Tab');
  await page.keyboard.type('Mornings are easier.');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Send enquiry' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Enquiry received' })).toBeVisible();
});
