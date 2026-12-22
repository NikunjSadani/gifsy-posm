// Probe: screenshot the current admin screens used by videos 5/6/7 (no recording). Local demo only.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const OUT = path.join(TV_DIR, 'out', 'probe-rr');
fs.mkdirSync(OUT, { recursive: true });
const { chromium } = loadPlaywright();
const b = await chromium.launch();
const ctx = await b.newContext({ baseURL: 'http://localhost:3000', viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
await p.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
await p.getByLabel('Password', { exact: true }).fill('Password123');
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
const pages = process.argv.slice(2).length ? process.argv.slice(2) : [
  '/admin/analytics', '/admin/team', '/audit/installations', '/admin/ho-review', '/admin/recce-ho-review',
  '/admin/sites', '/admin/users', '/admin/settings', '/admin/reports', '/admin/execution-report', '/admin/vendors', '/admin/posm-types', '/admin/manual',
];
for (const u of pages) {
  await p.goto(u, { waitUntil: 'domcontentloaded' });
  await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(2500);
  const f = path.join(OUT, u.replace(/\W+/g, '_') + '.png');
  await p.screenshot({ path: f, fullPage: true });
  console.log(f);
}
await b.close();
