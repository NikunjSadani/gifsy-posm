// Kwality POSM training-video recording kit.
// See README.md in this folder for the API and an example script.
//
// Design:
//  - In-page overlay (addInitScript, attached to <html> inside a shadow root so neither React nor
//    Tailwind touch it): visible cursor dot + click ripple + highlight box. pointer-events:none,
//    re-attached by a MutationObserver/interval, cursor position persisted in sessionStorage so it
//    survives client-side route changes AND full reloads.
//  - Captions + benefit callouts are TIMELINE events composed by ffmpeg at finish() onto the
//    1920x1080 canvas (rendered to transparent PNGs with the same Chromium). This keeps them crisp at
//    exact 1080p sizes and, for phone videos, places them OUTSIDE the phone frame.
//  - Fake camera: getUserMedia override returning canvas.captureStream() that paints the image chosen
//    with s.camera.show(path). The image is served from an intercepted same-origin URL
//    (/__kit/cam/<n>.jpg) so the canvas is never tainted and the app's canvas.toBlob() capture works.

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(KIT_DIR, '..', '..');
export const TV_DIR = path.join(REPO, 'training-videos');
export const FFMPEG =
  'C:\\Users\\nikun\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.2-full_build\\bin\\ffmpeg.exe';
export const DEFAULT_OUT = path.join(os.homedir(), 'Downloads', 'Kwality training videos');
const RAW_DIR = path.join(TV_DIR, 'out', 'raw');

const BRAND = '#E30613';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loadPlaywright() {
  const req = createRequire(path.join(REPO, 'platform', 'package.json'));
  for (const n of ['playwright', '@playwright/test', 'playwright-core']) {
    try {
      const m = req(n);
      if (m.chromium) return m;
    } catch {
      /* try next */
    }
  }
  throw new Error('Playwright not found in platform/node_modules');
}

// ---------------------------------------------------------------------------------------------
// Layout (1920x1080 output canvas)
// ---------------------------------------------------------------------------------------------
const W = 1920;
const H = 1080;
const PHONE = {
  viewport: { width: 390, height: 844 },
  screen: { w: 398, h: 862 }, // on-canvas screen size (≈1.02x)
  bezel: 14,
  top: 30,
};
PHONE.screen.x = Math.round((W - PHONE.screen.w) / 2);
PHONE.screen.y = PHONE.top + PHONE.bezel;
const DESKTOP = { viewport: { width: 1440, height: 900 }, video: { w: 1728, h: 1080 } };
DESKTOP.video.x = Math.round((W - DESKTOP.video.w) / 2);
DESKTOP.video.y = 0;

// ---------------------------------------------------------------------------------------------
// Icons (lucide-style, 24x24 stroke)
// ---------------------------------------------------------------------------------------------
export const ICONS = {
  'map-pin': '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  compare: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  check: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"/><path d="M9 4v14"/><path d="M15 6v14"/>',
  export: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6"/><path d="m9 15 3 3 3-3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  ruler: '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z"/><path d="m14.5 12.5 2-2"/><path d="m11.5 9.5 2-2"/><path d="m8.5 6.5 2-2"/><path d="m17.5 15.5 2-2"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  chart: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  nearby: '<circle cx="12" cy="12" r="2"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="10"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  approve: '<path d="M20 6 9 17l-5-5"/>',
  layers: '<path d="m12 2 10 5-10 5L2 7l10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
};
function iconSvg(icon, color, size) {
  const inner = !icon ? ICONS.check : icon.trim().startsWith('<') ? icon : ICONS[icon] ?? ICONS.check;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------------------------------------------------------------------------------------------
// In-page overlay + fake camera (runs in EVERY document, before app scripts)
// ---------------------------------------------------------------------------------------------
function initScript(cfg) {
  if (window.__kitInstalled) return;
  window.__kitInstalled = true;
  const SS = (k, v) => {
    try {
      if (v === undefined) return sessionStorage.getItem(k);
      sessionStorage.setItem(k, v);
    } catch {
      return null;
    }
    return null;
  };

  // ---------- overlay ----------
  let host = null;
  let root = null;
  let cursor = null;
  const css = `
    :host { all: initial; }
    .layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; overflow: hidden; }
    .cursor { position: absolute; left: 0; top: 0; width: ${cfg.cursorSize}px; height: ${cfg.cursorSize}px;
      margin: -${cfg.cursorSize / 2}px 0 0 -${cfg.cursorSize / 2}px; border-radius: 50%;
      background: rgba(30,30,36,0.38); border: 2.5px solid rgba(255,255,255,0.95);
      box-shadow: 0 2px 8px rgba(0,0,0,0.35); opacity: 0;
      transition: opacity 300ms ease, scale 120ms ease; }
    .cursor.down { scale: 0.8; background: rgba(227,6,19,0.55); }
    .ripple { position: absolute; width: 16px; height: 16px; margin: -8px 0 0 -8px; border-radius: 50%;
      border: 3px solid ${cfg.brand}; opacity: 0.9; animation: rip 600ms ease-out forwards; }
    @keyframes rip { to { transform: scale(${cfg.rippleScale}); opacity: 0; } }
    .hl { position: absolute; border-radius: 12px; border: 3px solid ${cfg.brand};
      box-shadow: 0 0 0 6px rgba(227,6,19,0.18), 0 0 24px rgba(227,6,19,0.25);
      opacity: 0; transition: opacity 300ms ease; }
    .hl.on { opacity: 1; }`;
  function ensure() {
    const de = document.documentElement;
    if (!de) return;
    if (host && host.isConnected) return;
    host = document.createElement('kit-overlay');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block;';
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = `<style>${css}</style><div class="layer"><div class="cursor"></div></div>`;
    root = sr.querySelector('.layer');
    cursor = sr.querySelector('.cursor');
    de.appendChild(host);
    const saved = SS('__kit_cursor');
    if (saved) {
      const [x, y] = saved.split(',').map(Number);
      cursor.style.transition = 'none';
      cursor.style.transform = `translate(${x}px, ${y}px)`;
      cursor.style.opacity = '1';
      void cursor.offsetWidth;
      cursor.style.transition = '';
    }
  }
  ensure();
  document.addEventListener('DOMContentLoaded', ensure);
  setInterval(ensure, 250);
  try {
    new MutationObserver(ensure).observe(document, { childList: true, subtree: false });
  } catch {
    /* ignore */
  }

  window.__kit = {
    move(x, y) {
      ensure();
      cursor.style.opacity = '1';
      cursor.style.transform = `translate(${x}px, ${y}px)`;
      SS('__kit_cursor', `${x},${y}`);
    },
    down(on) {
      ensure();
      cursor.classList.toggle('down', !!on);
    },
    ripple(x, y) {
      ensure();
      const r = document.createElement('div');
      r.className = 'ripple';
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      root.appendChild(r);
      setTimeout(() => r.remove(), 700);
    },
    hideCursor() {
      ensure();
      cursor.style.opacity = '0';
    },
    highlight(rect, ms) {
      ensure();
      const pad = 6;
      const h = document.createElement('div');
      h.className = 'hl';
      Object.assign(h.style, {
        left: `${rect.x - pad}px`,
        top: `${rect.y - pad}px`,
        width: `${rect.width + pad * 2}px`,
        height: `${rect.height + pad * 2}px`,
      });
      root.appendChild(h);
      requestAnimationFrame(() => h.classList.add('on'));
      setTimeout(() => h.classList.remove('on'), Math.max(300, ms - 300));
      setTimeout(() => h.remove(), ms + 50);
    },
  };

  // ---------- fake camera ----------
  const md = navigator.mediaDevices;
  if (!md) return;
  const realGUM = md.getUserMedia ? md.getUserMedia.bind(md) : null;
  const cam = { img: null, url: null };
  function loadImg(url) {
    if (!url || url === cam.url) return;
    cam.url = url;
    const im = new Image();
    im.onload = () => {
      if (cam.url === url) cam.img = im;
    };
    im.src = url;
  }
  loadImg(SS('__kit_cam'));
  window.__kitCam = {
    set(url) {
      SS('__kit_cam', url);
      loadImg(url);
    },
    ready() {
      return !!cam.img;
    },
  };
  function paint(ctx, w, h, t) {
    const im = cam.img;
    if (!im) {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#3a3f47');
      g.addColorStop(1, '#16181c');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      return;
    }
    // Cover-fit with a very subtle hand-held sway so the preview reads as a live camera.
    const s = Math.max(w / im.width, h / im.height) * 1.04;
    const dw = im.width * s;
    const dh = im.height * s;
    const dx = (w - dw) / 2 + Math.sin(t / 900) * 4;
    const dy = (h - dh) / 2 + Math.cos(t / 1100) * 3;
    ctx.drawImage(im, dx, dy, dw, dh);
  }
  md.getUserMedia = async function (constraints) {
    if (!constraints || !constraints.video) {
      if (realGUM) return realGUM(constraints);
      throw Object.assign(new Error('unsupported'), { name: 'NotFoundError' });
    }
    const canvas = document.createElement('canvas');
    canvas.width = cfg.camW;
    canvas.height = cfg.camH;
    const ctx = canvas.getContext('2d');
    const t0 = performance.now();
    paint(ctx, canvas.width, canvas.height, 0);
    const timer = setInterval(() => paint(ctx, canvas.width, canvas.height, performance.now() - t0), 33);
    const stream = canvas.captureStream(30);
    for (const tr of stream.getVideoTracks()) {
      const stop = tr.stop.bind(tr);
      tr.stop = () => {
        clearInterval(timer);
        stop();
      };
      try {
        Object.defineProperty(tr, 'label', { value: 'Back Camera' });
      } catch {
        /* ignore */
      }
    }
    await new Promise((r) => setTimeout(r, 250)); // feel like a camera warming up
    return stream;
  };
  md.enumerateDevices = async () => [
    { deviceId: 'kit-back', groupId: 'kit', kind: 'videoinput', label: 'Back Camera', toJSON() { return this; } },
  ];
}

// ---------------------------------------------------------------------------------------------
// ffmpeg helpers
// ---------------------------------------------------------------------------------------------
export function runFfmpeg(args, { quiet = true } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-y', ...(quiet ? ['-loglevel', 'error'] : []), ...args], {
      windowsHide: true,
    });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}\n${err.slice(-4000)}`))));
  });
}

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------
export async function startSession({
  name,
  device = 'phone',
  baseURL,
  geolocation = { lat: 19.076, lng: 72.8777 },
  accuracy = 8,
  outDir = DEFAULT_OUT,
  headless = true,
  label = null,
} = {}) {
  if (!name) throw new Error('startSession: name is required');
  const { chromium } = loadPlaywright();
  const phone = device === 'phone';
  const vp = phone ? PHONE.viewport : DESKTOP.viewport;
  const recSize = phone ? { width: vp.width * 2, height: vp.height * 2 } : { ...vp };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kitrec-'));

  const browser = await chromium.launch({
    headless,
    // --force-device-scale-factor=2 makes the screencast (and so recordVideo) deliver device-pixel
    // frames (780x1688) instead of CSS-pixel ones — without it phone video is 390x844 and blurry.
    args: [
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--hide-scrollbars',
      ...(phone ? ['--force-device-scale-factor=2'] : []),
    ],
  });
  const context = await browser.newContext({
    baseURL,
    viewport: vp,
    deviceScaleFactor: phone ? 2 : 1,
    isMobile: phone,
    hasTouch: phone,
    userAgent: phone
      ? 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
      : undefined,
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    permissions: ['geolocation', 'camera'],
    geolocation: { latitude: geolocation.lat, longitude: geolocation.lng, accuracy },
    recordVideo: { dir: tmp, size: recSize },
  });

  // Fake camera images, served same-origin from Node (never hits the app server).
  let camSeq = 0;
  const camImages = new Map();
  await context.route('**/__kit/cam/**', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').pop().replace(/\.\w+$/, '');
    const img = camImages.get(id);
    if (!img) return route.fulfill({ status: 404, body: 'no image' });
    return route.fulfill({ status: 200, contentType: img.type, body: img.buf, headers: { 'cache-control': 'max-age=3600' } });
  });

  await context.addInitScript(initScript, {
    brand: BRAND,
    cursorSize: phone ? 30 : 22,
    rippleScale: phone ? 4 : 3.5,
    camW: 960,
    camH: 1280,
  });

  const page = await context.newPage();
  const t0 = Date.now();
  const now = () => Date.now() - t0;
  const events = []; // {kind:'caption'|'callout', start, end, ...}
  let openCaption = null;
  let trimStart = 0;
  let cursorPos = { x: vp.width / 2, y: vp.height * 0.7 };
  let camUrl = null;

  const s = {
    page,
    context,
    browser,
    device,
    now,

    /** Mark "the video starts here" (trims everything before, e.g. blank loading). */
    markStart() {
      trimStart = now();
    },

    async goto(url, opts) {
      await page.goto(url, { waitUntil: 'domcontentloaded', ...opts });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    },

    async pause(ms = 1000) {
      await sleep(ms);
    },

    /**
     * Bottom caption. Stays until the next caption() / clearCaption(). Waits `ms` (default 2500,
     * the minimum readable hold) before returning so the following actions run under it.
     */
    async caption(text, { ms = 2500 } = {}) {
      if (openCaption) openCaption.end = now();
      openCaption = null;
      if (text) {
        if (text.length > 70) console.warn(`[kit] caption > 70 chars: "${text}"`);
        openCaption = { kind: 'caption', text, start: now(), end: null };
        events.push(openCaption);
      }
      if (ms) await sleep(ms);
    },
    async clearCaption() {
      await s.caption(null, { ms: 0 });
    },

    /** Benefit callout card (top-right). Blocks for `ms` unless wait:false. */
    async callout({ title, line = '', icon = 'check', ms = 3500, wait = true } = {}) {
      if (title.split(/\s+/).length > 8) console.warn(`[kit] callout title > 8 words: "${title}"`);
      if (line && line.split(/\s+/).length > 12) console.warn(`[kit] callout line > 12 words: "${line}"`);
      const start = now();
      events.push({ kind: 'callout', title, line, icon, start, end: start + ms });
      if (wait) await sleep(ms);
    },

    async moveTo(locatorOrPoint, { duration = 700 } = {}) {
      let x;
      let y;
      if (locatorOrPoint && typeof locatorOrPoint.boundingBox === 'function') {
        const loc = locatorOrPoint.first();
        await loc.waitFor({ state: 'visible', timeout: 15000 });
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        const b = await loc.boundingBox();
        if (!b) throw new Error('moveTo: element has no bounding box');
        x = b.x + b.width / 2;
        y = b.y + b.height / 2;
      } else {
        ({ x, y } = locatorOrPoint);
      }
      x = Math.round(x);
      y = Math.round(y);
      // Node-driven eased glide (deterministic; CSS transitions lagged in headless recording).
      const from = { ...cursorPos };
      const dist = Math.hypot(x - from.x, y - from.y);
      const ms = dist < 4 ? 0 : Math.min(duration, 250 + dist * 0.9);
      const tStart = Date.now();
      for (;;) {
        const k = ms ? Math.min(1, (Date.now() - tStart) / ms) : 1;
        const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        const cx = Math.round(from.x + (x - from.x) * e);
        const cy = Math.round(from.y + (y - from.y) * e);
        await page.evaluate(([a, b]) => window.__kit && window.__kit.move(a, b), [cx, cy]).catch(() => {});
        if (k >= 1) break;
        await sleep(16);
      }
      await page.mouse.move(x, y).catch(() => {});
      cursorPos = { x, y };
      await sleep(250);
      return { x, y };
    },

    /** Move the cursor smoothly to the element centre, pause, ripple, click. */
    async click(locator, { pauseBefore = 350, pauseAfter = 1000 } = {}) {
      const { x, y } = await s.moveTo(locator);
      await sleep(pauseBefore);
      await page.evaluate(([a, b]) => {
        if (!window.__kit) return;
        window.__kit.down(true);
        window.__kit.ripple(a, b);
      }, [x, y]).catch(() => {});
      await sleep(120);
      // Real click on the element (actionability checks) at the same point.
      await locator.first().click({ timeout: 15000 });
      await page.evaluate(() => window.__kit && window.__kit.down(false)).catch(() => {});
      await sleep(pauseAfter);
    },

    async type(locator, text, { delay = 60, clear = true, pauseAfter = 600 } = {}) {
      await s.click(locator, { pauseAfter: 300 });
      if (clear) await locator.first().fill('');
      await locator.first().pressSequentially(text, { delay });
      await sleep(pauseAfter);
    },

    async scrollTo(locator, { block = 'center', pauseAfter = 900 } = {}) {
      const loc = locator.first();
      await loc.waitFor({ state: 'attached', timeout: 15000 });
      await loc.evaluate((el, b) => el.scrollIntoView({ behavior: 'smooth', block: b }), block);
      await sleep(pauseAfter);
    },

    async highlight(locator, ms = 2000, { wait = true } = {}) {
      const loc = locator.first();
      await loc.waitFor({ state: 'visible', timeout: 15000 });
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      const rect = await loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      await page.evaluate(([r, m]) => window.__kit && window.__kit.highlight(r, m), [rect, ms]);
      if (wait) await sleep(ms);
    },

    async hideCursor() {
      await page.evaluate(() => window.__kit && window.__kit.hideCursor()).catch(() => {});
    },

    async setLocation({ lat, lng }, acc = accuracy) {
      await context.setGeolocation({ latitude: lat, longitude: lng, accuracy: acc });
    },

    camera: {
      /** Switch the fake camera to this image (path relative to the repo root, or absolute). */
      async show(imgPath) {
        const abs = path.isAbsolute(imgPath) ? imgPath : path.join(REPO, imgPath);
        const buf = fs.readFileSync(abs);
        const ext = path.extname(abs).toLowerCase();
        const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const id = `img${++camSeq}`;
        camImages.set(id, { buf, type });
        camUrl = `/__kit/cam/${id}${ext || '.jpg'}`;
        await page.evaluate((u) => window.__kitCam && window.__kitCam.set(u), camUrl);
        await page
          .waitForFunction(() => window.__kitCam && window.__kitCam.ready(), null, { timeout: 5000 })
          .catch(() => console.warn('[kit] camera image not ready after 5s'));
      },
    },

    /** Log in through the app's real login form (/auth/login). */
    async login(email, password, { typeDelay = 60 } = {}) {
      if (!/\/auth\/login/.test(page.url())) await s.goto('/auth/login');
      await s.type(page.getByLabel('Email', { exact: true }), email, { delay: typeDelay });
      await s.type(page.getByLabel('Password', { exact: true }), password, { delay: typeDelay / 2 });
      await s.click(page.getByRole('button', { name: 'Sign in', exact: true }), { pauseAfter: 200 });
      await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      await sleep(800);
    },

    /** Close the browser and render the final MP4. Returns { mp4, raw }. */
    async finish({ trimStartMs, tailMs = 800 } = {}) {
      await sleep(tailMs);
      const end = now();
      if (openCaption) openCaption.end = end;
      for (const e of events) if (e.end == null || e.end > end) e.end = end;
      const T = trimStartMs ?? trimStart;
      const video = page.video();
      await context.close();
      const webm = await video.path();
      fs.mkdirSync(RAW_DIR, { recursive: true });
      const raw = path.join(RAW_DIR, `${name}.webm`);
      fs.copyFileSync(webm, raw);

      // Render static layers + caption/callout PNGs with the same Chromium.
      const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'kitassets-'));
      const rp = await browser.newPage({ viewport: { width: W, height: H } });
      const framePng = path.join(assets, 'frame.png');
      await renderFrame(rp, framePng, phone, label);
      const layers = [];
      let i = 0;
      for (const e of events) {
        const s0 = Math.max(0, e.start - T) / 1000;
        const s1 = Math.max(0, e.end - T) / 1000;
        if (s1 - s0 < 0.2) continue;
        const png = path.join(assets, `ev${i++}.png`);
        const box = e.kind === 'caption' ? await renderCaption(rp, png, e.text, phone) : await renderCallout(rp, png, e, phone);
        layers.push({ ...e, png, s0, s1, ...box });
      }
      await rp.close();
      await browser.close();

      const D = Math.max(1, (end - T) / 1000);
      fs.mkdirSync(outDir, { recursive: true });
      const mp4 = path.join(outDir, `${name}.mp4`);
      await compose({ raw, framePng, layers, phone, T: T / 1000, D, mp4, assets });
      fs.rmSync(assets, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
      console.log(`[kit] wrote ${mp4} (${D.toFixed(1)} s)`);
      return { mp4, raw, duration: D };
    },
  };
  return s;
}

// ---------------------------------------------------------------------------------------------
// Static layer + timeline PNG rendering
// ---------------------------------------------------------------------------------------------
const FONT = `'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', Arial, sans-serif`;

async function renderFrame(rp, out, phone, label) {
  const sc = PHONE.screen;
  const bz = PHONE.bezel;
  await rp.setContent(`<html><body style="margin:0;background:transparent">
    <canvas id="c" width="${W}" height="${H}"></canvas></body></html>`);
  await rp.evaluate(
    ({ W, H, phone, sc, bz, brand, label, font, dv }) => {
      const c = document.getElementById('c');
      const x = c.getContext('2d');
      const rr = (X, Y, w, h, r) => {
        x.beginPath();
        x.roundRect(X, Y, w, h, r);
      };
      // Neutral background with a soft warm glow + thin brand accent.
      const g = x.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, '#f6f7f9');
      g.addColorStop(1, '#e7e9ee');
      x.fillStyle = g;
      x.fillRect(0, 0, W, H);
      const rg = x.createRadialGradient(W * 0.5, H * 0.45, 50, W * 0.5, H * 0.45, 900);
      rg.addColorStop(0, 'rgba(227,6,19,0.07)');
      rg.addColorStop(1, 'rgba(227,6,19,0)');
      x.fillStyle = rg;
      x.fillRect(0, 0, W, H);
      if (phone) {
        x.fillStyle = brand;
        x.fillRect(0, 0, W, 6);
      }
      if (label && phone) {
        x.fillStyle = '#5b6170';
        x.font = `600 22px ${font}`;
        x.fillText(label, 56, 62);
        x.fillStyle = brand;
        x.fillRect(56, 76, 44, 4);
      }
      if (phone) {
        const px = sc.x - bz;
        const py = sc.y - bz;
        const pw = sc.w + bz * 2;
        const ph = sc.h + bz * 2;
        // shadow
        x.save();
        x.shadowColor = 'rgba(20,20,30,0.35)';
        x.shadowBlur = 60;
        x.shadowOffsetY = 24;
        rr(px, py, pw, ph, 58);
        x.fillStyle = '#121317';
        x.fill();
        x.restore();
        // bezel body with subtle edge highlight
        rr(px, py, pw, ph, 58);
        const bg = x.createLinearGradient(px, py, px + pw, py + ph);
        bg.addColorStop(0, '#2a2c33');
        bg.addColorStop(0.5, '#111216');
        bg.addColorStop(1, '#2a2c33');
        x.fillStyle = bg;
        x.fill();
        rr(px + 3, py + 3, pw - 6, ph - 6, 55);
        x.fillStyle = '#060607';
        x.fill();
        // side buttons
        x.fillStyle = '#23252b';
        rr(px + pw - 1, py + 170, 5, 90, 2);
        x.fill();
        rr(px - 4, py + 140, 5, 54, 2);
        x.fill();
        rr(px - 4, py + 210, 5, 54, 2);
        x.fill();
        // punch the screen hole
        x.globalCompositeOperation = 'destination-out';
        rr(sc.x, sc.y, sc.w, sc.h, 44);
        x.fill();
        x.globalCompositeOperation = 'source-over';
      } else {
        // soft shadow under the desktop video area edges
        x.save();
        x.shadowColor = 'rgba(20,20,30,0.25)';
        x.shadowBlur = 30;
        x.fillStyle = '#ffffff';
        x.fillRect(dv.x, dv.y, dv.w, dv.h);
        x.restore();
      }
    },
    { W, H, phone, sc, bz, brand: BRAND, label, font: FONT, dv: DESKTOP.video },
  );
  await rp.locator('#c').screenshot({ path: out, omitBackground: true });
}

async function shotEl(rp, html, out) {
  await rp.setContent(
    `<html><head><style>html,body{margin:0;background:transparent}*{box-sizing:border-box}</style></head><body>${html}</body></html>`,
  );
  const el = rp.locator('#w');
  await el.screenshot({ path: out, omitBackground: true });
  const b = await el.boundingBox();
  return { w: Math.round(b.width), h: Math.round(b.height) };
}

async function renderCaption(rp, out, text, phone) {
  const maxW = phone ? 1500 : 1500;
  const { w, h } = await shotEl(
    rp,
    `<div id="w" style="display:inline-block;padding:4px 18px 22px">
      <div style="max-width:${maxW}px;background:rgba(18,19,24,0.86);color:#fff;font:600 34px/1.3 ${FONT};
        padding:16px 34px;border-radius:16px;box-shadow:0 8px 24px rgba(0,0,0,0.25);text-align:center;
        border-left:6px solid ${BRAND};letter-spacing:0.1px">${esc(text)}</div></div>`,
    out,
  );
  const x = Math.round((W - w) / 2);
  const y = phone ? H - h - 6 : H - h - 22;
  return { x, y, w, h };
}

async function renderCallout(rp, out, e, phone) {
  const { w, h } = await shotEl(
    rp,
    `<div id="w" style="display:inline-block;padding:28px 36px 44px">
      <div style="width:500px;background:#fff;border-radius:16px;padding:22px 24px;display:flex;gap:18px;align-items:center;
        box-shadow:0 14px 34px rgba(20,20,30,0.18),0 2px 6px rgba(20,20,30,0.08);border:1px solid rgba(0,0,0,0.04)">
        <div style="flex:none;width:64px;height:64px;border-radius:14px;background:${BRAND};display:flex;align-items:center;justify-content:center;
          box-shadow:0 6px 14px rgba(227,6,19,0.3)">${iconSvg(e.icon, '#fff', 34)}</div>
        <div style="min-width:0">
          <div style="font:700 29px/1.2 ${FONT};color:#15171c">${esc(e.title)}</div>
          ${e.line ? `<div style="font:500 21px/1.35 ${FONT};color:#5f6573;margin-top:6px">${esc(e.line)}</div>` : ''}
        </div></div></div>`,
    out,
  );
  // padding 36 left; card visually starts 36px in.
  const x = phone ? PHONE.screen.x + PHONE.screen.w + PHONE.bezel + 70 - 36 : W - DESKTOP.video.x - 24 - (w - 36);
  const y = phone ? 150 - 28 : 64 - 28;
  return { x, y, w, h };
}

async function compose({ raw, framePng, layers, phone, T, D, mp4, assets }) {
  const args = ['-i', raw, '-loop', '1', '-framerate', '30', '-i', framePng];
  for (const l of layers) args.push('-loop', '1', '-framerate', '30', '-t', (l.s1 - l.s0).toFixed(3), '-i', l.png);
  const f = [];
  const sc = phone ? PHONE.screen : DESKTOP.video;
  f.push(`color=c=0x111216:s=${W}x${H}:r=30[base]`);
  f.push(
    `[0:v]trim=start=${T.toFixed(3)},setpts=PTS-STARTPTS,fps=30,scale=${sc.w}:${sc.h}:flags=lanczos,format=yuva420p[vid]`,
  );
  f.push(`[1:v]format=rgba[frm]`);
  if (phone) {
    f.push(`[base][vid]overlay=${sc.x}:${sc.y}:eof_action=repeat[a0]`);
    f.push(`[a0][frm]overlay=0:0:eof_action=repeat[l0]`);
  } else {
    f.push(`[base][frm]overlay=0:0:eof_action=repeat[a0]`);
    f.push(`[a0][vid]overlay=${sc.x}:${sc.y}:eof_action=repeat[l0]`);
  }
  let prev = 'l0';
  layers.forEach((l, k) => {
    const idx = k + 2;
    const dur = l.s1 - l.s0;
    const fd = Math.min(0.3, dur / 3);
    f.push(
      `[${idx}:v]format=rgba,fade=t=in:st=0:d=${fd.toFixed(3)}:alpha=1,fade=t=out:st=${(dur - fd).toFixed(3)}:d=${fd.toFixed(3)}:alpha=1,setpts=PTS-STARTPTS+${l.s0.toFixed(3)}/TB[c${k}]`,
    );
    let xExpr = `${l.x}`;
    let yExpr = `${l.y}`;
    if (l.kind === 'callout') {
      // slide in from the right (0.35 s) and back out
      const a = l.s0.toFixed(3);
      const b = (l.s1 - 0.35).toFixed(3);
      xExpr = `'${l.x}+60*max(0\\,1-(t-${a})/0.35)+60*max(0\\,(t-${b})/0.35)'`;
    } else {
      const a = l.s0.toFixed(3);
      yExpr = `'${l.y}+16*max(0\\,1-(t-${a})/0.25)'`;
    }
    const nx = `l${k + 1}`;
    f.push(`[${prev}][c${k}]overlay=x=${xExpr}:y=${yExpr}:eof_action=pass:eval=frame[${nx}]`);
    prev = nx;
  });
  f.push(`[${prev}]format=yuv420p[out]`);
  const script = path.join(assets, 'graph.txt');
  fs.writeFileSync(script, f.join(';\n'));
  args.push(
    '-/filter_complex',
    script,
    '-map',
    '[out]',
    '-t',
    D.toFixed(3),
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-an',
    mp4,
  );
  await runFfmpeg(args);
}
