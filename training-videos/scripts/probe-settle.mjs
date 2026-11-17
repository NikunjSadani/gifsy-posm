// Probe: what keeps a page "unsettled" (spinners / incomplete images)? Read-only.
import { loadPlaywright } from '../kit/kit.mjs';
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await page.goto('http://localhost:3000/auth/login');
await page.getByLabel('Email', { exact: true }).fill('auditor@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'));
for (const u of ['/audit/installations', '/audit/installations/c2c26eb9dab71b11bd41484dc']) {
  await page.goto('http://localhost:3000' + u);
  await page.waitForTimeout(6000);
  const r = await page.evaluate(() => ({
    spins: [...document.querySelectorAll('.animate-spin')].map((e) => e.outerHTML.slice(0, 160) + ' | parent: ' + (e.parentElement?.outerHTML.slice(0, 160) ?? '')),
    imgs: [...document.images].filter((i) => !i.complete).map((i) => i.src.slice(0, 120) + ' loading=' + i.loading),
  }));
  console.log(u, JSON.stringify(r, null, 1));
}
await browser.close();
