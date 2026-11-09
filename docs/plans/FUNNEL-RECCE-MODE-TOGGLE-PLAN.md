# Execution funnel — All / App / Manual toggle (+ ASM-reject re-capture routing)

**Status:** owner-approved 2026-11-07, building. **Effort:** ~2 days incl. dual audit.
**Owner request:** a 3-way toggle (All / App / Manual) on the Execution funnel that filters every row
below it, for every user who sees the funnel. Resolves the "do we count app and manual together at
Recce / ASM approval?" ambiguity.

## Why the numbers looked wrong (verified 2026-11-07)
- Each funnel row counts **recces / installations**, not outlets (`api/src/analytics/analytics.service.ts:190-216`).
- Manual recces skip ASM (`recce.service.ts`, manual create → HO), so they appear in "HO approved" but
  never in "ASM approved". Staging today: APP 16 recces / 15 ASM / 15 HO; MANUAL 2 / – / 2. The whole
  HO > ASM gap is the 2 manual recces.
- `conversionPct` caps "% of prev" at 100% (`platform/src/lib/analytics/api.ts:243-250`), hiding it.
- A walk-in manual recce creates a Site row (`recce.service.ts:236-250`), so "Total outlets" includes them.
- Any REJECTED recce (ASM- or HO-rejected) is re-capturable and today goes **straight to HO** on resubmit
  (`recce.service.ts:371-376`); resubmit also nulls `approvedById`, dropping a real ASM approval.

## Owner decisions (2026-11-07)
| # | Decision |
|---|---|
| D1 | Rows keep counting **recces** (installs per recce), not distinct outlets. Caption "Counts recces, not outlets". |
| D2 | **Total outlets** is the same in every mode (unfiltered). |
| D3 | Under **Manual**, the "ASM approved" row stays in place, greyed, "N/A — manual recces skip ASM", not clickable. |
| D4 | HO "% of prev": **App → vs ASM approved; All and Manual → vs Recce**. Remove the 100% display cap. |
| D5 | An ASM approval must **survive** an HO rejection + re-capture (stop wiping it). |
| D6 | **Workflow change (owner, final 2026-11-07): an ASM rejection is TERMINAL for the APP flow only.** The ASM-rejected APP recce can't be re-captured and no new APP recce may be made at that outlet; the outlet leaves the field "Recce to do" (app) list and shows "App recce rejected by ASM (final)". **MANUAL recces are fully unaffected** — "manual is outside the app flow": pending manual recces continue to HO/install/audit, new manual recces can be logged there, and HO can attach walk-ins to that outlet. HO-rejected re-captures (APP or MANUAL) still go straight to HO. Net: under App, HO ⊆ ASM approved, never > 100%. (Supersedes an earlier "no recce of any kind" answer.) |
| D7 | Scope = the **Execution funnel only** (admin `/admin/analytics`, vendor HO `/vendor`, ASM/admin `/review` funnel) and each row's drill-down + Excel. KPI tiles, element funnel, scorecards, map and the analytics Excel summary sheet are NOT filtered. |
| D8 | Toggle lives in the funnel card header; state in the URL (`?mode=all|app|manual`, default all). |

## API contract (shared by the API and FE builds)
- Query param **`recceMode`** = `ALL | APP | MANUAL` (optional, default `ALL`; anything else → 400) on:
  `GET /v1/analytics/summary`, `GET /v1/analytics/drilldown`, `GET /v1/analytics/drilldown.xlsx`,
  `GET /v1/approval/waterfall`, `GET /v1/approval/records`.
- Filter: recce queries AND `{ recceMode }`; installation queries AND `{ recce: { recceMode } }`.
  `ALL` adds nothing (byte-identical to today). Never widens tenant / vendor-fleet / ASM-territory scope.
- `summary` echoes `recceMode` in its response. Under `MANUAL`, the ASM-approved count is returned as
  `null` (FE renders N/A). `total-outlets` drill-down ignores `recceMode`.

## Workflow change (D5 + D6) — `api/src/recce/recce.service.ts` + field app
- **ASM-rejected** = an APP recce with `status REJECTED` rejected in the ASM lane (verify the exact
  marker in code: ASM reject leaves `hoReviewStatus NONE`; HO reject sets it to `REJECTED`).
  - `resubmit()` refuses it (409, "Rejected by ASM — this is final; no further app recces at this outlet").
  - `forSite()` no longer offers it as a re-capture target.
  - APP create at that outlet is refused with the same message. MANUAL create, MANUAL resubmit,
    HO attach and HO approve of manual recces are NOT affected.
  - Field app: the outlet shows "App recce rejected by ASM (final)" with no app re-capture / new app
    recce action (manual recce still available); the ASM reject dialog warns "Rejecting is final —
    no further app recce at this outlet (manual recces are still possible)."
- **HO-rejected** (`hoReviewStatus REJECTED`, APP or MANUAL): re-capture → `SUBMITTED`,
  `hoReviewStatus PENDING` (straight to HO, as today), and **keep `approvedById`** (APP).
- Must grep every consumer of `approvedById`, `hoReviewStatus`, the ASM queue / digest / reminder /
  SLA / dashboard counters / reports so a SUBMITTED recce carrying `approvedById` is handled correctly.
- Existing data: recces already ASM-rejected become terminal on deploy (report the count per env).
- Approval-flow change → **dual adversarial audit** required.

## Verification
Full API + platform gates; runtime on the local stack per role (admin@, vendorho@, asm@):
All = today's numbers; App + Manual recces = All recces (same for Installed/Audited); each drill-down
total = its row; vendor sees only own fleet in every mode; `?recceMode=x` → 400; ASM-reject →
re-capture lands in the ASM queue; HO-reject → re-capture lands at HO with the ASM approval kept.
Then dual adversarial audit + UI/UX audit.
