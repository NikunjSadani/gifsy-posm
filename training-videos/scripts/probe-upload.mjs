// Probe: start the outlet bulk-upload job via the API and print the raw response + final job state.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

if (process.argv[3] === 'delete') {
  const { createRequire } = await import('node:module');
  const { Client } = createRequire(path.join(TV_DIR, '..', 'api', 'package.json'))('pg');
  const pg = new Client({ connectionString: 'postgresql://postgres@localhost:5433/posm_demo' });
  await pg.connect();
  const d = await pg.query(`DELETE FROM sites s WHERE s.code ~ '^KWO3[0-9]{5}$' AND NOT EXISTS (SELECT 1 FROM recces r WHERE r."siteId"=s.id) AND NOT EXISTS (SELECT 1 FROM installations i WHERE i."siteId"=s.id)`);
  const j = await pg.query(`DELETE FROM bulk_jobs WHERE "fileName" IN ('probe.xlsx','outlet-upload-demo.xlsx')`);
  console.log('deleted', d.rowCount, j.rowCount);
  await pg.end();
}
const { chromium } = loadPlaywright();
const b = await chromium.launch();
const ctx = await b.newContext({ baseURL: 'http://localhost:3000' });
const p = await ctx.newPage();
await p.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
await p.getByLabel('Password', { exact: true }).fill('Password123');
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
const list = await p.request.get('/api/bulk-jobs?kind=SITE_UPLOAD&limit=10');
console.log('list', list.status(), (await list.text()).slice(0, 800));
if (process.argv[2] === 'start') {
  const file = path.join(TV_DIR, 'assets', 'outlet-upload-demo.xlsx');
  const r = await p.request.post('/api/sites/bulk-upload', {
    multipart: { file: { name: 'probe.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: fs.readFileSync(file) } },
  });
  console.log('start', r.status(), (await r.text()).slice(0, 800));
}
await b.close();
