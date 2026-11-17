// Probe: time the Recce Report PPT export for the given outlet codes (read-only).
//   node probe-pptx.mjs KWO210019,KWO210029,KWO210032 [installed]
import { loadPlaywright } from '../kit/kit.mjs';

const codes = process.argv[2] || 'KWO210019';
const mode = process.argv[3];
const { chromium } = loadPlaywright();
const b = await chromium.launch();
const ctx = await b.newContext({ baseURL: 'http://localhost:3000' });
const p = await ctx.newPage();
await p.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
await p.getByLabel('Password', { exact: true }).fill('Password123');
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
for (const url of process.argv[4] === 'geo' ? ['/api/analytics/geo?stage=install', '/api/analytics/geo?stage=recce', '/api/analytics/geo?stage=install', '/api/analytics/summary', '/api/analytics/geo?stage=install'] : [
  `/api/reports/outlet-execution.pptx?outletCodes=${codes}${mode ? '&mode=installed' : ''}`,
  `/api/reports/outlet-execution.xlsx?town=Andheri${mode ? '&mode=installed' : ''}`,
  `/api/analytics/drilldown.xlsx?metric=total-outlets`,
]) {
  const t0 = Date.now();
  const r = await p.request.get(url, { timeout: 300000 }).catch((e) => ({ status: () => 'ERR ' + e.message, body: async () => Buffer.alloc(0) }));
  const body = await r.body();
  console.log(url, r.status(), body.length, 'bytes', Date.now() - t0, 'ms', body.length < 400 ? body.toString() : '');
}
await b.close();
