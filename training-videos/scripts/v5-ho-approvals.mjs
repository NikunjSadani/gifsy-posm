// Video 5 — Head Office approvals (CLIENT_ADMIN acting as HO, desktop). Signed in before markStart.
// Run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v5-ho-approvals.mjs [take=1]
// Take n consumes video5_hoApprovals.recceHoPending[3n-3] (approve) + [3n-2] (reject),
// auditRejectedHoPending[2n-2] (overrule) + [2n-1] (uphold), reclassifyPending[n-1] (apply).
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

const take = Number(process.argv[2] || 1);
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const V = fx.video5_hoApprovals;
const RA = V.recceHoPending[3 * take - 3];
const RJ = V.recceHoPending[3 * take - 2];
const IO = V.auditRejectedHoPending[2 * take - 2];
const IU = V.auditRejectedHoPending[2 * take - 1];
const RC = V.reclassifyPending[take - 1];
if (!RA || !RJ || !IO || !IU || !RC) throw new Error(`no fixtures for take ${take}`);
console.log(`take ${take}: recce approve ${RA.site.code} | recce reject ${RJ.site.code} | overrule ${IO.site.code} | uphold ${IU.site.code} | reclassify ${RC.site.code}`);

const s = await startSession({
  name: '5 - HO - Approvals',
  device: 'desktop',
  baseURL: 'http://localhost:3000',
});
const p = s.page;
// The kit's request routing disables the browser HTTP cache, so the pre-roll warm-up below would not
// actually cache photos. Keep fetched photos in memory for the take (same approach as v8).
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
p.on('response', (r) => {
  if (r.url().includes('/api/') && r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
});

// ── helpers ──────────────────────────────────────────────────────────────────
/** Wait until every <img> on the page has finished loading (photos never shown half-loaded). */
async function imagesLoaded() {
  await p
    .waitForFunction(
      () => {
        const imgs = [...document.querySelectorAll('main img')];
        return imgs.every((i) => i.complete && i.naturalWidth > 0);
      },
      null,
      { timeout: 15000 },
    )
    .catch(() => console.warn('[v5] images not all loaded'));
  await s.pause(300);
}
/** Back on a queue: wait for the list to load and bring the page back to the top. */
async function queueReady() {
  await p.getByText(/\d+ pending/).first().waitFor({ timeout: 20000 });
  await p.waitForLoadState('networkidle').catch(() => {});
  await p.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await s.pause(700);
}
/** Click a button in the sticky bottom action bar with the caption cleared, so it never hides it. */
async function clickBar(locator, captionText) {
  await s.caption(captionText, { ms: 2600 });
  await s.clearCaption();
  await s.highlight(locator, 1200, { wait: false });
  await s.click(locator);
}
async function search(input, code) {
  await s.type(input, code);
  await p.getByText(/(^|\D)1 pending/).first().waitFor({ timeout: 15000 });
  await p.waitForLoadState('networkidle').catch(() => {});
  await s.pause(700);
}
async function openRecce(site) {
  await search(p.getByTestId('recce-ho-review-search'), site.code);
  await s.click(p.getByTestId('recce-ho-review-row').filter({ hasText: site.code }).first(), { pauseAfter: 300 });
  const t0 = Date.now();
  await p.getByTestId('recce-ho-review-approve').waitFor({ timeout: 60000 });
  if (Date.now() - t0 > 4000) console.warn(`[v5] SLOW detail load ${Date.now() - t0} ms — retake`);
  await imagesLoaded();
}
async function openInstall(site) {
  await search(p.getByPlaceholder('Search by outlet code…'), site.code);
  await s.click(p.locator('a[href^="/admin/ho-review/"]').filter({ hasText: site.code }).first(), { pauseAfter: 300 });
  const t0 = Date.now();
  await p.getByText('Before · Recce').first().waitFor({ timeout: 60000 });
  if (Date.now() - t0 > 4000) console.warn(`[v5] SLOW detail load ${Date.now() - t0} ms — retake`);
  await imagesLoaded();
}

// ── Sign in off-camera ───────────────────────────────────────────────────────
await s.goto('/auth/login');
await p.getByLabel('Email', { exact: true }).fill(fx.users.admin.email);
await p.getByLabel('Password', { exact: true }).fill(fx.password);
await p.getByRole('button', { name: 'Sign in', exact: true }).click();
await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
// Pre-roll (trimmed): warm each detail page's photos so nothing loads slowly on camera.
for (const [url, ready] of [
  [`/admin/recce-ho-review/${RA.recceId}`, () => p.getByTestId('recce-ho-review-approve')],
  [`/admin/recce-ho-review/${RJ.recceId}`, () => p.getByTestId('recce-ho-review-approve')],
  [`/admin/ho-review/${IO.installId}`, () => p.getByText('Before · Recce').first()],
  [`/admin/ho-review/${IU.installId}`, () => p.getByText('Before · Recce').first()],
  [`/admin/ho-review/${RC.installId}`, () => p.getByText('Before · Recce').first()],
  ['/audit/installations', () => p.locator('a[href^="/audit/installations/"]').first()],
]) {
  const t0 = Date.now();
  await s.goto(url);
  await ready().waitFor({ timeout: 90000 });
  await p
    .waitForFunction(() => [...document.querySelectorAll('main img')].every((i) => i.complete), null, { timeout: 90000 })
    .catch(() => console.warn('[v5] warm-up images still loading'));
  console.log(`[v5] warm-up ${url} ${Date.now() - t0} ms`);
}
await s.goto('/admin/recce-ho-review');
await p.getByTestId('recce-ho-review-row').first().waitFor({ timeout: 60000 });
await imagesLoaded();
await s.moveTo({ x: 900, y: 140 }, { duration: 1 });
await s.pause(1200);
s.markStart();

// ── HO recce review ─────────────────────────────────────────────────────────
await s.caption('HO recce review: recces the ASM approved, waiting for Head Office', { ms: 3200 });
await s.highlight(p.getByText('ASM approved · awaiting HO').first(), 2600, { wait: false });
await s.callout({ title: 'Two-level approval', line: 'ASM approves first, then Head Office signs off', icon: 'layers', ms: 3800 });

await s.caption('Search by outlet code and open the recce', { ms: 400 });
await openRecce(RA.site);
await s.caption(`${RA.site.name}: who captured it, when, and where`, { ms: 3000 });
await s.caption('Look through the element photos and sizes', { ms: 400 });
await s.scrollTo(p.getByText(/^Element photos/), { block: 'start' });
await s.pause(2600);
await clickBar(p.getByTestId('recce-ho-review-approve'), 'Everything checks out — click Approve');
await s.caption('Approval unlocks installation at this outlet', { ms: 2400 });
await s.click(p.getByRole('dialog', { name: 'Approve this recce?' }).getByRole('button', { name: 'Approve' }), { pauseAfter: 300 });
await p.waitForURL(/\/admin\/recce-ho-review$/, { timeout: 15000 });
await queueReady();
await s.caption('Done — the vendor can now install here', { ms: 2600 });

await s.caption('Next, a recce that needs to be redone', { ms: 400 });
await openRecce(RJ.site);
await s.scrollTo(p.getByText(/^Element photos/), { block: 'start' });
await s.pause(2200);
await clickBar(p.getByTestId('recce-ho-review-reject'), 'Photos not good enough? Click Reject');
await s.caption('It goes back to the field team to re-capture and resubmit', { ms: 400 });
await s.highlight(p.getByTestId('reject-sendback-warning'), 3400);
await s.caption('Choose a reason and add a note', { ms: 400 });
await s.click(p.locator('#reject-reason-code'), { pauseAfter: 300 });
await p.locator('#reject-reason-code').selectOption('BLURRY');
await s.pause(900);
await s.type(p.locator('#reject-reason-note'), 'Photos are unclear — please re-shoot in daylight.', { delay: 45 });
await s.pause(500);
await s.click(p.getByRole('button', { name: 'Reject recce' }), { pauseAfter: 300 });
await p.waitForURL(/\/admin\/recce-ho-review$/, { timeout: 15000 });
await queueReady();
await s.caption('Once resubmitted, it comes back here for Head Office review', { ms: 3200 });

// ── Install HO review ───────────────────────────────────────────────────────
await s.caption('Now open HO review from the menu', { ms: 400 });
await s.click(p.getByRole('link', { name: 'HO review', exact: true }));
await p.getByRole('heading', { name: 'HO review' }).waitFor({ timeout: 15000 });
await queueReady();
await s.caption('Installations the auditor rejected, plus element changes', { ms: 3000 });
await s.caption('Each row shows why the auditor rejected it', { ms: 400 });
await s.highlight(p.getByText(/^Auditor:/).first().locator('..'), 2600);

await s.caption('Search by outlet code and open one', { ms: 400 });
await openInstall(IO.site);
await s.caption('The auditor’s reason is shown at the top', { ms: 400 });
await s.highlight(p.getByText('Auditor rejection').locator('..'), 3000);
await s.caption('Compare the recce photo with the installed photo', { ms: 400 });
await s.scrollTo(p.getByText('Before · Recce').first(), { block: 'start' });
await s.pause(600);
await s.callout({ title: 'Before vs after, side by side', line: 'Recce and install photos, plus the distance', icon: 'compare', ms: 3800, wait: false });
await s.highlight(p.getByTestId('element-header').first(), 3800);
await clickBar(p.getByRole('button', { name: 'Approve (override)' }), 'Installed correctly? Overrule the auditor');
await s.caption('The audit record stays on file', { ms: 2400 });
await s.click(p.getByRole('dialog', { name: 'Override the audit rejection?' }).getByRole('button', { name: 'Approve' }), { pauseAfter: 300 });
await p.waitForURL(/\/admin\/ho-review$/, { timeout: 15000 });
await queueReady();
await s.caption('Overruled — this installation now counts as Audited', { ms: 600 });
await s.callout({ title: 'Head Office can overrule audit rejections', line: 'Counted as audited in every report', icon: 'shield', ms: 3800 });

await s.caption('Next, an audit rejection Head Office agrees with', { ms: 400 });
await openInstall(IU.site);
await s.scrollTo(p.getByText('Before · Recce').first(), { block: 'start' });
await s.pause(2400);
await clickBar(p.getByRole('button', { name: 'Uphold rejection' }), 'Agree with the auditor? Uphold the rejection');
await s.caption('Upholding is final — the installation closes as rejected', { ms: 400 });
await s.type(p.getByPlaceholder('Why the escalation is declined…'), 'Agree with the auditor — installation not acceptable.', { delay: 45 });
await s.pause(500);
await s.click(p.getByRole('dialog', { name: 'Uphold rejection' }).getByRole('button', { name: 'Uphold rejection' }), { pauseAfter: 300 });
await p.waitForURL(/\/admin\/ho-review$/, { timeout: 15000 });
await queueReady();
await s.caption('Your note is saved with your name and the time', { ms: 600 });
await s.callout({ title: 'Full audit trail', line: 'Every decision timestamped, with remarks', icon: 'clock', ms: 3800 });

// ── Element change (reclassify) ─────────────────────────────────────────────
await s.caption('Element change: the auditor proposes a different type', { ms: 400 });
await openInstall(RC.site);
await s.highlight(p.getByText('Element reclassification proposed').locator('..'), 3400);
await s.scrollTo(p.getByText('Before · Recce').first(), { block: 'start' });
await s.caption('Does the new type match what was installed?', { ms: 3000 });
await clickBar(p.getByRole('button', { name: 'Apply & return to auditor' }), 'Agree? Apply the change');
await s.caption('The new type is saved and goes back to the auditor', { ms: 2600 });
await s.click(p.getByRole('dialog', { name: 'Apply this element reclassification?' }).getByRole('button', { name: 'Apply change' }), { pauseAfter: 300 });
await p.waitForURL(/\/admin\/ho-review$/, { timeout: 15000 });
await queueReady();
await s.caption('The auditor now does the final audit with the new type', { ms: 3000 });

// ── Auditor team (multi-auditor) ────────────────────────────────────────────
await s.caption('Auditor team: how each auditor is doing', { ms: 400 });
await s.click(p.locator('aside').getByRole('link', { name: 'Auditor team', exact: true }));
await p.getByRole('table', { name: 'Auditor figures' }).waitFor({ timeout: 30000 });
await p.waitForLoadState('networkidle').catch(() => {});
await s.pause(800);
await s.callout({ title: 'Team performance at a glance', line: 'Workload, speed and Head Office overrules per auditor', icon: 'chart', ms: 3800, wait: false });
await s.caption('One row per auditor for the dates you pick', { ms: 3000 });
const figs = p.getByRole('table', { name: 'Auditor figures' });
const th = (name) => figs.getByRole('columnheader', { name, exact: true });
await s.caption('Workload: assigned, approved, rejected and pending now', { ms: 300 });
await s.highlight(th('Assigned'), 1300, { wait: false });
await s.pause(450);
await s.highlight(th('Pending now'), 1800);
await s.caption('Speed: average time to decide and the oldest waiting item', { ms: 300 });
await s.highlight(th('Avg time to decide'), 1400, { wait: false });
await s.pause(600);
await s.highlight(th('Oldest pending'), 1800);
await s.caption('Overruled by HO: their rejections you later approved', { ms: 300 });
await s.highlight(th('Overruled by HO'), 2600);

// ── Audit queue: every auditor's work, "Assigned to" ────────────────────────
// Head Office has no menu link to the audit console — it is opened at its address (/audit).
await s.caption('Head Office can also open the audit queue, at /audit', { ms: 1400 });
await s.goto('/audit/installations');
await p.getByRole('heading', { name: 'Audit queue' }).waitFor({ timeout: 30000 });
await p.locator('a[href^="/audit/installations/"]').first().waitFor({ timeout: 30000 });
await imagesLoaded();
await s.pause(1200);
await s.pause(600);
await s.caption('Every auditor’s waiting installations, with who it is assigned to', { ms: 300 });
await s.highlight(p.getByText('Assigned to', { exact: true }).nth(1).locator('..'), 2600);
const focusName = 'Kavita Menon';
await s.caption(`Filter by auditor, e.g. ${focusName}`, { ms: 500 });
const asel = p.locator('#assignee-filter');
await s.click(asel, { pauseAfter: 300 });
await asel.selectOption({ label: focusName });
await p.waitForLoadState('networkidle').catch(() => {});
await imagesLoaded();
await s.pause(1600);
await s.caption('Open one — Head Office can still audit any installation', { ms: 500 });
const qrow = p.locator('a[href^="/audit/installations/"]').first();
await s.click(qrow, { pauseAfter: 300 });
await p.getByRole('heading', { level: 1 }).waitFor({ timeout: 30000 });
await p.waitForLoadState('networkidle').catch(() => {});
await imagesLoaded();
await s.pause(800);
const approveBtn = p.getByRole('button', { name: /^Approve/ }).first();
await s.caption('Approve or reject it yourself — the decision is credited to you', { ms: 3000 });
await s.clearCaption(); // the decision buttons sit in the bottom bar, under the caption
await s.moveTo(approveBtn);
await s.highlight(p.getByRole('button', { name: /^Reject/ }).first().locator('..'), 2600);
await s.caption('That’s HO approvals: recces, audit rejections, element changes, team', { ms: 3200 });
await s.hideCursor();

const res = await s.finish();
console.log('API errors during take:', errors.length ? errors : 'none');
console.log(res);
