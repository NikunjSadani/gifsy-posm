// Video 6 — Admin: setup and options (CLIENT_ADMIN, desktop 1440x900).
//   node C:/Users/nikun/gifsy-posm/training-videos/scripts/v6-admin-setup.mjs
//
// RE-RUNNABLE. Data this script touches (all its own):
//  - Bulk upload: uploads assets/outlet-upload-demo.xlsx as is (297 new KWO3xxxxx outlets + 3 error
//    rows). At the START of each run the previous take's KWO3xxxxx outlets (never recced/installed)
//    and the previous takes' bulk-job rows for the two demo files are HARD-deleted from posm_demo
//    (see step 1 — the API only soft-deactivates, and inactive outlets still count in Analytics), so
//    every take shows "Created 297" and the final state = exactly one upload's 297 outlets.
//  - Bulk deactivate: the 10 codes in assets/outlet-deactivate-demo.xlsx are reactivated via the API
//    before recording AND again after recording (net: unchanged).
//  - Users / outlets / element types / settings / email reports: opened and shown only — every dialog
//    is cancelled, nothing is saved.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startSession, loadPlaywright, REPO, TV_DIR } from '../kit/kit.mjs';

const BASE = 'http://localhost:3000';
const FIX = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const WORK = path.join(TV_DIR, 'out', 'v6');
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── API helpers (separate, un-recorded browser) ──────────────────────────────────────────
async function withAdmin(fn) {
  const { chromium } = loadPlaywright();
  const b = await chromium.launch();
  const ctx = await b.newContext({ baseURL: BASE });
  const p = await ctx.newPage();
  await p.goto('/auth/login');
  await p.getByLabel('Email', { exact: true }).fill('admin@kwality.in');
  await p.getByLabel('Password', { exact: true }).fill('Password123');
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  await p.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
  const api = async (method, url, data) => {
    const r = await p.request.fetch(url, { method, data, headers: data ? { 'content-type': 'application/json' } : undefined });
    const j = await r.json().catch(() => null);
    if (!r.ok()) throw new Error(`${method} ${url} → ${r.status()} ${JSON.stringify(j).slice(0, 300)}`);
    return j && typeof j === 'object' && 'data' in j ? j.data : j;
  };
  try {
    return await fn(api);
  } finally {
    await b.close();
  }
}
async function listSites(api, q) {
  const out = [];
  for (let page = 1; ; page++) {
    const d = await api('GET', `/api/sites?${q}&limit=200&page=${page}`);
    out.push(...d.sites);
    if (out.length >= d.total || d.sites.length === 0) break;
  }
  return out;
}
async function reactivateDemoCodes(api) {
  let n = 0;
  for (const code of FIX.video6_admin.deactivateCodes) {
    const sites = (await listSites(api, `code=${encodeURIComponent(code)}`)).filter((s) => s.code === code);
    for (const s of sites) if (s.status !== 'ACTIVE') { await api('PATCH', `/api/sites/${s.id}`, { status: 'ACTIVE' }); n++; }
  }
  return n;
}

// ─── 1. Prepare data ──────────────────────────────────────────────────────────────────────
// The API has no hard delete (only deactivate), and Analytics' "Total outlets" counts INACTIVE
// outlets too — so earlier takes' uploaded outlets are HARD-deleted from posm_demo (only codes
// KWO3xxxxx with NO recce/installation, i.e. never touched by anyone), together with the earlier
// takes' bulk-job rows for the two demo files. The upload then shows "Created 297" every take.
const { Client: PgClient } = createRequire(path.join(REPO, 'api', 'package.json'))('pg');
const pg = new PgClient({ connectionString: 'postgresql://postgres@localhost:5433/posm_demo' });
await pg.connect();
try {
  await pg.query('BEGIN');
  const del = await pg.query(
    `DELETE FROM sites s WHERE s."clientId" = $1 AND s.code ~ '^KWO3[0-9]{5}$'
       AND NOT EXISTS (SELECT 1 FROM recces r WHERE r."siteId" = s.id)
       AND NOT EXISTS (SELECT 1 FROM installations i WHERE i."siteId" = s.id)
     RETURNING s.id`,
    [FIX.clientId],
  );
  if (del.rows.length) await pg.query('DELETE FROM audit_logs WHERE "entityId" = ANY($1)', [del.rows.map((r) => r.id)]);
  const jobs = await pg.query(
    `DELETE FROM bulk_jobs WHERE "clientId" = $1 AND (("kind" = 'SITE_UPLOAD' AND "fileName" IN ('outlet-upload-demo.xlsx', 'probe.xlsx'))
       OR ("kind" = 'SITE_DEACTIVATE' AND "fileName" = 'outlet-deactivate-demo.xlsx'))`,
    [FIX.clientId],
  );
  // Presentation only: the Outlets list is newest-first, and the seed creates the walk-in outlets of
  // manual recces (provisional `MAN-<uuid>` / `KWO-NEW-…` codes) last, so they'd fill the top rows.
  // Date them just before the oldest outlet so the list opens on ordinary outlets (only the report's
  // "outlet upload date" column reads createdAt). Idempotent.
  const back = await pg.query(
    `UPDATE sites SET "createdAt" = (SELECT min("createdAt") FROM sites
                                      WHERE "clientId" = $1 AND code NOT LIKE 'MAN-%' AND code NOT LIKE 'KWO-NEW-%') - interval '1 day'
       WHERE "clientId" = $1 AND (code LIKE 'MAN-%' OR code LIKE 'KWO-NEW-%')`,
    [FIX.clientId],
  );
  console.log(`[v6] prep: back-dated ${back.rowCount} provisional/new-outlet rows`);
  await pg.query('COMMIT');
  console.log(`[v6] prep: deleted ${del.rows.length} outlets + ${jobs.rowCount} bulk jobs from earlier takes`);
} catch (e) {
  await pg.query('ROLLBACK').catch(() => {});
  throw e;
} finally {
  await pg.end();
}
await withAdmin(async (api) => {
  const re = await reactivateDemoCodes(api);
  console.log(`[v6] prep: reactivated ${re} demo-deactivate outlets`);
});
const uploadFile = path.join(TV_DIR, 'assets', 'outlet-upload-demo.xlsx');
const deactivateFile = path.join(TV_DIR, 'assets', 'outlet-deactivate-demo.xlsx');

// ─── 2. Record ────────────────────────────────────────────────────────────────────────────
const s = await startSession({ name: '6 - Admin - Setup and options', device: 'desktop', baseURL: BASE });
const { page } = s;
let serverError = null;
page.on('response', async (r) => {
  if (r.status() >= 500 && r.url().includes('/api/')) serverError = `${r.status()} ${r.url()}`;
  if (r.status() >= 400 && r.url().includes('/api/')) {
    console.warn(`[v6] HTTP ${r.status()} ${r.request().method()} ${r.url()} ${(await r.text().catch(() => '')).slice(0, 300)}`);
  }
});
const nav = (label) => page.locator('aside').getByRole('link', { name: label, exact: true });
const pickFile = async (inputLocator, file) => {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), s.click(inputLocator, { pauseAfter: 200 })]);
  await chooser.setFiles(file);
  await sleep(900);
};
const imagesLoaded = () =>
  page
    .waitForFunction(
      () => {
        const imgs = [...document.querySelectorAll('main img, [role="dialog"] img')];
        return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
      },
      null,
      { timeout: 30000 },
    )
    .catch(() => console.warn('[v6] images not all loaded'));
const settle = async (ms = 1200) => {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await sleep(ms);
};

try {
  await s.goto('/auth/login');
  await sleep(600);
  s.markStart();

  // Login
  await s.caption('Sign in with your admin email and password', { ms: 1200 });
  await s.login('admin@kwality.in', 'Password123');
  await settle(1500);

  // Menu tour
  await s.caption('The admin portal opens on Analytics — covered in the next video', { ms: 2500 });
  await s.caption('Masters: vendors, users, element types and outlets', { ms: 400 });
  await s.highlight(page.locator('aside nav > div').nth(0), 2600);
  await s.caption('Operations: manual tasks, HO approval queues and the auditor team', { ms: 400 });
  await s.highlight(page.locator('aside nav > div').nth(1), 2400);
  await s.caption('Costs: element rates and vendor payments', { ms: 400 });
  await s.highlight(page.locator('aside nav > div').nth(2), 2200);
  await s.caption('Reports: analytics, the Recce Report and email reports', { ms: 400 });
  await s.highlight(page.locator('aside nav > div').nth(3), 2400);

  // Outlets — search / filter
  await s.caption('Outlets: every outlet your vendors service', { ms: 600 });
  await s.click(nav('Outlets'));
  await settle(1500);
  await s.caption('Search by name, or filter by vendor and status', { ms: 600 });
  await s.type(page.getByPlaceholder('Search by name…'), 'Mini Mart', { delay: 90 });
  await settle(1200);
  await s.click(page.getByRole('combobox', { name: 'Filter by vendor' }));
  await s.click(page.getByRole('option', { name: 'Shree Signs (SHREE)' }));
  await settle(1500);

  // Outlet detail / edit
  await s.caption('Open any outlet to see or edit its full details', { ms: 600 });
  await s.click(page.getByRole('button', { name: 'Edit' }).first(), { pauseAfter: 1500 });
  const dlg = page.getByRole('dialog');
  await s.caption('Location, RS, beat, vendor, ASM and GSB permission in one place', { ms: 1800 });
  await s.scrollTo(dlg.getByText('GSB allowed at this outlet'), { pauseAfter: 2200 });
  await s.click(dlg.getByRole('button', { name: 'Cancel' }));
  await s.caption('Clear the filters to see every outlet again', { ms: 400 });
  await s.type(page.getByPlaceholder('Search by name…'), '', { delay: 0, pauseAfter: 200 });
  await s.click(page.getByRole('combobox', { name: 'Filter by vendor' }), { pauseAfter: 500 });
  await s.click(page.getByRole('option', { name: 'All vendors' }), { pauseAfter: 800 });

  // Bulk upload
  await s.caption('To add outlets in bulk, choose New outlet → Bulk upload', { ms: 600 });
  await s.click(page.getByRole('button', { name: 'New outlet' }));
  await s.click(page.getByRole('tab', { name: 'Bulk upload' }), { pauseAfter: 1200 });
  await s.caption('Download the template and fill in one row per outlet', { ms: 600 });
  const [dl1] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    s.click(page.getByRole('button', { name: 'Download template' }), { pauseAfter: 600 }),
  ]);
  await dl1.path().catch(() => {});
  await sleep(1200);
  await s.caption('Choose the filled file — here, 300 new outlets', { ms: 600 });
  await pickFile(page.getByLabel('Choose an .xlsx file'), uploadFile);
  await s.caption('Upload — the file is processed in the background', { ms: 600 });
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Upload', exact: true }), { pauseAfter: 200 });
  await s.callout({ title: 'Bulk upload in the background', line: 'Up to 25,000 outlets per file, with live progress', icon: 'upload', wait: false, ms: 4200 });
  await s.caption('Progress shows live — you can even leave the page', { ms: 0 });
  const card = page.getByTestId('bulk-job-card').first();
  await card.getByRole('heading', { name: /Upload finished/ }).waitFor({ timeout: 120000 });
  await sleep(1800);
  await s.caption('Finished: new outlets created, and 3 rows with errors', { ms: 600 });
  await s.highlight(card.locator('dl'), 2600);
  await s.caption('Download the report — each bad row says what to fix', { ms: 600 });
  const [dl2] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    s.click(card.getByRole('link', { name: 'Download report' }), { pauseAfter: 600 }),
  ]);
  await dl2.saveAs(path.join(WORK, 'upload-report.xlsx')).catch(() => {});
  await sleep(1500);
  await s.caption('Every upload is kept in a list, with its counts and report', { ms: 1200 });
  await s.click(card.getByRole('link', { name: /View in Recent uploads/ }), { pauseAfter: 600 });
  const recent = page.locator('#recent-uploads');
  // The list is the last thing on the page, so it can't scroll above the caption bar on its own:
  // give the page some empty room below it (recording-only whitespace), then lift it to the top.
  await page.evaluate(() => {
    const m = document.querySelector('main') || document.body;
    m.style.paddingBottom = '480px';
  });
  await recent.evaluate((el) => {
    const y = el.getBoundingClientRect().top + window.scrollY - 110;
    window.scrollTo({ top: y, behavior: 'smooth' });
  });
  await sleep(900);
  await s.highlight(recent, 2600);

  // Bulk deactivate
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await sleep(1000);
  await s.caption('Closed outlets? Bulk deactivate them from a list of codes', { ms: 600 });
  await s.click(page.getByRole('button', { name: 'Bulk deactivate' }), { pauseAfter: 1200 });
  await pickFile(page.getByLabel('Choose an .xlsx file'), deactivateFile);
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Deactivate outlets' }), { pauseAfter: 200 });
  const card2 = page.getByRole('dialog').getByTestId('bulk-job-card').first();
  await card2.getByRole('heading', { name: /Deactivation finished/ }).waitFor({ timeout: 120000 });
  await sleep(800);
  await s.caption('Done: 10 outlets set to Inactive — history is kept', { ms: 600 });
  await s.highlight(card2.locator('dl'), 2400);
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Close' }).first(), { pauseAfter: 800 });

  // Users
  await s.caption('Users: one login per person, each with a role', { ms: 600 });
  await s.click(nav('Users'));
  await settle(1800);
  await s.click(page.getByRole('button', { name: 'New user' }), { pauseAfter: 1000 });
  await s.caption('Roles: admin, ASM, auditor, Auditor Admin, Vendor HO, field', { ms: 2800 });
  await s.clearCaption(); // the role list opens downwards, under the caption bar
  await s.click(page.getByRole('combobox', { name: 'Role' }), { pauseAfter: 900 });
  await s.highlight(page.getByRole('option', { name: 'Auditor Admin' }), 2200);
  await s.click(page.getByRole('option', { name: 'Vendor — Field' }), { pauseAfter: 900 });
  await s.click(page.getByRole('combobox', { name: 'Vendor' }), { pauseAfter: 1600 });
  await s.click(page.getByRole('option', { name: 'Mitra Marketing (MITRA)' }), { pauseAfter: 400 });
  await s.caption('Vendor logins are linked to their vendor', { ms: 600 });
  await s.callout({ title: 'Vendor sees only their outlets', line: 'Strict data separation between vendors', icon: 'lock', ms: 3800 });
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Cancel' }), { pauseAfter: 800 });
  await s.caption('An Auditor Admin oversees the auditors, element rates and payments', { ms: 3000 });
  await s.caption('Edit any user to change their role, vendor or password', { ms: 600 });
  const rahulRow = page.getByRole('row').filter({ hasText: 'fielda@kwality.in' });
  await s.click(rahulRow.getByRole('button', { name: 'Edit' }), { pauseAfter: 1800 });
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Cancel' }), { pauseAfter: 600 });

  // Vendors
  await s.clearCaption();
  await s.click(nav('Vendors'));
  await settle(400);
  await s.caption('Vendors: the fleets that do recces and installations', { ms: 2400 });

  // Element types
  await s.clearCaption();
  await s.click(nav('Element Types'), { pauseAfter: 300 });
  await imagesLoaded();
  await s.caption('Element types: the catalogue reps pick from on site', { ms: 2600 });
  await s.caption('Elements can have a maximum size; some are counted per unit', { ms: 600 });
  const gsbRow = page.getByRole('row').filter({ hasText: 'Glow Sign Board' });
  await s.click(gsbRow.getByRole('button', { name: 'Edit' }), { pauseAfter: 300 });
  await imagesLoaded();
  await sleep(700);
  await s.callout({ title: 'Element sizes captured on site', line: 'Width × height recorded for printing cost', icon: 'ruler', wait: false, ms: 4000 });
  await s.caption('GSB elements are recced only where GSB is allowed', { ms: 600 });
  await s.highlight(page.getByRole('dialog').getByText('This is a GSB element'), 2400);
  await s.caption('Oversized boards are blocked at recce', { ms: 600 });
  await s.scrollTo(page.getByRole('dialog').getByText('Reference photo'), { pauseAfter: 600 });
  await s.highlight(page.getByRole('dialog').getByLabel('Max size (width × height, sq ft)'), 2400);
  await s.click(page.getByRole('dialog').getByRole('button', { name: 'Cancel' }), { pauseAfter: 600 });

  // Manual tasks
  await s.caption('Manual tasks: one-off capture tasks for the field', { ms: 600 });
  await s.click(nav('Manual tasks'));
  await settle(2000);
  await s.click(page.getByRole('row').filter({ hasText: 'Freezer condition check' }).getByRole('link', { name: 'Open' }));
  await settle(1500);
  await s.caption('Each task has its own capture form and target fleets', { ms: 2400 });
  await s.scrollTo(page.getByRole('heading', { name: /Submissions/ }), { block: 'start', pauseAfter: 600 });
  await s.caption('Review each submission and approve or reject it', { ms: 2400 });

  // Settings
  await s.caption('Settings: switch the geo-fence on or off for photo capture', { ms: 600 });
  await s.click(page.locator('aside').getByRole('link', { name: 'Settings' }));
  await settle(1500);
  await s.moveTo(page.getByText('Enforce the geo-fence', { exact: true }));
  await s.highlight(page.getByLabel('Enforce the geo-fence').locator('xpath=ancestor::section'), 2400, { wait: false });
  await s.callout({ title: 'GPS-verified at the outlet', line: 'With enforcement on, submissions outside the radius are refused', icon: 'map-pin', wait: false, ms: 4000 });
  await sleep(2400);
  await s.caption('The radius used for the check — here 100 m from the outlet', { ms: 600 });
  await s.moveTo(page.locator('#radius'));
  await s.highlight(page.locator('#radius'), 2600);
  await s.caption('GPS-accuracy cap: a fix less accurate than this is flagged', { ms: 600 });
  await s.moveTo(page.getByText('GPS-accuracy cap (metres)'));
  await s.highlight(page.getByText('GPS-accuracy cap (metres)').locator('xpath=ancestor::section[1]'), 2800);

  // Email reports
  await s.caption('Admins can schedule a daily email digest', { ms: 600 });
  await s.click(nav('Email reports'));
  await settle(2000);
  await s.highlight(page.locator('#recipients'), 2200);
  await s.caption('Set the send time and when work counts as overdue', { ms: 600 });
  await s.highlight(page.locator('#sendHour'), 2200);
  await s.caption('The preview shows exactly what recipients receive', { ms: 600 });
  await s.moveTo(page.getByRole('heading', { name: 'Digest preview' }));
  await s.highlight(page.getByTitle('Digest preview'), 2800);
  await s.caption('That is admin setup — next: dashboards and analytics', { ms: 3200 });
  // A 5xx from the (shared, loaded) demo stack may have shown an error on screen — discard the take.
  if (serverError) throw new Error(`server error during take: ${serverError} — re-run`);
  await s.hideCursor();
  await s.finish({ tailMs: 600 });
} catch (e) {
  await page.screenshot({ path: path.join(WORK, 'error.png') }).catch(() => {});
  console.error('[v6] FAILED:', e);
  await s.browser.close().catch(() => {});
  process.exitCode = 1;
}

// ─── 3. Revert the bulk deactivation ──────────────────────────────────────────────────────
await withAdmin(async (api) => {
  const re = await reactivateDemoCodes(api);
  console.log(`[v6] revert: reactivated ${re} demo-deactivate outlets`);
});
