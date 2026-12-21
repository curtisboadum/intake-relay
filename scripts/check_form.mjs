import assert from 'node:assert/strict';

export async function checkForm(page, url) {
  assert(new URL(url).hostname === '127.0.0.1');
  page.setDefaultTimeout(55000);
  await page.goto(url);

  assert.match(await page.locator('.mode').innerText(), /SYNTHETIC DEMO/);
  assert((await page.locator('#approve').isVisible()) === false);

  assert((await page.locator('#consent').isChecked()) === false);

  await page.click('#submit');
  assert(await page.locator('#consent').evaluate((input) => input.validity.valueMissing));

  await page.check('#consent');
  await page.click('#submit');
  await page.locator('#approve:visible:enabled').waitFor();

  const statusText = await page.locator('#status').innerText();
  assert(statusText.match(/AWAITING APPROVAL/));

  const resultText = await page.locator('#result').innerText();
  assert(resultText.match(/90 \/ 100/));
  assert(await page.locator('#result blockquote').isVisible());

  await page.click('#approve');
  await page.getByText('Dry run', { exact: true }).waitFor();

  const finalStatus = await page.locator('#status').innerText();
  assert(finalStatus.match(/DELIVERED TEST/));
  assert((await page.locator('#approve').isVisible()) === false);

  await page.click('#repeat');
  await page.getByText(/Duplicate blocked/).waitFor();
  await page.locator('#repeat:enabled').waitFor();

  const finalStatus2 = await page.locator('#status').innerText();
  assert(finalStatus2.match(/DELIVERED TEST/));
  assert((await page.locator('#reject').isVisible()) === false);

  return { stage: 'DELIVERED_TEST', replay: true, crm: 'DRY_RUN' };
}
