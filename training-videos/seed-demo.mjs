// Kwality POSM — DEMO DATASET for the training videos.
//
//   node C:/Users/nikun/gifsy-posm/training-videos/seed-demo.mjs
//
// Re-runnable end-to-end: DROPS + recreates the `posm_demo` database, runs `prisma migrate deploy`
// against it, wipes + rewrites the demo photo objects in the LOCAL storage driver's folder, then
// seeds a realistic Mumbai / Thane / Navi Mumbai dataset. Every random choice is seeded and every id
// is derived deterministically, so a rerun produces the SAME rows/ids/codes (timestamps are relative
// to NOW — never hardcoded dates).
//
// Touches ONLY: database posm_demo (drop/create/migrate/seed) · READ-ONLY copy of the `clients` row
// cmtcriffz0000fcihcsz6qzp8 from posm_dev (branding/features/settings) · files under
// <LOCAL_STORAGE_DIR|api/.localstorage>/posm-media/<clientId>/demo/ · training-videos/ outputs.
//
// Prereqs: Postgres on localhost:5433 · photos generated (node training-videos/gen-photos.mjs) ·
// api/dist built (npm --prefix api run build) for the integrity helpers.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(here, '..', 'api');
const reqApi = createRequire(path.join(API_DIR, 'package.json'));
const { Pool, Client: PgClient } = reqApi('pg');
const { PrismaClient, Prisma } = reqApi('@prisma/client');
const { PrismaPg } = reqApi('@prisma/adapter-pg');
const bcrypt = reqApi('bcryptjs');
const ExcelJS = reqApi('exceljs');
const integrity = reqApi('./dist/capture-integrity/image-integrity.helper.js');

const PG_ROOT = 'postgresql://postgres@localhost:5433';
const DB_NAME = 'posm_demo';
const DEMO_URL = `${PG_ROOT}/${DB_NAME}`;
const DEV_URL = `${PG_ROOT}/posm_dev`;
const CLIENT_ID = 'cmtcriffz0000fcihcsz6qzp8';
const PASSWORD = 'Password123';
const PHOTOS = path.join(here, 'assets', 'photos');
const STORAGE_ROOT = process.env.LOCAL_STORAGE_DIR || path.join(API_DIR, '.localstorage');
const MEDIA_DEMO_DIR = path.join(STORAGE_ROOT, 'posm-media', CLIENT_ID, 'demo');
const NOW = new Date();
const DAY = 86400000;

// ─── deterministic helpers ────────────────────────────────────────────────────────────────
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = mulberry(20261116);
const rnd = (a, b) => a + R() * (b - a);
const rint = (a, b) => Math.floor(rnd(a, b + 1));
const pick = (arr) => arr[Math.floor(R() * arr.length)];
const chance = (p) => R() < p;
function shuffle(arr) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }
const did = (kind, key) => 'c' + createHash('sha1').update(`${kind}:${key}`).digest('hex').slice(0, 24);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

// ─── geo helpers ──────────────────────────────────────────────────────────────────────────
const toRad = (d) => (d * Math.PI) / 180;
function haversine(a, b) {
  const Rm = 6371000;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * Rm * Math.asin(Math.sqrt(x));
}
function offset(p, meters, bearingDeg) {
  const br = toRad(bearingDeg);
  const dLat = (meters * Math.cos(br)) / 111320;
  const dLng = (meters * Math.sin(br)) / (111320 * Math.cos(toRad(p.lat)));
  return { lat: round(p.lat + dLat, 7), lng: round(p.lng + dLng, 7) };
}
const gaussOffset = (p, sigma) => {
  const u = Math.max(1e-9, R()), v = R();
  const m = Math.abs(Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)) * sigma;
  return offset(p, m, rnd(0, 360));
};

// ─── time helpers (IST working hours, relative to NOW) ────────────────────────────────────
const IST = 5.5 * 3600000;
const istMidnight = Math.floor((NOW.getTime() + IST) / DAY) * DAY - IST;
function at(daysAgo, minuteOfDay) {
  let t = istMidnight - daysAgo * DAY + minuteOfDay * 60000;
  if (t > NOW.getTime() - 8 * 60000) t = NOW.getTime() - rint(10, 90) * 60000;
  return new Date(t);
}
/**
 * A chain of N event timestamps (oldest → newest). `lastAgo` = [min,max] days before today for the
 * LAST event; `gaps` = per-step [min,max] whole-day gaps (gaps.length = N-1). Working hours 10:00–19:00.
 */
function chain(lastAgo, gaps) {
  const days = [], mins = [];
  let d = rint(lastAgo[0], lastAgo[1]);
  let m = rint(600, 1140);
  days.unshift(d); mins.unshift(m);
  for (let i = gaps.length - 1; i >= 0; i--) {
    let g = rint(gaps[i][0], gaps[i][1]);
    let nm;
    if (g === 0 && m - 30 > 570) nm = rint(570, m - 30);
    else { if (g === 0) g = 1; nm = rint(600, 1140); }
    d += g; m = nm;
    days.unshift(d); mins.unshift(m);
  }
  const out = days.map((dd, i) => at(dd, mins[i]));
  // `at` clamps future times to just-before-NOW; keep strict ordering by walking BACKWARDS.
  for (let i = out.length - 2; i >= 0; i--) if (out[i] >= out[i + 1]) out[i] = new Date(out[i + 1].getTime() - rint(20, 240) * 60000);
  return out;
}
const minutesBefore = (d, a, b) => new Date(d.getTime() - rint(a, b) * 60000);

// ─── master data ─────────────────────────────────────────────────────────────────────────
const VENDORS = [
  { code: 'MITRA', name: 'Mitra Marketing' },
  { code: 'SHREE', name: 'Shree Signs' },
  { code: 'APEX', name: 'Apex Displays' },
];
const USERS = [
  { key: 'admin', email: 'admin@kwality.in', name: 'Vikram Mehta', role: 'CLIENT_ADMIN', title: 'Kwality HO Admin', phone: '9820011001' },
  { key: 'asm', email: 'asm@kwality.in', name: 'Rahul Deshmukh', role: 'ASM', title: 'ASM — Mumbai West', asmIdCode: 'ASM-MW-01', phone: '9820011002' },
  { key: 'asm2', email: 'asm.central@kwality.in', name: 'Sneha Kulkarni', role: 'ASM', title: 'ASM — Mumbai Central & East', asmIdCode: 'ASM-MC-02', phone: '9820011003' },
  { key: 'asm3', email: 'asm.thane@kwality.in', name: 'Amit Joshi', role: 'ASM', title: 'ASM — Thane & Navi Mumbai', asmIdCode: 'ASM-TN-03', phone: '9820011004' },
  { key: 'auditor', email: 'auditor@kwality.in', name: 'Priya Nair', role: 'AUDITOR', title: 'Auditor', phone: '9820011005' },
  { key: 'auditor2', email: 'auditor2@kwality.in', name: 'Sanjay Iyer', role: 'AUDITOR', title: 'Auditor', phone: '9820011006' },
  { key: 'fielda', email: 'fielda@kwality.in', name: 'Rahul Patil', role: 'VENDOR_FIELD', vendor: 'MITRA', title: 'Field Executive, Mitra Marketing', promoterCode: 'MIT-FE-01', phone: '9820011007' },
  { key: 'fieldb', email: 'fieldb@kwality.in', name: 'Imran Shaikh', role: 'VENDOR_FIELD', vendor: 'MITRA', title: 'Field Executive, Mitra Marketing', promoterCode: 'MIT-FE-02', phone: '9820011008' },
  { key: 'fieldc', email: 'fieldc@kwality.in', name: 'Ganesh Pawar', role: 'VENDOR_FIELD', vendor: 'SHREE', title: 'Field Executive, Shree Signs', promoterCode: 'SHR-FE-01', phone: '9820011009' },
  { key: 'fieldd', email: 'fieldd@kwality.in', name: 'Deepak Yadav', role: 'VENDOR_FIELD', vendor: 'APEX', title: 'Field Executive, Apex Displays', promoterCode: 'APX-FE-01', phone: '9820011010' },
  { key: 'vendorho', email: 'vendorho@kwality.in', name: 'Kiran Shetty', role: 'VENDOR_HO', vendor: 'MITRA', title: 'Vendor HO, Mitra Marketing', phone: '9820011011' },
  { key: 'vendorho2', email: 'vendorho.shree@kwality.in', name: 'Manoj Agarwal', role: 'VENDOR_HO', vendor: 'SHREE', title: 'Vendor HO, Shree Signs', phone: '9820011012' },
  { key: 'vendorho3', email: 'vendorho.apex@kwality.in', name: 'Neha Bhatia', role: 'VENDOR_HO', vendor: 'APEX', title: 'Vendor HO, Apex Displays', phone: '9820011013' },
];
const ELEMENTS = [
  { code: 'GSB', name: 'Glow Sign Board (GSB)', measurement: 'DIMENSION', isGsb: true, maxAreaSqFt: 60, defaultDimensions: { width: 8, height: 4, unit: 'ft' } },
  { code: 'NLB', name: 'Non-lit Signage Board', measurement: 'DIMENSION', isGsb: false, maxAreaSqFt: 48, defaultDimensions: { width: 6, height: 3, unit: 'ft' } },
  { code: 'DNG', name: 'Dangler', measurement: 'UNIT', isGsb: false, maxAreaSqFt: null, defaultDimensions: null },
  { code: 'SST', name: 'Shelf Strip', measurement: 'DIMENSION', isGsb: false, maxAreaSqFt: 6, defaultDimensions: { width: 4, height: 0.25, unit: 'ft' } },
  { code: 'FBS', name: 'Freezer Branding Sticker', measurement: 'DIMENSION', isGsb: false, maxAreaSqFt: 12, defaultDimensions: { width: 3, height: 2, unit: 'ft' } },
  { code: 'STD', name: 'Standee', measurement: 'UNIT', isGsb: false, maxAreaSqFt: null, defaultDimensions: null },
];
const TOWNS = {
  Andheri: { lat: 19.1197, lng: 72.8468, pin: '400069', cluster: 'Mumbai Suburban' },
  Goregaon: { lat: 19.1663, lng: 72.8526, pin: '400063', cluster: 'Mumbai Suburban' },
  Malad: { lat: 19.1864, lng: 72.8485, pin: '400064', cluster: 'Mumbai Suburban' },
  Borivali: { lat: 19.2307, lng: 72.8567, pin: '400092', cluster: 'Mumbai Suburban' },
  Bandra: { lat: 19.0596, lng: 72.8295, pin: '400050', cluster: 'Mumbai Suburban' },
  Dadar: { lat: 19.0178, lng: 72.8478, pin: '400014', cluster: 'Mumbai City' },
  Kurla: { lat: 19.0726, lng: 72.8845, pin: '400070', cluster: 'Mumbai Suburban' },
  Ghatkopar: { lat: 19.0860, lng: 72.9081, pin: '400077', cluster: 'Mumbai Suburban' },
  Chembur: { lat: 19.0522, lng: 72.9005, pin: '400071', cluster: 'Mumbai Suburban' },
  Mulund: { lat: 19.1726, lng: 72.9425, pin: '400080', cluster: 'Mumbai Suburban' },
  Thane: { lat: 19.2183, lng: 72.9781, pin: '400601', cluster: 'Thane' },
  Kalwa: { lat: 19.1962, lng: 72.9965, pin: '400605', cluster: 'Thane' },
  Dombivli: { lat: 19.2183, lng: 73.0868, pin: '421201', cluster: 'Thane' },
  Kalyan: { lat: 19.2403, lng: 73.1305, pin: '421301', cluster: 'Thane' },
  Vashi: { lat: 19.0771, lng: 72.9986, pin: '400703', cluster: 'Navi Mumbai' },
  Airoli: { lat: 19.1590, lng: 72.9986, pin: '400708', cluster: 'Navi Mumbai' },
  Nerul: { lat: 19.0330, lng: 73.0297, pin: '400706', cluster: 'Navi Mumbai' },
  Belapur: { lat: 19.0235, lng: 73.0396, pin: '400614', cluster: 'Navi Mumbai' },
  Kharghar: { lat: 19.0473, lng: 73.0699, pin: '410210', cluster: 'Navi Mumbai' },
  Panvel: { lat: 18.9894, lng: 73.1175, pin: '410206', cluster: 'Navi Mumbai' },
};
// Demo GPS point for video 1 (Chakala, Andheri East) — inside fielda's RS-MUM-014.
const DEMO_POINT = { lat: 19.1112, lng: 72.8652 };
const RS = [
  { code: 'RS-MUM-014', name: 'Shree Ganesh Distributors', vendor: 'MITRA', asm: 'asm', field: 'fielda', count: 170,
    beats: [['Chakala', 'Andheri'], ['Marol Naka', 'Andheri'], ['Saki Naka', 'Andheri'], ['JB Nagar', 'Andheri'], ['Andheri Station West', 'Andheri'], ['Lokhandwala', 'Andheri']] },
  { code: 'RS-MUM-009', name: 'Mahalaxmi Agencies', vendor: 'MITRA', asm: 'asm', field: 'fieldb', count: 150,
    beats: [['Goregaon East', 'Goregaon'], ['Aarey Road', 'Goregaon'], ['Malad West', 'Malad'], ['Orlem', 'Malad'], ['Evershine Nagar', 'Malad']] },
  { code: 'RS-MUM-021', name: 'Siddhivinayak Traders', vendor: 'MITRA', asm: 'asm', field: 'fieldb', count: 130,
    beats: [['Borivali West', 'Borivali'], ['IC Colony', 'Borivali'], ['Kora Kendra', 'Borivali'], ['Dahisar Check Naka', 'Borivali']] },
  { code: 'RS-MUM-005', name: 'Sea Breeze Distributors', vendor: 'MITRA', asm: 'asm', field: 'fielda', count: 110,
    beats: [['Hill Road', 'Bandra'], ['Pali Hill', 'Bandra'], ['Bandra East', 'Bandra'], ['Khar Danda', 'Bandra']] },
  { code: 'RS-MUM-031', name: 'Jai Ambe Enterprises', vendor: 'SHREE', asm: 'asm2', field: 'fieldc', count: 120,
    beats: [['Dadar TT', 'Dadar'], ['Shivaji Park', 'Dadar'], ['Prabhadevi', 'Dadar'], ['Parel', 'Dadar']] },
  { code: 'RS-MUM-033', name: 'Kurla Cold Chain Agencies', vendor: 'SHREE', asm: 'asm2', field: 'fieldc', count: 100,
    beats: [['Kurla West', 'Kurla'], ['Nehru Nagar', 'Kurla'], ['BKC Road', 'Kurla']] },
  { code: 'RS-MUM-038', name: 'Navkar Distributors', vendor: 'SHREE', asm: 'asm2', field: 'fieldc', count: 110,
    beats: [['Ghatkopar East', 'Ghatkopar'], ['Pant Nagar', 'Ghatkopar'], ['Vikhroli Station', 'Ghatkopar']] },
  { code: 'RS-MUM-041', name: 'Sai Shraddha Agencies', vendor: 'SHREE', asm: 'asm2', field: 'fieldc', count: 110,
    beats: [['Chembur Camp', 'Chembur'], ['Tilak Nagar', 'Chembur'], ['Mulund West', 'Mulund'], ['Mulund East', 'Mulund']] },
  { code: 'RS-THN-003', name: 'Thane Frozen Foods', vendor: 'APEX', asm: 'asm3', field: 'fieldd', count: 130,
    beats: [['Naupada', 'Thane'], ['Vartak Nagar', 'Thane'], ['Majiwada', 'Thane'], ['Kalwa Naka', 'Kalwa']] },
  { code: 'RS-THN-007', name: 'Kalyan Distributors', vendor: 'APEX', asm: 'asm3', field: 'fieldd', count: 110,
    beats: [['Dombivli East', 'Dombivli'], ['Dombivli West', 'Dombivli'], ['Kalyan West', 'Kalyan']] },
  { code: 'RS-NMB-002', name: 'Vashi Cold Storage Agencies', vendor: 'APEX', asm: 'asm3', field: 'fieldd', count: 130,
    beats: [['Vashi Sector 17', 'Vashi'], ['Sanpada', 'Vashi'], ['Airoli Sector 5', 'Airoli']] },
  { code: 'RS-NMB-006', name: 'Kharghar Distributors', vendor: 'APEX', asm: 'asm3', field: 'fieldd', count: 130,
    beats: [['Nerul West', 'Nerul'], ['CBD Belapur', 'Belapur'], ['Kharghar Sector 12', 'Kharghar'], ['New Panvel', 'Panvel']] },
];
const NAME_A = ['Shree', 'Om', 'Jai', 'New', 'Sai', 'Shiv', 'Ganesh', 'Laxmi', 'Krishna', 'Balaji', 'Mahavir', 'Royal', 'Sagar', 'Gupta', 'Patel', 'Jain', 'Mahalaxmi', 'Annapurna', 'Navkar', 'Siddhivinayak', 'Fresh', 'Hari Om', 'Durga', 'Bharat', 'Ambika', 'Kamdhenu', 'Gokul', 'Ashapura', 'Ramdev', 'Jalaram'];
const NAME_B = ['General Stores', 'Kirana Stores', 'Provision Stores', 'Dairy', 'Cold Drinks', 'Ice Cream Parlour', 'Super Mart', 'Mini Mart', 'Refreshments', 'Medical & General', 'Snacks Corner', 'Departmental Store', 'Dairy & Sweets', 'Bakery', 'Juice Centre', 'Traders'];
const STREETS = ['Station Road', 'Market Lane', 'Link Road', 'Main Road', 'Gandhi Nagar', 'Nehru Road', 'Shivaji Chowk', 'Tilak Road', 'Ambedkar Road', 'Sector Market', 'Gaothan Lane', 'Mahatma Phule Road'];

// Photo set (produced by gen-photos.mjs): pairs 01–12 normal, 13 = near-identical.
const NORMAL_PAIRS = 12;
const SIMILAR_PAIR = 13;
const FREEZER_LEFT = (p) => (p - 1) % 2 === 0; // gen-photos alternates left/right starting left

// Markup shapes (normalised 0..1) per element on the shop-front photo framing.
function markupFor(code, pairNo) {
  const left = FREEZER_LEFT(pairNo);
  const rect = (x, y, w, h) => ({ version: 1, shapes: [{ type: 'rect', x, y, w, h }] });
  switch (code) {
    case 'GSB': case 'NLB': return rect(0.09, 0.235, 0.82, 0.14);
    case 'FBS': return left ? rect(0.11, 0.6, 0.25, 0.23) : rect(0.64, 0.6, 0.25, 0.23);
    case 'DNG': return left ? rect(0.72, 0.45, 0.12, 0.16) : rect(0.17, 0.45, 0.12, 0.16);
    case 'SST': return rect(0.1, 0.5, 0.8, 0.05);
    case 'STD': return left ? rect(0.8, 0.62, 0.1, 0.22) : rect(0.04, 0.62, 0.1, 0.22);
    default: return rect(0.3, 0.3, 0.3, 0.3);
  }
}
function dimsFor(code) {
  switch (code) {
    case 'GSB': { const w = pick([6, 7, 8, 9, 10]); return { width: w, height: w >= 9 ? pick([3, 4]) : pick([3, 3.5, 4]), unit: 'ft' }; }
    case 'NLB': { const w = pick([5, 6, 7, 8]); return { width: w, height: pick([2.5, 3, 4]), unit: 'ft' }; }
    case 'SST': return { width: pick([3, 4, 5]), height: 0.25, unit: 'ft' };
    case 'FBS': return pick([{ width: 3, height: 2, unit: 'ft' }, { width: 2.5, height: 2, unit: 'ft' }, { width: 4, height: 2.5, unit: 'ft' }]);
    default: return null;
  }
}

const REASONS = {
  asmReject: [
    ['BLURRY', 'Board area is not clearly visible — photo is blurred.'],
    ['WRONG_SITE', 'Photo does not match this outlet\'s shop front.'],
    ['DIMENSIONS_MISMATCH', 'Width entered is larger than the shop frontage.'],
    ['POSM_NOT_VISIBLE', 'Proposed area is hidden behind the awning.'],
    ['OTHER', 'Outlet owner has not agreed to branding at this time.'],
  ],
  hoReject: [
    ['DIMENSIONS_MISMATCH', 'GSB size is above the budget for this outlet class — please re-measure.'],
    ['WRONG_POSM', 'A non-lit board is recommended here, not a GSB.'],
    ['OTHER', 'Outlet was already branded last quarter — re-check before re-submitting.'],
    ['BLURRY', 'Second element photo is unclear — re-capture the freezer.'],
  ],
  auditReject: [
    ['POSM_NOT_VISIBLE', 'Installed board is not visible in the after photo.'],
    ['WRONG_POSM', 'Dangler installed instead of the recced shelf strip.'],
    ['GEO_MISMATCH', 'After photo appears to be taken away from the outlet.'],
    ['BLURRY', 'After photo is too blurred to verify the installation.'],
    ['DIMENSIONS_MISMATCH', 'Board looks smaller than the recce size.'],
  ],
  hoUphold: ['Checked with the vendor — board was not installed as per the recce.', 'Confirmed with ASM: installation incomplete. Rejection stands.', 'Re-verified photos — wrong element installed.'],
  reclassifyRejectFinal: 'Element is correct as recced — no change needed. Closing this installation.',
};

// ─── step 1: (re)create the database + migrate ───────────────────────────────────────────
async function recreateDb() {
  const root = new PgClient({ connectionString: `${PG_ROOT}/postgres` });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await root.query(`CREATE DATABASE ${DB_NAME}`);
  await root.end();
  console.log(`• database ${DB_NAME} recreated`);
  const res = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: API_DIR, env: { ...process.env, DATABASE_URL: DEMO_URL }, shell: true, encoding: 'utf8',
  });
  if (res.status !== 0) {
    console.error(res.stdout, res.stderr);
    throw new Error('prisma migrate deploy failed');
  }
  const applied = (res.stdout.match(/Applying migration|migrations? (have been|has been) applied|applied/gi) || []).length;
  console.log(`• prisma migrate deploy OK (${applied ? 'migrations applied' : 'no output'})`);
}

// ─── step 2: tenant row (READ-ONLY copy from posm_dev) ───────────────────────────────────
async function readDevClient() {
  const c = new PgClient({ connectionString: DEV_URL });
  try {
    await c.connect();
    await c.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    const r = await c.query('SELECT slug, name, features, branding, settings FROM clients WHERE id = $1', [CLIENT_ID]);
    return r.rows[0] ?? null;
  } catch (e) {
    console.warn(`!! could not read posm_dev client row (${e.message}) — using fallback branding`);
    return null;
  } finally {
    await c.end().catch(() => {});
  }
}

// ─── photo objects in local storage ──────────────────────────────────────────────────────
const photoCache = new Map();
function basePhoto(file) {
  if (!photoCache.has(file)) {
    const p = path.join(PHOTOS, file);
    if (!fs.existsSync(p)) throw new Error(`missing ${p} — run gen-photos.mjs first`);
    photoCache.set(file, fs.readFileSync(p));
  }
  return photoCache.get(file);
}
/** Copy a base JPEG with a unique COM marker (pixels identical, SHA-256 unique per stored object). */
function withMarker(buf, marker) {
  const txt = Buffer.from(`gifsy-demo:${marker}`, 'utf8');
  const len = Buffer.alloc(2); len.writeUInt16BE(txt.length + 2);
  // Insert the COM segment AFTER the JFIF APP0 segment (if present) so APP0 stays right after SOI.
  let at2 = 2;
  if (buf[2] === 0xff && buf[3] === 0xe0) at2 = 4 + buf.readUInt16BE(4);
  return Buffer.concat([buf.subarray(0, at2), Buffer.from([0xff, 0xfe]), len, txt, buf.subarray(at2)]);
}
const storedObjects = []; // {key, sha}
function storePhoto(file, ownerTag, when) {
  const ym = when.toISOString().slice(0, 7);
  const key = `posm-media/${CLIENT_ID}/demo/${ym}/${ownerTag}.jpg`;
  const bytes = withMarker(basePhoto(file), ownerTag);
  const abs = path.join(STORAGE_ROOT, ...key.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
  fs.writeFileSync(`${abs}.ct`, 'image/jpeg', 'utf8');
  const sha = sha256(bytes);
  storedObjects.push({ key, sha, file });
  return { key, sha };
}

// ─── main ────────────────────────────────────────────────────────────────────────────────
// `--dry-run` → plan + photos + fixtures + upload files, but NO database access (logic smoke test).
const DRY = process.argv.includes('--dry-run');
function stubPrisma() {
  const model = new Proxy({}, { get: () => async () => ({}) });
  return new Proxy({}, { get: (_, k) => (k === '$disconnect' ? async () => {} : model) });
}

async function main() {
  const devClient = DRY ? null : await readDevClient();
  if (!DRY && !devClient && !process.argv.includes('--allow-default-branding')) {
    throw new Error(`Could not read client ${CLIENT_ID} from posm_dev — refusing to seed with default branding (pass --allow-default-branding to override).`);
  }
  if (!DRY) await recreateDb();

  fs.rmSync(MEDIA_DEMO_DIR, { recursive: true, force: true });
  fs.mkdirSync(MEDIA_DEMO_DIR, { recursive: true });

  // Pre-measure the photo pairs with the repo's own helpers.
  const pairInfo = {};
  for (let p = 1; p <= 13; p++) {
    const n = String(p).padStart(2, '0');
    const b = basePhoto(`before-${n}.jpg`), a = basePhoto(`after-${n}.jpg`);
    pairInfo[p] = {
      hamming: await integrity.beforeAfterHamming(b, a),
      beforeQ: await integrity.computeQualityFlags(b, { duplicate: false, lowAccuracy: false }),
      afterQ: await integrity.computeQualityFlags(a, { duplicate: false, lowAccuracy: false }),
    };
  }

  const pool = DRY ? { end: async () => {} } : new Pool({ connectionString: DEMO_URL });
  const prisma = DRY ? stubPrisma() : new PrismaClient({ adapter: new PrismaPg(pool) });
  const audit = []; // AuditLog rows

  // Tenant
  const devSettings = (devClient?.settings && typeof devClient.settings === 'object') ? devClient.settings : {};
  const settings = {
    ...devSettings,
    posmCapture: { ...(devSettings.posmCapture || {}), geoFence: { enabled: true, radiusMeters: 100, maxAccuracyMeters: 100 }, nearbyOutletsEnabled: true },
    emailReports: {
      enabled: false, // never let the demo API's hourly cron email anyone
      recipients: ['admin@kwality.in', 'ho.reports@kwality.in'],
      sendHourLocal: 9, staleRecceHours: 48, staleInstallHours: 72,
      asmRecceReminders: { enabled: false, thresholdHours: 48, reminderIntervalHours: 24 },
    },
  };
  await prisma.client.create({
    data: {
      id: CLIENT_ID, slug: 'kwality', name: devClient?.name || "Kwality Wall's",
      features: devClient?.features ?? { posmEnabled: true, nearbyOutletsEnabled: true },
      branding: devClient?.branding ?? {},
      settings,
      createdAt: new Date(NOW.getTime() - 75 * DAY),
    },
  });

  // Vendors
  const vendorId = {};
  for (const v of VENDORS) {
    vendorId[v.code] = did('vendor', v.code);
    await prisma.vendor.create({ data: { id: vendorId[v.code], clientId: CLIENT_ID, code: v.code, name: v.name, createdAt: new Date(NOW.getTime() - 70 * DAY) } });
  }

  // Users
  const hash = await bcrypt.hash(PASSWORD, 10);
  const user = {};
  for (const u of USERS) {
    user[u.key] = { ...u, id: did('user', u.email) };
    await prisma.user.create({
      data: {
        id: user[u.key].id, clientId: CLIENT_ID, email: u.email, passwordHash: hash, phone: u.phone, name: u.name, role: u.role,
        vendorId: u.vendor ? vendorId[u.vendor] : null, promoterCode: u.promoterCode ?? null, asmIdCode: u.asmIdCode ?? null,
        createdAt: new Date(NOW.getTime() - 70 * DAY),
      },
    });
  }
  const fieldOf = { MITRA: ['fielda', 'fieldb'], SHREE: ['fieldc'], APEX: ['fieldd'] };

  // Outlets
  const sites = [];
  let codeSeq = 210001;
  const beatCenters = {};
  for (const rs of RS) {
    for (const [beat, town] of rs.beats) {
      const t = TOWNS[town];
      beatCenters[beat] = beat === 'Chakala' ? DEMO_POINT : offset(t, rnd(200, 1400), rnd(0, 360));
    }
  }
  const mkSite = (rs, beat, town, pos, tag = null) => {
    const code = `KWO${codeSeq++}`;
    const t = TOWNS[town];
    const s = {
      id: did('site', code), clientId: CLIENT_ID, code,
      name: `${pick(NAME_A)} ${pick(NAME_B)}`,
      phone: null, lat: pos.lat, lng: pos.lng, town, rsCode: rs.code, rsName: rs.name,
      asmIdCode: user[rs.asm].asmIdCode, region: 'West', state: 'Maharashtra', cluster: t.cluster, beatName: beat,
      channel: chance(0.7) ? 'GT' : chance(0.6) ? 'Parlour' : 'MT',
      address: `Shop No. ${rint(1, 45)}, ${pick(STREETS)}, ${beat}, ${town}`, pincode: t.pin,
      gsbAllowed: chance(0.38), vendorId: vendorId[rs.vendor], asmUserId: user[rs.asm].id, status: 'ACTIVE',
      createdAt: new Date(NOW.getTime() - rint(48, 60) * DAY),
      _rs: rs, _tag: tag,
    };
    s.updatedAt = s.createdAt;
    sites.push(s);
    return s;
  };
  const rs014 = RS[0];
  // (V1) dense no-recce cluster around the demo point: 6 within 25–70 m, 12 within 90–280 m.
  const cluster = [];
  for (let i = 0; i < 18; i++) {
    const s = mkSite(rs014, 'Chakala', 'Andheri', offset(DEMO_POINT, i < 6 ? rnd(25, 70) : rnd(90, 280), (i * 47 + rnd(0, 30)) % 360), 'V1');
    s.gsbAllowed = i % 3 === 0;
    cluster.push(s);
  }
  // (V3) outlets 1.0–1.7 km from the demo point, recced by fielda, HO-approved, not installed.
  const v3Sites = [];
  for (let i = 0; i < 12; i++) {
    const s = mkSite(rs014, i % 2 ? 'Marol Naka' : 'Saki Naka', 'Andheri', offset(DEMO_POINT, rnd(1000, 1700), 20 + i * 30), 'V3');
    s.gsbAllowed = i % 2 === 0;
    v3Sites.push(s);
  }
  for (const rs of RS) {
    const already = sites.filter((s) => s._rs === rs).length;
    for (let i = already; i < rs.count; i++) {
      const [beat, town] = pick(rs.beats);
      mkSite(rs, beat, town, gaussOffset(beatCenters[beat], beat === 'Chakala' ? 600 : 450));
    }
  }
  // Untouched outlets for the admin bulk-deactivate demo (RS-MUM-033) + 25 already-INACTIVE outlets.
  const free = sites.filter((s) => !s._tag);
  shuffle(free);
  const deactivateDemo = free.filter((s) => s.rsCode === 'RS-MUM-033').slice(0, 10);
  deactivateDemo.forEach((s) => { s._tag = 'DEACT'; });
  const inactive = free.filter((s) => !s._tag).slice(0, 25);
  inactive.forEach((s) => { s._tag = 'INACTIVE'; s.status = 'INACTIVE'; s.updatedAt = new Date(NOW.getTime() - rint(5, 30) * DAY); });

  // ─── pipeline plan ─────────────────────────────────────────────────────────────────────
  // APP recces
  //   A1 SUBMITTED (ASM pending) · A2 ASM-rejected (final) · A3 ASM-approved, HO pending ·
  //   A4 HO-rejected · A4b HO-rejected → resubmitted (HO pending, v2) · A5 HO-approved not installed ·
  //   AI = HO-approved + installed (install outcome assigned below)
  // MANUAL recces: MP pending HO · MR HO-rejected · MA HO-approved not installed · MI installed
  // Installs: I1 SUBMITTED · I2 AUDIT_APPROVED · I3 AUDIT_REJECTED+HO pending · I4 overruled (audited) ·
  //   I5 upheld (final) · I6 reclassify pending · I7a reclassify applied → audit approved · I7r reclassify rejected (final)
  const pool2 = sites.filter((s) => !s._tag && s.status === 'ACTIVE');
  shuffle(pool2);
  const takeSites = (n, pred = () => true) => {
    const out = [];
    for (let i = 0; i < pool2.length && out.length < n; i++) {
      if (!pool2[i]._used && pred(pool2[i])) { pool2[i]._used = true; out.push(pool2[i]); }
    }
    if (out.length < n) throw new Error(`not enough sites for a quota (${out.length}/${n})`);
    return out;
  };
  const mitraAsm = (s) => s._rs.asm === 'asm';
  const plan = []; // {site, mode, state, tag, install?}
  // designated
  takeSites(12, (s) => mitraAsm(s) && s._rs.field === 'fielda').forEach((s, i) => plan.push({ site: s, mode: 'APP', state: 'A1', tag: 'V2', submitter: i % 3 === 2 ? 'fieldb' : 'fielda' }));
  v3Sites.forEach((s) => { s._used = true; plan.push({ site: s, mode: 'APP', state: 'A5', tag: 'V3', submitter: 'fielda' }); });
  takeSites(9).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'A3', tag: 'V5-recce' }));
  // V4 installs (SUBMITTED): 3 similarity, 3 large distance, 3 element-change candidates, 3 normal.
  takeSites(3).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I1', tag: 'V4-similar' }));
  takeSites(3).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I1', tag: 'V4-distance' }));
  takeSites(3, (s) => s.gsbAllowed).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I1', tag: 'V4-change' }));
  takeSites(3).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I1', tag: 'V4-normal' }));
  takeSites(6).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I3', tag: 'V5-audit-rejected' }));
  takeSites(3, (s) => s.gsbAllowed).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: 'I6', tag: 'V5-reclassify' }));
  // the rest of the funnel
  const quota = { A1: 95 - 12, A2: 25, A3: 50 - 9, A4: 12, A4b: 4, A5: 90 - 12 };
  for (const [state, n] of Object.entries(quota)) takeSites(n).forEach((s) => plan.push({ site: s, mode: 'APP', state }));
  const installQuota = { I1: 35 - 12, I2: 85, I3: 10 - 6, I4: 7, I5: 6, I6: 4 - 3, I7a: 2, I7r: 1 };
  const installTokens = shuffle(Object.entries(installQuota).flatMap(([k, n]) => Array(n).fill(k)));
  // 18 manual installs + the rest APP (132 APP installs total incl. the 21 designated above)
  const manualInstallTokens = installTokens.splice(0, 18);
  for (const tok of installTokens) takeSites(1, (s) => tok !== 'I7a' && tok !== 'I7r' && tok !== 'I6' ? true : s.gsbAllowed).forEach((s) => plan.push({ site: s, mode: 'APP', state: 'AI', install: tok }));
  // MANUAL (on existing master outlets; plus walk-ins in MP)
  takeSites(7).forEach((s) => plan.push({ site: s, mode: 'MANUAL', state: 'MP' }));
  takeSites(4).forEach((s) => plan.push({ site: s, mode: 'MANUAL', state: 'MR' }));
  takeSites(8).forEach((s) => plan.push({ site: s, mode: 'MANUAL', state: 'MA' }));
  for (const tok of manualInstallTokens) takeSites(1, (s) => (tok === 'I6' || tok === 'I7a' || tok === 'I7r') ? s.gsbAllowed : true).forEach((s) => plan.push({ site: s, mode: 'MANUAL', state: 'MI', install: tok }));
  // V5 manual pending (designated): 1 provisional walk-in (MAN- code), 2 walk-ins with a typed new Outlet ID.
  const h = createHash('sha1').update('walkin-provisional-1').digest('hex');
  const walkIns = [
    { code: `MAN-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`, name: 'Hanuman Cold Drinks', address: 'Near Bus Depot, Saki Vihar Road, Andheri East', phone: '9867012345', rs: rs014 },
    { code: 'KWO-NEW-7781', name: 'Sri Venkatesh Kirana', address: 'Shop 3, Opp. Gurudwara, Marol Maroshi Road', phone: '9867012346', rs: rs014 },
    { code: 'KWO-NEW-7782', name: 'Tulsi Ice Cream Point', address: 'Plot 22, Sector 15, Vashi', phone: '9867012347', rs: RS[10] },
  ];
  for (const w of walkIns) {
    const s = {
      id: did('site', w.code), clientId: CLIENT_ID, code: w.code, name: w.name, phone: w.phone, lat: null, lng: null,
      town: null, rsCode: null, rsName: null, asmIdCode: null, region: null, state: null, cluster: null, beatName: null, channel: null,
      address: w.address, pincode: null, gsbAllowed: false, vendorId: vendorId[w.rs.vendor], asmUserId: null, status: 'ACTIVE',
      _rs: w.rs, _tag: 'WALKIN', _used: true,
    };
    sites.push(s);
    plan.push({ site: s, mode: 'MANUAL', state: 'MP', tag: 'V5-manual', walkIn: true, submitter: w.rs.field });
  }
  // two of the 7 MP-on-existing outlets are also designated for V5 manual
  // (V5 manual set = the 3 walk-ins; existing-outlet manual recces stay as natural queue items)

  // Insert sites (createdAt for walk-ins = their recce time; patched below)
  // ─── build recces + installs ───────────────────────────────────────────────────────────
  const recceRows = [], posmRows = [], hashRows = [], instRows = [], ipRows = [];
  const fixtures = { v2: [], v3: [], v4: { similar: [], distance: [], change: [], normal: [] }, v5: { recceHoPending: [], manualHoPending: [], auditRejectedHoPending: [], reclassifyPending: [] } };
  const typeId = Object.fromEntries(ELEMENTS.map((e) => [e.code, did('posmType', e.code)]));
  const typeName = Object.fromEntries(ELEMENTS.map((e) => [e.code, e.name]));
  const pairFor = (p) => (p.tag === 'V4-similar' ? SIMILAR_PAIR : (parseInt(createHash('md5').update(p.site.code).digest('hex').slice(0, 6), 16) % NORMAL_PAIRS) + 1);
  const auditors = ['auditor', 'auditor2'];
  const AUD = (who, action, entityType, entityId, at, oldValues, newValues, metadata) => audit.push({
    id: did('audit', `${entityType}:${entityId}:${action}:${audit.length}`), actorId: user[who].id, action, entityType, entityId,
    oldValues: oldValues ?? undefined, newValues: newValues ?? undefined, metadata: { clientId: CLIENT_ID, ...(metadata || {}) }, createdAt: at,
  });

  for (const p of plan) {
    const s = p.site;
    const submitter = p.submitter || (fieldOf[s._rs.vendor].includes(s._rs.field) ? s._rs.field : fieldOf[s._rs.vendor][0]);
    const pairNo = pairFor(p);
    const pn = String(pairNo).padStart(2, '0');
    // Element lines
    let codes;
    if (p.tag === 'V4-change') codes = ['NLB'];
    else if (p.install === 'I6' || p.install === 'I7a' || p.install === 'I7r') codes = [pick(['NLB', 'NLB', 'SST'])];
    else {
      const main = s.gsbAllowed && chance(0.6) ? 'GSB' : pick(['NLB', 'NLB', 'FBS']);
      codes = chance(0.4) ? [main, pick(['DNG', 'SST', 'FBS', 'STD'].filter((c) => c !== main))] : [main];
    }
    // Timeline per state
    const gASM = [0, 2], gHO = [0, 2], gInst = [2, 6], gAud = [0, 2], gHO2 = [0, 2];
    let T;
    switch (p.state) {
      case 'A1': T = chain(p.tag === 'V2' ? [0, 2] : [0, 5], []); break;
      case 'A2': T = chain([1, 36], [gASM]); break;
      case 'A3': T = chain([0, 5], [gASM]); break;
      case 'A4': T = chain([1, 28], [gASM, gHO]); break;
      case 'A4b': T = chain([0, 3], [gASM, gHO, [1, 3]]); break;
      case 'A5': T = chain(p.tag === 'V3' ? [1, 6] : [1, 24], [gASM, gHO]); break;
      case 'MP': T = chain([0, 4], []); break;
      case 'MR': T = chain([2, 25], [gHO]); break;
      case 'MA': T = chain([2, 25], [gHO]); break;
      case 'AI': case 'MI': {
        const recceSteps = p.mode === 'APP' ? [gASM, gHO] : [gHO];
        const inst = p.install;
        if (inst === 'I1') T = chain([0, 3], [...recceSteps, gInst]);
        else if (inst === 'I2') T = chain([1, 27], [...recceSteps, gInst, gAud]);
        else if (inst === 'I3') T = chain([0, 4], [...recceSteps, gInst, gAud]);
        else if (inst === 'I4' || inst === 'I5') T = chain([1, 18], [...recceSteps, gInst, gAud, gHO2]);
        else if (inst === 'I6') T = chain([0, 3], [...recceSteps, gInst, [0, 1]]);
        else if (inst === 'I7a') T = chain([1, 12], [...recceSteps, gInst, [0, 1], [0, 1], [0, 1]]);
        else if (inst === 'I7r') T = chain([1, 12], [...recceSteps, gInst, [0, 1], [0, 1]]);
        break;
      }
      default: throw new Error(p.state);
    }
    const tRecce = T[0];
    const recceId = did('recce', `${s.code}:${p.mode}`);
    if (p.walkIn) { s.createdAt = tRecce; s.updatedAt = tRecce; }
    const ref = s.lat != null ? { lat: s.lat, lng: s.lng } : null;

    // Recce photos (per element), geo within the fence
    const recceLines = codes.map((code, i) => {
      const slot = i + 1;
      const far = p.tag === 'V4-distance' && slot === 1;
      const bearing = rnd(0, 360);
      const geoPt = ref ? offset(ref, far ? rnd(86, 94) : rnd(6, 55), bearing) : offset(TOWNS[s._rs.beats[0][1]], rnd(200, 900), bearing);
      const shot = minutesBefore(tRecce, 2 + (codes.length - i) * 2, 4 + (codes.length - i) * 3);
      const photo = storePhoto(`before-${pn}.jpg`, `${recceId}-r${slot}`, tRecce);
      const geo = { lat: geoPt.lat, lng: geoPt.lng, accuracy: rint(5, 22), capturedAt: shot.toISOString() };
      return { slot, code, bearing, geo, photo, dist: ref ? haversine(geo, ref) : null };
    });
    const worst = recceLines.reduce((a, b) => ((b.dist ?? -1) > (a.dist ?? -1) ? b : a), recceLines[0]);
    const recce = {
      id: recceId, clientId: CLIENT_ID, siteId: s.id, submittedById: user[submitter].id, status: 'SUBMITTED', recceMode: p.mode, version: 1,
      observedOutletName: p.walkIn || p.mode === 'MANUAL' ? s.name : (chance(0.85) ? s.name : s.name.replace(/Stores$/, 'Store')),
      captureLat: worst.geo.lat, captureLng: worst.geo.lng, captureAccuracy: worst.geo.accuracy,
      distanceMeters: worst.dist != null ? round(worst.dist) : null, geoFenceOk: ref ? true : null,
      capturedAt: new Date(worst.geo.capturedAt), receivedAt: tRecce,
      approvedById: null, reviewedAt: null, rejectionReasonCode: null, rejectionReason: null,
      hoReviewStatus: p.mode === 'MANUAL' ? 'PENDING' : 'NONE', hoReviewedById: null, hoReviewedAt: null, hoRejectionReasonCode: null, hoRejectionReason: null,
      createdAt: tRecce, updatedAt: tRecce,
    };
    AUD(submitter, 'CREATE', 'RECCE', recceId, tRecce, null,
      p.mode === 'MANUAL' ? { status: 'SUBMITTED', recceMode: 'MANUAL', siteId: s.id, version: 1 } : { status: 'SUBMITTED', siteId: s.id, version: 1 },
      { event: p.mode === 'MANUAL' ? 'RECCE_MANUAL_SUBMIT' : 'RECCE_SUBMIT' });
    let k = 1;
    const asmKey = s._rs.asm;
    const asmApprove = () => {
      const t = T[k++];
      Object.assign(recce, { status: 'APPROVED', approvedById: user[asmKey].id, reviewedAt: t, hoReviewStatus: 'PENDING', updatedAt: t });
      AUD(asmKey, 'APPROVE', 'RECCE', recceId, t, { status: 'SUBMITTED' }, { status: 'APPROVED', hoReviewStatus: 'PENDING' });
    };
    const hoApprove = () => {
      const t = T[k++];
      Object.assign(recce, { status: 'APPROVED', hoReviewStatus: 'APPROVED', hoReviewedById: user.admin.id, hoReviewedAt: t, updatedAt: t });
      AUD('admin', 'APPROVE', 'RECCE_HO_REVIEW', recceId, t, { status: p.mode === 'MANUAL' ? 'SUBMITTED' : 'APPROVED', hoReviewStatus: 'PENDING' }, { status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    };
    const hoReject = () => {
      const t = T[k++];
      const [code, reason] = pick(REASONS.hoReject.filter(([c]) => c !== 'DIMENSIONS_MISMATCH' || codes.includes('GSB')));
      const prev = recce.status;
      Object.assign(recce, { status: 'REJECTED', hoReviewStatus: 'REJECTED', hoReviewedById: user.admin.id, hoReviewedAt: t, hoRejectionReasonCode: code, hoRejectionReason: reason, updatedAt: t });
      AUD('admin', 'REJECT', 'RECCE_HO_REVIEW', recceId, t, { status: prev, hoReviewStatus: 'PENDING' }, { status: 'REJECTED', hoReviewStatus: 'REJECTED', reasonCode: code, reason });
    };
    switch (p.state) {
      case 'A1': break;
      case 'A2': {
        const t = T[k++];
        const [code, reason] = pick(REASONS.asmReject);
        Object.assign(recce, { status: 'REJECTED', reviewedAt: t, rejectionReasonCode: code, rejectionReason: reason, updatedAt: t });
        AUD(asmKey, 'REJECT', 'RECCE', recceId, t, { status: 'SUBMITTED' }, { status: 'REJECTED', reasonCode: code, reason });
        break;
      }
      case 'A3': asmApprove(); break;
      case 'A4': asmApprove(); hoReject(); break;
      case 'A4b': {
        asmApprove(); hoReject();
        const t = T[k++];
        AUD(submitter, 'UPDATE', 'RECCE', recceId, t, { status: 'REJECTED', version: 1, elements: codes.map((c) => ({ posmTypeId: typeId[c], code: c })) }, { status: 'SUBMITTED', version: 2 }, { event: 'RECCE_RESUBMIT' });
        Object.assign(recce, { status: 'SUBMITTED', version: 2, receivedAt: t, hoReviewStatus: 'PENDING', hoReviewedById: null, hoReviewedAt: null, hoRejectionReasonCode: null, hoRejectionReason: null, updatedAt: t });
        // re-captured photos at resubmit time
        for (const l of recceLines) {
          l.photo = storePhoto(`before-${pn}.jpg`, `${recceId}-r${l.slot}-v2`, t);
          l.geo = { ...l.geo, capturedAt: minutesBefore(t, 3, 9).toISOString() };
        }
        recce.capturedAt = new Date(recceLines[0].geo.capturedAt);
        break;
      }
      case 'A5': asmApprove(); hoApprove(); break;
      case 'MP': break;
      case 'MR': hoReject(); break;
      case 'MA': hoApprove(); break;
      case 'AI': asmApprove(); hoApprove(); break;
      case 'MI': hoApprove(); break;
    }
    recceRows.push(recce);
    for (const l of recceLines) {
      posmRows.push({
        id: did('reccePosm', `${recceId}:${l.slot}`), recceId, slotNo: l.slot, posmTypeId: typeId[l.code],
        dimensions: dimsFor(l.code) ?? Prisma.JsonNull,
        photo: { key: l.photo.key, geo: l.geo },
        markup: markupFor(l.code, pairNo),
        // Same shape RecceService.prepare() persists (no `duplicate` — that is recce-level).
        qualityFlags: (({ blur, blank, lowLight, overexposed }) => ({ blur, blank, lowLight, overexposed, lowAccuracy: false }))(pairInfo[pairNo].beforeQ),
        originalElementName: null,
        _code: l.code,
      });
      hashRows.push({ id: did('hash', l.photo.sha), clientId: CLIENT_ID, ownerKind: 'RECCE', ownerId: recceId, hash: l.photo.sha, createdAt: recce.receivedAt });
    }

    // Installation
    if (p.install) {
      const tInst = T[k++];
      const installer = submitter;
      const instId = did('install', recceId);
      const inst = {
        id: instId, clientId: CLIENT_ID, siteId: s.id, recceId, submittedById: user[installer].id, status: 'SUBMITTED', version: 1,
        capturedAt: null, receivedAt: tInst, auditedById: null, auditedAt: null, rejectionReasonCode: null, rejectionReason: null,
        hoReviewStatus: 'NONE', hoReviewedById: null, hoReviewedAt: null, hoRejectionReason: null, isDirect: false,
        reclassifyStatus: 'NONE', reclassifyProposedById: null, createdAt: tInst, updatedAt: tInst,
      };
      AUD(installer, 'CREATE', 'INSTALLATION', instId, tInst, null, { status: 'SUBMITTED', siteId: s.id, recceId }, { event: 'INSTALLATION_SUBMIT' });
      let latestShot = null;
      for (const l of recceLines) {
        const rp = posmRows.find((r) => r.recceId === recceId && r.slotNo === l.slot);
        const far = p.tag === 'V4-distance' && l.slot === 1;
        const ig = far ? offset(ref, rnd(93, 98), (l.bearing + 180) % 360) : offset(ref, rnd(5, 60), rnd(0, 360));
        const shot = minutesBefore(tInst, 2, 8);
        if (!latestShot || shot > latestShot) latestShot = shot;
        const geo = { lat: ig.lat, lng: ig.lng, accuracy: rint(5, 20), capturedAt: shot.toISOString() };
        const photo = storePhoto(`after-${pn}.jpg`, `${instId}-i${l.slot}`, tInst);
        const recceToInstall = round(haversine(geo, l.geo));
        const siteToInstall = round(haversine(geo, ref));
        const hamming = pairInfo[pairNo].hamming;
        ipRows.push({
          id: did('installPosm', `${instId}:${l.slot}`), installationId: instId, reccePosmId: rp.id,
          photo: { key: photo.key, geo }, captureLat: geo.lat, captureLng: geo.lng, geoFenceOk: true,
          distanceFromRecce: recceToInstall, beforeAfterDiffOk: integrity.beforeAfterDiffOkFromHamming(hamming),
          qualityFlags: {
            ...pairInfo[pairNo].afterQ, duplicate: false, lowAccuracy: false, beforeAfterHamming: hamming, clockSkew: false,
            geoCrossCheck: siteToInstall > 100, siteToRecceMeters: round(l.dist), siteToInstallMeters: siteToInstall, recceToInstallMeters: recceToInstall,
          },
          proposedPosmTypeId: null,
        });
        hashRows.push({ id: did('hash', photo.sha), clientId: CLIENT_ID, ownerKind: 'INSTALL', ownerId: instId, hash: photo.sha, createdAt: tInst });
      }
      inst.capturedAt = latestShot;
      const aud = pick(auditors);
      const auditApprove = (t) => { Object.assign(inst, { status: 'AUDIT_APPROVED', auditedById: user[aud].id, auditedAt: t, updatedAt: t }); AUD(aud, 'APPROVE', 'INSTALLATION', instId, t, { status: 'SUBMITTED' }, { status: 'AUDIT_APPROVED' }); };
      const auditReject = (t) => {
        const [code, reason] = pick(REASONS.auditReject);
        Object.assign(inst, { status: 'AUDIT_REJECTED', auditedById: user[aud].id, auditedAt: t, rejectionReasonCode: code, rejectionReason: reason, hoReviewStatus: 'PENDING', updatedAt: t });
        AUD(aud, 'REJECT', 'INSTALLATION', instId, t, { status: 'SUBMITTED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING', reasonCode: code, reason });
      };
      const propose = (t) => {
        const target = codes[0] === 'NLB' ? 'GSB' : 'DNG';
        Object.assign(inst, { reclassifyStatus: 'PENDING', reclassifyProposedById: user[aud].id, updatedAt: t });
        const ip = ipRows.find((r) => r.installationId === instId);
        ip.proposedPosmTypeId = typeId[target];
        AUD(aud, 'UPDATE', 'INSTALLATION', instId, t, { reclassifyStatus: 'NONE' }, { reclassifyStatus: 'PENDING', proposedBy: user[aud].id, changes: [{ slotNo: 1, posmTypeId: typeId[target] }] });
        return target;
      };
      switch (p.install) {
        case 'I1': break;
        case 'I2': auditApprove(T[k++]); break;
        case 'I3': auditReject(T[k++]); break;
        case 'I4': {
          auditReject(T[k++]); const t = T[k++];
          Object.assign(inst, { hoReviewStatus: 'APPROVED', hoReviewedById: user.admin.id, hoReviewedAt: t, updatedAt: t });
          AUD('admin', 'APPROVE', 'INSTALLATION_HO_REVIEW', instId, t, { hoReviewStatus: 'PENDING' }, { hoReviewStatus: 'APPROVED' });
          break;
        }
        case 'I5': {
          auditReject(T[k++]); const t = T[k++]; const reason = pick(REASONS.hoUphold);
          Object.assign(inst, { hoReviewStatus: 'REJECTED', hoReviewedById: user.admin.id, hoReviewedAt: t, hoRejectionReason: reason, updatedAt: t });
          AUD('admin', 'REJECT', 'INSTALLATION_HO_REVIEW', instId, t, { hoReviewStatus: 'PENDING' }, { hoReviewStatus: 'REJECTED', reason });
          break;
        }
        case 'I6': propose(T[k++]); break;
        case 'I7a': {
          const target = propose(T[k++]); const t = T[k++];
          const ip = ipRows.find((r) => r.installationId === instId);
          const rp = posmRows.find((r) => r.id === ip.reccePosmId);
          AUD('admin', 'APPROVE', 'INSTALLATION_RECLASSIFY', instId, t, { reclassifyStatus: 'PENDING', elements: [{ slotNo: 1, posmTypeId: rp.posmTypeId, dimensions: rp.dimensions === Prisma.JsonNull ? null : rp.dimensions }] }, { reclassifyStatus: 'APPROVED', changes: [{ slotNo: 1, posmTypeId: typeId[target] }] });
          rp.originalElementName = typeName[rp._code];
          rp.posmTypeId = typeId[target];
          if (ELEMENTS.find((e) => e.code === target).measurement === 'UNIT') rp.dimensions = Prisma.JsonNull;
          ip.proposedPosmTypeId = null;
          Object.assign(inst, { reclassifyStatus: 'APPROVED', updatedAt: t });
          auditApprove(T[k++]);
          break;
        }
        case 'I7r': {
          propose(T[k++]); const t = T[k++];
          const ip = ipRows.find((r) => r.installationId === instId); ip.proposedPosmTypeId = null;
          Object.assign(inst, { reclassifyStatus: 'REJECTED', status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED', hoReviewedById: user.admin.id, hoReviewedAt: t, hoRejectionReason: REASONS.reclassifyRejectFinal, updatedAt: t });
          AUD('admin', 'REJECT', 'INSTALLATION_RECLASSIFY', instId, t, { status: 'SUBMITTED', reclassifyStatus: 'PENDING' }, { status: 'AUDIT_REJECTED', reclassifyStatus: 'REJECTED', hoReviewStatus: 'REJECTED', reason: REASONS.reclassifyRejectFinal });
          break;
        }
      }
      instRows.push(inst);
      p.installId = instId;
    }
    p.recceId = recceId;
    p.codes = codes;
    p.pairNo = pairNo;
    p.submitterKey = submitter;
  }

  // ─── write everything ─────────────────────────────────────────────────────────────────
  const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k2]) => !k2.startsWith('_')));
  await prisma.site.createMany({ data: sites.map(strip) });
  await prisma.posmType.createMany({
    data: ELEMENTS.map((e) => {
      const { key } = storePhoto(`catalogue-${e.code}.jpg`, `catalogue-${e.code}`, new Date(NOW.getTime() - 60 * DAY));
      return {
        id: typeId[e.code], clientId: CLIENT_ID, code: e.code, name: e.name, isGsb: e.isGsb, measurement: e.measurement,
        maxAreaSqFt: e.maxAreaSqFt, defaultDimensions: e.defaultDimensions ?? Prisma.DbNull, imageKey: key, isActive: true,
      };
    }),
  });
  // catalogue images are not submissions → no ImageHash rows (matches the admin upload path)
  for (let i = 0; i < recceRows.length; i += 200) await prisma.recce.createMany({ data: recceRows.slice(i, i + 200) });
  for (let i = 0; i < posmRows.length; i += 300) await prisma.reccePosm.createMany({ data: posmRows.slice(i, i + 300).map(strip) });
  for (let i = 0; i < instRows.length; i += 200) await prisma.installation.createMany({ data: instRows.slice(i, i + 200) });
  for (let i = 0; i < ipRows.length; i += 300) await prisma.installPosm.createMany({ data: ipRows.slice(i, i + 300) });
  for (let i = 0; i < hashRows.length; i += 500) await prisma.imageHash.createMany({ data: hashRows.slice(i, i + 500) });

  // Ad-hoc survey (manual task module)
  const taskSchema = {
    captureGpsOnSubmit: false,
    fields: [
      { id: 'freezer_condition', type: 'DROPDOWN', label: 'Freezer condition', required: true, options: ['Working', 'Not cooling', 'Damaged'], order: 1 },
      { id: 'stock_available', type: 'TOGGLE', label: "Kwality Wall's stock available?", required: true, order: 2 },
      { id: 'freezer_photo', type: 'CAMERA', label: 'Photo of the freezer', required: true, order: 3, noGallery: true, geotag: true, instruction: 'Open the lid and capture the full freezer.' },
      { id: 'remarks', type: 'TEXTAREA', label: 'Remarks', required: false, order: 4 },
    ],
  };
  const task1 = did('task', 'freezer-check');
  const task2 = did('task', 'monsoon-check');
  await prisma.manualTask.createMany({
    data: [
      { id: task1, clientId: CLIENT_ID, title: 'Freezer condition check — November', description: 'Visit 10 outlets in your beat and report the freezer condition.', formSchema: taskSchema, vendorId: null, dueDate: new Date(NOW.getTime() + 10 * DAY), status: 'OPEN', createdById: user.admin.id, createdAt: new Date(NOW.getTime() - 9 * DAY), updatedAt: new Date(NOW.getTime() - 9 * DAY) },
      { id: task2, clientId: CLIENT_ID, title: 'Monsoon board damage check', description: 'Report any glow-sign boards damaged in the monsoon.', formSchema: { ...taskSchema, fields: taskSchema.fields.map((f) => f.id === 'freezer_condition' ? { ...f, label: 'Board condition', options: ['Good', 'Faded', 'Damaged'] } : f) }, vendorId: vendorId.APEX, dueDate: new Date(NOW.getTime() - 20 * DAY), status: 'CLOSED', createdById: user.admin.id, createdAt: new Date(NOW.getTime() - 40 * DAY), updatedAt: new Date(NOW.getTime() - 19 * DAY) },
    ],
  });
  const subs = [];
  for (const [i, fk] of ['fielda', 'fieldb', 'fieldc', 'fieldd'].entries()) {
    const t = at(rint(1, 7), rint(600, 1100));
    const subId = did('taskSub', `${task1}:${fk}`);
    const photo = storePhoto(`after-${String(i + 2).padStart(2, '0')}.jpg`, `${subId}-photo`, t);
    const status = i === 0 ? 'SUBMITTED' : i === 3 ? 'REJECTED' : 'APPROVED';
    subs.push({
      id: subId, clientId: CLIENT_ID, taskId: task1, submittedById: user[fk].id, vendorId: vendorId[user[fk].vendor],
      formValues: { freezer_condition: i === 2 ? 'Not cooling' : 'Working', stock_available: i !== 2, freezer_photo: { key: photo.key, geo: { lat: 19.11 + i / 100, lng: 72.86 + i / 100, accuracy: 12, capturedAt: t.toISOString() } }, remarks: i === 2 ? 'Compressor noise — service requested.' : '' },
      status, version: 1, reviewedById: status === 'SUBMITTED' ? null : user.admin.id, reviewedAt: status === 'SUBMITTED' ? null : new Date(t.getTime() + 5 * 3600000),
      rejectionReason: status === 'REJECTED' ? 'Photo does not show the freezer — please re-capture.' : null, createdAt: t, updatedAt: t,
    });
    await prisma.imageHash.create({ data: { id: did('hash', photo.sha), clientId: CLIENT_ID, ownerKind: 'MANUAL', ownerId: subId, hash: photo.sha, createdAt: t } });
  }
  await prisma.manualTaskSubmission.createMany({ data: subs });

  // Audit trail
  audit.sort((a, b) => a.createdAt - b.createdAt);
  for (let i = 0; i < audit.length; i += 500) await prisma.auditLog.createMany({ data: audit.slice(i, i + 500) });

  // ─── fixtures ─────────────────────────────────────────────────────────────────────────
  const siteView = (s) => ({ id: s.id, code: s.code, name: s.name, lat: s.lat, lng: s.lng, rsCode: s.rsCode, beat: s.beatName, gsbAllowed: s.gsbAllowed });
  const v1 = cluster.map((s) => ({ ...siteView(s), metersFromDemoPoint: Math.round(haversine(DEMO_POINT, s)), suggestedCameraFrame: `before-${String((parseInt(s.code.slice(-2), 10) % 12) + 1).padStart(2, '0')}.jpg` }))
    .sort((a, b) => a.metersFromDemoPoint - b.metersFromDemoPoint);
  const pv = (p) => ({ recceId: p.recceId, installId: p.installId ?? null, site: siteView(p.site), elements: p.codes, submittedBy: user[p.submitterKey].email, photoPair: String(p.pairNo).padStart(2, '0') });
  for (const p of plan) {
    switch (p.tag) {
      case 'V2': fixtures.v2.push(pv(p)); break;
      case 'V3': fixtures.v3.push({ ...pv(p), metersFromDemoPoint: Math.round(haversine(DEMO_POINT, p.site)), cameraFrame: `after-${String(p.pairNo).padStart(2, '0')}.jpg` }); break;
      case 'V4-similar': fixtures.v4.similar.push({ ...pv(p), beforeAfterHamming: pairInfo[p.pairNo].hamming }); break;
      case 'V4-distance': fixtures.v4.distance.push({ ...pv(p), distanceFromRecceMeters: null }); break;
      case 'V4-change': fixtures.v4.change.push({ ...pv(p), proposeSlot: 1, proposeElement: 'GSB', proposeElementId: typeId.GSB }); break;
      case 'V4-normal': fixtures.v4.normal.push(pv(p)); break;
      case 'V5-recce': fixtures.v5.recceHoPending.push(pv(p)); break;
      case 'V5-manual': fixtures.v5.manualHoPending.push(pv(p)); break;
      case 'V5-audit-rejected': fixtures.v5.auditRejectedHoPending.push(pv(p)); break;
      case 'V5-reclassify': fixtures.v5.reclassifyPending.push(pv(p)); break;
    }
  }
  // per-install recce→install distance for V4 distance set (slot 1)
  for (const f of fixtures.v4.distance) {
    const ip = ipRows.find((r) => r.installationId === f.installId && r.reccePosmId === did('reccePosm', `${f.recceId}:1`));
    f.distanceFromRecceMeters = ip?.distanceFromRecce ?? null;
  }
  fixtures.v3.sort((a, b) => a.metersFromDemoPoint - b.metersFromDemoPoint);

  // ─── demo upload files (video 6) ──────────────────────────────────────────────────────
  await writeUploadFiles(deactivateDemo);

  const out = {
    generatedAt: NOW.toISOString(),
    howToReseed: 'node C:/Users/nikun/gifsy-posm/training-videos/seed-demo.mjs',
    clientId: CLIENT_ID, slug: 'kwality', password: PASSWORD,
    geoFence: { enabled: true, radiusMeters: 100, note: 'Capture is HARD-blocked >100 m from the outlet: set the browser geolocation to the outlet lat/lng (±20 m, accuracy ≤ 30) before shooting.' },
    users: Object.fromEntries(USERS.map((u) => [u.key, { email: u.email, name: u.name, role: u.role, title: u.title, vendor: u.vendor ?? null, id: user[u.key].id }])),
    vendors: VENDORS.map((v) => ({ ...v, id: vendorId[v.code] })),
    elementTypes: ELEMENTS.map((e) => ({ code: e.code, name: e.name, id: typeId[e.code], measurement: e.measurement, maxAreaSqFt: e.maxAreaSqFt, isGsb: e.isGsb })),
    rs: RS.map((r) => ({ code: r.code, name: r.name, vendor: r.vendor, asm: user[r.asm].email, beats: r.beats.map((b) => b[0]) })),
    video1_fieldRecce: {
      login: 'fielda@kwality.in', rsCode: 'RS-MUM-014', rsName: 'Shree Ganesh Distributors', beat: 'Chakala',
      demoPoint: DEMO_POINT,
      usage: 'Each take consumes ONE outlet (recce is one-per-outlet). Use outlets in order: take 1 → [0], take 2 → [1], … The first 6 are within ~70 m of the demo point (inside the 100 m fence from the point itself). For the camera, show any before-NN.jpg frame.',
      nearbyNoRecceOutlets: v1,
    },
    video2_asmApprove: { login: 'asm@kwality.in', usage: 'SUBMITTED app recces waiting for this ASM. Take n uses items [3n-3..3n-1]: approve the first, reject the second (rejection is FINAL for app recces), keep the third to open.', recces: fixtures.v2 },
    video3_fieldInstall: { login: 'fielda@kwality.in', demoPoint: DEMO_POINT, usage: 'ASM+HO-approved recces by fielda, not installed, 1.0–1.7 km from the demo point. Each take installs one: set geolocation to the outlet lat/lng, show cameraFrame for each element.', recces: fixtures.v3 },
    video4_audit: { login: 'auditor@kwality.in', usage: 'All SUBMITTED, awaiting audit. Take n uses item [n-1] of each list. similar = near-identical before/after (flag); distance = ~190 m recce↔install (amber pill, > fence radius); change = recced NLB, propose GSB (outlet is GSB-allowed) → goes to HO; normal = approve.', ...fixtures.v4 },
    video5_hoApprovals: { login: 'admin@kwality.in', usage: 'Take n uses items [3n-3..] of recceHoPending and [2n-2..] of auditRejectedHoPending, [n-1] of reclassifyPending / manualHoPending.', ...fixtures.v5 },
    video6_admin: { login: 'admin@kwality.in', outletUploadFile: 'training-videos/assets/outlet-upload-demo.xlsx', outletUploadNote: '300 rows: 297 valid NEW outlets (codes KWO3xxxxx) + 3 deliberate error rows (missing beat / unknown vendor / bad lat) so the error report is non-empty. Each re-take must reseed (codes become existing → updates).', deactivateFile: 'training-videos/assets/outlet-deactivate-demo.xlsx', deactivateCodes: deactivateDemo.map((s) => s.code), manualTasks: [task1, task2] },
  };
  fs.writeFileSync(path.join(here, 'demo-fixtures.json'), JSON.stringify(out, null, 2));

  // ─── summary ─────────────────────────────────────────────────────────────────────────
  const count = (arr, f) => arr.filter(f).length;
  console.log('\n=== posm_demo seeded ===');
  console.log(`outlets ${sites.length} (ACTIVE ${count(sites, (s) => s.status === 'ACTIVE')}, INACTIVE ${count(sites, (s) => s.status === 'INACTIVE')})`);
  console.log(`recces ${recceRows.length} (APP ${count(recceRows, (r) => r.recceMode === 'APP')}, MANUAL ${count(recceRows, (r) => r.recceMode === 'MANUAL')}) · installs ${instRows.length}`);
  console.log(`photos written ${storedObjects.length} · image hashes ${hashRows.length + subs.length} · audit rows ${audit.length}`);
  console.log(`fixtures → ${path.join(here, 'demo-fixtures.json')}`);
  await prisma.$disconnect();
  await pool.end();
}

async function writeUploadFiles(deactivateDemo) {
  const ASSETS = path.join(here, 'assets');
  const r = mulberry(777);
  const p = (a) => a[Math.floor(r() * a.length)];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  const headers = ['code', 'name', 'lat', 'lng', 'region', 'state', 'cluster', 'town', 'rs_code', 'rs_name', 'asm_id', 'beat_name', 'channel', 'address', 'pincode', 'vendor_code', 'asm_email', 'gsb_allowed', 'status'];
  ws.addRow(headers);
  const newAreas = [
    { rs: RS[8], beat: 'Ghodbunder Road', town: 'Thane' }, { rs: RS[8], beat: 'Kasarvadavali', town: 'Thane' },
    { rs: RS[10], beat: 'Koparkhairane', town: 'Vashi' }, { rs: RS[11], beat: 'Ulwe', town: 'Panvel' },
    { rs: RS[11], beat: 'Kamothe', town: 'Panvel' }, { rs: RS[9], beat: 'Titwala', town: 'Kalyan' },
  ];
  const asmEmail = { asm: 'asm@kwality.in', asm2: 'asm.central@kwality.in', asm3: 'asm.thane@kwality.in' };
  const asmId = { asm: 'ASM-MW-01', asm2: 'ASM-MC-02', asm3: 'ASM-TN-03' };
  for (let i = 0; i < 300; i++) {
    const a = newAreas[i % newAreas.length];
    const t = TOWNS[a.town];
    const pos = offset(t, 300 + r() * 2500, r() * 360);
    const row = [
      `KWO${300001 + i}`, `${p(NAME_A)} ${p(NAME_B)}`, pos.lat, pos.lng, 'West', 'Maharashtra', t.cluster, a.town,
      a.rs.code, a.rs.name, asmId[a.rs.asm], a.beat, r() < 0.7 ? 'GT' : 'Parlour', `Shop No. ${1 + Math.floor(r() * 40)}, ${p(STREETS)}, ${a.beat}`,
      t.pin, a.rs.vendor, asmEmail[a.rs.asm], r() < 0.35 ? 'Yes' : 'No', 'ACTIVE',
    ];
    if (i === 57) row[11] = '';              // missing beat on a NEW outlet → error row
    if (i === 143) row[15] = 'SIGNPRO';      // unknown vendor code → error row
    if (i === 241) row[2] = '191.2';         // invalid latitude → error row
    ws.addRow(row);
  }
  ws.columns.forEach((c, i) => { c.width = Math.max(10, headers[i].length + 6); });
  await wb.xlsx.writeFile(path.join(ASSETS, 'outlet-upload-demo.xlsx'));
  const wb2 = new ExcelJS.Workbook();
  const ws2 = wb2.addWorksheet('Sheet1');
  ws2.addRow(['code']);
  deactivateDemo.forEach((s) => ws2.addRow([s.code]));
  await wb2.xlsx.writeFile(path.join(ASSETS, 'outlet-deactivate-demo.xlsx'));
}

main().catch((e) => { console.error(e); process.exit(1); });
