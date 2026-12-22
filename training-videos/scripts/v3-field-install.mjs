// Video 3 — Field exec: installation (phone), starting already signed in. Re-runnable: each take
// installs ONE still-ready fixture recce (installed outlets drop out of "Ready to install").
// run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v3-field-install.mjs [--dry]
import { startSession } from '../kit/kit.mjs';
import { FX, photo, sleep, hideDevOverlays, fail, assertNoErrors, waitTilesOn } from './v13-common.mjs';
const waitTiles = () => waitTilesOn(page, 'v3');

const v = FX.video3_fieldInstall;
const DRY = process.argv.includes('--dry');
const UPLOADED = /^\s*Uploaded/;

const s = await startSession({
  name: '3 - Field exec - Installation',
  device: 'phone',
  baseURL: 'http://localhost:3000',
  geolocation: v.demoPoint,
  label: 'Field Executive · Installation',
});
const page = s.page;
// The kit's request routing disables the browser HTTP cache, so the off-camera pre-warm below did
// NOT cache the recce reference photos and they loaded blank on camera (~15 s). Keep fetched photos
// in memory for the take instead (same approach as v8), so the pre-warm really pre-warms.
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
const T0 = Date.now();
const log = (m) => console.log(`[v3 +${((Date.now() - T0) / 1000).toFixed(0)}s] ${m}`);
setTimeout(() => fail(s, 'v3-watchdog', new Error('watchdog: take exceeded 8 min')), 8 * 60 * 1000).unref();
// Evidence for the "GPS head start" callout: the photo upload only starts once the location is in
// hand (install page: `await geo.capture()` then `uploadMedia`), so shutter → upload-request = GPS wait.
let tShotGlobal = 0;
page.on('request', (r) => {
  if (tShotGlobal && r.method() === 'POST' && /\/api\/media/.test(r.url())) {
    console.log(`[v3] GPS wait: shutter → upload request ${Date.now() - tShotGlobal} ms`);
    tShotGlobal = 0;
  }
});
const apiErrors = [];
page.on('response', (r) => {
  if (r.url().includes('/auth/')) log(`auth ${r.status()} ${r.request().method()} ${r.url()}`);
  if (r.url().includes('/api/') && r.status() >= 400) apiErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
});

try {
  await hideDevOverlays(s);
  // Sign in off-camera (trimmed by markStart below).
  await s.goto('/auth/login');
  await s.login(v.login, FX.password);
  await s.goto('/field/work');
  await page.getByTestId('work-filter-chip').waitFor({ timeout: 20000 });
  await page.getByRole('heading', { name: 'Ready to install' }).waitFor({ timeout: 20000 });

  // Pick the take's recce: prefer a still-ready 2-Element outlet, else any still-ready one.
  const body = await page.locator('main').innerText();
  const ready = v.recces.filter((r) => body.includes(r.site.code));
  const target = ready.find((r) => r.elements.length === 2) ?? ready[0];
  if (!target) throw new Error('No ready-to-install fixture recce left — reseed needed');
  console.log(`[v3] using ${target.site.code} ${target.site.name} (${target.elements.join('+')}) frame ${target.cameraFrame}`);
  // Pre-warm the install screen off-camera so the recce reference photos are cached (no blank panes).
  await s.goto(`/field/install/${target.recceId}`);
  await page.waitForFunction((n) => {
    const ims = [...document.querySelectorAll('img[alt="Recce reference photo"]')];
    return ims.length >= n && ims.every((im) => im.complete && im.naturalWidth > 0);
  }, target.elements.length, { timeout: 60000 });
  // Also pre-fetch the FULL-size variants (the full-screen viewer drops `size=thumb`) into the cache,
  // so the full-screen reference opens without a black flash.
  const nFull = await page.evaluate(async () => {
    const srcs = [...document.querySelectorAll('img[alt="Recce reference photo"]')].map((im) => im.getAttribute('src'));
    const full = srcs.filter(Boolean).flatMap((u) => [u, u.replace(/[?&]size=thumb/, '')]);
    await Promise.all(full.map((u) => fetch(u).then((r) => r.arrayBuffer()).catch(() => {})));
    return full.length;
  });
  console.log(`[v3] pre-fetched ${nFull} reference photo URLs`);
  await s.goto('/field/work');
  await page.getByRole('heading', { name: 'Ready to install' }).waitFor({ timeout: 20000 });
  await s.moveTo({ x: 195, y: 520 }, { duration: 0 });
  await sleep(1200);
  s.markStart();

  log('start');
  // ── 1. Installation tab ───────────────────────────────────────────────────
  await s.caption('The Installation tab lists your approved recces', { ms: 2600 });
  await s.caption('No RS needed here — it shows all your work (“All RS”)', { ms: 600 });
  await s.highlight(page.getByTestId('work-filter-chip'), 2200);
  await s.caption('“Ready to install” = approved by the ASM and Head Office', { ms: 400 });
  await s.highlight(page.getByRole('heading', { name: 'Ready to install' }), 2400);

  // ── 2. Nearby map ─────────────────────────────────────────────────────────
  log('nearby');
  await s.caption('Plan your route on the Nearby map', { ms: 400 });
  await s.click(page.getByRole('link', { name: 'Nearby' }), { pauseAfter: 600 });
  await page.waitForURL(/\/field\/nearby/, { timeout: 20000 });
  await page.getByText(/outlets? within 2 km/).waitFor({ timeout: 25000 });
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await waitTiles();
  await sleep(1200);
  await s.caption('Your outlets around you, within the radius you pick', { ms: 400 });
  await s.callout({ title: 'Nearby outlets by distance', line: 'From 1 km up to 50 km around your location', icon: 'nearby', wait: false });
  await sleep(3000);
  await s.caption('Tap “Install” to see only outlets ready to install', { ms: 400 });
  await s.click(page.getByRole('tab', { name: 'Install' }), { pauseAfter: 600 });
  await page.getByText(/ready to install within 2 km/).waitFor({ timeout: 15000 });
  await s.highlight(page.getByText(/ready to install within 2 km/), 2400);
  await s.caption('Widen the search to 5 km …', { ms: 300 });
  await s.click(page.getByRole('button', { name: '5 km' }), { pauseAfter: 600 });
  await page.getByText(/ready to install within 5 km/).waitFor({ timeout: 25000 });
  await waitTiles();
  await sleep(2600);
  await s.caption('… or narrow it to 1 km', { ms: 300 });
  await s.click(page.getByRole('button', { name: '1 km' }), { pauseAfter: 600 });
  await page.getByText(/ready to install within 1 km/).waitFor({ timeout: 25000 });
  await waitTiles();
  await sleep(1200);
  const farther = page.getByText(/more ready to install farther away/);
  if (await farther.count()) {
    await s.caption('Ready outlets farther away are counted — see the Installation tab', { ms: 300 });
    await s.highlight(farther, 2800);
  } else {
    console.warn('[v3] no "+N farther" note at 1 km');
    await sleep(1500);
  }
  await s.caption('Back to 2 km', { ms: 300 });
  await s.click(page.getByRole('button', { name: '2 km' }), { pauseAfter: 600 });
  await page.getByText(/ready to install within 2 km/).waitFor({ timeout: 25000 });
  await waitTiles();
  await sleep(1400);

  // ── 3. At the outlet: open it from Installation ───────────────────────────
  log('to outlet');
  await s.setLocation({ lat: target.site.lat, lng: target.site.lng });
  // A real phone's GPS keeps reporting a fresh fix about once a second. Chromium's emulated
  // geolocation only reports on a change, so nudge it by < 1 m every second (accuracy 8 m) — this is
  // what lets the install screen's background location watch (the "GPS head start",
  // platform/src/lib/field/geo.ts prewarm) hold a LIVE fix before the shutter, exactly as on a phone.
  let jit = 0;
  const gpsTimer = setInterval(() => {
    jit++;
    const d = (jit % 2 ? 1 : -1) * 0.000004;
    s.context.setGeolocation({ latitude: target.site.lat + d, longitude: target.site.lng - d, accuracy: 8 }).catch(() => {});
  }, 1000);
  gpsTimer.unref();
  await s.caption('At the outlet, open the Installation tab again', { ms: 400 });
  await s.click(page.getByRole('link', { name: 'Installation' }), { pauseAfter: 600 });
  await page.waitForURL(/\/field\/work/, { timeout: 20000 });
  const wsearch = page.getByPlaceholder('Search by name…');
  await wsearch.waitFor({ timeout: 20000 });
  await sleep(1200);
  await s.caption('Find the outlet — nearest first, or search by name', { ms: 300 });
  await s.type(wsearch, target.site.name, { delay: 80, pauseAfter: 1400 });
  // The ready-to-install card is one tap target that opens the outlet sheet (details + Directions +
  // "Start installation") — the same sheet as "Recce to do".
  const card = page.locator('[data-testid^="install-outlet-"]').filter({ hasText: target.site.code });
  await card.waitFor({ timeout: 15000 });
  await s.caption('Tap the outlet to open its details', { ms: 600 });
  await s.click(card, { pauseAfter: 600 });
  const sheet = page.getByRole('dialog');
  await sheet.waitFor({ timeout: 10000 });
  const start = sheet.getByRole('button', { name: 'Start installation' });
  await start.waitFor({ timeout: 10000 });
  const directions = sheet.getByRole('link', { name: 'Directions' });
  if (await directions.count()) {
    await s.highlight(directions, 1800);
    await s.caption('Directions opens Google Maps — then tap “Start installation”', { ms: 600 });
  } else {
    console.warn('[v3] outlet has no geotag — no Directions button in the sheet');
    await s.caption('Tap “Start installation”', { ms: 600 });
  }
  await s.click(start, { pauseAfter: 600 });
  await page.waitForURL(/\/field\/install\//, { timeout: 20000 });
  await page.getByText('Recce reference').first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => {
    const ims = [...document.querySelectorAll('img[alt="Recce reference photo"]')];
    return ims.length > 0 && ims.every((im) => im.complete && im.naturalWidth > 0);
  }, null, { timeout: 30000 });
  await sleep(1000);

  // ── 4. After-photo per Element ────────────────────────────────────────────
  await s.caption('Each element shows its recce photo and marked box', { ms: 400 });
  await s.highlight(page.locator('button[aria-label="View the recce reference full screen"]').first(), 2600);
  await s.callout({ title: 'Before vs after, side by side', line: 'The auditor compares both photos and their locations', icon: 'compare', wait: false });
  await s.caption('Install the element, then take the “after” photo beside it', { ms: 3200 });
  await s.caption('Tap the recce photo to see it full screen', { ms: 300 });
  await s.click(page.locator('button[aria-label="View the recce reference full screen"]').first(), { pauseAfter: 2600 });
  await s.click(page.getByRole('button', { name: 'Close full screen reference' }), { pauseAfter: 900 });

  const n = target.elements.length;
  for (let i = 0; i < n; i++) {
    log(`element ${i + 1}`);
    const shoot = page.getByRole('button', { name: 'Take installed photo' }).first();
    await s.scrollTo(shoot, { block: 'center', pauseAfter: 600 });
    // Element 2+ gets a DIFFERENT photo (a closer shot of the same shop) — reusing a photo is refused.
    await s.camera.show(photo(i === 0 ? target.cameraFrame : target.cameraFrame.replace('.jpg', '-close.jpg')));
    if (i === 0) await s.caption('Tap “Take installed photo” to open the camera', { ms: 300 });
    else await s.caption(`Element ${i + 1}: same again — take its installed photo`, { ms: 300 });
    await s.click(shoot, { pauseAfter: 600 });
    await page.getByRole('button', { name: 'Capture photo' }).waitFor({ timeout: 15000 });
    if (i === 0) {
      await s.callout({ title: 'Camera-only, tamper-resistant photos', line: 'No gallery uploads; reused photos are rejected', icon: 'camera', wait: false });
      await s.caption('Frame the installed element and capture', { ms: 3300 });
      await s.caption('Your location is already being found in the background', { ms: 400 });
      await s.callout({ title: 'Location found while you frame', line: 'No waiting for GPS after the photo', icon: 'map-pin', wait: false, ms: 4000 });
      await sleep(2200);
    } else {
      await sleep(1600);
    }
    const tShot = Date.now();
    const shutter = page.getByRole('button', { name: 'Capture photo' });
    await s.moveTo(shutter);
    tShotGlobal = Date.now() + 470; // click() below waits ~470 ms (pauseBefore + ripple) before the real click
    await s.click(shutter, { pauseAfter: 0 });
    await page.getByText(UPLOADED).nth(i).waitFor({ timeout: 25000 });
    log(`element ${i + 1}: shutter → "Uploaded" + location in ${((Date.now() - tShot) / 1000).toFixed(1)} s`);
    await sleep(600);
    const cardEl = page.getByText(UPLOADED).nth(i);
    if (i === 0) {
      await s.caption('The photo uploads with its GPS location already attached', { ms: 300 });
      await s.scrollTo(page.getByRole('img', { name: 'Captured photo preview' }).first(), { block: 'center', pauseAfter: 400 });
      await s.highlight(cardEl, 2600);
    } else {
      await sleep(1600);
    }
    await assertNoErrors(s, `element ${i + 1}`);
  }

  // ── 5. Submit ─────────────────────────────────────────────────────────────
  const submit = page.getByRole('button', { name: 'Submit installation' });
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Submit installation');
    return b && !b.disabled;
  }, null, { timeout: 20000 });
  // Bring the button well clear of the bottom nav before tapping it.
  await s.scrollTo(submit, { block: 'center', pauseAfter: 600 });
  await s.caption('Every element captured — tap “Submit installation”', { ms: 1400 });
  if (DRY) {
    console.log('[v3] --dry: stopping before submit');
    await page.screenshot({ path: 'C:/Users/nikun/gifsy-posm/training-videos/out/debug/v3-dry-end.png' });
    await s.browser.close();
    process.exit(0);
  }
  await s.click(submit, { pauseAfter: 200 });
  const tSub = Date.now();
  await page.waitForURL(/\/field\/work/, { timeout: 90000 });
  log(`submit took ${((Date.now() - tSub) / 1000).toFixed(1)}s`);
  await page.getByText('Installation submitted.').waitFor({ timeout: 10000 }).catch(() => console.warn('[v3] toast not seen'));
  await s.caption('Done — “Installation submitted.” It now goes for audit', { ms: 3400 });
  await assertNoErrors(s, 'after submit');
  await s.caption('Installed outlets leave your “Ready to install” list', { ms: 300 });
  await s.highlight(page.getByRole('heading', { name: 'Ready to install' }).locator('..'), 2800);
  await s.hideCursor();

  if (apiErrors.length) console.warn('[v3] API errors during take:\n' + apiErrors.join('\n'));
  const out = await s.finish();
  console.log(`[v3] consumed recce ${target.recceId} ${target.site.code} ${target.site.name}; ${out.duration.toFixed(1)} s`);
} catch (e) {
  if (apiErrors.length) console.warn('[v3] API errors:\n' + apiErrors.join('\n'));
  await fail(s, 'v3', e);
}
