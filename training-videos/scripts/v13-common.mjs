// Shared helpers for videos 1 + 3 (field executive, phone).
import fs from 'node:fs';
import path from 'node:path';
import { TV_DIR } from '../kit/kit.mjs';

export const FX = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
export const photo = (f) => `training-videos/assets/photos/${f}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEBUG_DIR = path.join(TV_DIR, 'out', 'debug');

/** Hide Next.js dev-mode overlays (the "N" badge / dev tools portal) — never part of the product. */
export async function hideDevOverlays(s) {
  await s.context.addInitScript(() => {
    const css = 'nextjs-portal, [data-nextjs-toast], [data-next-badge-root], #__next-build-watcher { display: none !important; }';
    const add = () => {
      if (!document.head || document.getElementById('__kit_hide_dev')) return;
      const st = document.createElement('style');
      st.id = '__kit_hide_dev';
      st.textContent = css;
      document.head.appendChild(st);
    };
    add();
    document.addEventListener('DOMContentLoaded', add);
    setInterval(add, 500);
  });
}

/** Visual tap (cursor glide + ripple) then a programmatic action — for native <select>s. */
export async function tapThen(s, locator, action, { pauseAfter = 1000 } = {}) {
  const { x, y } = await s.moveTo(locator);
  await sleep(300);
  await s.page.evaluate(([a, b]) => {
    if (!window.__kit) return;
    window.__kit.down(true);
    window.__kit.ripple(a, b);
  }, [x, y]);
  await sleep(150);
  await action();
  await s.page.evaluate(() => window.__kit && window.__kit.down(false));
  await sleep(pauseAfter);
}

/**
 * Drag with the visible cursor in sync with the real mouse. Uses the kit's own eased glide for the
 * cursor (so its internal position stays right) and runs a matching real-mouse path in parallel.
 */
export async function drag(s, from, to, { holdMs = 250, pauseAfter = 700 } = {}) {
  await s.moveTo(from);
  await s.page.mouse.down();
  await s.page.evaluate(() => window.__kit && window.__kit.down(true));
  await sleep(holdMs);
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const ms = Math.min(1400, 250 + dist * 0.9);
  const mouseLoop = (async () => {
    const t0 = Date.now();
    for (;;) {
      const k = Math.min(1, (Date.now() - t0) / ms);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      await s.page.mouse.move(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
      if (k >= 1) break;
      await sleep(16);
    }
  })();
  await Promise.all([s.moveTo(to, { duration: 1400 }), mouseLoop]);
  await sleep(150);
  await s.page.mouse.up();
  await s.page.evaluate(() => window.__kit && window.__kit.down(false));
  await sleep(pauseAfter);
}

export async function center(locator) {
  const b = await locator.first().boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, b };
}

/** On failure: save a screenshot + the page URL so the take can be diagnosed, then rethrow. */
export async function fail(s, tag, err) {
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const shot = path.join(DEBUG_DIR, `${tag}-${Date.now()}.png`);
  try {
    await s.page.screenshot({ path: shot });
  } catch {
    /* ignore */
  }
  console.error(`[${tag}] FAILED at ${s.page.url()} — screenshot ${shot}`);
  console.error(err);
  try {
    await s.browser.close();
  } catch {
    /* ignore */
  }
  process.exit(1);
}

/**
 * Wait until every visible map tile has loaded (never caption a grey map). If Leaflet measured its
 * container while it was still loading (no tiles requested), a resize event makes it re-measure.
 */
export async function waitTilesOn(page, tag = 'map') {
  for (let i = 0; i < 4; i++) {
    const ok = await page
      .waitForFunction(() => {
        const t = [...document.querySelectorAll('.leaflet-tile')];
        return t.length > 0 && t.every((x) => x.classList.contains('leaflet-tile-loaded'));
      }, null, { timeout: 6000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return true;
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  }
  console.warn(`[${tag}] map tiles still loading`);
  return false;
}

/** Fail the take if any error toast / error banner is on screen. */
export async function assertNoErrors(s, where) {
  const toastErr = s.page.locator('[role="status"]').filter({ hasText: /could not|failed|error|outside|denied|too many/i });
  if (await toastErr.count()) {
    const t = await toastErr.first().innerText().catch(() => '');
    throw new Error(`error on screen at ${where}: ${t}`);
  }
}
