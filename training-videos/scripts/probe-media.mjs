// Probe: media/view latency + cache headers (read-only).
import { loadPlaywright } from '../kit/kit.mjs';
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await page.goto('http://localhost:3000/auth/login');
await page.getByLabel('Email', { exact: true }).fill('auditor@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'));
const r = await page.evaluate(async () => {
  const res = await fetch('/api/audit/installations/c2c26eb9dab71b11bd41484dc');
  const j = await res.json();
  const d = j.data ?? j;
  return JSON.stringify(d.compare[0]).slice(0, 900);
});
console.log(r);
const urls = await page.evaluate(async () => {
  const res = await fetch('/api/audit/installations/c2c26eb9dab71b11bd41484dc');
  const j = await res.json();
  const d = j.data ?? j;
  const out = [];
  JSON.stringify(d, (k, v) => { if (typeof v === 'string' && /media|view|posm-media/.test(v) && v.length < 400) out.push(v); return v; });
  return out;
});
console.log(urls);
for (let i = 0; i < 2; i++) {
  for (const u of urls.filter((x) => x.startsWith('/')).slice(0, 2)) {
    const t = Date.now();
    const h = await page.evaluate(async (p) => {
      const url = p.startsWith('/v1/') ? '/api' + p.slice(3) : p;
      const res = await fetch(url);
      const b = await res.arrayBuffer();
      return { s: res.status, cc: res.headers.get('cache-control'), len: b.byteLength };
    }, u);
    console.log(i, u.slice(0, 60), h, Date.now() - t, 'ms');
  }
}
await browser.close();
