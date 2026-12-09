// Video 8 — Auditor + Vendor HO dashboards (desktop). READ-ONLY: changes no records (downloads only).
// Part 1: auditor (already signed in — login happens before the video starts).
// Part 2: vendor HO (login shown — first appearance of this role).
// Run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v8-auditor-vendorho-dashboards.mjs
//
// Navigation note: under load the local `next dev` server sometimes stalls a client-side (RSC)
// navigation, so page moves are shown as a cursor click + a real full load of the same URL.
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

const DL_DIR = path.join(TV_DIR, 'out', 'v8-downloads');
fs.mkdirSync(DL_DIR, { recursive: true });

const s = await startSession({
  name: '8 - Auditor and Vendor HO - Dashboards',
  device: 'desktop',
  baseURL: 'http://localhost:3000',
});
const { page } = s;
// In-memory photo cache (the media endpoint watermarks on the fly ~1.5 s/photo, and the kit's request
// routing disables the browser HTTP cache): fetched once from the app, then served from here.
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
  await page.screenshot({ path: path.join(TV_DIR, 'out', 'v8-error.png') }).catch(() => {});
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
    .catch(() => console.warn('[v8] settle timeout at', page.url()));
}
async function nav(locator, url) {
  const { x, y } = await s.moveTo(locator);
  await s.pause(300);
  await page.evaluate(([a, b]) => window.__kit && (window.__kit.down(true), window.__kit.ripple(a, b)), [x, y]);
  await s.pause(250);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await settle();
}
/** Wait until every visible OpenStreetMap tile has loaded (never show a grey map on camera). */
async function waitTiles() {
  const ok = () =>
    page
      .waitForFunction(
        () => {
          const t = [...document.querySelectorAll('.leaflet-tile')];
          return t.length > 0 && t.every((x) => x.classList.contains('leaflet-tile-loaded'));
        },
        null,
        { timeout: 6000 },
      )
      .then(() => true)
      .catch(() => false);
  for (let i = 0; i < 4; i++) {
    if (await ok()) return;
    // Leaflet sized itself while the card was still loading → no tiles requested. A resize event
    // makes it re-measure and fetch the tiles (what a user resizing/scrolling would trigger).
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  }
  console.warn('[v8] map tiles still loading');
}
/** Wait until every image visible in the viewport has finished loading (no placeholders on camera). */
async function waitImgs(timeout = 20000) {
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('img')].every((im) => {
          const r = im.getBoundingClientRect();
          let l = Math.max(r.left, 0), t = Math.max(r.top, 0), rr = Math.min(r.right, innerWidth), b = Math.min(r.bottom, innerHeight);
          // clip by scrolling ancestors (e.g. the report table's horizontal scroller)
          for (let p = im.parentElement; p && p !== document.body; p = p.parentElement) {
            const cs = getComputedStyle(p);
            if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
              const c = p.getBoundingClientRect();
              l = Math.max(l, c.left); t = Math.max(t, c.top); rr = Math.min(rr, c.right); b = Math.min(b, c.bottom);
            }
          }
          const vis = r.width > 0 && rr - l > 4 && b - t > 4;
          return !vis || (im.complete && im.naturalWidth > 0);
        }),
      null,
      { timeout },
    )
    .catch(() => console.warn('[v8] images still loading at', page.url()));
}
async function smoothScrollY(y, ms = 1000) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'smooth' }), y);
  await s.pause(ms);
}
async function scrollElTo(locator, topPx, ms = 1000) {
  const y = await locator.first().evaluate((el, t) => el.getBoundingClientRect().top + window.scrollY - t, topPx);
  await smoothScrollY(Math.max(0, y), ms);
}

/**
 * Warm the browser cache with every photo referenced by these JSON endpoints. The media endpoint
 * watermarks on the fly (~1.5 s per photo, cached 5 min), so on camera photos then appear at once.
 */
function warm(endpoints) {
  return page
    .evaluate(async (eps) => {
      const urls = new Set();
      for (const ep of eps) {
        try {
          const j = await (await fetch(ep)).json();
          JSON.stringify(j, (k, v) => {
            if (typeof v === 'string' && v.includes('media/view')) {
              const p = v.trim();
              urls.add(p.startsWith('/api/') ? p : p.startsWith('/v1/') ? '/api/' + p.slice(4) : p.startsWith('/') ? '/api' + p : '/api/' + p);
            }
            return v;
          });
        } catch {
          /* ignore */
        }
      }
      // Lists show the small cached thumbnail variant — warm exactly those URLs.
      const list = [...urls].map((u) => (u.includes('size=thumb') ? u : u + (u.includes('?') ? '&' : '?') + 'size=thumb'));
      let i = 0;
      const worker = async () => {
        while (i < list.length) await fetch(list[i++]).then((r) => r.arrayBuffer()).catch(() => {});
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      return list.length;
    }, endpoints)
    .catch(() => -1);
}

// ---- pre-roll (trimmed): sign the auditor in ----
await s.goto('/auth/login');
await page.getByLabel('Email', { exact: true }).fill('auditor@kwality.in');
await page.getByLabel('Password', { exact: true }).fill('Password123');
await page.getByRole('button', { name: 'Sign in', exact: true }).click();
await page.waitForURL('**/audit', { timeout: 30000 });
await page.getByText('Assigned to you').waitFor({ timeout: 30000 });
// The auditor sees only their own items (multi-auditor split), so filter by a town that is really in
// their queue: Thane if they have one there, else their most common town.
const TOWN = await page.evaluate(async () => {
  const j = await (await fetch('/api/audit/installations?page=1&limit=200')).json();
  const n = {};
  for (const i of (j.data || j).items || []) if (i.site && i.site.town) n[i.site.town] = (n[i.site.town] || 0) + 1;
  if (n.Thane >= 2) return 'Thane';
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Thane';
});
console.log('town filter:', TOWN);
console.log('warmed (auditor):', await warm(['/api/audit/installations?page=1&limit=50', `/api/audit/installations?town=${encodeURIComponent(TOWN)}&page=1&limit=50`]));
await settle();
await s.pause(800);

// ================= Part 1: Auditor =================
s.markStart();
await s.caption('The auditor’s dashboard: installations assigned to them', { ms: 600 });
await s.highlight(page.getByText('Assigned to you').locator('xpath=../..'), 2600);
await s.caption('It also shows how long the oldest one has been waiting', { ms: 400 });
await s.highlight(page.getByText(/Oldest waiting/), 2400);
await s.caption('Open the review queue', { ms: 900 });
await nav(page.getByRole('link', { name: /Start reviewing|Open the queue/ }), '/audit/installations');
await page.getByRole('heading', { name: 'Review queue' }).waitFor();
await waitImgs();
await s.caption('The queue lists only the installations assigned to them, oldest first', { ms: 400 });
await s.highlight(page.getByText(/installations? awaiting audit/), 2600);
await s.caption('Use filters to narrow it down, e.g. by town', { ms: 600 });
await s.click(page.getByRole('button', { name: 'Filters' }), { pauseAfter: 700 });
await s.type(page.getByPlaceholder('Town'), TOWN, { delay: 90, pauseAfter: 400 });
await page.waitForFunction(() => /awaiting audit/.test(document.body.innerText) && !document.querySelector('.animate-spin'), null, { timeout: 45000 });
await settle();
await waitImgs();
await s.pause(600);
await s.caption(`Now only ${TOWN} installations are listed`, { ms: 2800 });

// ---- switch user ----
await s.caption('Next: the Vendor HO (vendor head office) view', { ms: 600 });
await s.click(page.getByRole('button', { name: 'Log out' }), { pauseAfter: 0 });
await page.waitForURL('**/auth/login**', { timeout: 20000 });
await settle();
await s.pause(500);

// ================= Part 2: Vendor HO =================
await s.caption('The Vendor HO signs in with their own email and password', { ms: 800 });
await s.login('vendorho@kwality.in', 'Password123');
// Warm the report photos in the background while the dashboard scenes play.
const vendorWarm = warm(['/api/reports/outlet-execution?siteCode=KWO21002&page=1&limit=50']);
await page.getByRole('heading', { name: 'Fleet analytics' }).waitFor({ timeout: 30000 });
await settle();
await page.locator('.analytics-cluster').first().waitFor({ timeout: 30000 }).catch(() => {});
await settle();
await waitTiles();
await s.pause(800);
await s.caption('Fleet analytics: Mitra Marketing’s own outlets only', { ms: 3200 });
await s.caption('KPI tiles: approval rates, pending work and rejections', { ms: 400 });
await s.highlight(page.getByText('Pending install audit').locator('xpath=../..'), 2600);
await s.caption('Click a tile to list the records behind it', { ms: 700 });
await s.click(page.getByText('Pending install audit'), { pauseAfter: 600 });
const sheet = page.locator('[aria-label="Pending install audit"]');
await sheet.waitFor({ timeout: 20000 });
await page.waitForFunction(() => !document.querySelector('[aria-label="Pending install audit"] .animate-spin'), null, { timeout: 20000 }).catch(() => {});
await s.pause(600);
await s.caption('Every record here is one of their own outlets', { ms: 3000 });
await s.caption('Export the list to Excel straight from here', { ms: 400 });
await s.highlight(page.getByLabel('Export these records to Excel'), 2400);
await s.click(page.getByRole('button', { name: 'Close' }).last(), { pauseAfter: 800 });

// Funnel
await scrollElTo(page.getByText('Execution funnel').first(), 170, 1100);
await waitTiles();
await s.caption('The funnel: recce, approvals, installed and audited', { ms: 3400 });

// Map
await s.caption('The map shows every outlet’s stage, grouped into bubbles', { ms: 400 });
await s.callout({ title: 'Live outlet map', line: 'Every outlet’s stage on one clustered map', icon: 'map', ms: 3600 });
await s.caption('Click a bubble to zoom in', { ms: 600 });
for (let i = 0; i < 3; i++) {
  const pins = await page.locator('.analytics-pin').count();
  if (pins >= 3 && i > 0) break;
  // the bubble with the most outlets near the middle of the map
  const clusters = page.locator('.analytics-cluster');
  const n = await clusters.count();
  if (!n) break;
  let best = 0;
  let bestScore = -1;
  for (let k = 0; k < n; k++) {
    const b = await clusters.nth(k).boundingBox();
    if (!b || b.y < 470 || b.y > 760 || b.x < 760 || b.x > 1240) continue;
    const txt = Number((await clusters.nth(k).innerText()).replace(/\D/g, '')) || 0;
    if (txt > bestScore) {
      bestScore = txt;
      best = k;
    }
  }
  await s.click(clusters.nth(best), { pauseAfter: 600 });
  // A click on the map can make the page jump — put the funnel/map row back where it was.
  await scrollElTo(page.getByText('Execution funnel').first(), 170, 700);
  await waitTiles();
  await s.pause(700);
}
await scrollElTo(page.getByText('Execution funnel').first(), 170, 500);
// a pin well inside the visible map, clear of the caption bar
async function pickPin() {
  const pins = page.locator('.analytics-pin');
  const n = await pins.count();
  let fallback = null;
  for (let k = 0; k < n; k++) {
    const b = await pins.nth(k).boundingBox();
    if (!b || b.y < 260 || b.y > 640) continue;
    const txt = await pins.nth(k).innerText().catch(() => '');
    if (/Audited|Installed|HO approved/.test(txt)) return pins.nth(k);
    fallback = fallback ?? pins.nth(k);
  }
  return fallback ?? pins.first();
}
const pin = await pickPin();
await s.caption('Click a pin for that outlet’s details and stage', { ms: 600 });
await s.click(pin, { pauseAfter: 1600 });
await page.getByRole('region', { name: 'Outlet details' }).waitFor({ timeout: 10000 });
await s.highlight(page.getByRole('region', { name: 'Outlet details' }), 2600);

// Scorecard
// Lift the heading to ~1/3 of the viewport so the row (and its numbers) sits well above the caption bar.
const sc = page.getByRole('heading', { name: 'Your scorecard' });
// recording-only whitespace so the last section can scroll clear of the caption bar
await page.evaluate(() => { (document.querySelector('main') || document.body).style.paddingBottom = '360px'; });
await scrollElTo(sc, 260, 1200);
const scRow = page.locator('tbody tr').filter({ hasText: 'Mitra Marketing' }).last();
{
  const b = await scRow.boundingBox();
  if (b && b.y + b.height > 900 - 140) await scrollElTo(scRow, 420, 800);
  const b2 = await scRow.boundingBox();
  console.log('[v8] scorecard row box', b2 && Math.round(b2.y), b2 && Math.round(b2.y + b2.height));
}
await s.caption('Their scorecard has a single row: their own company', { ms: 400 });
await s.highlight(scRow, 2800);

// ================= Recce report + exports =================
console.log('warmed (vendor report):', await vendorWarm);
await smoothScrollY(0, 900);
await s.caption('Open the Recce Report', { ms: 800 });
await nav(page.getByRole('link', { name: 'Recce Report' }), '/vendor/execution-report');
await page.getByRole('heading', { name: 'Recce Report' }).waitFor({ timeout: 20000 });
await settle();
await s.caption('One row per recce — again only Mitra Marketing outlets', { ms: 400 });
// Callout here: the top-right of this page is empty space (filters/table start lower down).
await s.callout({ title: 'Vendor sees only their outlets', line: 'Strict data separation between vendors', icon: 'lock', ms: 3800 });
await s.caption('Filter by outlet code, town, region or state', { ms: 500 });
await s.type(page.getByPlaceholder('Outlet code'), 'KWO21002', { delay: 90, pauseAfter: 300 });
await page.waitForFunction(() => /· 1?\d outlets?/.test(document.body.innerText) && document.querySelectorAll('tbody tr').length <= 20 && !document.querySelector('.animate-spin'), null, { timeout: 20000 });
await settle();
await s.pause(800);
// Scroll the table sideways to show the recce photo columns, then back.
await s.caption('Scroll across for status, approvals and recce photos', { ms: 300 });
const scroller = page.locator('table').locator('xpath=..');
const maxLeft = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
const photoLeft = await scroller.evaluate((el) => {
  const img = el.querySelector('tbody img');
  if (!img) return null;
  const r = img.getBoundingClientRect();
  const c = el.getBoundingClientRect();
  return el.scrollLeft + r.left - c.left - 420;
});
const target = Math.max(0, Math.min(maxLeft, photoLeft ?? Math.round(maxLeft * 0.6)));
await scroller.evaluate((el, x) => el.scrollTo({ left: x, behavior: 'smooth' }), target);
await s.pause(1000);
await waitImgs();
await s.pause(2400);
await scroller.evaluate((el) => el.scrollTo({ left: 0, behavior: 'smooth' }));
await s.pause(1200);

await s.caption('Tick the outlets you want in the PowerPoint — up to 20', { ms: 500 });
const boxes = page.locator('tbody input[type=checkbox]');
for (let i = 0; i < 3; i++) await s.click(boxes.nth(i), { pauseBefore: 150, pauseAfter: 450 });
await s.pause(500);
await s.caption('Click Export PPT — the file downloads straight away', { ms: 500 });
const pptBtn = page.getByRole('button', { name: /Export PPT/ });
const dlP = page.waitForEvent('download', { timeout: 120000 });
await s.click(pptBtn, { pauseAfter: 0 });
const dl = await dlP;
await dl.saveAs(path.join(DL_DIR, dl.suggestedFilename()));
await page.getByText('PPT downloaded').waitFor({ timeout: 20000 });
await s.pause(900);
await s.caption('One slide per outlet with its recce photos, ready to share', { ms: 400 });
await s.callout({ title: 'One-click PPT & Excel', line: 'Client-ready exports, only for your outlets', icon: 'export', ms: 3600 });
await s.caption('Download .xlsx gives the full report in Excel', { ms: 500 });
const dlP2 = page.waitForEvent('download', { timeout: 120000 });
await s.click(page.getByRole('button', { name: /Download \.xlsx/ }), { pauseAfter: 0 });
const dl2 = await dlP2;
await dl2.saveAs(path.join(DL_DIR, dl2.suggestedFilename()));
await page.getByText('Report downloaded').waitFor({ timeout: 20000 });
await s.pause(2200);
await s.caption('That is the Vendor HO view: dashboard, map and reports', { ms: 3000 });
await s.finish();
for (const f of fs.readdirSync(DL_DIR)) console.log('download:', f, fs.statSync(path.join(DL_DIR, f)).size, 'bytes');
