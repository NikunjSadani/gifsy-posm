// Diagnostic: log in as fielda and print any toast text + timing (no recording kept).
import { loadPlaywright } from '../kit/kit.mjs';
const { chromium } = loadPlaywright();
const b = await chromium.launch();
const p = await (await b.newContext({ baseURL: 'http://localhost:3000' })).newPage();
const t0 = Date.now();
await p.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill('fielda@kwality.in');
await p.getByLabel('Password', { exact: true }).fill('Password123');
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
for (let i = 0; i < 60; i++) {
  const t = await p.locator('[role="status"]').allInnerTexts().catch(() => []);
  if (t.length) console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s toast: ${t.join(' | ')}`);
  if (!p.url().includes('/auth/login')) { console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s -> ${p.url()}`); break; }
  await p.waitForTimeout(1000);
}
await b.close();
