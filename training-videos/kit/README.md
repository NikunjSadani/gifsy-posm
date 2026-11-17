# Recording kit — Kwality POSM training videos

Playwright (from `platform/node_modules`, v1.63, bundled Chromium) + ffmpeg (path in `../BRIEF.md`).
Never starts the app; point `baseURL` at the orchestrator's stack (`http://localhost:3000`).

## Example (phone, video 1 style)

```js
// training-videos/scripts/01-recce.mjs   — run: node training-videos/scripts/01-recce.mjs
import { startSession } from '../kit/kit.mjs';

const s = await startSession({
  name: '1 - Field exec - Complete a recce',          // final file name (no .mp4)
  device: 'phone',                                     // 'phone' 390x844 @2x | 'desktop' 1440x900
  baseURL: 'http://localhost:3000',
  geolocation: { lat: 19.1197, lng: 72.8468 },          // inside the outlet's geo-fence
  label: 'Field Executive · Recce',                    // optional small label top-left (phone only)
});
await s.goto('/auth/login');
s.markStart();                                         // trims the blank load before this point
await s.caption('Sign in with your work email and password', { ms: 800 });
await s.login('fielda@kwality.in', 'Password123');
await s.caption('Pick the outlet you are standing at');
await s.click(s.page.getByRole('button', { name: /Sharma General Store/ }));
await s.camera.show('training-videos/assets/photos/before-01.jpg');
await s.click(s.page.getByRole('button', { name: 'Take photo' }));
await s.callout({ title: 'Camera-only, tamper-resistant photos', line: 'No gallery uploads', icon: 'camera', wait: false });
await s.click(s.page.getByRole('button', { name: 'Capture photo' }));
await s.finish();   // -> C:\Users\nikun\Downloads\Kwality training videos\<name>.mp4
```

## API (`kit.mjs`)

| Call | What it does |
|---|---|
| `startSession({ name, device, baseURL, geolocation:{lat,lng}, accuracy=8, outDir, label, headless=true })` | Chromium + context with `recordVideo`, `permissions:['geolocation','camera']`, geolocation (±`accuracy` m; ≤20 m resolves the app's GPS sampler instantly). Phone = 390×844, DPR 2, mobile UA, touch. `outDir` defaults to `Downloads\Kwality training videos`. |
| `s.page` / `s.context` | Raw Playwright objects. |
| `s.goto(path)` | Navigate + wait for network idle (≤8 s). |
| `s.markStart()` | Video starts here (or pass `finish({ trimStartMs })`). |
| `s.caption(text, { ms=2500 })` | Bottom caption. **Sticky**: stays until the next `caption()` / `clearCaption()`. Waits `ms` then returns, so the next actions play under it. Warns if > 70 chars. |
| `s.callout({ title, line, icon, ms=3500, wait=true })` | Top-right benefit card (slides in/out). `wait:false` lets you keep clicking while it shows. Icons: `map-pin camera shield compare alert check map export upload lock ruler clock chart users nearby bolt approve layers` or raw `<path…>` SVG. |
| `s.click(locator, { pauseBefore=350, pauseAfter=1000 })` | Eased cursor glide to the element centre, ripple, real Playwright click. |
| `s.type(locator, text, { delay=60, clear=true })` | Click then type char by char. |
| `s.moveTo(locator \| {x,y})`, `s.hideCursor()` | Cursor only. |
| `s.scrollTo(locator, { block='center' })` | Smooth scroll. |
| `s.highlight(locator, ms=2000, { wait=true })` | Soft red outline around an element. |
| `s.pause(ms)` | Wait. |
| `s.setLocation({lat,lng})` | Move the GPS mid-video (e.g. to show an out-of-fence error). |
| `s.camera.show(path)` | Fake camera now shows this image (repo-relative or absolute; jpg/png/webp). Call it **before or while** the camera is open; it survives reloads. |
| `s.login(email, password)` | Real `/auth/login` form (labels `Email` / `Password`, button `Sign in`), waits until off `/auth/login`. |
| `s.finish({ trimStartMs, tailMs=800 })` | Closes browser, writes `<outDir>/<name>.mp4` (1920×1080, H.264 yuv420p crf 20, 30 fps, +faststart) and keeps the raw webm in `training-videos/out/raw/`. |

Review stills: `node training-videos/kit/frames.mjs <mp4> <outdir> [everySec=2]`.
Self-test: `node training-videos/kit/selftest.mjs` → `training-videos/out/selftest/`.

## How it works / rules of thumb

- **Captions + callouts are composed by ffmpeg after recording**, from timestamps, as crisp 1080p PNGs
  (caption 34 px, callout headline 29 px). Phone: captions sit below the phone, callouts to its right —
  they never cover the app. Desktop: the 1440×900 app is scaled to 1728×1080 and centred; the caption
  sits over the bottom of the app and the callout over its top-right — time callouts so they don't
  cover what you click, or show them with `wait:false` while working on the left side.
- **Cursor/ripple/highlight are in-page** (shadow-DOM element on `<html>`, `pointer-events:none`, max
  z-index), re-attached if removed, position kept in `sessionStorage` → survives client-side route changes
  and full reloads.
- **Fake camera** = `navigator.mediaDevices.getUserMedia` override returning `canvas.captureStream(30)`
  (960×1280 portrait, image cover-fitted with a slight hand-held sway, so two captures of one image are
  never byte-identical). `enumerateDevices` reports one camera (no flip button). The image is served from an
  intercepted same-origin URL `/__kit/cam/<n>.<ext>` so the canvas is not tainted and the app's
  `canvas.toBlob()` capture works. The preview is `object-cover` on a tall phone screen, so the live view
  crops the sides — the captured JPEG is the whole 960×1280 frame.
- Phone recording uses `--force-device-scale-factor=2` so frames are 780×1688 device pixels (sharp).
- Recording runs headless and in real time; keep pauses generous (BRIEF: 0.8–1.5 s after clicks).
