// Probe (read-only + downloads): vendor report filter/select/export, map zoom + pin, auditor filters.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const out = path.join(TV_DIR, 'out', 'probe-v4v8');
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const shot = async (page, n) => {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(out, `${n}.png`) });
};
async function login(ctx, email) {
  const page = await ctx.newPage();
  await page.goto('http://localhost:3000/auth/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('Password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
  await page.waitForLoadState('networkidle').catch(() => {});
  return page;
}
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await login(ctx, 'auditor@kwality.in');
  await page.goto('http://localhost:3000/audit/installations');
  await page.getByRole('button', { name: 'Filters' }).click();
  await page.getByPlaceholder('Town').fill('Thane');
  await shot(page, 'b1-aud-town');
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await login(ctx, 'vendorho@kwality.in');
  await page.waitForTimeout(3000);
  // map: scroll into view, click a cluster
  const mapCard = page.locator('h2', { hasText: 'Your outlets' }).locator('xpath=../..');
  await mapCard.scrollIntoViewIfNeeded();
  await shot(page, 'b2-map');
  const clusters = page.locator('.analytics-cluster');
  console.log('clusters', await clusters.count());
  await clusters.first().click();
  await shot(page, 'b3-map-zoom1');
  for (let i = 0; i < 4 && (await page.locator('.analytics-pin').count()) === 0; i++) {
    await page.locator('.analytics-cluster').first().click();
    await page.waitForTimeout(1000);
  }
  console.log('pins', await page.locator('.analytics-pin').count());
  await shot(page, 'b4-map-zoom2');
  await page.locator('.analytics-pin').first().click({ force: true });
  await shot(page, 'b5-pin');
  // KPI drill
  await page.getByText('Pending install audit').click();
  await shot(page, 'b6-drill');
  await page.keyboard.press('Escape');
  await page.goto('http://localhost:3000/vendor/execution-report');
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.getByPlaceholder('Outlet code').fill('KWO21002');
  await page.waitForTimeout(2500);
  await shot(page, 'b7-filter');
  // scroll table right to see photos
  await page.locator('table').evaluate((t) => (t.parentElement.scrollLeft = 900));
  await shot(page, 'b8-right');
  await page.locator('table').evaluate((t) => (t.parentElement.scrollLeft = 0));
  const boxes = page.locator('tbody input[type=checkbox]');
  for (let i = 0; i < 3; i++) await boxes.nth(i).check();
  const t0 = Date.now();
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.getByRole('button', { name: /Export PPT/ }).click()]);
  console.log('ppt', dl.suggestedFilename(), Date.now() - t0, 'ms');
  await shot(page, 'b9-ppt');
  const t1 = Date.now();
  const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.getByRole('button', { name: /Download \.xlsx/ }).click()]);
  console.log('xlsx', dl2.suggestedFilename(), Date.now() - t1, 'ms');
  await shot(page, 'b10-xlsx');
  await ctx.close();
}
await browser.close();
