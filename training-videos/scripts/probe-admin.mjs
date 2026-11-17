// Probe: screenshots of the admin screens used by videos 6 + 7 (no data changes).
//   node C:/Users/nikun/gifsy-posm/training-videos/scripts/probe-admin.mjs [path ...]
import path from 'node:path';
import fs from 'node:fs';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const OUT = path.join(TV_DIR, 'out', 'probe-admin');
fs.mkdirSync(OUT, { recursive: true });
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const ctx = await browser.newContext({ baseURL: 'http://localhost:3000', viewport: { width: 1440, height: 900 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 200)); });
await page.goto('/auth/login');
await page.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
console.log('landed', page.url());
const paths = process.argv.slice(2).length ? process.argv.slice(2) : [
  '/admin/analytics', '/admin/sites', '/admin/users', '/admin/vendors', '/admin/posm-types', '/admin/manual',
  '/admin/settings', '/admin/reports', '/admin/execution-report',
];
for (const p of paths) {
  await page.goto(p, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const f = path.join(OUT, p.replace(/[\/?=&]/g, '_') + '.png');
  await page.screenshot({ path: f, fullPage: true });
  console.log('shot', f);
}
await browser.close();
