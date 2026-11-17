// Latency probe (read-only): times the ASM detail API, a media view and a page navigation.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
const ctx = await browser.newContext({ baseURL: 'http://localhost:3000', viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
let t = Date.now();
await page.goto('/auth/login');
console.log('login page', Date.now() - t, 'ms');
await page.getByLabel('Email', { exact: true }).fill(fx.users.asm.email);
await page.getByLabel('Password', { exact: true }).fill('Password123');
t = Date.now();
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 60000 });
console.log('sign in', Date.now() - t, 'ms');
const id = fx.video2_asmApprove.recces[11].recceId;
for (let i = 0; i < 3; i++) {
  const r = await page.evaluate(async (u) => {
    const t0 = performance.now();
    const res = await fetch(u);
    const j = await res.json().catch(() => null);
    const d = j?.data ?? j;
    const key = d?.posms?.[0]?.photo?.key;
    const t1 = performance.now();
    let media = null;
    if (key) {
      const m = await fetch(`/api/media/view?key=${encodeURIComponent(key)}`);
      media = { status: m.status, ms: Math.round(performance.now() - t1), cc: m.headers.get('cache-control'), vary: m.headers.get('vary') };
    }
    return { status: res.status, ms: Math.round(t1 - t0), media, err: res.status >= 400 ? JSON.stringify(j).slice(0, 300) : undefined };
  }, `/api/approval/recces/${id}`);
  console.log('detail api', JSON.stringify(r));
}
t = Date.now();
await page.goto(`/review/recces/${id}`);
await page.getByRole('button', { name: 'Approve', exact: true }).waitFor({ timeout: 90000 }).catch(() => console.log('detail page never loaded'));
console.log('detail page nav', Date.now() - t, 'ms');
await browser.close();
