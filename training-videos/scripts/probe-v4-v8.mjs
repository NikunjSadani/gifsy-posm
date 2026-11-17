// Probe (no state changes): screenshots of the auditor + vendor HO screens for scripting v4/v8.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const out = path.join(TV_DIR, 'out', 'probe-v4v8');
fs.mkdirSync(out, { recursive: true });
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const shot = async (page, n) => {
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(out, `${n}.png`), fullPage: false });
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

// Auditor
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await login(ctx, 'auditor@kwality.in');
  console.log('auditor landed', page.url());
  await shot(page, 'a1-landing');
  await page.goto('http://localhost:3000/audit/installations');
  await page.waitForLoadState('networkidle').catch(() => {});
  await shot(page, 'a2-queue');
  const v = fx.video4_audit;
  const ids = { similar: v.similar[0].installId, distance: v.distance[0].installId, change: v.change[0].installId, normal: v.normal[0].installId };
  for (const [k, id] of Object.entries(ids)) {
    await page.goto(`http://localhost:3000/audit/installations/${id}`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await shot(page, `a3-${k}`);
    await page.screenshot({ path: path.join(out, `a3-${k}-full.png`), fullPage: true });
  }
  // queue search
  await page.goto('http://localhost:3000/audit/installations');
  await page.getByPlaceholder('Search by outlet code…').fill(v.similar[0].site.code);
  await shot(page, 'a4-search');
  await ctx.close();
}
// Vendor HO
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await login(ctx, 'vendorho@kwality.in');
  console.log('vendor landed', page.url());
  await page.waitForTimeout(4000);
  await shot(page, 'v1-landing');
  await page.screenshot({ path: path.join(out, 'v1-full.png'), fullPage: true });
  await page.goto('http://localhost:3000/vendor/execution-report');
  await page.waitForLoadState('networkidle').catch(() => {});
  await shot(page, 'v2-report');
  await ctx.close();
}
await browser.close();
console.log('done');
