// Kit self-test: records a ~15 s phone video and a ~10 s desktop video against local static pages
// (tiny in-process HTTP server), then writes MP4s + review frames to training-videos/out/selftest/.
//   node training-videos/kit/selftest.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { startSession, loadPlaywright, TV_DIR } from './kit.mjs';

const OUT = path.join(TV_DIR, 'out', 'selftest');
const ASSETS = path.join(OUT, 'assets');
fs.mkdirSync(ASSETS, { recursive: true });

// ---- 1. generate two illustrative camera images (shop front before / after) ----
async function makeImages() {
  const { chromium } = loadPlaywright();
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 960, height: 1280 } });
  const shop = (board, color) => `<html><body style="margin:0;width:960px;height:1280px;font-family:Segoe UI,Arial;
    background:linear-gradient(#9fc6e8 0,#cfe3f2 30%,#b9b2a6 30%,#8d857a 100%);position:relative;overflow:hidden">
    <div style="position:absolute;left:80px;right:80px;top:330px;height:120px;background:${color};border-radius:10px;
      color:#fff;font:800 64px Segoe UI;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 20px #0005">${board}</div>
    <div style="position:absolute;left:80px;right:80px;top:470px;bottom:180px;background:#5a4636;border:14px solid #3b2d22"></div>
    <div style="position:absolute;left:140px;width:300px;top:540px;bottom:180px;background:#2f6f8f;opacity:.85"></div>
    <div style="position:absolute;right:140px;width:300px;top:540px;bottom:180px;background:#e6e1d6"></div>
    <div style="position:absolute;left:0;right:0;bottom:0;height:180px;background:#6b665f"></div></body></html>`;
  await p.setContent(shop('SHARMA GENERAL STORE', '#7a7a7a'));
  await p.screenshot({ path: path.join(ASSETS, 'before.jpg'), type: 'jpeg', quality: 88 });
  await p.setContent(shop("KWALITY WALL'S", '#E30613'));
  await p.screenshot({ path: path.join(ASSETS, 'after.jpg'), type: 'jpeg', quality: 88 });
  await b.close();
}

// ---- 2. static test pages ----
const shell = (title, body) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
 body{margin:0;font-family:system-ui,Segoe UI,Arial;background:#f5f6f8;color:#111}
 header{background:#E30613;color:#fff;padding:14px 16px;font-weight:800;font-size:18px}
 main{padding:16px} label{display:block;font-size:14px;margin:12px 0 6px}
 input{width:100%;box-sizing:border-box;padding:12px;border:2px solid #ddd;border-radius:12px;font-size:16px}
 button{padding:14px 18px;border:0;border-radius:14px;background:#E30613;color:#fff;font-weight:700;font-size:16px}
 .card{background:#fff;border-radius:16px;padding:16px;margin:12px 0;box-shadow:0 1px 3px #0001}
 table{width:100%;border-collapse:collapse;background:#fff} td,th{padding:12px;border-bottom:1px solid #eee;text-align:left}
</style></head><body>${body}</body></html>`;

const loginPage = shell(
  'Login',
  `<header>Field Execution</header><main><div class="card">
  <label for="email">Email</label><input id="email" type="email">
  <label for="password">Password</label><input id="password" type="password">
  <button aria-label="Show password" type="button" style="margin-top:8px;background:#eee;color:#333">Show</button>
  <button id="go" style="width:100%;margin-top:16px">Sign in</button></div></main>
  <script>document.getElementById('go').onclick = () => location.assign('/field/home');</script>`,
);

// Mirrors CameraCapture.tsx: getUserMedia({video:{facingMode:{ideal}}}) → <video> → canvas.toBlob JPEG.
const homePage = shell(
  'Home',
  `<header>My Work</header><main>
  <div class="card"><b>Sharma General Store</b><div style="color:#666;font-size:14px">Andheri East · 120 m away</div>
    <button id="det" style="margin-top:10px;background:#333">Open outlet</button></div>
  <button id="open" aria-label="Take photo" style="width:100%">Take photo</button>
  <img id="prev" style="width:100%;margin-top:12px;border-radius:16px;display:none">
  <a id="reload" href="/field/home" style="display:block;margin-top:16px;font-weight:600;color:#E30613">Reload page</a>
  <div id="geo" style="margin-top:12px;font-size:14px;color:#555"></div>
  </main>
  <div id="cam" style="display:none;position:fixed;inset:0;background:#000;z-index:70;flex-direction:column">
    <video id="v" autoplay playsinline muted style="flex:1;width:100%;height:100%;object-fit:cover;min-height:0"></video>
    <div style="display:flex;justify-content:center;padding:20px"><button id="shoot" aria-label="Capture photo"
      style="width:76px;height:76px;border-radius:50%;background:#fff;border:6px solid #999"></button></div>
  </div>
  <script>
  // Client-side route change (like the Next router): pushState + REPLACE the whole <body>.
  document.getElementById('det').onclick = () => {
    history.pushState({}, '', '/field/outlet/1');
    const nb = document.createElement('body');
    nb.innerHTML = '<header>Outlet details</header><main><div class="card"><b>Sharma General Store</b><p>Stage: Recce to do</p></div>' +
      '<a href="/field/home" style="font-weight:600;color:#E30613">Back to list</a></main>';
    document.body.replaceWith(nb);
  };
  let stream;
  const v = document.getElementById('v');
  document.getElementById('open').onclick = async () => {
    document.getElementById('cam').style.display = 'flex';
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    v.srcObject = stream; await v.play().catch(()=>{});
  };
  document.getElementById('shoot').onclick = () => {
    if (!v.videoWidth) return;
    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    c.toBlob(b => {
      const f = new File([b], 'posm.jpg', { type: 'image/jpeg' });
      const img = document.getElementById('prev'); img.src = URL.createObjectURL(f); img.style.display = 'block';
      window.__captured = { w: c.width, h: c.height, size: f.size };
      stream.getTracks().forEach(t => t.stop()); document.getElementById('cam').style.display = 'none';
    }, 'image/jpeg', 0.9);
  };
  navigator.geolocation.watchPosition(p => {
    document.getElementById('geo').textContent = 'GPS ' + p.coords.latitude.toFixed(5) + ', ' + p.coords.longitude.toFixed(5) + ' ±' + Math.round(p.coords.accuracy) + ' m';
  }, e => { document.getElementById('geo').textContent = 'GPS error ' + e.code; }, { enableHighAccuracy: true });
  </script>`,
);

const adminPage = shell(
  'Admin',
  `<header>Outlets</header><main>
  <label for="q">Search outlets</label><input id="q" placeholder="Name or code">
  <div style="height:16px"></div>
  <table><thead><tr><th>Code</th><th>Outlet</th><th>City</th><th>Stage</th></tr></thead><tbody>
  ${Array.from({ length: 28 }, (_, i) => `<tr><td>KW${1000 + i}</td><td>Outlet ${i + 1}</td><td>${['Mumbai', 'Pune', 'Delhi'][i % 3]}</td><td>${['Recce', 'Install', 'Audited'][i % 3]}</td></tr>`).join('')}
  </tbody></table>
  <div style="margin:16px 0"><button id="exp">Export Excel</button> <span id="done"></span></div>
  </main><script>document.getElementById('exp').onclick=()=>{document.getElementById('done').textContent='Exported ✓'}</script>`,
);

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (b) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(b);
  };
  if (u.pathname === '/auth/login') return send(loginPage);
  if (u.pathname === '/field/home') return send(homePage);
  if (u.pathname === '/admin/outlets') return send(adminPage);
  res.writeHead(404);
  res.end('nf');
});

const results = {};
try {
  await makeImages();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // localhost (not 127.0.0.1) so getUserMedia sees a secure context, like the real app on :3000.
  const base = `http://localhost:${server.address().port}`;

  // ---- phone ----
  {
    const s = await startSession({ name: 'selftest-phone', device: 'phone', baseURL: base, outDir: OUT, label: 'Self-test · Field executive' });
    await s.goto('/auth/login');
    s.markStart();
    await s.caption('Sign in with your work email and password', { ms: 600 });
    await s.login('rahul.patil@kwality.in', 'Password123', { typeDelay: 40 });
    await s.caption('Your work list opens after sign-in', { ms: 1200 });
    await s.callout({ title: 'GPS-verified at the outlet', line: 'Photos can only be taken inside the geo-fence', icon: 'map-pin', ms: 3000, wait: false });
    await s.click(s.page.getByRole('button', { name: 'Open outlet' }));
    results.overlayAfterClientNav = await s.page.evaluate(() => !!document.querySelector('kit-overlay') && location.pathname);
    await s.click(s.page.getByRole('link', { name: 'Back to list' }));
    await s.page.waitForLoadState('load');
    await s.camera.show('training-videos/out/selftest/assets/before.jpg');
    await s.caption('Tap Take photo to open the camera', { ms: 800 });
    await s.click(s.page.getByRole('button', { name: 'Take photo' }));
    await s.pause(1200);
    await s.camera.show('training-videos/out/selftest/assets/after.jpg');
    await s.caption('Frame the board and tap the shutter', { ms: 1000 });
    await s.click(s.page.getByRole('button', { name: 'Capture photo' }));
    results.capture = await s.page.evaluate(() => window.__captured);
    await s.caption('Full reload: cursor and camera survive', { ms: 600 });
    await s.click(s.page.getByRole('link', { name: 'Reload page' }));
    await s.page.waitForLoadState('load');
    results.phoneOverlayAfterReload = await s.page.evaluate(() => !!document.querySelector('kit-overlay') && !!window.__kit);
    results.geoText = await s.page.locator('#geo').textContent();
    results.phoneDims = await s.page.evaluate(() => ({ dpr: devicePixelRatio, w: innerWidth, h: innerHeight }));
    await s.highlight(s.page.getByRole('button', { name: 'Take photo' }), 1500);
    results.phone = await s.finish();
  }

  // ---- desktop ----
  {
    const s = await startSession({ name: 'selftest-desktop', device: 'desktop', baseURL: base, outDir: OUT });
    await s.goto('/admin/outlets');
    s.markStart();
    await s.caption('Search any outlet by name or code', { ms: 600 });
    await s.type(s.page.getByLabel('Search outlets'), 'Outlet 12');
    await s.callout({ title: 'One-click PPT & Excel', line: 'Client-ready exports straight from the dashboard', icon: 'export', ms: 3200, wait: false });
    await s.caption('Scroll to the export button', { ms: 400 });
    await s.scrollTo(s.page.getByRole('button', { name: 'Export Excel' }));
    await s.highlight(s.page.getByRole('button', { name: 'Export Excel' }), 1200);
    await s.click(s.page.getByRole('button', { name: 'Export Excel' }));
    results.exported = await s.page.locator('#done').textContent();
    await s.caption('Reload keeps the overlay in place', { ms: 300 });
    await s.page.reload();
    results.desktopOverlayAfterReload = await s.page.evaluate(() => !!document.querySelector('kit-overlay'));
    await s.pause(1500);
    results.desktop = await s.finish();
  }
} finally {
  server.close();
}
console.log(JSON.stringify(results, null, 2));
