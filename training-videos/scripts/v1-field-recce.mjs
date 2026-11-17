// Video 1 — Field exec: complete a recce (phone). Re-runnable: each take consumes the NEAREST
// still-pending fixture outlet (a submitted outlet drops off "Recce to do" automatically).
// run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v1-field-recce.mjs [--dry]
import { startSession } from '../kit/kit.mjs';
import { FX, photo, sleep, hideDevOverlays, tapThen, drag, center, fail, assertNoErrors } from './v13-common.mjs';

const v = FX.video1_fieldRecce;
const DRY = process.argv.includes('--dry'); // stop before submitting (no record consumed)
const UPLOADED = /^\s*Uploaded/;

const s = await startSession({
  name: '1 - Field exec - Complete a recce',
  device: 'phone',
  baseURL: 'http://localhost:3000',
  geolocation: v.demoPoint,
  label: 'Field Executive · Recce',
});
const page = s.page;
const apiErrors = [];
page.on('response', (r) => {
  if (r.url().includes('/api/') && r.status() >= 400) apiErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
});

try {
  await hideDevOverlays(s);
  await s.goto('/auth/login');
  await sleep(600);
  s.markStart();

  // ── 1. Sign in ────────────────────────────────────────────────────────────
  await s.caption('Sign in with your work email and password', { ms: 1500 });
  await s.login(v.login, FX.password);
  await page.waitForURL(/\/field\/sites/, { timeout: 20000 });
  await page.getByTestId('filter-rs-input').waitFor({ timeout: 20000 });
  await s.caption('“Recce to do” lists the outlets still waiting for a recce', { ms: 2800 });

  // ── 2. RS + beat ──────────────────────────────────────────────────────────
  await s.caption('Pick your RS (distributor) to load your outlets', { ms: 600 });
  await s.click(page.getByTestId('filter-rs-input'), { pauseAfter: 900 });
  await s.click(page.getByTestId(`filter-rs-option-${v.rsCode}`), { pauseAfter: 1200 });
  await s.caption('Narrow it to today’s beat (optional)', { ms: 600 });
  const beatInput = page.getByTestId('filter-beat-input');
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="filter-beat-input"]');
    return el && !el.disabled;
  }, null, { timeout: 15000 });
  await s.click(beatInput, { pauseAfter: 900 });
  await s.click(page.getByTestId(`filter-beat-option-${v.beat}`), { pauseAfter: 800 });
  await s.click(page.getByTestId('filter-beat-done'), { pauseAfter: 600 });

  // Wait for the list (sorted nearest-first by default once the GPS fix lands).
  await page.getByTestId('sort-nearest').waitFor({ timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('[data-testid="sort-geo-hint"]'), null, { timeout: 15000 }).catch(() => {});
  await sleep(800);

  // Pick the take's outlet: the first fixture outlet (nearest-first) that is still pending.
  let target = null;
  for (const o of v.nearbyNoRecceOutlets.slice(0, 6)) {
    if (await page.getByRole('button', { name: new RegExp(o.code) }).count()) {
      target = o;
      break;
    }
  }
  if (!target) throw new Error('No pending fixture outlet within the fence left — reseed needed');
  console.log(`[v1] using outlet ${target.code} ${target.name} (gsbAllowed=${target.gsbAllowed})`);

  await s.caption('Outlets are sorted nearest first, using your phone’s GPS', { ms: 600 });
  await s.highlight(page.getByTestId('sort-nearest'), 1800, { wait: false });
  await s.moveTo(page.getByTestId('sort-nearest'));
  await sleep(2400);

  // ── 3. Find + open the outlet ─────────────────────────────────────────────
  await s.caption('Or search the outlet by name', { ms: 400 });
  const search = page.getByPlaceholder('Search by name…');
  await s.type(search, target.name.split(' ')[0], { delay: 110, pauseAfter: 1600 });
  const card = page.getByRole('button', { name: new RegExp(target.code) });
  await card.waitFor({ timeout: 15000 });
  await s.caption('Tap the outlet you are standing at', { ms: 500 });
  await s.click(card, { pauseAfter: 1400 });
  await s.caption('Check the details, then tap “Start recce”', { ms: 900 });
  await s.click(page.getByRole('button', { name: 'Start recce' }), { pauseAfter: 600 });
  await page.waitForURL(/\/field\/recce\//, { timeout: 20000 });
  await page.getByText('Element 1', { exact: true }).waitFor({ timeout: 20000 });
  await sleep(800);

  // ── 4. Element 1: board (DIMENSION) ───────────────────────────────────────
  const el1 = target.gsbAllowed
    ? { code: 'GSB', name: 'Glow Sign Board (GSB)', w: '8', h: '3' }
    : { code: 'NLB', name: 'Non-lit Signage Board', w: '8', h: '3' };
  // Lift the card so its bottom hint isn't cut off by the bottom nav.
  {
    const hint = page.getByText(/Enter the Width × Height above first/).first();
    if (await hint.count()) await s.scrollTo(hint, { block: 'center' });
  }
  await s.caption('Add up to 2 elements for this outlet', { ms: 2600 });
  await s.caption('Element 1: choose the element type', { ms: 500 });
  const sel1 = page.locator('select').first();
  await tapThen(s, sel1, () => sel1.selectOption({ label: `${el1.name} (${el1.code})` }), { pauseAfter: 1400 });

  await s.caption('Enter its size in feet — width × height', { ms: 400 });
  await s.type(page.getByPlaceholder('Width').first(), el1.w, { delay: 140, pauseAfter: 400 });
  await s.type(page.getByPlaceholder('Height').first(), el1.h, { delay: 140, pauseAfter: 600 });
  await s.callout({ title: 'Element sizes captured on site', line: 'Width × height in feet, checked against any size limit', icon: 'ruler', wait: false });
  await sleep(2600);

  await s.camera.show(photo(target.suggestedCameraFrame));
  await s.caption('Tap to open the camera and photograph the spot', { ms: 500 });
  await s.click(page.getByRole('button', { name: 'Take Element photo' }), { pauseAfter: 600 });
  await page.getByRole('button', { name: 'Capture photo' }).waitFor({ timeout: 15000 });
  await s.callout({ title: 'Camera-only, tamper-resistant photos', line: 'Live in-app camera — no gallery uploads', icon: 'camera', wait: false });
  await s.caption('Live camera only — gallery photos can’t be used', { ms: 2600 });
  await s.click(page.getByRole('button', { name: 'Capture photo' }), { pauseAfter: 800 });

  // Box placer
  const placer = page.getByRole('dialog', { name: 'Position the Element box on the photo' });
  await placer.waitFor({ timeout: 15000 });
  const img = placer.locator('img[alt="Recce photo to mark"]');
  const box = placer.locator('div.absolute.rounded-sm.border-2');
  await box.waitFor({ timeout: 10000 });
  await sleep(700);
  await s.caption('Drag the box to where the element will go', { ms: 500 });
  const ib = (await center(img)).b;
  const bc = await center(box);
  await drag(s, { x: bc.x, y: bc.y }, { x: ib.x + ib.width * 0.5, y: ib.y + ib.height * 0.3 });
  await s.caption('Drag the corner to size it — the shape stays true to W × H', { ms: 400 });
  const grip = placer.locator('[data-grip="1"]').first();
  const gb = await center(grip);
  await drag(s, { x: gb.x, y: gb.y }, { x: Math.min(ib.x + ib.width * 0.93, gb.x + 90), y: gb.y + 30 });
  await sleep(600);
  await s.click(placer.getByRole('button', { name: 'Done' }), { pauseAfter: 600 });

  // Upload + GPS fix
  await page.getByText(UPLOADED).first().waitFor({ timeout: 20000 });
  await s.caption('The photo uploads with its GPS location attached', { ms: 400 });
  await s.scrollTo(page.getByText('Element box placed').first(), { block: 'center' });
  await s.callout({ title: 'GPS-verified at the outlet', line: 'Every photo is GPS-tagged and checked against the outlet location', icon: 'map-pin', wait: false });
  await s.highlight(page.getByText(UPLOADED).first(), 2000, { wait: false });
  await sleep(3200);
  await assertNoErrors(s, 'element 1');

  // ── 5. Element 2: dangler (UNIT) ──────────────────────────────────────────
  await s.caption('Add a second element if the outlet needs one', { ms: 400 });
  await s.click(page.getByRole('button', { name: 'Add second Element' }), { pauseAfter: 1200 });
  const sel2 = page.locator('select').first(); // the collapsed card renders no select
  await s.caption('Element 2: a Dangler — counted per unit, so no size', { ms: 400 });
  await tapThen(s, sel2, () => sel2.selectOption({ label: 'Dangler (DNG)' }), { pauseAfter: 1600 });
  await s.scrollTo(page.getByRole('button', { name: 'Take Element photo' }), { block: 'center' });
  // A different photo for element 2 (a closer shot of the same shop) — reusing a photo is refused.
  await s.camera.show(photo(target.suggestedCameraFrame.replace('.jpg', '-close.jpg')));
  await s.click(page.getByRole('button', { name: 'Take Element photo' }), { pauseAfter: 600 });
  await page.getByRole('button', { name: 'Capture photo' }).waitFor({ timeout: 15000 });
  await sleep(1400);
  await s.click(page.getByRole('button', { name: 'Capture photo' }), { pauseAfter: 800 });
  await placer.waitFor({ timeout: 15000 });
  await box.waitFor({ timeout: 10000 });
  await sleep(600);
  await s.caption('Place the box where the Dangler will hang, then tap Done', { ms: 300 });
  const ib2 = (await center(img)).b;
  const bc2 = await center(box);
  await drag(s, { x: bc2.x, y: bc2.y }, { x: ib2.x + ib2.width * 0.32, y: ib2.y + ib2.height * 0.5 });
  const gb2 = await center(placer.locator('[data-grip="1"]').first());
  await drag(s, { x: gb2.x, y: gb2.y }, { x: gb2.x - 70, y: gb2.y - 70 });
  await s.click(placer.getByRole('button', { name: 'Done' }), { pauseAfter: 600 });
  await page.getByText(UPLOADED).first().waitFor({ timeout: 20000 });
  await sleep(1200);
  await assertNoErrors(s, 'element 2');

  // ── 6. Review + submit ────────────────────────────────────────────────────
  await s.caption('Correct the outlet name if the shop board differs', { ms: 300 });
  await s.scrollTo(page.locator('#outlet-name'), { block: 'center', pauseAfter: 2400 });
  const submit = page.getByRole('button', { name: /^Submit recce/ });
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /^Submit recce/.test(x.textContent.trim()));
    return b && !b.disabled;
  }, null, { timeout: 20000 });
  await s.caption('Both elements ready — tap “Submit recce”', { ms: 1200 });
  if (DRY) {
    console.log('[v1] --dry: stopping before submit');
    await page.screenshot({ path: 'C:/Users/nikun/gifsy-posm/training-videos/out/debug/v1-dry-end.png' });
    await s.browser.close();
    process.exit(0);
  }
  await s.click(submit, { pauseAfter: 200 });
  await page.waitForURL(/\/field\/sites/, { timeout: 20000 });
  await s.caption('Submitted — the outlet leaves your “Recce to do” list', { ms: 3000 });
  await assertNoErrors(s, 'after submit');

  // ── 7. Status in Installation ─────────────────────────────────────────────
  await s.caption('Track its status in the Installation tab', { ms: 400 });
  await s.click(page.getByRole('link', { name: 'Installation' }), { pauseAfter: 600 });
  await page.waitForURL(/\/field\/work/, { timeout: 20000 });
  const wsearch = page.getByPlaceholder('Search by name…');
  await wsearch.waitFor({ timeout: 20000 });
  await sleep(800);
  await s.type(wsearch, target.name, { delay: 80, pauseAfter: 1000 });
  const pending = page.getByRole('heading', { name: 'Awaiting ASM approval' });
  await pending.waitFor({ timeout: 15000 });
  await s.caption('Now pending: ASM approves, then Head Office', { ms: 300 });
  await s.highlight(pending, 2600);
  await s.caption('Once approved, it appears here as “Ready to install”', { ms: 3200 });
  await s.hideCursor();

  if (apiErrors.length) console.warn('[v1] API errors during take:\n' + apiErrors.join('\n'));
  const out = await s.finish();
  console.log(`[v1] consumed outlet ${target.code} ${target.name}; ${out.duration.toFixed(1)} s`);
} catch (e) {
  if (apiErrors.length) console.warn('[v1] API errors:\n' + apiErrors.join('\n'));
  await fail(s, 'v1', e);
}
