// Probe: time a few audit-queue API calls (read-only) to see whether the demo stack is responsive.
import { loadPlaywright } from '../kit/kit.mjs';
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
await page.goto('http://localhost:3000/auth/login');
await page.getByLabel('Email', { exact: true }).fill('auditor@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
let t = Date.now();
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 60000 });
console.log('login', Date.now() - t, 'ms');
for (const q of ['page=1&limit=1', 'page=1&limit=50', 'town=Thane&page=1&limit=50', 'siteCode=KWO210202&page=1&limit=50']) {
  t = Date.now();
  const r = await page.evaluate(async (qs) => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 60000);
    try { const res = await fetch(`/api/audit/installations?${qs}`, { signal: ctl.signal }); return res.status; } catch (e) { return String(e); }
  }, q);
  console.log(q, r, Date.now() - t, 'ms');
}
await browser.close();
