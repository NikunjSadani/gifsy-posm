// Probe (no recording): screenshots of the ASM + HO screens and the state of the fixture records.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, TV_DIR } from '../kit/kit.mjs';

const OUT = path.join(TV_DIR, 'out', 'probe-v2-v5');
fs.mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const { chromium } = loadPlaywright();
const browser = await chromium.launch();

async function as(email, fn) {
  const ctx = await browser.newContext({ baseURL: 'http://localhost:3000', viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto('/auth/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('Password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
  await page.waitForLoadState('networkidle').catch(() => {});
  console.log(email, 'landed on', page.url());
  await fn(page);
  await ctx.close();
}
const shot = async (page, n) => {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, `${n}.png`), fullPage: true });
};
const api = (page, url) => page.evaluate(async (u) => {
  const r = await fetch(u);
  return { status: r.status, body: await r.json().catch(() => null) };
}, url);

const mode = process.argv[2] || 'all';
if (mode === 'all' || mode === 'asm') {
  await as(fx.users.asm.email, async (page) => {
    await shot(page, 'asm-dashboard');
    await page.goto('/review/recces');
    await shot(page, 'asm-queue');
    for (const r of fx.video2_asmApprove.recces) {
      const res = await api(page, `/api/approval/recces/${r.recceId}`);
      const d = res.body?.data ?? res.body;
      console.log('v2', r.site.code, r.site.name, res.status, d?.status, 'geo', JSON.stringify(d?.integrity));
    }
    await page.goto(`/review/recces/${fx.video2_asmApprove.recces[0].recceId}`);
    await shot(page, 'asm-detail');
  });
}
if (mode === 'all' || mode === 'ho') {
  await as(fx.users.admin.email, async (page) => {
    await page.goto('/admin/recce-ho-review');
    await shot(page, 'ho-recce-queue');
    for (const r of fx.video5_hoApprovals.recceHoPending) {
      const res = await api(page, `/api/recce-ho-review/recces/${r.recceId}`);
      const d = res.body?.data ?? res.body;
      console.log('v5 recce', r.site.code, r.site.name, res.status, d?.hoReviewStatus, d?.recceMode);
    }
    await page.goto(`/admin/recce-ho-review/${fx.video5_hoApprovals.recceHoPending[0].recceId}`);
    await shot(page, 'ho-recce-detail');
    await page.goto('/admin/ho-review');
    await shot(page, 'ho-install-queue');
    for (const r of [...fx.video5_hoApprovals.auditRejectedHoPending, ...fx.video5_hoApprovals.reclassifyPending]) {
      const res = await api(page, `/api/ho-review/installations/${r.installId}`);
      const d = res.body?.data ?? res.body;
      console.log('v5 inst', r.site.code, r.site.name, res.status, d?.kind, d?.hoReviewStatus, d?.reclassifyStatus);
    }
    await page.goto(`/admin/ho-review/${fx.video5_hoApprovals.auditRejectedHoPending[0].installId}`);
    await shot(page, 'ho-install-detail');
    await page.goto(`/admin/ho-review/${fx.video5_hoApprovals.reclassifyPending[0].installId}`);
    await shot(page, 'ho-reclassify-detail');
  });
}
await browser.close();
