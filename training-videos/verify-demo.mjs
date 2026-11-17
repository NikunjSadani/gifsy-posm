// Verifies the seeded posm_demo dataset WITHOUT servers: funnel counts by the app's own rules,
// state-machine invariants, every referenced photo on disk, SHA-256 ↔ ImageHash consistency, the
// before/after aHash distances recomputed with the repo's own helper, and every demo fixture.
//   node C:/Users/nikun/gifsy-posm/training-videos/verify-demo.mjs
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(here, '..', 'api');
const reqApi = createRequire(path.join(API_DIR, 'package.json'));
const { Client } = reqApi('pg');
const integrity = reqApi('./dist/capture-integrity/image-integrity.helper.js');
const outcome = reqApi('./dist/common/install-outcome.js');
const STORAGE_ROOT = process.env.LOCAL_STORAGE_DIR || path.join(API_DIR, '.localstorage');
const fx = JSON.parse(fs.readFileSync(path.join(here, 'demo-fixtures.json'), 'utf8'));

const db = new Client({ connectionString: 'postgresql://postgres@localhost:5433/posm_demo' });
await db.connect();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const fails = [];
const check = (ok, msg) => { if (!ok) fails.push(msg); };

const sites = await q(`SELECT s.id, s.code, s.status, s.lat::float8 lat, s.lng::float8 lng, s."asmUserId", s."gsbAllowed", v.code vendor FROM sites s LEFT JOIN vendors v ON v.id = s."vendorId"`);
const recces = await q(`SELECT r.*, v.code vendor FROM recces r JOIN sites s ON s.id = r."siteId" LEFT JOIN vendors v ON v.id = s."vendorId"`);
const insts = await q(`SELECT i.*, v.code vendor, r."recceMode" mode, r.status rstatus, r."hoReviewStatus" rho FROM installations i JOIN recces r ON r.id = i."recceId" JOIN sites s ON s.id = i."siteId" LEFT JOIN vendors v ON v.id = s."vendorId"`);
const rps = await q(`SELECT * FROM recce_posms`);
const ips = await q(`SELECT * FROM install_posms`);
const hashes = await q(`SELECT * FROM image_hashes`);
const types = await q(`SELECT * FROM posm_types`);
const subs = await q(`SELECT * FROM manual_task_submissions`);
const users = await q(`SELECT email, role, "vendorId" FROM users`);

// ─── funnel by the app's rules ─────────────────────────────────────────────────────────
function funnel(rs, is) {
  const app = rs.filter((r) => r.recceMode === 'APP');
  return {
    recces: rs.length, app: app.length, manual: rs.length - app.length,
    outletsRecced: new Set(rs.map((r) => r.siteId)).size,
    asmPending: app.filter((r) => r.status === 'SUBMITTED' && r.hoReviewStatus === 'NONE').length,
    asmApproved: app.filter((r) => r.status === 'APPROVED' && r.approvedById).length,
    asmRejectedFinal: app.filter((r) => r.status === 'REJECTED' && r.hoReviewStatus === 'NONE').length,
    hoPending: rs.filter((r) => r.hoReviewStatus === 'PENDING').length,
    hoApproved: rs.filter((r) => r.status === 'APPROVED' && r.hoReviewStatus === 'APPROVED').length,
    hoRejected: rs.filter((r) => r.hoReviewStatus === 'REJECTED').length,
    installed: is.length,
    auditPending: is.filter((i) => i.status === 'SUBMITTED' && i.reclassifyStatus !== 'PENDING').length,
    reclassifyPending: is.filter((i) => i.reclassifyStatus === 'PENDING').length,
    audited: is.filter((i) => outcome.isInstallAudited(i)).length,
    auditedViaHoOverrule: is.filter((i) => outcome.isInstallHoOverruled(i)).length,
    installRejected: is.filter((i) => outcome.isInstallRejected(i)).length,
    installHoPending: is.filter((i) => i.status === 'AUDIT_REJECTED' && i.hoReviewStatus === 'PENDING').length,
    installHoUpheld: is.filter((i) => i.status === 'AUDIT_REJECTED' && i.hoReviewStatus === 'REJECTED').length,
  };
}
const all = funnel(recces, insts);
const byVendor = {};
for (const v of ['MITRA', 'SHREE', 'APEX']) byVendor[v] = funnel(recces.filter((r) => r.vendor === v), insts.filter((i) => i.vendor === v));
console.log('outlets', sites.length, 'active', sites.filter((s) => s.status === 'ACTIVE').length, 'inactive', sites.filter((s) => s.status === 'INACTIVE').length);
console.log('users by role', Object.entries(users.reduce((m, u) => ((m[u.role] = (m[u.role] || 0) + 1), m), {})).map(([k, v]) => `${k}:${v}`).join(' '));
console.table({ ALL: all, ...byVendor });

// ─── invariants ────────────────────────────────────────────────────────────────────────
const appPerSite = {};
for (const r of recces) if (r.recceMode === 'APP') appPerSite[r.siteId] = (appPerSite[r.siteId] || 0) + 1;
check(Object.values(appPerSite).every((n) => n === 1), 'more than one APP recce at an outlet');
for (const i of insts) check(i.rstatus === 'APPROVED' && i.rho === 'APPROVED', `install ${i.id} on a recce that is not ASM+HO approved`);
for (const r of recces) {
  if (r.recceMode === 'MANUAL') check(!r.approvedById, `manual recce ${r.id} has an ASM approval`);
  if (r.hoReviewStatus === 'APPROVED') check(r.status === 'APPROVED' && r.hoReviewedById && r.hoReviewedAt, `recce ${r.id} HO-approved inconsistently`);
  if (r.status === 'APPROVED' && r.recceMode === 'APP') check(!!r.approvedById && !!r.reviewedAt, `app recce ${r.id} approved without ASM stamp`);
  check(r.receivedAt <= new Date(), `recce ${r.id} in the future`);
  if (r.reviewedAt) check(r.reviewedAt >= r.createdAt, `recce ${r.id} reviewed before created`);
  if (r.hoReviewedAt && r.reviewedAt) check(r.hoReviewedAt >= r.reviewedAt, `recce ${r.id} HO before ASM`);
}
const siteById = new Map(sites.map((s) => [s.id, s]));
for (const i of insts) {
  const r = recces.find((x) => x.id === i.recceId);
  check(i.receivedAt >= (r.hoReviewedAt ?? r.createdAt), `install ${i.id} before HO approval`);
  if (i.auditedAt) check(i.auditedAt >= i.receivedAt, `install ${i.id} audited before submit`);
  if (i.reclassifyStatus === 'PENDING') check(ips.some((p) => p.installationId === i.id && p.proposedPosmTypeId), `reclassify ${i.id} has no staged type`);
  if (i.reclassifyStatus === 'REJECTED') check(i.status === 'AUDIT_REJECTED' && i.hoReviewStatus === 'REJECTED' && !i.rejectionReasonCode, `reclassify-rejected ${i.id} not in the final marker state`);
  check(i.receivedAt <= new Date() && (!i.hoReviewedAt || i.hoReviewedAt <= new Date()), `install ${i.id} in the future`);
}
for (const p of ips) check(p.geoFenceOk === true && p.qualityFlags.siteToInstallMeters <= 100, `install posm ${p.id} outside the 100 m fence`);

// ─── photos on disk + hashes ───────────────────────────────────────────────────────────
const fileFor = (key) => path.join(STORAGE_ROOT, ...key.split('/'));
const shaOf = (key) => createHash('sha256').update(fs.readFileSync(fileFor(key))).digest('hex');
const hashSet = new Set(hashes.map((h) => `${h.ownerKind}:${h.ownerId}:${h.hash}`));
let photoCount = 0;
for (const rp of rps) {
  const k = rp.photo.key; photoCount++;
  check(fs.existsSync(fileFor(k)) && fs.existsSync(fileFor(k) + '.ct'), `missing recce photo ${k}`);
  check(hashSet.has(`RECCE:${rp.recceId}:${shaOf(k)}`), `recce photo hash not recorded ${k}`);
  check(k.startsWith(`posm-media/${fx.clientId}/`), `bad key prefix ${k}`);
}
for (const ip of ips) {
  const k = ip.photo.key; photoCount++;
  check(fs.existsSync(fileFor(k)), `missing install photo ${k}`);
  check(hashSet.has(`INSTALL:${ip.installationId}:${shaOf(k)}`), `install photo hash not recorded ${k}`);
}
for (const t of types) { photoCount++; check(t.imageKey && fs.existsSync(fileFor(t.imageKey)), `missing catalogue image for ${t.code}`); }
for (const s of subs) { const k = s.formValues.freezer_photo.key; photoCount++; check(fs.existsSync(fileFor(k)) && hashSet.has(`MANUAL:${s.id}:${shaOf(k)}`), `manual task photo ${k}`); }
check(new Set(hashes.map((h) => h.hash)).size === hashes.length, 'duplicate hash rows');

// before/after hamming recomputed from the STORED objects (repo helper, 16x16 aHash, threshold 5)
const rpById = new Map(rps.map((r) => [r.id, r]));
const hamCache = new Map();
let flagged = 0;
for (const ip of ips) {
  const rp = rpById.get(ip.reccePosmId);
  const pairKey = `${path.basename(rp.photo.key)}`;
  const h = await integrity.beforeAfterHamming(fs.readFileSync(fileFor(rp.photo.key)), fs.readFileSync(fileFor(ip.photo.key)));
  hamCache.set(pairKey, h);
  check(h === ip.qualityFlags.beforeAfterHamming, `hamming mismatch on ${ip.id}: stored ${ip.qualityFlags.beforeAfterHamming} vs recomputed ${h}`);
  check(integrity.beforeAfterDiffOkFromHamming(h) === ip.beforeAfterDiffOk, `diffOk mismatch on ${ip.id}`);
  if (ip.beforeAfterDiffOk === false) flagged++;
}
console.log(`photos referenced+verified on disk: ${photoCount} · image_hashes: ${hashes.length} · install photos flagged near-identical: ${flagged}`);

// ─── fixtures ──────────────────────────────────────────────────────────────────────────
const hav = (a, b) => { const R = 6371000, t = (d) => (d * Math.PI) / 180; const x = Math.sin(t(b.lat - a.lat) / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const recceById = new Map(recces.map((r) => [r.id, r]));
const instById = new Map(insts.map((i) => [i.id, i]));
const v1 = fx.video1_fieldRecce.nearbyNoRecceOutlets;
check(v1.filter((o) => o.metersFromDemoPoint < 300 && !recces.some((r) => r.siteId === o.id)).length >= 5, 'V1: <5 no-recce outlets within 300 m');
check(v1.every((o) => siteById.get(o.id)?.vendor === 'MITRA' && o.rsCode === 'RS-MUM-014'), 'V1: outlets not Mitra / RS-MUM-014');
const asmId = (await q(`SELECT id FROM users WHERE email='asm@kwality.in'`))[0].id;
const fieldaId = (await q(`SELECT id FROM users WHERE email='fielda@kwality.in'`))[0].id;
for (const f of fx.video2_asmApprove.recces) { const r = recceById.get(f.recceId); check(r.status === 'SUBMITTED' && r.recceMode === 'APP' && r.hoReviewStatus === 'NONE' && siteById.get(r.siteId).asmUserId === asmId, `V2 ${f.recceId}`); }
for (const f of fx.video3_fieldInstall.recces) {
  const r = recceById.get(f.recceId);
  const d = hav(fx.video3_fieldInstall.demoPoint, siteById.get(r.siteId));
  check(r.status === 'APPROVED' && r.hoReviewStatus === 'APPROVED' && r.submittedById === fieldaId && !insts.some((i) => i.recceId === r.id) && d >= 900 && d <= 2000, `V3 ${f.recceId}`);
}
for (const kind of ['similar', 'distance', 'change', 'normal']) for (const f of fx.video4_audit[kind]) {
  const i = instById.get(f.installId);
  check(i.status === 'SUBMITTED' && i.reclassifyStatus === 'NONE', `V4 ${kind} ${f.installId} not awaiting audit`);
  const p1 = ips.find((p) => p.installationId === i.id && rpById.get(p.reccePosmId).slotNo === 1);
  if (kind === 'similar') check(p1.beforeAfterDiffOk === false, `V4 similar ${i.id} not flagged`);
  else check(p1.beforeAfterDiffOk === true, `V4 ${kind} ${i.id} unexpectedly flagged`);
  if (kind === 'distance') check(Number(p1.distanceFromRecce) > 150, `V4 distance ${i.id} only ${p1.distanceFromRecce} m`);
  if (kind === 'change') check(siteById.get(i.siteId).gsbAllowed === true, `V4 change ${i.id} outlet not GSB-allowed`);
}
for (const f of fx.video5_hoApprovals.recceHoPending) { const r = recceById.get(f.recceId); check(r.hoReviewStatus === 'PENDING' && r.status === 'APPROVED' && r.recceMode === 'APP', `V5 recce ${f.recceId}`); }
for (const f of fx.video5_hoApprovals.manualHoPending) { const r = recceById.get(f.recceId); check(r.hoReviewStatus === 'PENDING' && r.status === 'SUBMITTED' && r.recceMode === 'MANUAL', `V5 manual ${f.recceId}`); }
for (const f of fx.video5_hoApprovals.auditRejectedHoPending) { const i = instById.get(f.installId); check(i.status === 'AUDIT_REJECTED' && i.hoReviewStatus === 'PENDING', `V5 audit-rejected ${f.installId}`); }
for (const f of fx.video5_hoApprovals.reclassifyPending) { const i = instById.get(f.installId); check(i.reclassifyStatus === 'PENDING' && i.status === 'SUBMITTED', `V5 reclassify ${f.installId}`); }
for (const c of fx.video6_admin.deactivateCodes) { const s = sites.find((x) => x.code === c); check(s && s.status === 'ACTIVE' && !recces.some((r) => r.siteId === s.id), `V6 deactivate ${c}`); }
const newCodes = await q(`SELECT count(*)::int n FROM sites WHERE code LIKE 'KWO3%'`);
check(newCodes[0].n === 0, 'V6 upload codes already exist');
check(fs.existsSync(path.join(here, 'assets', 'outlet-upload-demo.xlsx')), 'missing outlet-upload-demo.xlsx');

await db.end();
if (fails.length) { console.error(`\nFAILED ${fails.length} checks:\n- ` + fails.slice(0, 40).join('\n- ')); process.exit(1); }
console.log('\nALL CHECKS PASSED');
