// Video 9 data prep — Auditor Admin. LOCAL DEMO ONLY (API :4000 against `posm_demo`). Re-runnable.
// Everything goes through the real API, as the role that would really do it:
//  1. CLIENT_ADMIN creates the Auditor Admin + two more auditors (skipped if they exist). Creating an
//     auditor triggers the automatic equal re-share of the waiting installations.
//  2. Each auditor decides a few of THEIR OWN installations (approve / reject) so the Team page has
//     believable figures for today — topped up only to a target, never beyond.
//  3. HO overturns one rejection by a new auditor (so "Overruled by HO" is non-zero for them).
//     The approvals in step 2 are also what makes the payments preview have payable lines.
//  4. Rates: the Apex Displays · Maharashtra · Dangler rate is put back to DRAFT (HO send-back /
//     unlock), so the video can enter and submit it.
// Never touches records the other videos use (every installId in demo-fixtures.json is excluded).
// Run: node C:/Users/nikun/gifsy-posm/training-videos/scripts/v9-prep-auditor-admin.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TV = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fxRaw = fs.readFileSync(path.join(TV, 'demo-fixtures.json'), 'utf8');
const fx = JSON.parse(fxRaw);
const API = 'http://localhost:4000/v1';
const CLIENT_ID = fx.clientId;
const PASSWORD = 'Password123';
// Every install id any video relies on — never decided here.
const RESERVED = new Set([...fxRaw.matchAll(/"installId":\s*"([a-z0-9]+)"/g)].map((m) => m[1]));

export const V9_USERS = {
  auditorAdmin: { email: 'auditadmin@kwality.in', name: 'Meera Joshi', role: 'AUDITOR_ADMIN' },
  auditor3: { email: 'auditor3@kwality.in', name: 'Arjun Rao', role: 'AUDITOR' },
  auditor4: { email: 'auditor4@kwality.in', name: 'Kavita Menon', role: 'AUDITOR' },
};
// Decisions made TODAY per auditor (approve, reject). Topped up to these, never beyond.
const TARGET_TODAY = {
  'auditor@kwality.in': { approve: 2, reject: 0 },
  'auditor2@kwality.in': { approve: 1, reject: 0 },
  'auditor3@kwality.in': { approve: 4, reject: 1 },
  'auditor4@kwality.in': { approve: 3, reject: 1 },
};
const REJECT_NOTES = ['Board not visible in the install photo', 'Photo taken at a different shop front'];

const unwrap = (j) => (j && typeof j === 'object' && 'success' in j && 'data' in j ? j.data : j);
async function login(email) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: CLIENT_ID, email, password: PASSWORD }),
  });
  if (!r.ok) throw new Error(`login ${email}: ${r.status} ${await r.text()}`);
  return unwrap(await r.json()).accessToken;
}
async function call(tok, method, p, body, { ok = [200, 201] } = {}) {
  const r = await fetch(`${API}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    /* not json */
  }
  if (!ok.includes(r.status)) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 400)}`);
  return unwrap(j);
}
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const log = (...a) => console.log('[v9-prep]', ...a);

const admin = await login('admin@kwality.in');

// ---------- 1. users ----------
const users = await call(admin, 'GET', '/users');
const list = Array.isArray(users) ? users : users.items || users.users || [];
for (const u of Object.values(V9_USERS)) {
  const have = list.find((x) => (x.email || '').toLowerCase() === u.email);
  if (have) {
    log('exists:', u.email, have.role, have.isActive ? 'active' : 'INACTIVE');
    if (!have.isActive || have.role !== u.role) {
      await call(admin, 'PATCH', `/users/${have.id}`, { role: u.role, isActive: true });
      log('  re-activated / role fixed');
    }
    continue;
  }
  await call(admin, 'POST', '/users', { email: u.email, name: u.name, role: u.role, password: PASSWORD });
  log('created:', u.email, u.role, '(auditor creation re-shares the waiting work)');
}

// ---------- team figures helper ----------
const teamToday = async () => {
  const t = istToday();
  return call(admin, 'GET', `/audit/team-stats?from=${t}&to=${t}`);
};
const team30 = () => call(admin, 'GET', '/audit/team-stats');

// ---------- 2. decisions by each auditor on their own items ----------
const toks = {};
for (const email of Object.keys(TARGET_TODAY)) toks[email] = await login(email);
const ownQueue = async (email) =>
  (await call(toks[email], 'GET', '/audit/installations?page=1&limit=200')).items.filter(
    (i) => i.status === 'SUBMITTED' && i.reclassifyStatus !== 'PENDING' && !RESERVED.has(i.id),
  );
{
  const today = await teamToday();
  const byName = new Map(today.auditors.map((a) => [a.name, a]));
  const nameOf = { 'auditor@kwality.in': 'Priya Nair', 'auditor2@kwality.in': 'Sanjay Iyer', 'auditor3@kwality.in': 'Arjun Rao', 'auditor4@kwality.in': 'Kavita Menon' };
  let n = 0;
  for (const [email, tgt] of Object.entries(TARGET_TODAY)) {
    const a = byName.get(nameOf[email]) || { approved: 0, rejected: 0 };
    // keep at least 2 waiting with each auditor so every queue still has work on camera
    const q = (await ownQueue(email)).sort((x, y) => Date.parse(x.assignedAt) - Date.parse(y.assignedAt));
    const spare = Math.max(0, q.length - 2);
    const wantR = Math.min(Math.max(0, tgt.reject - a.rejected), spare);
    const wantA = Math.min(Math.max(0, tgt.approve - a.approved), spare - wantR);
    for (let k = 0; k < wantA; k++) {
      await call(toks[email], 'POST', `/audit/installations/${q.shift().id}/approve`);
      n++;
    }
    for (let k = 0; k < wantR; k++) {
      await call(toks[email], 'POST', `/audit/installations/${q.shift().id}/reject`, {
        reasonCode: 'POSM_NOT_VISIBLE',
        reason: REJECT_NOTES[k % REJECT_NOTES.length],
      });
      n++;
    }
    log(`${email}: +${wantA} approved, +${wantR} rejected (today before: ${a.approved}/${a.rejected})`);
  }
  log('decisions made:', n);
}

// ---------- 3. HO overturns one rejection by Arjun Rao ----------
{
  const t = await team30();
  const arjun = t.auditors.find((a) => a.name === 'Arjun Rao');
  if (arjun && arjun.overruledByHo === 0) {
    const hoList = await call(admin, 'GET', '/ho-review/installations?page=1&limit=200');
    const items = hoList.items || hoList;
    // HO review list rows carry the auditor who rejected; fall back to the detail if not.
    let target = null;
    for (const it of items) {
      if (RESERVED.has(it.id)) continue;
      const d = await call(admin, 'GET', `/ho-review/installations/${it.id}`);
      const by = d.auditedBy?.name || d.auditedByName || d.auditor?.name;
      if (d.status === 'AUDIT_REJECTED' && d.hoReviewStatus === 'PENDING' && by === 'Arjun Rao') {
        target = it.id;
        break;
      }
    }
    if (target) {
      await call(admin, 'POST', `/ho-review/installations/${target}/approve`);
      log('HO overturned Arjun Rao rejection:', target);
    } else log('WARN: no HO-pending rejection by Arjun Rao found');
  } else log('Arjun Rao already has an HO overrule:', arjun?.overruledByHo);
}

// ---------- 3b. enough unpaid approved work for the payments scene ----------
// (each take of the video generates a payment report, which pays everything previewed)
{
  const MIN_UNPAID = 10;
  let sum = await call(admin, 'GET', '/payments/summary');
  let guard = 0;
  while (sum.totals.unpaidCount < MIN_UNPAID && guard++ < 12) {
    // the auditor with the most waiting work approves their oldest item (keeping ≥ 2 each)
    let best = null;
    for (const email of Object.keys(TARGET_TODAY)) {
      const q = await ownQueue(email);
      if (q.length > 2 && (!best || q.length > best.q.length)) best = { email, q };
    }
    if (!best) break;
    const it = best.q.sort((x, y) => Date.parse(x.assignedAt) - Date.parse(y.assignedAt))[0];
    await call(toks[best.email], 'POST', `/audit/installations/${it.id}/approve`);
    log(`top-up: ${best.email} approved ${it.site?.code}`);
    sum = await call(admin, 'GET', '/payments/summary');
  }
  log('unpaid approved elements:', sum.totals.unpaidCount);
}

// ---------- 4. Apex Displays · Maharashtra · Dangler back to DRAFT ----------
{
  const rates = await call(admin, 'GET', '/element-rates');
  const rows = rates.items || rates.rates || rates;
  const r = rows.find((x) => /apex/i.test(x.vendorName || '') && /dangler/i.test(x.elementName || '') && /maharashtra/i.test(x.state || x.stateLabel || ''));
  if (!r) log('WARN: Apex Dangler rate not found');
  else if (r.status === 'SUBMITTED') {
    await call(admin, 'POST', `/element-rates/${r.id}/send-back`, { reason: 'Please re-check the amount and submit again' });
    log('rate sent back to DRAFT');
  } else if (r.status === 'APPROVED') {
    await call(admin, 'POST', `/element-rates/${r.id}/unlock`, { reason: 'Rate revision for the new quarter' });
    log('rate unlocked to DRAFT');
  } else log('rate already', r.status);
}

// ---------- summary ----------
{
  const t = await team30();
  for (const a of t.auditors)
    log(
      `${a.name.padEnd(14)} assigned ${a.assigned} approved ${a.approved} rejected ${a.rejected} changes ${a.elementChangesProposed} pending ${a.pendingNow} waitingHO ${a.waitingOnHo} avg ${a.avgHoursToDecide} oldest ${a.oldestPendingHours} overruled ${a.overruledByHo}`,
    );
  log('unassigned:', t.unassignedPending);
  const sum = await call(admin, 'GET', '/payments/summary');
  log('payments: unpaid', sum.totals.unpaidCount, 'paise', sum.totals.unpaidAmountPaise, 'held', sum.totals.heldCount, JSON.stringify(sum.totals.held));
}
