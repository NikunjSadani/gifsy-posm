// Video 7 — Admin: dashboard and analytics (CLIENT_ADMIN, desktop 1440x900).
//   node C:/Users/nikun/gifsy-posm/training-videos/scripts/v7-admin-analytics.mjs
//
// READ-ONLY: views, drill-downs and downloads only (no data changes) — re-runnable as is.
// Starts already signed in (the login happens before the video's start mark).
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';

const BASE = 'http://localhost:3000';
const WORK = path.join(TV_DIR, 'out', 'v7');
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const s = await startSession({ name: '7 - Admin - Dashboard and analytics', device: 'desktop', baseURL: BASE });
const { page } = s;
const nav = (label) => page.locator('aside').getByRole('link', { name: label, exact: true });
const settle = async (ms = 1200) => {
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await sleep(ms);
};
const download = async (clickFn, saveAs) => {
  const [d] = await Promise.all([page.waitForEvent('download', { timeout: 180000 }), clickFn()]);
  // saveAs/path both wait until the download has fully COMPLETED.
  if (saveAs) await d.saveAs(path.join(WORK, saveAs)).catch(() => {});
  else await d.path().catch(() => {});
  return d;
};
// The shared demo stack occasionally answers 5xx under load — a take that hit one is thrown away
// (never ship an error on screen); just re-run the script.
let serverError = null;
page.on('response', (r) => {
  if (r.status() >= 500 && r.url().includes('/api/')) serverError = `${r.status()} ${r.url()}`;
});
const assertClean = () => {
  if (serverError) throw new Error(`server error during take: ${serverError}`);
};
const sheet = () => page.getByRole('dialog');
const sheetLoaded = async () => {
  await sheet().getByText(/^\d[\d,]* records?$/).waitFor({ timeout: 60000 });
  await sleep(500);
  assertClean();
};
const funnelSettled = async () => {
  await page.waitForFunction(() => {
    const ul = document.querySelector('[data-testid="funnel-stages"]');
    return ul && !ul.hasAttribute('aria-busy');
  }, null, { timeout: 60000 });
  assertClean();
};
const closeSheet = async () => s.click(sheet().getByRole('button', { name: 'Close' }).last(), { pauseAfter: 900 });
const scrollPage = async (y) => {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'smooth' }), y);
  await sleep(1100);
};
const scrollToEl = async (loc, block = 'start', offset = 70) => {
  const y = await loc.first().evaluate((el, off) => el.getBoundingClientRect().top + window.scrollY - off, offset);
  await scrollPage(Math.max(0, y));
};

/** Click the biggest visible cluster bubble on the map; returns its count, or 0 if none. */
async function clickBiggestCluster() {
  const clusters = page.locator('.analytics-cluster');
  const n = await clusters.count();
  let best = -1;
  let bestCount = 0;
  for (let i = 0; i < n; i++) {
    const t = (await clusters.nth(i).innerText().catch(() => '')).replace(/\D/g, '');
    const c = Number(t || 0);
    const box = await clusters.nth(i).boundingBox();
    if (!box) continue;
    const mapBox = await page.locator('.leaflet-container').boundingBox();
    const inside = box.x > mapBox.x + 30 && box.x + box.width < mapBox.x + mapBox.width - 30 && box.y > mapBox.y + 30 && box.y + box.height < mapBox.y + mapBox.height - 30;
    if (inside && c > bestCount) { bestCount = c; best = i; }
  }
  if (best < 0) return 0;
  await s.click(clusters.nth(best), { pauseAfter: 1600 });
  return bestCount;
}

try {
  // Signed in before the recording starts.
  await s.goto('/auth/login');
  await page.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
  await page.getByLabel('Password', { exact: true }).fill('Password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => u.pathname.startsWith('/admin/analytics'), { timeout: 30000 });
  await page.getByTestId('funnel-stages').waitFor({ timeout: 30000 });
  await page.locator('.analytics-cluster').first().waitFor({ timeout: 30000 });
  // Pre-roll (trimmed): build the same PPT once off-camera so the photo files are warm on the local
  // demo server (the first, cold build stalled the busy button for ~18 s on camera).
  const warm = await page.evaluate(async () => {
    const j = await (await fetch('/api/reports/outlet-execution?mode=installed&town=Andheri&page=1&limit=3')).json();
    const rows = (j.data || j).rows || [];
    const codes = rows.map((r) => r.outletCode).filter(Boolean).slice(0, 3);
    const t0 = Date.now();
    if (codes.length) await (await fetch(`/api/reports/outlet-execution.pptx?mode=installed&outletCodes=${codes.join(',')}`)).arrayBuffer();
    return `${codes.join(',')} ${Date.now() - t0} ms`;
  });
  console.log(`[v7] PPT warm-up ${warm}`);
  await settle(2500);
  s.markStart();

  // KPI tiles
  await s.caption('Analytics opens with the live numbers for the whole programme', { ms: 3000 });
  await s.caption('Rates up top; the tiles below show work waiting at each step', { ms: 600 });
  await s.highlight(page.getByTestId('kpi-tile-pending-asm-review').locator('xpath=..'), 2800);
  await s.caption('Click a tile to see the records behind the number', { ms: 600 });
  await s.click(page.getByTestId('kpi-tile-pending-ho-review'), { pauseAfter: 300 });
  await sheetLoaded();
  await s.caption('Each record shows the outlet, its status and its elements', { ms: 3000 });
  await sheet().locator('.overflow-y-auto').first().evaluate((el) => el.scrollBy({ top: 260, behavior: 'smooth' })).catch(() => {});
  await sleep(1600);
  await s.caption('Export Excel downloads every record in the list', { ms: 600 });
  await download(() => s.click(sheet().getByRole('button', { name: 'Export these records to Excel' }), { pauseAfter: 400 }), 'drilldown-pending-ho.xlsx');
  await page.getByText('Your Excel file is downloading').waitFor({ timeout: 30000 }).catch(() => console.warn('[v7] no drill-down export toast'));
  await sleep(1400);
  await closeSheet();

  // Funnel
  await scrollToEl(page.getByTestId('waterfall-funnel'));
  await s.caption('The funnel follows outlets from recce to approvals to audit', { ms: 600 });
  await s.highlight(page.getByTestId('funnel-stages'), 2600);
  await s.caption('ASM approves the recce, then Head Office gives the final approval', { ms: 600 });
  await s.highlight(page.getByTestId('funnel-stage-hoApproved').or(page.getByRole('button', { name: 'View HO approved records' })), 2400, { wait: false });
  await s.callout({ title: 'Two-level approval', line: 'Head Office can overrule an audit rejection — it counts as audited', icon: 'approve', ms: 4200 });
  await s.caption('Switch between all recces, app recces and manual recces', { ms: 600 });
  await s.click(page.getByTestId('recce-mode-app'), { pauseAfter: 300 });
  await funnelSettled();
  await sleep(2200);
  await s.click(page.getByTestId('recce-mode-manual'), { pauseAfter: 300 });
  await funnelSettled();
  await sleep(2400);
  await s.click(page.getByTestId('recce-mode-all'), { pauseAfter: 300 });
  await funnelSettled();
  await sleep(800);
  await s.caption('Click any stage to see the outlets behind it', { ms: 600 });
  await s.click(page.getByTestId('funnel-stage-audited'), { pauseAfter: 300 });
  await sheetLoaded();
  await sleep(2600);
  await closeSheet();

  // Map
  await s.caption('The map shows every outlet, coloured by how far it has got', { ms: 600 });
  await s.callout({ title: 'Live outlet map', line: 'Every outlet’s stage on one clustered map', icon: 'map', wait: false, ms: 4000 });
  await s.highlight(page.locator('.leaflet-container'), 2600);
  await s.caption('Click a bubble to zoom into that area', { ms: 600 });
  const pins = page.locator('.analytics-pin');
  // Visible pins well inside the map (not under the details card area), coloured ones first.
  const visiblePins = async () => {
    const mb = await page.locator('.leaflet-container').boundingBox();
    const out = [];
    for (let i = 0; i < (await pins.count()); i++) {
      const b = await pins.nth(i).boundingBox();
      if (!b) continue;
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height / 2;
      if (cx > mb.x + 60 && cx < mb.x + mb.width - 60 && cy > mb.y + 40 && cy < mb.y + mb.height - 170) {
        const bg = await pins.nth(i).locator('[data-pin]').evaluate((el) => getComputedStyle(el).backgroundColor);
        const [r, g, bl] = (bg.match(/\d+/g) || []).map(Number);
        const grey = Math.max(r, g, bl) - Math.min(r, g, bl) < 25;
        out.push({ i, grey });
      }
    }
    return out.sort((a, b) => Number(a.grey) - Number(b.grey));
  };
  for (let k = 0; k < 6; k++) {
    const vp = await visiblePins();
    if (vp.length >= 2 && !vp[0].grey) break;
    const c = await clickBiggestCluster();
    if (!c) break;
  }
  await sleep(600);
  await s.caption('Click a pin for the outlet’s details and current stage', { ms: 600 });
  const vp = await visiblePins();
  if (!vp.length) throw new Error('no visible pin to click');
  await s.click(pins.nth(vp[0].i), { pauseAfter: 300 });
  const card = page.getByRole('region', { name: 'Outlet details' });
  await card.getByText(/^Vendor:/).waitFor({ timeout: 60000 });
  assertClean();
  await sleep(400);
  await s.highlight(card, 2800);
  await s.caption('Switch the map to installations at any time', { ms: 600 });
  await s.click(page.getByRole('button', { name: 'install', exact: true }), { pauseAfter: 300 });
  await page.locator('.leaflet-container').waitFor({ timeout: 60000 });
  assertClean();
  await sleep(2600);

  // Vendor scorecards
  // The scorecards are the last section: give the page recording-only room below so the table can
  // scroll up clear of the caption bar (its rows are clicked).
  await page.evaluate(() => { (document.querySelector('main') || document.body).style.paddingBottom = '420px'; });
  await scrollToEl(page.getByRole('heading', { name: 'Vendor scorecards' }), 'start', 200);
  await s.caption('Vendor scorecards compare every fleet side by side', { ms: 3000 });
  await s.caption('Click a vendor to see all of their records', { ms: 600 });
  await s.click(page.getByRole('row').filter({ hasText: 'Mitra Marketing' }).first(), { pauseAfter: 300 });
  await sheetLoaded();
  await sleep(2600);
  await closeSheet();

  // Recce report
  await scrollPage(0);
  await s.caption('The Recce Report lists every outlet with its evidence', { ms: 600 });
  await s.click(nav('Recce Report'));
  await settle(1800);
  await s.caption('Filter by outlet code, town, region, state or vendor', { ms: 600 });
  await s.click(page.getByRole('tab', { name: 'Installed' }), { pauseAfter: 1500 });
  await settle(800);
  await s.type(page.getByPlaceholder('Town'), 'Andheri', { delay: 90 });
  await settle(1800);
  assertClean();
  const imgTh = page.getByRole('columnheader', { name: 'Element 1 Install Image' });
  if (await imgTh.count()) {
    await s.caption('Each row carries the recce and installation photos', { ms: 300 });
    await imgTh.first().evaluate((el) => {
      const box = el.closest('.overflow-auto');
      box.scrollTo({ left: Math.max(0, el.offsetLeft - box.clientWidth / 2), behavior: 'smooth' });
    });
    await sleep(900);
    // Only the thumbnails actually visible inside the table's scroll box (lazy ones outside never load).
    const t0 = Date.now();
    await page
      .waitForFunction(() => {
        const box = document.querySelector('table')?.closest('.overflow-auto');
        const c = box ? box.getBoundingClientRect() : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
        return [...document.querySelectorAll('table img')].every((i) => {
          const r = i.getBoundingClientRect();
          const vis = r.width > 0 && r.right > c.left && r.left < c.right && r.bottom > Math.max(0, c.top) && r.top < Math.min(innerHeight, c.bottom);
          return !vis || (i.complete && i.naturalWidth > 0);
        });
      }, null, { timeout: 15000 })
      .catch(() => console.warn('[v7] report thumbnails still loading'));
    console.log(`[v7] report thumbnails ready in ${Date.now() - t0} ms`);
    await sleep(2600);
    await page.locator('table').first().evaluate((t) => t.closest('.overflow-auto').scrollTo({ left: 0, behavior: 'smooth' }));
    await sleep(1000);
  }
  await s.caption('Tick the outlets you want in a PowerPoint', { ms: 600 });
  const boxes = page.getByRole('checkbox', { name: /Select outlet .* for PPT export/ });
  for (let i = 0; i < 3; i++) await s.click(boxes.nth(i), { pauseAfter: 600 });
  await s.callout({ title: 'One-click PPT & Excel', line: 'Client-ready exports, straight from the report', icon: 'export', wait: false, ms: 4000 });
  await s.caption('Export PPT: each ticked outlet becomes one slide, with photos', { ms: 0 });
  const tPpt = Date.now();
  await download(() => s.click(page.getByRole('button', { name: /Export PPT/ }), { pauseAfter: 300 }), 'recce-report.pptx');
  await page.getByText('PPT downloaded').waitFor({ timeout: 30000 }).catch(() => {});
  console.log(`[v7] PPT export took ${Date.now() - tPpt} ms`);
  await sleep(1800);
  // Cost columns — server-driven, only for admin callers (api/src/reports/reports.controller.ts).
  const costTh = page.getByRole('columnheader', { name: 'Installation Cost' });
  if (await costTh.count()) {
    await s.caption('Admins also see each element’s cost and its payment status', { ms: 300 });
    await page.getByRole('columnheader', { name: 'Element 1 Cost' }).evaluate((el) => {
      const box = el.closest('.overflow-auto');
      box.scrollTo({ left: el.offsetLeft - 80, behavior: 'smooth' });
    });
    await sleep(1400);
    await s.highlight(costTh, 2400, { wait: false });
    await sleep(600);
    await s.highlight(page.getByRole('columnheader', { name: 'Payment Status' }), 2000);
    await s.caption('Cost = approved rate × installed size or count', { ms: 2800 });
    await page.locator('table').first().evaluate((t) => t.closest('.overflow-auto').scrollTo({ left: 0, behavior: 'smooth' }));
    await sleep(1000);
  } else {
    console.warn('[v7] no cost columns on the report');
  }
  await s.caption('Download .xlsx gives the same report, cost columns included', { ms: 600 });
  await download(() => s.click(page.getByRole('button', { name: 'Download .xlsx' }), { pauseAfter: 300 }), 'recce-report.xlsx');
  await page.getByText('Report downloaded').waitFor({ timeout: 30000 }).catch(() => console.warn('[v7] no "Report downloaded" toast'));
  await sleep(1600);

  // Audit trail columns
  await s.caption('Every approval is recorded: who approved it, and when', { ms: 600 });
  const auditTh = page.getByRole('columnheader', { name: 'ASM Approved By' });
  await page.getByRole('columnheader', { name: 'ASM Approval Date' }).evaluate((el) => {
    const box = el.closest('.overflow-auto');
    box.scrollTo({ left: el.offsetLeft - 60, behavior: 'smooth' });
  });
  await sleep(1400);
  await s.highlight(auditTh, 2000, { wait: false });
  await s.callout({ title: 'Full audit trail', line: 'Who approved each step, with date and time', icon: 'clock', ms: 3800 });

  // Outlet execution report (analytics Export to Excel)
  await s.caption('Back on Analytics, Export to Excel gives the full outlet report', { ms: 600 });
  await s.click(nav('Analytics'));
  await settle(2000);
  const t1 = Date.now();
  await download(() => s.click(page.getByRole('button', { name: 'Export to Excel' }), { pauseAfter: 300 }), 'outlet-execution-report.xlsx');
  console.log(`[v7] outlet report downloaded in ${Date.now() - t1} ms`);
  await page.getByText('Your Excel report is downloading').waitFor({ timeout: 30000 }).catch(() => console.warn('[v7] no export toast'));
  await s.caption('“Your Excel report is downloading” confirms the export', { ms: 2600 });
  await s.caption('One report with every outlet, element, approval and audit', { ms: 3000 });
  assertClean();
  await s.hideCursor();
  await s.finish({ tailMs: 600 });
} catch (e) {
  await page.screenshot({ path: path.join(WORK, 'error.png') }).catch(() => {});
  console.error('[v7] FAILED:', e);
  await s.browser.close().catch(() => {});
  process.exitCode = 1;
}
