import { chromium } from 'playwright';
import { checkForm } from './check_form.mjs';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:15860' ? route.continue() : route.abort(),
  );
  await checkForm(page, 'http://127.0.0.1:15860');
  console.log('PASS: consent, quote, approval, test delivery, dry-run CRM and duplicate replay');
} catch {
  console.error('FAIL: run this check against a fresh local demo.');
  process.exitCode = 1;
} finally {
  await browser.close();
}
