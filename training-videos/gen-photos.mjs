// Generates the illustrative demo photo set for the Kwality POSM training videos.
//   node training-videos/gen-photos.mjs
// Output (1280x960 JPEG) → training-videos/assets/photos/
//   before-01..13.jpg  — made-up kirana / parlour shop fronts (no brands)
//   after-01..13.jpg   — the SAME shop front with Kwality Wall's POSM installed
//                        (01–12 normal pairs; 13 = deliberately near-identical pair for the
//                        "similar photo" flag demo)
//   catalogue-<CODE>.jpg — one product shot per element type
// Then measures each before/after pair with the repo's OWN aHash helper (api/dist) and writes
// training-videos/assets/photos/photo-manifest.json. Deterministic (seeded) → re-runnable.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, 'assets', 'photos');
fs.mkdirSync(OUT, { recursive: true });

const reqPlatform = createRequire('C:/Users/nikun/gifsy-posm/platform/package.json');
const { chromium } = reqPlatform('playwright');
const reqApi = createRequire('C:/Users/nikun/gifsy-posm/api/package.json');
const integrity = reqApi('./dist/capture-integrity/image-integrity.helper.js');

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHOPS = [
  { name: 'Shree Sai General Stores', sub: 'Kirana • Cold Drinks • Dairy', wall: '#e9d8b4', board: '#1f5fa8', text: '#ffffff', awning: ['#2e7d32', '#f1f1f1'], interior: '#3b2f2a', freezerSide: 'left' },
  { name: 'Om Namah Kirana', sub: 'Provision Store', wall: '#cfd8dc', board: '#f9a825', text: '#3e2723', awning: null, interior: '#2f3b45', freezerSide: 'right' },
  { name: 'New Laxmi Provision Stores', sub: 'Since 1998', wall: '#f3e0d0', board: '#b71c1c', text: '#fff8e1', awning: ['#ef6c00', '#fff3e0'], interior: '#3d2b22', freezerSide: 'left' },
  { name: 'Gupta Cold Drinks House', sub: 'Juices • Ice Cream • Snacks', wall: '#d7ccc8', board: '#00695c', text: '#ffffff', awning: null, interior: '#26302e', freezerSide: 'right' },
  { name: 'Jai Mata Di Dairy', sub: 'Milk • Paneer • Curd', wall: '#fff3cd', board: '#6a1b9a', text: '#ffffff', awning: ['#6a1b9a', '#f3e5f5'], interior: '#372b3d', freezerSide: 'left' },
  { name: 'Patel Super Mart', sub: 'Daily Needs', wall: '#e0e0e0', board: '#0d47a1', text: '#ffeb3b', awning: null, interior: '#2a2f3a', freezerSide: 'right' },
  { name: 'Royal Ice Cream Parlour', sub: 'Family Parlour', wall: '#fce4ec', board: '#ad1457', text: '#ffffff', awning: ['#ad1457', '#ffffff'], interior: '#41262f', freezerSide: 'left' },
  { name: 'Sagar Snacks Corner', sub: 'Vada Pav • Cold Drinks', wall: '#e8f5e9', board: '#33691e', text: '#ffffff', awning: null, interior: '#2d3527', freezerSide: 'right' },
  { name: 'Krishna Medical & General', sub: 'Chemist • General Store', wall: '#e3f2fd', board: '#01579b', text: '#ffffff', awning: ['#0277bd', '#e1f5fe'], interior: '#23303a', freezerSide: 'left' },
  { name: 'Ganesh Dairy Farm', sub: 'Pure Milk Products', wall: '#fff8e1', board: '#e65100', text: '#ffffff', awning: null, interior: '#3a2c1f', freezerSide: 'right' },
  { name: 'Fresh Choice Mini Mart', sub: 'Groceries • Frozen Foods', wall: '#ede7f6', board: '#283593', text: '#c5e1a5', awning: ['#2e7d32', '#ffffff'], interior: '#272a3a', freezerSide: 'left' },
  { name: 'Balaji Refreshments', sub: 'Tea • Snacks • Ice Cream', wall: '#efebe9', board: '#4e342e', text: '#ffcc80', awning: null, interior: '#30261f', freezerSide: 'right' },
  { name: 'Mahavir Kirana Bhandar', sub: 'Wholesale & Retail', wall: '#f1f8e9', board: '#827717', text: '#ffffff', awning: ['#9e9d24', '#f9fbe7'], interior: '#2f3226', freezerSide: 'left' },
];

const BRAND_RED = '#d6001c';

function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

/** Products on the interior shelves (seeded so before/after share them). */
function shelves(r, x0, x1, interior) {
  const palette = ['#e53935', '#fdd835', '#43a047', '#1e88e5', '#fb8c00', '#8e24aa', '#f5f5f5', '#6d4c41', '#00acc1', '#c0ca33'];
  let s = `<rect x="${x0}" y="380" width="${x1 - x0}" height="420" fill="${interior}"/>`;
  for (let row = 0; row < 4; row++) {
    const y = 420 + row * 95;
    s += `<rect x="${x0 + 10}" y="${y + 70}" width="${x1 - x0 - 20}" height="8" fill="#8d6e63"/>`;
    let x = x0 + 16;
    while (x < x1 - 40) {
      const w = 18 + Math.floor(r() * 26);
      const h = 34 + Math.floor(r() * 34);
      const c = palette[Math.floor(r() * palette.length)];
      s += `<rect x="${x}" y="${y + 70 - h}" width="${w}" height="${h}" rx="3" fill="${c}" opacity="0.92"/>`;
      s += `<rect x="${x + 3}" y="${y + 74 - h}" width="${Math.max(4, w - 6)}" height="6" fill="#ffffff" opacity="0.35"/>`;
      x += w + 4 + Math.floor(r() * 6);
    }
  }
  return s;
}

function freezer(x, branded) {
  // A generic white chest freezer (unbranded in "before").
  let s = `<g transform="translate(${x},600)">
    <rect x="0" y="0" width="300" height="190" rx="10" fill="#f5f7f8" stroke="#9aa4ab" stroke-width="3"/>
    <rect x="10" y="-28" width="280" height="34" rx="8" fill="#dfe6ea" stroke="#9aa4ab" stroke-width="3"/>
    <rect x="30" y="-22" width="240" height="20" rx="4" fill="#b3d4e6" opacity="0.8"/>
    <rect x="20" y="160" width="260" height="12" fill="#cfd8dc"/>`;
  if (branded) {
    s += `<rect x="12" y="14" width="276" height="136" rx="8" fill="${BRAND_RED}"/>
      <circle cx="70" cy="82" r="44" fill="#ffffff"/>
      <circle cx="70" cy="82" r="34" fill="${BRAND_RED}"/>
      <text x="70" y="94" text-anchor="middle" font-family="Georgia,serif" font-weight="700" font-size="34" fill="#ffffff">K</text>
      <text x="200" y="76" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="30" fill="#ffffff">Kwality</text>
      <text x="200" y="112" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="30" fill="#ffffff">Wall's</text>`;
  }
  return s + '</g>';
}

function brandBoard(shop, x, y, w, h, lit) {
  const glow = lit ? `<rect x="${x - 8}" y="${y - 8}" width="${w + 16}" height="${h + 16}" rx="10" fill="#ff8a80" opacity="0.35"/>` : '';
  return `${glow}
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${BRAND_RED}" stroke="#7f0010" stroke-width="5"/>
    <rect x="${x + 10}" y="${y + 10}" width="${w - 20}" height="${h - 20}" rx="4" fill="none" stroke="#ffffff" stroke-width="2" opacity="0.6"/>
    <circle cx="${x + 95}" cy="${y + h / 2}" r="${h * 0.36}" fill="#ffffff"/>
    <circle cx="${x + 95}" cy="${y + h / 2}" r="${h * 0.28}" fill="${BRAND_RED}"/>
    <text x="${x + 95}" y="${y + h / 2 + 14}" text-anchor="middle" font-family="Georgia,serif" font-weight="700" font-size="42" fill="#ffffff">K</text>
    <text x="${x + 175}" y="${y + h * 0.47}" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="46" fill="#ffffff">Kwality Wall's</text>
    <rect x="${x + 175}" y="${y + h * 0.56}" width="${w - 210}" height="${h * 0.3}" rx="4" fill="#ffffff"/>
    <text x="${x + 175 + (w - 210) / 2}" y="${y + h * 0.56 + h * 0.22}" text-anchor="middle" font-family="Arial,sans-serif" font-weight="700" font-size="${Math.min(30, 900 / shop.name.length)}" fill="${BRAND_RED}">${esc(shop.name.toUpperCase())}</text>`;
}

function dangler(x, y) {
  return `<line x1="${x}" y1="${y - 60}" x2="${x}" y2="${y}" stroke="#555" stroke-width="2"/>
    <g transform="translate(${x},${y + 45}) rotate(45)"><rect x="-42" y="-42" width="84" height="84" rx="6" fill="${BRAND_RED}" stroke="#fff" stroke-width="4"/></g>
    <text x="${x}" y="${y + 40}" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="15" fill="#fff">Kwality</text>
    <text x="${x}" y="${y + 58}" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="15" fill="#fff">Wall's</text>`;
}

/**
 * One shop-front scene. variant: 'before' | 'after' | 'after-similar'.
 *   after          → shop-name board replaced by a co-branded Kwality Wall's glow-sign board,
 *                    freezer branding sticker, dangler; camera shifted slightly (new photo).
 *   after-similar  → identical framing, only a small dangler added (near-identical photo).
 */
function scene(shop, idx, variant) {
  const r = rng(1000 + idx); // shelves/noise identical for before/after
  const shift = variant === 'after' ? { dx: -14 + (idx % 3) * 9, dy: 6 } : { dx: 0, dy: 0 };
  let body = '';
  // Sky + upper floor wall with windows
  body += `<rect x="-60" y="-60" width="1400" height="1080" fill="#9ec9e8"/>`;
  body += `<rect x="-40" y="40" width="1360" height="780" fill="${shop.wall}"/>`;
  for (let i = 0; i < 4; i++) {
    const wx = 90 + i * 300;
    body += `<rect x="${wx}" y="70" width="170" height="120" fill="#5d7484" stroke="#ffffff" stroke-width="6"/>`;
    body += `<line x1="${wx + 85}" y1="70" x2="${wx + 85}" y2="190" stroke="#ffffff" stroke-width="4"/>`;
    body += `<rect x="${wx - 10}" y="190" width="190" height="10" fill="#bdbdbd"/>`;
  }
  // Shop opening + shelves
  body += shelves(r, 120, 1160, shop.interior);
  // counter
  body += `<rect x="380" y="690" width="520" height="110" fill="#a1887f" stroke="#6d4c41" stroke-width="4"/>`;
  body += `<rect x="380" y="690" width="520" height="16" fill="#8d6e63"/>`;
  // Side pillars
  body += `<rect x="80" y="230" width="44" height="580" fill="#9e9e9e"/><rect x="1156" y="230" width="44" height="580" fill="#9e9e9e"/>`;
  // Rolling shutter (rolled up)
  body += `<rect x="120" y="360" width="1040" height="26" fill="#78909c"/>`;
  // Awning
  if (shop.awning) {
    for (let i = 0; i < 13; i++) {
      body += `<polygon points="${120 + i * 80},386 ${200 + i * 80},386 ${210 + i * 80},440 ${110 + i * 80},440" fill="${shop.awning[i % 2]}"/>`;
    }
  }
  // Signboard band
  const boardY = 230, boardH = 128;
  if (variant === 'after') {
    body += brandBoard(shop, 120, boardY, 1040, boardH, true);
  } else {
    body += `<rect x="120" y="${boardY}" width="1040" height="${boardH}" fill="${shop.board}" stroke="#263238" stroke-width="4"/>`;
    body += `<text x="640" y="${boardY + 72}" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-weight="900" font-size="${Math.min(64, 1500 / shop.name.length)}" fill="${shop.text}">${esc(shop.name.toUpperCase())}</text>`;
    body += `<text x="640" y="${boardY + 108}" text-anchor="middle" font-family="Arial,sans-serif" font-size="26" fill="${shop.text}" opacity="0.9">${esc(shop.sub)}</text>`;
  }
  // Freezer
  const fx = shop.freezerSide === 'left' ? 150 : 830;
  body += freezer(fx, variant === 'after');
  // POSM extras
  if (variant === 'after') body += dangler(shop.freezerSide === 'left' ? 990 : 300, 470);
  if (variant === 'after-similar') body += dangler(shop.freezerSide === 'left' ? 1000 : 290, 470);
  // Pavement + kerb
  body += `<rect x="-60" y="800" width="1400" height="220" fill="#8a8a85"/>`;
  for (let i = 0; i < 12; i++) body += `<line x1="${i * 120}" y1="800" x2="${i * 120 - 60}" y2="960" stroke="#777" stroke-width="2"/>`;
  body += `<rect x="-60" y="800" width="1400" height="10" fill="#6e6e69"/>`;
  // Parked scooter silhouette (varies by shop)
  const sx = 40 + (idx * 97) % 260;
  body += `<g transform="translate(${sx},800)" opacity="0.9"><circle cx="40" cy="120" r="34" fill="#212121"/><circle cx="200" cy="120" r="34" fill="#212121"/>
    <rect x="50" y="60" width="150" height="40" rx="18" fill="${['#c62828', '#1565c0', '#2e7d32', '#424242'][idx % 4]}"/><rect x="170" y="10" width="14" height="60" fill="#424242"/><rect x="150" y="6" width="60" height="10" rx="5" fill="#424242"/></g>`;
  // Fine grain (seeded speckle) — gives the camera-like texture the blur check expects
  let grain = '';
  for (let i = 0; i < 900; i++) {
    const gx = Math.floor(r() * 1280), gy = Math.floor(r() * 960);
    grain += `<rect x="${gx}" y="${gy}" width="2" height="2" fill="${r() > 0.5 ? '#000' : '#fff'}" opacity="0.10"/>`;
  }
  // Soft daylight vignette
  const vignette = `<defs><radialGradient id="v" cx="50%" cy="45%" r="75%"><stop offset="60%" stop-color="#000" stop-opacity="0"/><stop offset="100%" stop-color="#000" stop-opacity="0.28"/></radialGradient></defs><rect width="1280" height="960" fill="url(#v)"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="960" viewBox="0 0 1280 960">
    <g transform="translate(${shift.dx},${shift.dy})">${body}</g>${grain}${vignette}</svg>`;
}

const CATALOGUE = {
  GSB: { title: 'Glow Sign Board', svg: (s) => brandBoard({ name: 'YOUR SHOP NAME' }, 140, 330, 1000, 260, true) + s.caption('Backlit co-branded board • up to 60 sq ft') },
  NLB: { title: 'Non-lit Signage Board', svg: (s) => brandBoard({ name: 'YOUR SHOP NAME' }, 190, 350, 900, 220, false) + s.caption('Flex / ACP board, no lighting • up to 48 sq ft') },
  DNG: { title: 'Dangler', svg: (s) => `<g transform="translate(-340,-230) scale(1.9)">${dangler(470, 330)}</g>` + dangler(900, 380) +s.caption('Hanging card • counted per unit') },
  SST: { title: 'Shelf Strip', svg: (s) => `<rect x="140" y="420" width="1000" height="22" fill="#8d6e63"/><rect x="140" y="442" width="1000" height="70" rx="6" fill="${BRAND_RED}"/>
      <text x="640" y="490" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="40" fill="#fff">Kwality Wall's  •  Cornetto  •  Feast  •  Magnum</text>` + s.caption('Shelf-edge strip • up to 6 sq ft') },
  FBS: { title: 'Freezer Branding Sticker', svg: (s) => `<g transform="translate(240,180) scale(2.6)">${freezer(0, true).replace('translate(0,600)', 'translate(0,40)')}</g>` + s.caption('Wrap sticker for chest freezers • up to 12 sq ft') },
  STD: { title: 'Standee', svg: (s) => `<rect x="560" y="200" width="160" height="560" rx="16" fill="${BRAND_RED}" stroke="#7f0010" stroke-width="6"/>
      <polygon points="640,250 690,420 590,420" fill="#f5c26b"/><circle cx="640" cy="250" r="56" fill="#fce4ec"/><circle cx="615" cy="225" r="30" fill="#f8bbd0"/>
      <text x="640" y="520" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="30" fill="#fff">Kwality</text>
      <text x="640" y="560" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="30" fill="#fff">Wall's</text>
      <rect x="520" y="760" width="240" height="20" rx="8" fill="#424242"/>` + s.caption('Floor standee • counted per unit') },
};

function catalogueSvg(code) {
  const c = CATALOGUE[code];
  const s = { caption: (t) => `<text x="640" y="870" text-anchor="middle" font-family="Arial,sans-serif" font-size="30" fill="#455a64">${esc(t)}</text>` };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="960" viewBox="0 0 1280 960">
    <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fafafa"/><stop offset="1" stop-color="#e3e7ea"/></linearGradient></defs>
    <rect width="1280" height="960" fill="url(#bg)"/>
    <text x="640" y="110" text-anchor="middle" font-family="Arial Black,Arial,sans-serif" font-size="54" fill="#263238">${esc(c.title)}</text>
    <ellipse cx="640" cy="800" rx="460" ry="26" fill="#000" opacity="0.08"/>
    ${c.svg(s)}</svg>`;
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, deviceScaleFactor: 1 });
async function shoot(svg, file) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">${svg}</body></html>`);
  await page.screenshot({ path: path.join(OUT, file), type: 'jpeg', quality: 84, clip: { x: 0, y: 0, width: 1280, height: 960 } });
}

const pairs = [];
for (let i = 0; i < SHOPS.length; i++) {
  const n = String(i + 1).padStart(2, '0');
  const similar = i === 12;
  await shoot(scene(SHOPS[i], i, 'before'), `before-${n}.jpg`);
  await shoot(scene(SHOPS[i], i, similar ? 'after-similar' : 'after'), `after-${n}.jpg`);
  pairs.push({ n, shop: SHOPS[i].name, similar });
}
for (const code of Object.keys(CATALOGUE)) await shoot(catalogueSvg(code), `catalogue-${code}.jpg`);
await browser.close();

// Measure with the repo's OWN helpers (16x16 aHash, threshold 5; quality flags).
const manifest = { generatedAt: new Date().toISOString(), threshold: integrity.BEFORE_AFTER_MIN_HAMMING, pairs: [], catalogue: [] };
for (const p of pairs) {
  const b = fs.readFileSync(path.join(OUT, `before-${p.n}.jpg`));
  const a = fs.readFileSync(path.join(OUT, `after-${p.n}.jpg`));
  const hamming = await integrity.beforeAfterHamming(b, a);
  const qb = await integrity.computeQualityFlags(b, { duplicate: false, lowAccuracy: false });
  const qa = await integrity.computeQualityFlags(a, { duplicate: false, lowAccuracy: false });
  manifest.pairs.push({
    before: `before-${p.n}.jpg`, after: `after-${p.n}.jpg`, shop: p.shop, nearIdentical: p.similar,
    hamming, diffOk: integrity.beforeAfterDiffOkFromHamming(hamming),
    beforeFlags: qb, afterFlags: qa, beforeBytes: b.length, afterBytes: a.length,
  });
  console.log(`pair ${p.n} ${p.shop.padEnd(28)} hamming=${hamming} diffOk=${integrity.beforeAfterDiffOkFromHamming(hamming)} blurB=${qb.blur} blurA=${qa.blur}`);
}
for (const code of Object.keys(CATALOGUE)) manifest.catalogue.push({ code, file: `catalogue-${code}.jpg`, title: CATALOGUE[code].title });
fs.writeFileSync(path.join(OUT, 'photo-manifest.json'), JSON.stringify(manifest, null, 2));
const bad = manifest.pairs.filter((p) => (p.nearIdentical ? !(p.hamming < 5) : !(p.hamming >= 5)));
if (bad.length) { console.error('PAIR THRESHOLD CHECK FAILED', bad.map((b) => b.before)); process.exit(1); }
console.log('OK — photos in', OUT);
