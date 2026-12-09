// Video 9 — Auditor Admin: team, queues, rates, payments, reports (desktop).
// Prep first (re-runnable, demo DB only):  node C:/Users/nikun/gifsy-posm/training-videos/scripts/v9-prep-auditor-admin.mjs
// Then:                                    node C:/Users/nikun/gifsy-posm/training-videos/scripts/v9-auditor-admin.mjs
// Consumes: the Apex Displays · Maharashtra · Dangler DRAFT (submitted on camera) and every unpaid
// approved element of the vendors picked (a payment report is generated on camera) — re-run the prep,
// which approves fresh installations and puts the rate back to DRAFT, before another take.
//
// Navigation note: under load the local server sometimes stalls a client-side (RSC) navigation, so
// page moves are shown as a cursor click + a real full load of the same URL (same as videos 4 and 8).
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const DL_DIR = path.join(TV_DIR, 'out', 'v9-downloads');
fs.mkdirSync(DL_DIR, { recursive: true });
const LOGIN = 'auditadmin@kwality.in';
const API = 'http://localhost:4000/v1';

// ---- Node-side look-ups (never on camera) ----
async function apiLogin(email) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: fx.clientId, email, password: 'Password123' }),
  });
  if (!r.ok) throw new Error(`login ${email} ${r.status} — run v9-prep-auditor-admin.mjs first`);
  return (await r.json()).data.accessToken;
}
const tok = await apiLogin(LOGIN);
const api = async (method, p, body) => {
  const r = await fetch(`${API}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j.data;
};
// Vendors to pick on camera: those with something ready to pay; held vendors first so the held list shows.
const all = await api('POST', '/payments/preview', { vendorIds: [] });
if (!all.lineCount) throw new Error('Nothing payable — run v9-prep-auditor-admin.mjs first');
const heldVendor = (all.held || [])[0]?.vendorId;
const payVendors = (all.vendors || []).sort((a, b) => b.lineCount - a.lineCount).map((v) => v.vendorId);
const pickIds = [...new Set([heldVendor, ...payVendors].filter(Boolean))].slice(0, 2);
const vendorNames = new Map((all.vendors || []).map((v) => [v.vendorId, v.vendorName]));
for (const h of all.held || []) if (h.vendorName) vendorNames.set(h.vendorId, h.vendorName);
console.log('pick vendors:', pickIds.map((id) => vendorNames.get(id) || id), 'held vendor:', heldVendor);
// The auditor whose queue we filter to on camera: the one holding the most waiting items.
const team = await api('GET', '/audit/team-stats');
const focus = [...team.auditors].filter((a) => a.isActive).sort((a, b) => b.pendingNow - a.pendingNow)[0];
console.log('queue filter auditor:', focus.name, focus.pendingNow);
const rates = await api('GET', '/element-rates');
const rateRows = rates.items || rates.rates || rates;
const dangler = rateRows.find((x) => /apex/i.test(x.vendorName) && /dangler/i.test(x.elementName));
if (!dangler || dangler.status !== 'DRAFT') throw new Error(`Apex Dangler rate is ${dangler?.status} — run the prep`);

const s = await startSession({ name: '9 - Auditor Admin - Team, queues and payments', device: 'desktop', baseURL: 'http://localhost:3000' });
const { page } = s;
const mediaCache = new Map();
await s.context.route('**/api/media/view**', async (route) => {
  const u = route.request().url();
  let hit = mediaCache.get(u);
  if (!hit) {
    const resp = await route.fetch();
    hit = { status: resp.status(), headers: resp.headers(), body: await resp.body() };
    if (hit.status === 200) mediaCache.set(u, hit);
  }
  await route.fulfill(hit);
});
process.on('uncaughtException', async (e) => {
  console.error(e);
  await page.screenshot({ path: path.join(TV_DIR, 'out', 'v9-error.png') }).catch(() => {});
  console.error('url at failure:', page.url());
  process.exit(1);
});
process.on('unhandledRejection', async (e) => {
  console.error(e);
  await page.screenshot({ path: path.join(TV_DIR, 'out', 'v9-error.png') }).catch(() => {});
  console.error('url at failure:', page.url());
  process.exit(1);
});

async function settle() {
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
  await page
    .waitForFunction(
      () =>
        ![...document.querySelectorAll('.animate-spin, .animate-pulse')].some((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
        }) && !/Loading…|Loading\.\.\./.test(document.body.innerText),
      null,
      { timeout: 15000 },
    )
    .catch(() => console.warn('[v9] settle timeout at', page.url()));
}
async function nav(locator, url) {
  const { x, y } = await s.moveTo(locator);
  await s.pause(300);
  await page.evaluate(([a, b]) => window.__kit && (window.__kit.down(true), window.__kit.ripple(a, b)), [x, y]);
  await s.pause(250);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await settle();
}
async function smoothScrollY(y, ms = 1000) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'smooth' }), y);
  await s.pause(ms);
}
async function scrollElTo(locator, topPx, ms = 1000) {
  const y = await locator.first().evaluate((el, t) => el.getBoundingClientRect().top + window.scrollY - t, topPx);
  await smoothScrollY(Math.max(0, y), ms);
}
async function waitImgs(timeout = 20000) {
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('img')].every((im) => {
          const r = im.getBoundingClientRect();
          const vis = r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
          return !vis || (im.complete && im.naturalWidth > 0);
        }),
      null,
      { timeout },
    )
    .catch(() => console.warn('[v9] images still loading at', page.url()));
}
const tab = (name) => page.getByRole('navigation', { name: 'Auditor Admin' }).getByRole('link', { name, exact: true });
// recording-only whitespace so the last section on a page can scroll clear of the caption bar
const padBottom = () => page.evaluate(() => { (document.querySelector('main') || document.body).style.paddingBottom = '380px'; });

// ---- pre-roll (trimmed): warm the queue photos as the Auditor Admin, then sign out ----
await s.goto('/auth/login');
await page.getByLabel('Email', { exact: true }).fill(LOGIN);
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL('**/auditor-admin', { timeout: 60000 });
await page.evaluate(async (aid) => {
  const urls = new Set();
  for (const ep of ['/api/audit/installations?page=1&limit=50', `/api/audit/installations?assignedAuditorId=${aid}&page=1&limit=50`]) {
    const j = await (await fetch(ep)).json();
    for (const it of (j.data || j).items || [])
      for (const c of it.compare || [])
        for (const p of [c.installPhoto, c.reccePhoto])
          if (p && p.viewPath) urls.add('/api' + p.viewPath.slice(3));
  }
  const list = [...urls].flatMap((u) => [u, u + '&size=thumb']);
  let i = 0;
  const w = async () => { while (i < list.length) await fetch(list[i++]).then((r) => r.arrayBuffer()).catch(() => {}); };
  await Promise.all(Array.from({ length: 6 }, w));
}, focus.id);
await s.click(page.getByRole('button', { name: 'Log out' }), { pauseAfter: 0 });
await page.waitForURL('**/auth/login**', { timeout: 30000 });
await settle();
await s.pause(600);

// ================= Scene 0: login =================
s.markStart();
await s.caption('Sign in with your Auditor Admin email and password', { ms: 1000 });
await s.login(LOGIN, 'Password123');
await page.getByRole('heading', { name: 'Auditor team' }).waitFor({ timeout: 30000 });
await page.getByRole('table', { name: 'Auditor figures' }).waitFor({ timeout: 30000 });
await settle();

// ================= Scene 1: Team =================
await s.caption('You land on the Team page: every auditor’s workload and figures', { ms: 600 });
await s.callout({ title: 'Team performance at a glance', line: 'Workload, speed and Head Office overrules per auditor', icon: 'chart', ms: 3600 });
await s.caption('Pick the dates: last 7, 30 or 90 days, or your own range', { ms: 400 });
await s.click(page.getByRole('button', { name: 'Last 7 days' }), { pauseAfter: 600 });
await settle();
await s.pause(1200);
await s.click(page.getByRole('button', { name: 'Last 30 days' }), { pauseAfter: 600 });
await settle();
const figures = page.getByRole('table', { name: 'Auditor figures' });
const th = (name) => figures.getByRole('columnheader', { name, exact: true });
await s.caption('One row per auditor: assigned, approved and rejected', { ms: 300 });
await s.highlight(th('Assigned'), 1400, { wait: false });
await s.pause(500);
await s.highlight(th('Approved'), 1400, { wait: false });
await s.pause(500);
await s.highlight(th('Rejected'), 1600);
await s.caption('Element changes they proposed, and work pending now', { ms: 300 });
await s.highlight(th('Element changes proposed'), 1600, { wait: false });
await s.pause(700);
await s.highlight(th('Pending now'), 1800);
await s.caption('Waiting on HO: an element change is with Head Office', { ms: 300 });
await s.highlight(th('Waiting on HO'), 2400);
await s.caption('How fast they decide, and their oldest waiting item', { ms: 300 });
await s.highlight(th('Avg time to decide'), 1500, { wait: false });
await s.pause(700);
await s.highlight(th('Oldest pending'), 1800);
await s.caption('Overruled by HO: their rejections Head Office later approved', { ms: 300 });
await s.highlight(th('Overruled by HO'), 2600);
await s.caption('Work is shared out equally and automatically between auditors', { ms: 400 });
await s.callout({ title: 'Work shared out automatically', line: 'Equal by count, taking turns — no manual allocation', icon: 'users', ms: 3600 });
await s.caption('Equal by count: a faster auditor does not get extra work', { ms: 2800 });
// chart
await padBottom();
await scrollElTo(page.getByRole('heading', { name: /Decisions per/ }), 150, 1100);
await s.caption('The chart shows each auditor’s decisions per day', { ms: 2800 });
await s.caption('“Show the numbers” gives the exact count for every day', { ms: 400 });
await s.click(page.getByText(/Show the numbers/), { pauseAfter: 600 });
await scrollElTo(page.getByText(/Show the numbers/), 200, 900);
await s.pause(2200);

// ================= Scene 2: Queues =================
await smoothScrollY(0, 700);
await s.caption('Queues: every auditor’s waiting installations', { ms: 400 });
await nav(tab('Queues'), '/auditor-admin/queues');
await page.getByRole('heading', { name: 'Auditor queues' }).waitFor({ timeout: 30000 });
await settle();
await waitImgs();
await s.pause(600);
await s.caption('Each one shows which auditor it is assigned to', { ms: 300 });
await s.highlight(page.getByText('Assigned to', { exact: true }).nth(1), 2600);
await s.caption(`Filter by one auditor, e.g. ${focus.name}`, { ms: 500 });
const sel = page.locator('#assignee-filter');
await s.click(sel, { pauseAfter: 300 });
await sel.selectOption(focus.id);
await page.waitForFunction(() => !document.querySelector('main .animate-spin'), null, { timeout: 30000 }).catch(() => {});
await settle();
await waitImgs();
await s.pause(800);
await s.caption(`Now only ${focus.name.split(' ')[0]}’s queue is listed, oldest first`, { ms: 2600 });
await s.caption('Open one to look at it', { ms: 500 });
const firstRow = page.locator('a[href^="/auditor-admin/queues/"]').first();
const href = await firstRow.getAttribute('href');
await nav(firstRow, href);
await page.getByRole('heading', { level: 1 }).waitFor({ timeout: 30000 });
await settle();
await waitImgs();
await s.pause(600);
await s.caption('Photos, distance and checks — exactly what the auditor sees', { ms: 2600 });
const viewOnly = page.getByText(/^View only\./).first();
await s.caption('View only: only the assigned auditor or Head Office can decide', { ms: 300 });
await s.highlight(viewOnly, 2800);

// ================= Scene 3: Rates =================
await smoothScrollY(0, 600);
await s.caption('Rates: enter element rates for Head Office to approve', { ms: 400 });
await nav(tab('Rates'), '/auditor-admin/rates');
await page.getByRole('heading', { name: 'Element rates' }).waitFor({ timeout: 30000 });
await settle();
await s.pause(600);
await s.caption('One rate per vendor, state and element', { ms: 2200 });
const editBtn = page.getByRole('button', { name: /^Edit Apex Displays.*Dangler/ });
await padBottom();
await scrollElTo(editBtn, 380, 1000);
await s.caption('Edit the Apex Displays Dangler rate for Maharashtra', { ms: 400 });
await s.click(editBtn, { pauseAfter: 500 });
const amt = page.getByLabel(/^Draft amount for Apex Displays.*Dangler/);
await s.type(amt, '450', { delay: 140, pauseAfter: 500 });
await s.click(page.getByRole('button', { name: 'Save draft amount' }), { pauseAfter: 0 });
await page.getByText('Draft saved — submit it when ready').waitFor({ timeout: 15000 });
await s.pause(1200);
await s.caption('Submit it — it goes to Head Office for approval', { ms: 400 });
const row = page.getByRole('row').filter({ hasText: 'Apex Displays' }).filter({ hasText: 'Dangler' });
await s.click(row.getByRole('button', { name: 'Submit' }), { pauseAfter: 0 });
await page.getByText('Sent to Head Office for approval').waitFor({ timeout: 15000 });
await s.pause(1000);
await s.caption('Once Head Office approves it, the rate is locked', { ms: 2800 });

// ================= Scene 4: Payments =================
await smoothScrollY(0, 600);
await s.caption('Payments: pay vendors for audit-approved work', { ms: 400 });
await nav(tab('Payments'), '/auditor-admin/payments');
await page.getByRole('heading', { name: 'Payment reports' }).waitFor({ timeout: 30000 });
await settle();
await padBottom();
await scrollElTo(page.getByRole('heading', { name: 'Cost summary' }), 110, 1100);
await settle();
await s.caption('The cost summary: approved-unpaid, paid and held, per vendor', { ms: 3200 });
await smoothScrollY(0, 1000);
await s.caption('Choose the vendors to pay', { ms: 400 });
await s.click(page.getByLabel('Choose vendors'), { pauseAfter: 600 });
const vgroup = page.getByRole('group', { name: 'Vendors to include' });
await vgroup.waitFor({ timeout: 15000 });
for (const id of pickIds) {
  const nm = vendorNames.get(id);
  await s.click(vgroup.locator('label').filter({ hasText: nm }).locator('input'), { pauseBefore: 200, pauseAfter: 500 });
}
await s.caption('Preview first — nothing is saved yet', { ms: 400 });
await s.click(page.getByRole('button', { name: 'Preview', exact: true }), { pauseAfter: 0 });
await page.getByRole('heading', { name: /Preview — nothing saved yet/ }).waitFor({ timeout: 30000 });
await settle();
await scrollElTo(page.getByRole('heading', { name: /Preview — nothing saved yet/ }), 110, 900);
await s.caption('Ready to pay: the total, by vendor and by element', { ms: 300 });
await s.highlight(page.getByTestId('grand-total'), 2600);
await scrollElTo(page.getByRole('heading', { name: 'By vendor and element' }), 200, 1000);
await s.pause(1800);
const held = page.locator('#held-heading');
await scrollElTo(held, 260, 1000);
await s.caption(
  (all.heldCount ?? 0) > 0
    ? 'Held: left out, with the reason — paid in a later report once fixed'
    : 'Nothing held: missing rates, states or sizes would be listed here',
  { ms: 300 },
);
await s.highlight(held.locator('xpath=ancestor::section[1]'), 3000);
const genBtn = page.getByRole('button', { name: 'Generate payment report' });
await scrollElTo(genBtn, 420, 900);
await s.caption('Generate the payment report', { ms: 300 });
await s.click(genBtn, { pauseAfter: 700 });
const dlg = page.getByRole('dialog');
await dlg.waitFor({ timeout: 10000 });
await s.caption('It is final: these elements are marked paid, once', { ms: 600 });
await s.callout({ title: 'Each element paid only once', line: 'A paid element can never go into another report', icon: 'shield', ms: 3600 });
const dlP = page.waitForEvent('download', { timeout: 120000 });
await s.click(dlg.getByRole('button', { name: 'Generate and mark paid' }), { pauseAfter: 0 });
const dl = await dlP;
await dl.saveAs(path.join(DL_DIR, dl.suggestedFilename()));
await page.getByText(/generated — \d+ elements marked paid/).first().waitFor({ timeout: 20000 });
await settle();
await smoothScrollY(0, 800);
await s.caption('Done: the Excel downloads straight away', { ms: 3000 });
await scrollElTo(page.getByRole('heading', { name: 'History' }), 110, 1200);
await settle();
await s.caption('History keeps every report — download its Excel again any time', { ms: 600 });
const dlBtn = page.getByRole('button', { name: /^Download PR-\d+ Excel$/ }).first();
const dlP2 = page.waitForEvent('download', { timeout: 120000 });
await s.click(dlBtn, { pauseAfter: 0 });
const dl2 = await dlP2;
await dl2.saveAs(path.join(DL_DIR, 'history-' + dl2.suggestedFilename()));
await s.pause(2000);

// ================= Scene 5: Reports =================
await smoothScrollY(0, 600);
await s.caption('Reports: the same outlet report Head Office sees', { ms: 400 });
await nav(tab('Reports'), '/auditor-admin/reports');
await page.locator('table').first().waitFor({ timeout: 30000 });
await settle();
await waitImgs();
await s.pause(800);
await s.caption('Pick “Installed” to see outlets with installed elements', { ms: 300 });
await s.click(page.getByRole('tab', { name: 'Installed', exact: true }), { pauseAfter: 400 });
await page.getByRole('heading', { level: 1 }).filter({ hasText: /Install/i }).waitFor({ timeout: 20000 }).catch(() => {});
await settle();
await waitImgs();
await s.pause(1200);
await s.caption('It includes the cost columns for each element', { ms: 300 });
const scroller = page.locator('table').first().locator('xpath=..');
const costLeft = await scroller.evaluate((el) => {
  const h = [...el.querySelectorAll('thead th')].find((t) => /cost|amount|rate|₹/i.test(t.textContent || ''));
  if (!h) return null;
  const r = h.getBoundingClientRect();
  const c = el.getBoundingClientRect();
  return el.scrollLeft + r.left - c.left - 200;
});
console.log('cost column offset:', costLeft);
if (costLeft != null) {
  await scroller.evaluate((el, x) => el.scrollTo({ left: x, behavior: 'smooth' }), costLeft);
  await s.pause(1200);
  await waitImgs();
  const costTh = page.locator('thead th').filter({ hasText: /cost|amount|rate|₹/i }).first();
  await s.highlight(costTh, 2600);
}
await s.caption('Download it as Excel, or export outlets to PowerPoint', { ms: 300 });
await s.highlight(page.getByRole('button', { name: /Download \.xlsx/ }), 2400);
if (costLeft != null) {
  await scroller.evaluate((el) => el.scrollTo({ left: 0, behavior: 'smooth' }));
  await s.pause(800);
}

// ================= Scene 6: close =================
await smoothScrollY(0, 600);
await nav(tab('Team'), '/auditor-admin');
await page.getByRole('table', { name: 'Auditor figures' }).waitFor({ timeout: 30000 });
await settle();
await s.pause(500);
await s.caption('An auditor is away? Their installations wait for them', { ms: 3000 });
await s.caption('Head Office deactivates a login to share that work out', { ms: 400 });
await s.callout({ title: 'Full audit trail', line: 'Every assignment and re-share is logged: from, to, why', icon: 'clock', ms: 3600 });
await s.caption('That is the Auditor Admin: team, queues, rates and payments', { ms: 3000 });
await s.finish();
for (const f of fs.readdirSync(DL_DIR)) console.log('download:', f, fs.statSync(path.join(DL_DIR, f)).size, 'bytes');
