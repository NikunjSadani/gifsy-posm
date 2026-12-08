# Element costs, rate approval & payment reports — build plan

Status: ✅ LIVE ON PROD `e531c11` (2026-12-08); staging since 2026-12-06 (signed-in auditor + admin
checks passed 2026-12-08). Design approved by the owner 2026-12-05. Not yet used on prod: no rates
entered, no outlets uploaded.

> **Superseded roles (2026-12-08, `docs/plans/MULTI-AUDITOR-PLAN.md`, branch `feat/multi-auditor`, not
> yet released):** payment preview + generate move to the new **AUDITOR_ADMIN** role only (D4 below);
> plain AUDITORs lose all payment screens. Rates: AUDITOR **and** AUDITOR_ADMIN enter; HO approves.
> Report cost columns: CLIENT_ADMIN / GIFSY_ADMIN **and AUDITOR_ADMIN**. `docs/ARCHITECTURE.md` §15
> holds the current role table.
Money path → dual adversarial audit (correctness + data-scope/security) + UI/UX audit before staging.

## 1. What the owner asked for
- The **auditor** enters the cost (rate) of an element. HO admin **approves** it → it is **locked**; the
  auditor can't edit it. Only an HO admin can **unlock** it, after which the auditor can edit again and
  it goes back for approval.
- With approved rates, every installed element has a cost; reports show costs (vendor-wise,
  element-wise, approved / paid).
- The **auditor** generates a **payment report**: all approved, not-yet-paid work for one / several /
  all vendors → downloadable Excel → everything in it is marked **paid**. The next report contains only
  what was approved after that. No manual cost maths, no manual paid tracking.

## 2. Owner decisions (2026-12-05)
| # | Question | Decision |
|---|---|---|
| D1 | Rate scope | **Per vendor × per state × per element type** |
| D2 | Payable installations | **Audit-approved only** — status AUDIT_APPROVED, or AUDIT_REJECTED overruled by HO (`isInstallHoOverruled`, `api/src/common/install-outcome.ts`) |
| D3 | Mistaken payment report | **Final, no undo** → generation MUST show a preview (vendors, lines, ₹ total, held items) and require an explicit confirm |
| D4 | Who generates payment reports | **Auditor only** (HO admin can view + download history, cannot generate) |
| D5 | State matching | **Ignore case + spaces**: key = lower(trim(collapse-inner-spaces(state))). Outlet with blank state → "No state on outlet" (held) |
| D6 | No approved rate for vendor+state+element | **Flag and hold**: cost shows "Rate missing"; left out of payment reports, listed in a separate "Held" sheet; picked up by the next report once a rate is approved |
| D7 | Rate entry | **Screen + Excel upload** (template: vendor code, state, element code, unit, rate) — uploads land as DRAFT |

## 3. Design decisions made by the builder (documented; owner may override)
- **Roles**: AUDITOR enters/edits/submits rates, uploads rates, generates payment reports. HO admin =
  CLIENT_ADMIN (+ GIFSY_ADMIN) approves / rejects-back / unlocks rates; views costs, summary, payment
  history and downloads. **VENDOR_HO / VENDOR_FIELD / ASM: no access to rates, costs or payment
  reports**; cost columns are NOT shown to vendor HO in the shared Recce Report (commercial data).
- **Unit of a rate** follows the element type's `measurement`: DIMENSION → ₹ per sq ft; UNIT → ₹ per
  piece. Money stored as integer **paise** (BigInt), never floats.
- **Quantity of an installed element**: DIMENSION → area in sq ft from the element's FINAL dimensions
  (after any auditor reclassify; the same W×H the report shows), rounded to 2 dp; UNIT → 1 piece.
  Cost = round(qty × rate) in paise (half-up). Missing/invalid dimensions on a DIMENSION element →
  held "Size missing".
- **Rate in force**: each rate row keeps the last APPROVED amount separately from the auditor's draft.
  Costs and payment reports always use the last APPROVED amount. Unlocking + editing does NOT change
  costs until the new amount is approved (so work isn't suddenly held while a rate is re-edited).
- **Rate states**: DRAFT (editable) → SUBMITTED (waiting for HO; not editable) → APPROVED = LOCKED.
  HO can send a SUBMITTED rate back to DRAFT with a reason. HO can UNLOCK an APPROVED rate (with a
  reason) → DRAFT, previous approved amount stays in force. Every transition is an event row (who,
  when, old/new amount, reason) — a rate history visible on screen.
- **Vendor attribution — pay the vendor who INSTALLED** (owner decision 2026-12-05): an installed
  element belongs to the vendor the installation was submitted under — `Installation.vendorId`, frozen
  at submit from the submitter's vendor (legacy rows back-filled from the submitter's vendor at migration
  time); else the submitter's current vendor — NOT the outlet's current vendor — so an outlet re-assigned to
  another fleet later still pays the fleet that did the work. Used for the rate lookup (installing
  vendor × outlet state × element), summary rows, preview, the vendor filter of preview/generate,
  the payment-line snapshot and held items. Fallback ONLY when the installer has no vendor: the
  outlet's current vendor, flagged on the line (`vendorNote` "paid to outlet's vendor — installer has
  no vendor", Excel "Note" column), in the preview (`fallbackLineCount` per vendor) and in held-item
  details. Neither has a vendor → held "Rate missing".
- **Auditor view** (owner 2026-12-05): auditors get NO Recce Report access; the report's cost columns
  are for CLIENT_ADMIN / GIFSY_ADMIN only. Auditors see costs via the payments summary / preview.
- **Snapshot on payment**: each payment line stores qty, unit, rate, amount, rate id + approved
  version at generation time. Later rate changes never alter past reports or paid totals.
- **Never paid twice**: a payment line is unique per installed element (`installPosmId` UNIQUE).
  Generation runs in one DB transaction; a concurrent second generation cannot include the same
  element (unique violation → the later run fails cleanly with a clear message).
- **Payment report number**: per tenant sequence `PR-0001`, `PR-0002`…; stores generatedBy, generatedAt,
  vendor scope, line count, total paise. History list; Excel re-downloadable any time (built from the
  stored snapshot lines, never recomputed).
- **What "approved after the last report" means**: simply every payable element without a payment
  line — so late audits of old installs, or items released from "held" once a rate is approved, are
  picked up by the next report automatically.

## 4. Data model (Prisma; additive migration)
- `ElementRate` — id, clientId, vendorId, stateKey (normalised), stateLabel (as first entered),
  posmTypeId, unit (SQFT|PIECE), draftPaise BigInt?, approvedPaise BigInt?, approvedVersion Int
  (0 = never approved), status (DRAFT|SUBMITTED|APPROVED), submittedById/At, approvedById/At,
  updatedById/At, createdAt. UNIQUE(clientId, vendorId, stateKey, posmTypeId).
- `ElementRateEvent` — id, rateId, clientId, action (CREATED|EDITED|SUBMITTED|APPROVED|SENT_BACK|
  UNLOCKED|UPLOADED), fromPaise?, toPaise?, reason?, actorId, createdAt.
- `PaymentReport` — id, clientId, number Int (UNIQUE per client), code (`PR-0001`), vendorIds
  String[] (scope; empty = all), lineCount, totalPaise BigInt, heldCount, generatedById, generatedAt.
- `PaymentReportLine` — id, reportId, clientId, installPosmId UNIQUE, installationId, recceId, siteId,
  vendorId, stateLabel, posmTypeId, elementName, unit, qty Decimal(12,2), ratePaise, amountPaise,
  rateId, rateVersion, createdAt.

## 5. API (NestJS, `/v1/...`; all tenant-scoped, role-gated)
Rates (`/element-rates`):
- `GET /element-rates?vendorId&state&posmTypeId&status` — AUDITOR, CLIENT_ADMIN, GIFSY_ADMIN.
- `PUT /element-rates` {vendorId, state, posmTypeId, amount (₹, 2 dp)} — AUDITOR; create or edit a
  DRAFT (409 if SUBMITTED/APPROVED).
- `POST /element-rates/:id/submit` — AUDITOR (DRAFT → SUBMITTED).
- `POST /element-rates/:id/approve` — CLIENT_ADMIN/GIFSY_ADMIN (SUBMITTED → APPROVED; approvedPaise =
  draft, version+1). Also bulk `POST /element-rates/approve` {ids[]}.
- `POST /element-rates/:id/send-back` {reason} — HO (SUBMITTED → DRAFT).
- `POST /element-rates/:id/unlock` {reason} — HO (APPROVED → DRAFT; approvedPaise kept).
- `GET /element-rates/:id/history`.
- `GET /element-rates/template.xlsx`, `POST /element-rates/upload` (xlsx: vendor_code, state,
  element_code, unit, rate) — AUDITOR; rows become/overwrite DRAFTs (rows whose rate is SUBMITTED or
  APPROVED are REJECTED in the error report — locked); error + success report like outlet uploads.
Costs & payments:
- `GET /payments/summary?vendorId` — HO + AUDITOR: per vendor × element: approved-unpaid qty/₹, paid
  qty/₹, held counts by reason.
- `POST /payments/preview` {vendorIds[]} — AUDITOR: what a report would contain now (lines count, per
  vendor totals, ₹ total, held list) — no writes.
- `POST /payments/reports` {vendorIds[], confirmTotalPaise} — AUDITOR: generates; rejects with 409 if
  the live total ≠ confirmTotalPaise (data changed since preview → re-preview). Marks lines paid.
- `GET /payments/reports` (history), `GET /payments/reports/:id.xlsx` (sheets: Summary by vendor ×
  element; Lines; Held — not included & why).
Report integration: Recce Report (screen + xlsx) gains, for HO admin callers only (CLIENT_ADMIN / GIFSY_ADMIN — owner 2026-12-05: auditors have no Recce Report access; they see costs via the payments summary):
"Element 1 Cost", "Element 2 Cost", "Installation Cost", "Payment Status" (Unpaid / Paid PR-000N /
Rate missing / No state / Size missing / Not payable). Hidden for VENDOR_HO.

## 6. Screens (platform)
- Auditor `/audit/rates`: table vendor × state × element with draft / approved amount, status chips
  (Draft / Waiting for HO / Approved 🔒), edit (drafts only), submit (single + bulk), history drawer,
  template download + upload.
- HO admin `/admin/rates`: same table, approve (single + bulk), send back (reason), unlock (reason),
  history.
- Auditor `/audit/payments`: vendor picker → Preview (totals, held list) → explicit confirm dialog
  ("This marks N elements as paid. This cannot be undone.") → generate → download. History list.
- HO admin `/admin/payments`: summary (vendor × element: unpaid / paid / held) + history + downloads
  (no generate button).
- Nav entries for both roles; honest empty / loading / error states; no silent skips (held items
  always listed with the reason).

## 6b. Separation of duties (owner decision 2026-12-05)
A CLIENT_ADMIN can create / re-role / reset the password of an AUDITOR and so could act as maker,
checker and payer. Owner: **accept the risk**, but add a visible **user-activity log** ("keep a tab of
who is changing passwords or creating users"): an Activity tab on the admin Users page listing every
user create, role change, vendor change, password reset, activate/deactivate — who did it, when, to
whom, what changed (from the central AuditLog). Built after the audit-fix round.

**Built (2026-12-05):** `GET /v1/users/activity` (CLIENT_ADMIN / GIFSY_ADMIN; tenant-scoped, un-assumed
GIFSY platform-wide like the users list) + the admin Users page "Activity" tab (filters: action type,
IST date range; paged 50; sensitive rows marked). Gaps closed in what users.service writes: password
resets were INVISIBLE in the log (the before/after snapshot never carries the hash) → now
`metadata.passwordReset` / `passwordSet` (a flag only — never a value or hash) + `sessionsRevoked`;
bulk upload logged only a batch row → now one CREATE / UPDATE row per user it created or
password-reset; logout-all rows now carry `clientId`. Sensitive = role change into / out of AUDITOR or
CLIENT_ADMIN, or a user created in one. Limitation: password resets made before this change were not
flagged, so they don't appear.

## 7. Build plan (hours = my agent throughput)
| Phase | Work | Hours |
|---|---|---|
| 1 | Schema + migration + rate service/controller + events + upload | 3 |
| 2 | Cost computation helper + payments service (preview / generate / history / xlsx) + report columns | 3.5 |
| 3 | Screens: auditor rates, HO rates, auditor payments, HO payments + nav | 4 |
| 4 | Tests (api + platform), full gates | 1.5 |
| 5 | Dual audit (money) + UI/UX audit + fixes | 2.5 |
| 6 | Local demo runtime check per role + docs (ARCHITECTURE, this plan) | 1.5 |
| | **Total** | **~16** |

## 8. Audit fixes (2026-12-05, dual audit — money + security)
- Approved amount is paired with `approvedUnit` (set only on approve); the draft `unit` never prices work.
- Attribution uses `Installation.vendorId` (frozen at submit) → submitter's current vendor → outlet
  vendor (flagged).
- Area: exact integer maths with exact unit ratios (shared with the report's Total Dimm; tiny 2-dp
  differences vs the old float factors are possible for cm/mm/m); unknown/blank size unit → held
  SIZE_MISSING for costing (report display unchanged).
- ₹0 amounts → held AMOUNT_ZERO. Preview `fingerprint`; generate requires `fingerprint` +
  `confirmLineCount` + `confirmTotalPaise`.
- Approve requires `expectedDraftPaise` (bulk `items[]`). Central AuditLog for rate transitions and
  payment-report downloads. Cost columns: CLIENT_ADMIN / GIFSY_ADMIN only.
- State key strips zero-width chars; state ≤ 100; inactive / ambiguous codes refused; upload row cap
  fails fast on the sheet dimension.

## 9. Re-audit round (2026-12-05) — owner decisions + fixes
- **D-A Pay exactly what was previewed.** Preview returns `installPosmIds`, `fingerprint` and a signed
  `previewToken` (HMAC with the server secret over tenant + auditor + vendor scope + issued-at +
  fingerprint; valid **30 min**). Generate sends them back and the server re-costs ONLY those elements
  inside the locked transaction; 409 with `data.problems` (outlet · element · reason) if any previewed
  element is gone, moved vendor, already paid, no longer audit-approved / costable, or its amount /
  rate changed. Work approved after the preview waits for the next report. **Why a signed token +
  client-sent ids rather than a server-side preview store:** stateless (Cloud Run runs several API
  instances — an in-memory store would miss; a DB table would add schema + cleanup), and equally safe:
  the client can't forge or widen the set (the token binds the fingerprint of the exact lines, the
  tenant, the auditor and the scope, and every id is re-checked server-side). Never-pay-twice: the
  per-tenant lock + `installPosmId` UNIQUE are unchanged.
- **D-B** Password resets of AUDITOR / CLIENT_ADMIN / GIFSY_ADMIN accounts are `sensitive` in the
  activity log.
- Fixes: global `Cache-Control: private, no-store` + `Pragma: no-cache` on every API response
  (media view keeps `private, max-age=300`); upload row cap counts real data rows (hard cap 2,00,000 on
  the sheet extent); state key also strips U+200E/U+200F/U+00AD; approve checks status before amount;
  AuditLog rows for draft create/edit; activity: legacy wording ("password status not recorded",
  "no recorded change (older entry)"), bulk upload logs only real changes inside its transaction,
  dates are `YYYY-MM-DD` only. Platform: preview tagged to its scope (late responses ignored, controls
  locked while previewing), single-flight Generate, named bulk failures, in-force → new amounts in the
  approve dialogs, "Nothing waiting for approval", vendor-list failure shown, held list capped at 100,
  Users tabs focus ring + persistent Activity filters, and the auditor sees the read-only cost summary.
