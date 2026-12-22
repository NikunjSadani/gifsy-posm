// Demo-data prep: approved element rates, so the cost columns admins see (Recce Report, execution
// report Excel, Payments) carry real figures in video 7. LOCAL DEMO ONLY (API :4000 → posm_demo).
// Through the real API as the roles that really do it: the Auditor Admin enters + submits each rate,
// Head Office (CLIENT_ADMIN) approves it. Re-runnable: rates already SUBMITTED/APPROVED are left alone.
// Apex Displays · Maharashtra · Dangler is left as a DRAFT on purpose (video 9 submits it on camera).
// Run after seed-demo.mjs + v9-prep-auditor-admin.mjs (which creates auditadmin@).
import fs from 'node:fs';
import path from 'node:path';
import { TV_DIR } from '../kit/kit.mjs';

const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8'));
const API = 'http://localhost:4000/v1';
const unwrap = (j) => (j && typeof j === 'object' && 'data' in j ? j.data : j);
async function login(email) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: fx.clientId, email, password: 'Password123' }),
  });
  if (!r.ok) throw new Error(`login ${email} ${r.status}`);
  return unwrap(await r.json()).accessToken;
}
const call = async (tok, method, p, body) => {
  const r = await fetch(`${API}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 300)}`);
  return unwrap(JSON.parse(t));
};

const aa = await login('auditadmin@kwality.in');
const ho = await login('admin@kwality.in');
const vendors = (await call(aa, 'GET', '/element-rates/vendors')).vendors.filter((v) => v.isActive);
const typesRaw = await call(aa, 'GET', '/posm-types');
const types = (Array.isArray(typesRaw) ? typesRaw : typesRaw.items || typesRaw.posmTypes || typesRaw.types || []).filter((t) => t.isActive !== false);
// ₹ per sq ft for area-measured elements, ₹ per unit for counted ones (illustrative demo values).
const AREA = { NLB: 55, GSB: 140, STD: 60 };
const UNIT = { DNG: 45, STN: 380 };
const amountFor = (t, vi) => {
  const base = (t.measurement === 'UNIT' ? UNIT[t.code] ?? 250 : AREA[t.code] ?? 65) * (1 + vi * 0.05);
  return Math.round(base);
};
const state = 'Maharashtra';
const existing = (await call(aa, 'GET', '/element-rates')).rates;
const key = (v, t) => `${v}|${t}`;
const have = new Map(existing.filter((r) => r.state === state).map((r) => [key(r.vendorId, r.posmTypeId), r]));
const toSubmit = [];
let vi = 0;
for (const v of vendors) {
  for (const t of types) {
    const r = have.get(key(v.id, t.id));
    const skip = /apex/i.test(v.name) && /dangler/i.test(t.name);
    if (r && r.status !== 'DRAFT') continue;
    const res = await call(aa, 'PUT', '/element-rates', { vendorId: v.id, state, posmTypeId: t.id, amount: amountFor(t, vi) });
    if (res.warning) console.log('[rates] warning', v.name, t.name, res.warning);
    if (!skip) toSubmit.push(res.rate.id);
  }
  vi++;
}
if (toSubmit.length) {
  const s = await call(aa, 'POST', '/element-rates/submit', { ids: toSubmit });
  console.log(`[rates] submitted ${s.succeeded.length}, failed ${s.failed.length}`);
}
const now = (await call(ho, 'GET', '/element-rates?status=SUBMITTED')).rates.filter(
  (r) => !(/apex/i.test(r.vendorName || '') && /dangler/i.test(r.elementName || r.posmTypeName || '')),
);
if (now.length) {
  const a = await call(ho, 'POST', '/element-rates/approve', { items: now.map((r) => ({ id: r.id, expectedDraftPaise: r.draftPaise ?? r.draftAmountPaise })) });
  console.log(`[rates] approved ${a.succeeded.length}, failed ${a.failed.length}`, a.failed.slice(0, 3));
}
const fin = (await call(ho, 'GET', '/element-rates')).rates;
const by = {};
for (const r of fin) by[r.status] = (by[r.status] || 0) + 1;
console.log('[rates] status counts', by);
const sum = await call(ho, 'GET', '/payments/summary');
console.log('[rates] payments totals', JSON.stringify(sum.totals));
