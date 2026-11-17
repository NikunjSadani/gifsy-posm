// Video 2 — ASM approves / rejects a recce (desktop: the ASM console is desktop/tablet-first).
// Run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v2-asm-approve.mjs [take=1]
// Take n consumes video2_asmApprove.recces[3n-3] (approve) and [3n-2] (reject). [3n-1] is only
// ticked for the bulk-approve demo (dialog cancelled — nothing is approved).
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

// Arg: a take number, or explicit indices "approve,reject,spare" (e.g. 5,7,8) to reuse unspent spares.
const arg = process.argv[2] || '1';
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const R = fx.video2_asmApprove.recces;
const [ia, ij, ib] = arg.includes(',') ? arg.split(',').map(Number) : [3 * arg - 3, 3 * arg - 2, 3 * arg - 1];
const take = arg;
const A = R[ia];
const J = R[ij];
const B = R[ib];
if (!A || !J || !B) throw new Error(`no fixtures for take ${take}`);
console.log(`take ${take}: approve ${A.site.code} ${A.site.name} | reject ${J.site.code} ${J.site.name}`);

const s = await startSession({
  name: '2 - ASM - Approve a recce',
  device: 'desktop',
  baseURL: 'http://localhost:3000',
});
const p = s.page;
// The kit's request routing disables the browser HTTP cache, so queue thumbnails re-loaded (grey)
// every time the queue re-rendered. Keep every fetched photo in memory for the whole take instead
// (same approach as v8); the warm-up below fills it.
const mediaCache = new Map();
await s.context.route('**/api/media/view**', async (route) => {
  if (route.request().method() !== 'GET') return route.fallback();
  const u = route.request().url();
  let hit = mediaCache.get(u);
  if (!hit) {
    const resp = await route.fetch();
    hit = { status: resp.status(), headers: resp.headers(), body: await resp.body() };
    if (hit.status === 200) mediaCache.set(u, hit);
  }
  await route.fulfill(hit);
});
const errors = [];
const pending = new Map();
p.on('request', (r) => r.url().includes('/api/') && pending.set(r, Date.now()));
p.on('requestfinished', (r) => pending.delete(r));
p.on('requestfailed', (r) => { errors.push(`FAILED ${r.failure()?.errorText} ${r.url()}`); pending.delete(r); });
process.on('exit', () => {
  for (const [r, t] of pending) console.log(`still pending ${Date.now() - t} ms: ${r.method()} ${r.url()}`);
});
p.on('response', (r) => {
  if (r.url().includes('/api/') && r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
});

async function scrollElTop(locator, topPx, ms = 1000) {
  const y = await locator.first().evaluate((el, t) => el.getBoundingClientRect().top + window.scrollY - t, topPx);
  await p.evaluate((top) => window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' }), y);
  await s.pause(ms);
}
async function openByCode(site) {
  await s.type(p.getByLabel('Outlet code'), site.code);
  await s.click(p.getByRole('button', { name: 'Filter' }));
  await p.getByText('1 recce awaiting review', { exact: true }).waitFor({ timeout: 15000 });
  await p.waitForLoadState('networkidle').catch(() => {});
  await s.pause(700);
  await s.click(p.locator(`a[href^="/review/recces/"]`).filter({ hasText: site.code }).first(), { pauseAfter: 400 });
  try {
    const t0 = Date.now();
    await p.getByRole('button', { name: 'Approve', exact: true }).waitFor({ timeout: 60000 });
    if (Date.now() - t0 > 4000) console.warn(`[v2] SLOW detail ${Date.now() - t0} ms — retake`);
  } catch (e) {
    console.log('API errors so far:', errors);
    await p.screenshot({ path: path.join(TV_DIR, 'out', 'v2-fail.png') });
    console.log('FAIL at', p.url());
    throw e;
  }
  await p.waitForLoadState('networkidle').catch(() => {});
  await p
    .waitForFunction(() => [...document.querySelectorAll('main img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 })
    .catch(() => console.warn('[v2] photos not all loaded — retake'));
  // Recording-only whitespace below the page so "Element photos" can scroll to the very top: the
  // header card (geo-fence badge, top-right) then leaves the screen before any top-right callout.
  await p.evaluate(() => { (document.querySelector('main') || document.body).style.paddingBottom = '420px'; });
  await s.pause(900);
}

// Photos are served `private, max-age=300, Vary: Cookie`, so they can only be cached under the
// on-screen session. Right after the on-screen login a hidden tab in the SAME context loads the
// queue + both detail pages, so their ~70 thumbnails are cached before the queue is shown (on a
// slow media endpoint, uncached thumbnails starve the browser's 6 connections and stall the page).
async function warmUp() {
  const bg = await s.context.newPage();
  const t0 = Date.now();
  const imgs = (ms) =>
    bg
      .waitForFunction(() => [...document.querySelectorAll('main img')].every((i) => i.complete), null, { timeout: ms })
      .catch(() => console.warn('[v2] warm-up: images still loading'));
  await bg.goto('/review/recces');
  await bg.getByLabel('Outlet code').waitFor({ timeout: 90000 });
  await imgs(150000);
  for (const r of [A, J]) {
    await bg.goto(`/review/recces/${r.recceId}`);
    await bg.getByRole('button', { name: 'Approve', exact: true }).waitFor({ timeout: 90000 });
    await imgs(60000);
  }
  await bg.close();
  console.log(`[v2] warm-up done in ${Date.now() - t0} ms`);
}

await s.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).waitFor();
await s.pause(800);
s.markStart();
await s.caption('Sign in with your work email and password', { ms: 1200 });
await s.login(fx.users.asm.email, fx.password);
const warm = warmUp();

// ── Dashboard ────────────────────────────────────────────────────────────────
await p.getByTestId('review-funnel').waitFor({ timeout: 20000 });
await s.pause(800);
await s.caption('Your dashboard shows how many recces wait for you', { ms: 1500 });
await s.highlight(p.getByRole('link', { name: /awaiting your review/ }), 2200);
await s.caption('Below: your territory’s funnel, from outlet to installed', { ms: 1200 });
await s.highlight(p.getByTestId('review-funnel'), 3000);
await s.caption('All, App or Manual recces — switch with one click', { ms: 400 });
await s.highlight(p.getByRole('radiogroup').first(), 2800);
await s.caption('The same funnel, broken down by element type', { ms: 400 });
await s.scrollTo(p.getByText('Element wise execution funnel'), { block: 'start' });
await s.highlight(p.getByText('Element wise execution funnel').locator('..').locator('..'), 3000);
{
  const t0 = Date.now();
  await warm;
  if (Date.now() - t0 > 1500) console.warn(`[v2] waited ${Date.now() - t0} ms for warm-up ON CAMERA — check frames`);
}
await p.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
await s.pause(900);

// ── Queue ────────────────────────────────────────────────────────────────────
await s.caption('Open the queue to start reviewing', { ms: 800 });
await s.click(p.getByRole('link', { name: /awaiting your review/ }));
await p.getByLabel('Outlet code').waitFor();
await p.waitForLoadState('networkidle').catch(() => {});
await s.pause(800);
await s.caption('Oldest recces are on top — each row shows photos and who sent it', { ms: 3200 });
await s.caption('Search by outlet code or town to find one quickly', { ms: 600 });

// ── Recce 1: review + approve ───────────────────────────────────────────────
await openByCode(A.site);
await s.caption(`${A.site.name}: outlet, field executive and capture time`, { ms: 3000 });
await s.caption('Green badge: photos were taken inside the outlet geo-fence', { ms: 600 });
await s.highlight(p.getByText('Inside geo-fence').first(), 2800);
await s.caption('Distance from the outlet and GPS accuracy are recorded too', { ms: 400 });
await s.highlight(p.getByText('Distance from outlet').first().locator('..'), 3600);

// Callout only once the header card (geo-fence badge, top-right) has scrolled away, and fully
// gone before the photo is clicked/enlarged — it then sits over the photo backdrop only.
await s.caption('Each element has its own photo and GPS point', { ms: 400 });
// Photos sit BELOW the top-right callout area (heading ~250 px down), so callouts never cover them.
await scrollElTop(p.getByText(/^Element photos/), 250);
await s.pause(500);
await s.callout({ title: 'GPS-verified at the outlet', line: 'Distance from the outlet recorded on every photo', icon: 'map-pin', ms: 3600 });
await s.caption('Click a photo to zoom in — the red box marks the install spot', { ms: 600 });
await s.click(p.getByRole('button', { name: /Enlarge photo — slot 1/ }), { pauseAfter: 300 });
// No caption while enlarged: the bar would cover the photo's stamp line (outlet, name, GPS, IST time).
await s.clearCaption();
await s.pause(3600);
await s.click(p.getByRole('dialog', { name: 'Enlarged photo' }).getByRole('button', { name: 'Close' }), { pauseAfter: 700 });

await s.caption('Check the element type and the size measured on site', { ms: 400 });
await scrollElTop(p.getByText(/^Element photos/), 250);
await s.highlight(p.getByText(/Dimensions:/).first().locator('..'), 2600, { wait: false });
await s.callout({ title: 'Element sizes captured on site', line: 'Width × height for accurate printing', icon: 'ruler', ms: 3600 });

await s.caption('All good? Click Approve', { ms: 600 });
await s.click(p.getByRole('button', { name: 'Approve', exact: true }));
await s.caption('Approving sends the recce to Head Office for review', { ms: 2600 });
await s.click(p.getByRole('dialog', { name: 'Approve this recce?' }).getByRole('button', { name: 'Approve' }), { pauseAfter: 600 });
await p.waitForURL(/\/review\/recces$/, { timeout: 15000 });
await s.caption('Installation unlocks only after Head Office approves too', { ms: 600 });
await s.callout({ title: 'Two-level approval', line: 'ASM approves first, then Head Office', icon: 'layers', ms: 3800 });

// ── Recce 2: reject ──────────────────────────────────────────────────────────
await s.caption('Now a recce that is not right', { ms: 800 });
await openByCode(J.site);
await s.caption(`Review ${J.site.name} the same way`, { ms: 2200 });
await scrollElTop(p.getByText(/^Element photos/), 250);
await s.pause(1500);
await s.caption('If the recce is wrong, click Reject', { ms: 600 });
await s.click(p.getByRole('button', { name: 'Reject', exact: true }));
await s.caption('Rejecting an app recce is FINAL — no new app recce at this outlet', { ms: 400 });
await s.highlight(p.getByTestId('reject-final-warning'), 3600);
await s.caption('Pick a reason — it is required', { ms: 400 });
await s.click(p.locator('#reject-reason-code'), { pauseAfter: 300 });
await p.locator('#reject-reason-code').selectOption('DIMENSIONS_MISMATCH');
await s.pause(1200);
await s.caption('Add a note for the record (optional)', { ms: 300 });
await s.type(p.locator('#reject-reason-note'), 'Size entered does not match the space at the outlet.', { delay: 45 });
await s.pause(600);
await s.click(p.getByRole('button', { name: 'Reject recce' }), { pauseAfter: 600 });
await p.waitForURL(/\/review\/recces$/, { timeout: 15000 });
await s.caption('Rejected — the reason and time are saved on the recce', { ms: 600 });
await s.callout({ title: 'Full audit trail', line: 'Every decision logged with who, when and why', icon: 'clock', ms: 3800 });

// ── Bulk approve (shown, then cancelled) ─────────────────────────────────────
await p.getByRole('checkbox', { name: /for bulk approval/ }).first().waitFor({ timeout: 15000 });
await s.caption('Many clean recces? Tick them and approve together', { ms: 600 });
await s.click(p.getByRole('checkbox', { name: /for bulk approval/ }).nth(0), { pauseAfter: 500 });
await s.click(p.getByRole('checkbox', { name: /for bulk approval/ }).nth(1), { pauseAfter: 700 });
await s.click(p.getByRole('button', { name: 'Approve selected' }));
await s.caption('Anything already reviewed or outside your area is skipped', { ms: 3200 });
await s.caption('Not sure yet? Click Cancel — nothing is approved', { ms: 600 });
await s.click(p.getByRole('dialog', { name: 'Approve selected recces?' }).getByRole('button', { name: 'Cancel' }));
// untick so the queue is left as found
await p.getByRole('checkbox', { name: /for bulk approval/ }).nth(0).uncheck();
await p.getByRole('checkbox', { name: /for bulk approval/ }).nth(1).uncheck();

// ── Back to the dashboard / records ──────────────────────────────────────────
await s.caption('Go back to the Dashboard', { ms: 400 });
await s.click(p.getByRole('link', { name: 'Dashboard' }), { pauseAfter: 300 });
{
  const t0 = Date.now();
  await p.getByTestId('review-funnel').waitFor({ timeout: 60000 });
  if (Date.now() - t0 > 4000) console.warn(`[v2] SLOW dashboard ${Date.now() - t0} ms — retake`);
}
await p.waitForLoadState('networkidle').catch(() => {});
await p.getByText('Element wise execution funnel').waitFor({ timeout: 15000 }).catch(() => {});
await s.pause(600);
await s.caption('The funnel already includes the recce you just approved', { ms: 2800 });
await s.caption('Click any stage to see the outlets behind the number', { ms: 600 });
await s.click(p.getByTestId('funnel-tile-asm-approved'), { pauseAfter: 600 });
await p.waitForLoadState('networkidle').catch(() => {});
await s.pause(2600);
await s.caption('Download the list to Excel any time', { ms: 400 });
await s.highlight(p.getByRole('button', { name: 'Export these records to Excel' }).or(p.getByRole('link', { name: 'Export these records to Excel' })), 2600);
await s.click(p.getByRole('dialog').getByRole('button', { name: 'Close' }).last(), { pauseAfter: 800 });
await s.caption('That’s it — review, approve or reject, and track progress', { ms: 3200 });
await s.hideCursor();

const res = await s.finish();
console.log('API errors during take:', errors.length ? errors : 'none');
console.log(res);
