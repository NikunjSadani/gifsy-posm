// Probe: the bulk upload through the real UI (no recording); prints the POST response.
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const { Client } = createRequire(path.join(TV_DIR, '..', 'api', 'package.json'))('pg');
const pg = new Client({ connectionString: 'postgresql://postgres@localhost:5433/posm_demo' });
await pg.connect();
const d = await pg.query(`DELETE FROM sites s WHERE s.code ~ '^KWO3[0-9]{5}$' AND NOT EXISTS (SELECT 1 FROM recces r WHERE r."siteId"=s.id) AND NOT EXISTS (SELECT 1 FROM installations i WHERE i."siteId"=s.id)`);
const j = await pg.query(`DELETE FROM bulk_jobs WHERE "fileName" IN ('probe.xlsx','outlet-upload-demo.xlsx')`);
console.log('deleted', d.rowCount, j.rowCount);
await pg.end();

const { chromium } = loadPlaywright();
const b = await chromium.launch();
const ctx = await b.newContext({ baseURL: 'http://localhost:3000', viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
await p.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
await p.getByLabel('Password', { exact: true }).fill('Password123');
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
await p.goto('/admin/sites');
await p.getByRole('button', { name: 'New outlet' }).click();
await p.getByRole('tab', { name: 'Bulk upload' }).click();
if (process.argv[2] === 'tpl') {
  const [dl] = await Promise.all([p.waitForEvent('download'), p.getByRole('button', { name: 'Download template' }).click()]);
  console.log('template', await dl.path());
  await p.waitForTimeout(1500);
}
p.on('response', (r) => { if (r.status() >= 400) console.log('resp', r.status(), r.url()); });
await p.getByLabel('Choose an .xlsx file').setInputFiles(path.join(TV_DIR, 'assets', 'outlet-upload-demo.xlsx'));
const [resp] = await Promise.all([
  p.waitForResponse((r) => r.url().includes('/api/sites/bulk-upload') && r.request().method() === 'POST', { timeout: 60000 }),
  p.getByRole('dialog').getByRole('button', { name: 'Upload', exact: true }).click(),
]);
console.log('POST', resp.status(), (await resp.text()).slice(0, 600));
await p.waitForTimeout(3000);
await b.close();
