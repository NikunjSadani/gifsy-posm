// Video 4 — Auditor: audit an installation (desktop).
// Re-runnable: before recording it picks, per fixture list, the first installation that is still
// SUBMITTED (and not locked by a pending element change), so every take uses fresh spare records.
// Run:      node C:/Users/nikun/gifsy-posm/training-videos/scripts/v4-auditor.mjs
// Dry run:  node C:/Users/nikun/gifsy-posm/training-videos/scripts/v4-auditor-dry.mjs
//           (same video, but every decision is CANCELLED — consumes no records; output in out/dry)
//
// Navigation note: under load the local `next dev` server sometimes stalls a client-side (RSC)
// navigation for 10 s+. So page-to-page moves are shown as a cursor click + a real full-page load
// (page.goto) of the same URL the link points to — identical screens, no frozen frames.
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

const DRY = !!globalThis.V4_DRY;
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8')).video4_audit;

const s = await startSession({
  name: '4 - Auditor - Audit an installation',
  device: 'desktop',
  baseURL: 'http://localhost:3000',
  ...(DRY ? { outDir: path.join(TV_DIR, 'out', 'dry') } : {}),
});
const { page } = s;
// In-memory photo cache. The media endpoint watermarks on the fly (~1.5 s per photo) and the kit's
// request routing disables the browser HTTP cache, so each photo is fetched from the app once (in
// the pre-roll) and then served from here — on camera photos appear instantly, as on a warm device.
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
  await page.screenshot({ path: path.join(TV_DIR, 'out', 'v4-error.png') }).catch(() => {});
  console.error('url at failure:', page.url());
  process.exit(1);
});

// Multi-auditor (2026-12): each auditor sees ONLY the installations assigned to them (equal split,
// automatic). So the login is chosen before recording: the first demo auditor whose own queue holds an
// unused record of every kind this video needs (normal / far / similar / change). Read via the API
// directly (Node, never on camera).
const API = 'http://localhost:4000/v1';
const CLIENT_ID = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8')).clientId;
const AUDITOR_LOGINS = ['auditor@kwality.in', 'auditor2@kwality.in', 'auditor3@kwality.in', 'auditor4@kwality.in'];
async function ownQueueIds(email) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: CLIENT_ID, email, password: 'Password123' }),
  });
  if (!r.ok) return null;
  const tok = (await r.json()).data.accessToken;
  const q = await (await fetch(`${API}/audit/installations?page=1&limit=200`, { headers: { authorization: `Bearer ${tok}` } })).json();
  return new Set((q.data.items || []).filter((i) => i.status === 'SUBMITTED' && i.reclassifyStatus !== 'PENDING').map((i) => i.id));
}
let LOGIN = null;
let OWN = null;
for (const email of AUDITOR_LOGINS) {
  const ids = await ownQueueIds(email);
  if (!ids) continue;
  if (['normal', 'distance', 'similar', 'change'].every((k) => fx[k].some((r) => ids.has(r.installId)))) {
    LOGIN = email;
    OWN = ids;
    break;
  }
}
if (!LOGIN) throw new Error('No demo auditor holds an unused record of every kind (normal/far/similar/change) — reseed the demo DB');
console.log('auditor login:', LOGIN);

async function pick(list) {
  const r = list.find((x) => OWN.has(x.installId));
  if (r) return r;
  throw new Error('No unused fixture left in this list — reseed the demo DB');
}

async function smoothScrollY(y, ms = 900) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'smooth' }), y);
  await s.pause(ms);
}
/** Bottom action-bar click with the caption cleared first, so the bar never hides the button. */
async function clickBar(locator, captionText) {
  await s.caption(captionText, { ms: 1800 });
  await s.clearCaption();
  await s.highlight(locator, 1000, { wait: false });
  await s.click(locator, { pauseAfter: 700 });
}
async function settle() {
  const t = Date.now();
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
  // Only images inside the viewport (lazy off-screen images never "complete").
  await page
    .waitForFunction(
      () =>
        // no spinner (photo placeholder / list loader) visible in the viewport
        ![...document.querySelectorAll('.animate-spin')].some((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
        }),
      null,
      { timeout: 4000 },
    )
    .catch(() => console.warn('[v4] settle timeout at', page.url()));
  if (Date.now() - t > 2500) console.warn('[v4] slow settle', Date.now() - t, 'ms at', page.url());
}
/** Cursor clicks the link (glide + ripple), then a real full load of its URL. */
async function nav(locator, url) {
  const { x, y } = await s.moveTo(locator);
  await s.pause(300);
  await page.evaluate(([a, b]) => window.__kit && (window.__kit.down(true), window.__kit.ripple(a, b)), [x, y]);
  await s.pause(250);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await settle();
}
/** After a decision the app shows a toast and router.push()es to the queue; never wait on a stall. */
async function afterDecision(toastText) {
  await page.getByText(toastText).first().waitFor({ timeout: 20000 });
  const ok = await page.waitForURL('**/audit/installations', { timeout: 2500 }).then(() => true, () => false);
  if (!ok) await page.goto('/audit/installations', { waitUntil: 'domcontentloaded' });
  await settle();
}
const searchBox = () => page.getByPlaceholder('Search by outlet code…');
/** Type the outlet code, then wait until the FILTERED list has settled to exactly that row. */
async function search(rec) {
  await s.type(searchBox(), rec.site.code, { delay: 70, pauseAfter: 200 });
  await page.waitForFunction(
    (id) => {
      const rows = document.querySelectorAll('a[href^="/audit/installations/"]');
      return rows.length === 1 && rows[0].getAttribute('href') === `/audit/installations/${id}`;
    },
    rec.installId,
    { timeout: 45000 },
  );
  await settle();
  await s.pause(700);
  return page.locator(`a[href="/audit/installations/${rec.installId}"]`);
}
async function open(rec) {
  const row = await search(rec);
  await nav(row, `/audit/installations/${rec.installId}`);
  await page.getByRole('heading', { level: 1, name: rec.site.name }).waitFor({ timeout: 30000 });
  await settle();
  await s.pause(500);
}
async function toQueue() {
  await nav(page.getByRole('link', { name: 'Back to queue' }).first(), '/audit/installations');
}

// ---- pre-roll (trimmed): sign in, pick records, warm the photo cache, sign out ----
// The media endpoint watermarks on the fly (~1.5 s per photo, cached 5 min by the browser), so
// photos are fetched once here; on camera every photo then appears instantly, as on a warm device.
await s.goto('/auth/login');
await page.getByLabel('Email', { exact: true }).fill(LOGIN);
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL('**/audit', { timeout: 60000 });
const normal = await pick(fx.normal);
const far = await pick(fx.distance);
const similar = await pick(fx.similar);
const change = await pick(fx.change);
console.log('records:', normal.site.code, far.site.code, similar.site.code, change.site.code, DRY ? '(DRY)' : '');
const warmed = await page.evaluate(async (ids) => {
  const unwrap = (j) => (j && j.data !== undefined ? j.data : j);
  const items = [];
  const q = unwrap(await (await fetch('/api/audit/installations?page=1&limit=50')).json());
  items.push(...(q.items || []));
  for (const id of ids) items.push(unwrap(await (await fetch(`/api/audit/installations/${id}`)).json()));
  const urls = new Set();
  for (const it of items)
    for (const c of it.compare || [])
      for (const p of [c.installPhoto, c.reccePhoto])
        if (p && p.viewPath) urls.add(p.viewPath.startsWith('/v1/') ? '/api' + p.viewPath.slice(3) : p.viewPath);
  const list = [...urls].flatMap((u) => [u, u + (u.includes('?') ? '&' : '?') + 'size=thumb']);
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const u = list[i++];
      await fetch(u).then((r) => r.arrayBuffer()).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return list.length;
}, [normal.installId, far.installId, similar.installId, change.installId]);
console.log('warmed photos:', warmed);
await s.click(page.getByRole('button', { name: 'Log out' }), { pauseAfter: 0 });
await page.waitForURL('**/auth/login**', { timeout: 30000 });
await settle();
await s.pause(600);

// ================= Scene 1: login =================
s.markStart();
await s.caption('Sign in with your auditor email and password', { ms: 1000 });
await s.login(LOGIN, 'Password123');

// ================= Scene 2: dashboard =================
await page.getByText('Assigned to you').waitFor({ timeout: 15000 });
await settle();
await s.caption('Your dashboard: how many installations are assigned to you', { ms: 700 });
await s.highlight(page.getByText('Assigned to you').locator('xpath=../..'), 2300);
await s.caption('Open the review queue to start', { ms: 1000 });
await nav(page.getByRole('link', { name: /Start reviewing|Open the queue/ }), '/audit/installations');

// ================= Scene 3: queue =================
await page.getByRole('heading', { name: 'Review queue' }).waitFor();
await s.caption('Your queue: only the installations assigned to you, oldest first', { ms: 2800 });
await s.caption('Each card shows the outlet, the installer and the elements', { ms: 2500 });
const toCheck = page.getByText(/\d+ to check/).first();
if (await toCheck.count()) {
  await s.caption('"To check" marks installs with a warning to look at', { ms: 400 });
  await s.highlight(toCheck, 2500);
}
await s.caption('Search by outlet code to open an installation', { ms: 500 });

// ================= Scene 4: compare + approve (normal) =================
await open(normal);
await s.caption('Who installed it, when, and whether it was inside the geo-fence', { ms: 2800 });
await smoothScrollY(240, 1000);
await s.caption('Before (recce) and after (installed) photos, side by side', { ms: 400 });
await s.callout({ title: 'Before vs after, side by side', line: 'Recce and install photos, with the distance between them', icon: 'compare', ms: 3600 });
await s.caption('This pill shows how far apart the two photos were taken', { ms: 400 });
await s.highlight(page.getByTestId('distance-pill').first(), 2600);
await s.caption('Every photo is taken in the app camera, stamped with GPS and time', { ms: 400 });
await s.callout({ title: 'Camera-only, tamper-resistant photos', line: 'No gallery uploads; exact duplicate photos blocked', icon: 'camera', ms: 3600 });
await clickBar(page.getByRole('button', { name: 'Approve', exact: true }), 'All good? Approve it');
await s.caption('Confirm — this is the final QA sign-off', { ms: 1600 });
if (DRY) {
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Cancel' }), { pauseAfter: 300 });
  await page.goto('/audit/installations');
  await settle();
} else {
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Approve' }), { pauseAfter: 0 });
  await afterDecision('Installation approved');
}
await s.caption('Approved — it leaves your queue', { ms: 2200 });

// ================= Scene 5: a far install (amber pill) =================
await s.caption('Next: an install photo taken far from the recce spot', { ms: 400 });
await open(far);
await s.caption('Amber: farther than the geo-fence radius — look closely', { ms: 400 });
await s.highlight(page.getByTestId('farthest-from-recce'), 2800);
await toQueue();

// ================= Scene 6: similar photo -> reject =================
await s.caption('Next: one flagged by the similar-photo check', { ms: 400 });
await open(similar);
const badge = page.getByTestId('similar-to-recce-badge').first();
// Badge near the top: the top-right callout then sits beside it, not over the after-photo.
{
  const y = await badge.evaluate((el) => el.getBoundingClientRect().top + window.scrollY - 170);
  await smoothScrollY(Math.max(0, y), 1000);
}
await s.caption('"Looks very similar to the recce photo" — a hint, not a verdict', { ms: 400 });
await s.highlight(badge, 2600, { wait: false });
await s.callout({ title: 'Similar-photo alert', line: 'Near-identical before/after flagged — never blocks the field team', icon: 'alert', ms: 3600 });
await smoothScrollY(240, 900);
await s.caption('Compare the photos: the new board is not there', { ms: 2800 });
await clickBar(page.getByRole('button', { name: 'Reject', exact: true }), 'Not installed? Reject it');
await s.caption('Pick a reason and add a note', { ms: 600 });
const dlg = page.getByRole('dialog');
await s.click(dlg.locator('#reject-reason'), { pauseAfter: 300 });
await dlg.locator('#reject-reason').selectOption('POSM_NOT_VISIBLE');
await s.pause(800);
await s.type(dlg.locator('#reject-note'), 'New board not installed - same as recce photo', { delay: 40, pauseAfter: 700 });
if (DRY) {
  await s.click(dlg.getByRole('button', { name: 'Cancel' }), { pauseAfter: 300 });
  await page.goto('/audit/installations');
  await settle();
} else {
  await s.click(dlg.getByRole('button', { name: 'Reject installation' }), { pauseAfter: 0 });
  await afterDecision('Installation rejected');
}
await s.caption('A rejected install goes to Head Office for the final decision', { ms: 400 });
await s.callout({ title: 'Head Office has the final say', line: 'Rejections and element changes go to Head Office to decide', icon: 'shield', ms: 3600 });

// ================= Scene 7: change element type -> HO =================
await s.caption('Wrong element type on the recce? You can change it', { ms: 400 });
await open(change);
await smoothScrollY(240, 900);
await s.caption('This element was recced as a Non-lit Signage Board', { ms: 2600 });
{
  // Bring the reclassify card up to the middle so its button is clear of the caption bar.
  const h = page.getByRole('heading', { name: 'Reclassify element type' });
  const y = await h.evaluate((el) => el.getBoundingClientRect().top + window.scrollY - 300);
  await smoothScrollY(y, 1000);
}
await s.caption('Pick the correct type — here, Glow Sign Board', { ms: 500 });
const sel = page.getByLabel(`Element ${change.proposeSlot} type`);
await s.click(sel, { pauseAfter: 300 });
await sel.selectOption(change.proposeElementId);
await s.pause(1000);
await s.caption('Then propose the change', { ms: 700 }); // short: keeps the bar clear of the button
await s.click(page.getByRole('button', { name: /Propose reclassification/ }), { pauseAfter: 700 });
await s.caption('The change goes to Head Office for approval', { ms: 2400 });
if (DRY) {
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Cancel' }), { pauseAfter: 300 });
  await page.goto('/audit/installations');
  await settle();
} else {
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Send to HO' }), { pauseAfter: 0 });
  await afterDecision('Reclassification sent to HO');
}
await s.caption('Once Head Office applies it, it comes back to you for a final audit', { ms: 3000 });
await s.caption('That is the audit: compare, then approve, reject or reclassify', { ms: 2800 });
await s.finish();
