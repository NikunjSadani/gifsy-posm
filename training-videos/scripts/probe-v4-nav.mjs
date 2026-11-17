// Probe: time the queue-row -> detail soft navigation (read-only).
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8')).video4_audit;
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => m.type() === 'error' && console.log('console error:', m.text().slice(0, 200)));
await page.goto('http://localhost:3000/auth/login');
await page.getByLabel('Email', { exact: true }).fill('auditor@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'));
for (const rec of [fx.normal[1], fx.distance[0], fx.change[0]]) {
  await page.goto('http://localhost:3000/audit/installations');
  await page.getByPlaceholder('Search by outlet code…').pressSequentially(rec.site.code, { delay: 60 });
  await page.waitForFunction((id) => {
    const r = document.querySelectorAll('a[href^="/audit/installations/"]');
    return r.length === 1 && r[0].getAttribute('href') === `/audit/installations/${id}`;
  }, rec.installId);
  await page.waitForTimeout(1000);
  const t = Date.now();
  await page.locator(`a[href="/audit/installations/${rec.installId}"]`).click();
  const ok = await page.waitForURL(`**/${rec.installId}`, { timeout: 20000 }).then(() => true, () => false);
  console.log(rec.site.code, ok, Date.now() - t, 'ms');
}
await browser.close();
