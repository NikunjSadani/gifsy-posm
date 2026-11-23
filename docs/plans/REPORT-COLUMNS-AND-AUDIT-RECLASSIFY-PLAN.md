# Report column overhaul + ASM Id fields + Auditor element-change — Build Plan

> **Status: PLAN (2026-11-06) — awaiting owner go.** Combined plan for three workstreams, built together.
> Grounded in the current code (file:line references verified by investigation). Zero-context TDD format:
> exact files, changes, tests, and how to verify. Nothing here is built yet.

## 0. What the owner asked for (decisions captured)

Source spec: `Book3 (3).xlsx` — "columns that should be present in every report." Clarified one-by-one:

1. **Column set** = exactly the spec columns, in that order (drop the current Town/Beat/Channel/Address/Promoter columns).
2. **ASM Id** (col 4) = a NEW external string field, captured on outlet add/upload (and on the ASM user).
3. **Name to be Printed** (col 9) = the recce's as-observed outlet name (`Recce.observedOutletName`), falling back to Outlet Name.
4. **Source** (col 15) = recce path, App vs Manual.
5. **Per-element IDs/Dates/Geo** = each element's own line record (`ReccePosm.id` / `InstallPosm.id`, each photo's own
   timestamp + lat-long) — Element 1 and Element 2 differ. No capture-flow change.
6. **Variation distances** (cols 36-37) = split per element (Element 1 / Element 2).
7. **HO Approval** (cols 40-41) = the **recce-HO** stage (unlocks install).
8. **Install-side HO Approval Date + By** = TWO new columns, added after "Element Audited".
9. **Element Audited** → **Element 1 Audited / Element 2 Audited**, pre-filled element names; the auditor can
   **reclassify** an element during audit → routes to the **install-side HO** for approval → returns to the auditor
   for final audit. (New workflow — Workstream C.) Reclassify = **type only, auto-clear dimensions**.
10. **Remarks** (col 47) = auto rejection reason(s) with stage.
11. **Image Link** (col 48) = keep separate **per-element** recce + install photo links (not one link).
12. **Scope ("every report")** = Outlet Execution Report (xlsx), Analytics drill-down (xlsx), ASM approval-queue
    export, and the vendor-side reports. **Not** the PPTX.

## 1. Ground truth (from the code)

- **One shared builder** produces the Outlet Execution Report (admin xlsx), the **vendor-HO** xlsx (fleet-confined,
  same endpoint), and the **analytics drill-down** xlsx (which delegates to it). Changing it covers all three:
  - `api/src/reports/outlet-execution.helper.ts` — `CURATED_COLUMNS` / `INSTALL_COLUMNS` / `INSTALL_AUDIT_COLUMNS`
    (the column contract), `buildRecceRow` (cell derivation), `readPhoto` (photo extraction).
  - `api/src/reports/reports.service.ts` — `outletExecutionXlsxStream`, `rowToXlsxRecord`, `cellToXlsx`.
  - ExcelJS streaming (`api/src/common/xlsx.ts` `streamXlsx`); a column = `{key,label,group}` pushed to the array,
    header is `label`, cell is `cells[key]`. A photo cell is a `HyperlinkCell` sentinel → clickable Excel link
    (`…/api/media/view?key=…`, origin-absolute). **No image is embedded in xlsx today — links only.**
- **Per-element date + geo are already stored** in `ReccePosm.photo` / `InstallPosm.photo` as
  `{ key, geo: { lat, lng, accuracy?, capturedAt? } }` (`api/src/capture/visibility-types.ts`), but `readPhoto`
  currently extracts only `key, lat, lng` and drops `capturedAt`. Surfacing per-element dates/geo needs **no**
  schema or capture change — only `readPhoto` + the row builder.
- **The ASM approval-queue export is separate and thin** (8 columns): `ApprovalService.recordsXlsx`
  (`api/src/approval/approval.service.ts`) → `DRILLDOWN_XLSX_HEADERS` / `drilldownXlsxRow`
  (`api/src/common/drilldown-record.ts`). It must be repointed to the shared builder (Workstream A3).
- **The .pptx** (`outlet-pptx.helper.ts`) is a wholly separate, non-column-driven layout — **out of scope**.
- An element's **type lives only on `ReccePosm.posmTypeId`**; the installation references the element via
  `InstallPosm.reccePosmId`. Recces are immutable after submit except on resubmit of a REJECTED recce. Changing a
  type ripples into: the GSB gate + W×H/max-area validation (`recce.service.ts prepare()`), reports, and the
  analytics element-mix groupBy.

## 2. FINAL column layout (the contract)

Applies to the shared builder (admin / vendor-HO / drill-down) **and** the repointed ASM approval-queue export.
Header text is taken from the spec; `(NEW)` = not produced today. Per-element photo links sit at the end
(matching the spec's trailing "Image Link", but split per element).

| # | Header | Source / derivation |
|---|---|---|
| 1 | Region | `site.region` |
| 2 | State | `site.state` |
| 3 | Cluster | `site.cluster` |
| 4 | ASM Id | `site.asmIdCode` **(NEW field — WS-B)** |
| 5 | RS Code | `site.rsCode` |
| 6 | RS Name | `site.rsName` |
| 7 | Outlet Code | `site.code` |
| 8 | Outlet Name | `site.name` |
| 9 | Name to be Printed | `recce.observedOutletName ?? site.name` |
| 10 | Outlet Status | `site.status` → Active/Inactive |
| 11 | Lat | `site.lat` |
| 12 | Long | `site.lng` |
| 13 | Outlet Upload Date | `site.createdAt` (IST date) **(NEW)** |
| 14 | Vendor | `site.vendor.name` |
| 15 | Source | `recce.recceMode` → App/Manual |
| 16 | Recce Status | mapped: Not started / Pending (awaiting ASM) / In-process (awaiting HO) / Approved / Rejected |
| 17 | Element 1 Recce | `slot1.posmType.name` |
| 18 | Element 1 Dimm (LXH) / Unit | `dimsLabel(slot1.dimensions)` (W×H) or unit |
| 19 | Element 1 Total Dimm(sqft)/unit | **(NEW)** W×H→sq ft for sized; unit count for unit |
| 20 | Element 1 Recce Date | `slot1.photo.geo.capturedAt ?? recce.capturedAt` **(NEW per-element)** |
| 21 | Element 1 Recce Lat Long | `slot1.photo.geo` lat,lng **(NEW standalone col)** |
| 22 | Element 1 Recce ID | `slot1.id` (ReccePosm id) **(NEW)** |
| 23-28 | Element 2 Recce / Dimm / Total / Date / Lat Long / ID | same from `slot2` |
| 29 | Installation Status | derived (Installed / Not installed / …) |
| 30 | Element 1 Installation Date | `slot1.installPosm.photo.geo.capturedAt ?? installation.capturedAt` **(NEW per-element)** |
| 31 | Element 1 Installation Lat Long | `slot1.installPosm.captureLat/Lng` (or photo geo) **(NEW standalone col)** |
| 32 | Element 1 Installation ID | `slot1.installPosm.id` **(NEW)** |
| 33-35 | Element 2 Installation Date / Lat Long / ID | same from `slot2.installPosm` |
| 36 | Element 1 Recce Variation Distance | haversine(`site.lat/lng`, `slot1.photo.geo`) **(NEW per-element)** |
| 37 | Element 2 Recce Variation Distance | haversine(`site.lat/lng`, `slot2.photo.geo`) |
| 38 | Element 1 Installation Variation Distance | `slot1.installPosm.distanceFromRecce` **(per-element)** |
| 39 | Element 2 Installation Variation Distance | `slot2.installPosm.distanceFromRecce` |
| 40 | ASM Approval Date | `recce.reviewedAt` |
| 41 | ASM Approved By | `recce.approvedBy.name` |
| 42 | HO Approval Date | `recce.hoReviewedAt` (recce-HO) |
| 43 | HO Approval By | `recce.hoReviewedBy.name` |
| 44 | Audit Approval Date | `installation.auditedAt` |
| 45 | Audit Approval By | `installation.auditedBy.name` |
| 46 | Audit Status | mapped: Pending / Audit Completed / Rejected |
| 47 | Element 1 Audited | the element-1 name as audited (post-reclassify) **(NEW — WS-C)** |
| 48 | Element 2 Audited | the element-2 name as audited **(NEW — WS-C)** |
| 49 | Install HO Approval Date | `installation.hoReviewedAt` (install-side HO) **(NEW col)** |
| 50 | Install HO Approval By | `installation.hoReviewedBy.name` **(NEW col)** |
| 51 | Direct Installation | `installation.isDirect` → Yes/No |
| 52 | Remarks | auto: active rejection reason(s) + stage, e.g. "Audit: Wrong POSM" |
| 53 | Element 1 Recce Image | `photoCell(slot1.photo, slot1.markup)` (link) |
| 54 | Element 2 Recce Image | `photoCell(slot2.photo, slot2.markup)` |
| 55 | Element 1 Install Image | `photoCell(slot1.installPosm.photo)` |
| 56 | Element 2 Install Image | `photoCell(slot2.installPosm.photo)` |

(~56 columns after the per-element splits + the per-element photo columns.)

> **Update 2026-11-18:** +3 outlet columns — **Beat Name** (after "Name to be Printed"), **Address** and
> **Pincode** (after "Outlet Status") — so the live layout is **59 columns**. The table above and the
> "56" references below are the original 2026-11-06 plan and are left as history; the source of truth
> for the current order is `CURATED_COLUMNS` in `api/src/reports/outlet-execution.helper.ts`.
>
> **Update 2026-11-23:** the 4 per-element **Recce ID / Installation ID** columns (internal row ids — the
> owner meant WHO did it) were removed and replaced by **Recce Done By** (after "Recce Status") and
> **Installation Done By** (after "Installation Status") = the submitter's vendor employee ID
> (`User.promoterCode`; `<name> (no employee ID)` when absent) → the live layout is **57 columns**.

---

## Workstream A — Report column overhaul

### A1. Shared builder (`api/src/reports/`)
- **`outlet-execution.helper.ts`**
  - Replace `CURATED_COLUMNS` / `INSTALL_COLUMNS` / `INSTALL_AUDIT_COLUMNS` with the single ordered contract above
    (`columnsForMode` returns the full set; the report is always the "full" layout now).
  - `readPhoto` (lines ~291-308): also return `capturedAt` (from `geo.capturedAt`) and keep `lat/lng`. Add a
    `photoGeoLabel`/`photoDate` helper.
  - `buildRecceRow` (lines ~589-677): populate every new `cells[key]` — per-element id/date/lat-long, per-element
    recce variation distance (new `haversineMeters(site, photoGeo)` helper), per-element install variation
    (`installPosm.distanceFromRecce`), `Total Dimm` (new `totalDimmLabel(dimensions, measurement)`), Outlet Upload
    Date (`site.createdAt`), Name to be Printed, ASM Id (`site.asmIdCode`), Install-HO date/by, Element 1/2 Audited
    (WS-C field, else the recce element name), Remarks (`remarksLabel(recce, installation)` concatenating active
    rejection reason + stage).
  - Status mappers: `recceStatusLabel` (Not started/Pending/In-process/Approved/Rejected) and keep `auditStatus`
    mapped to Pending/Audit Completed/Rejected.
- **`reports.service.ts`**: ensure the `include` loads `site.createdAt`, `recce.observedOutletName`,
  `reccePosm.id` + `installPosm.id` + both photos' geo, `hoReviewedBy`, `auditedBy`, `site.asmIdCode`, and the
  WS-C audited-element fields. `rowToXlsxRecord` needs no change (keys by label). Set sensible `ws.columns` widths
  (optional, nice-to-have).

### A2. Tests (A1)
- `outlet-execution.helper.spec.ts`: a `fullSite()` fixture with 2 elements, recce + install, per-element photo
  geo incl. `capturedAt`, approvals through HO + audit. Assert: exact header list + order (== the 56), per-element
  id/date/lat-long differ between slot1/slot2, Total Dimm math (sized vs unit), Remarks text for a rejected stage,
  Outlet Upload Date, Name-to-be-Printed fallback, ASM Id passthrough. Add a "no recce" row + a "unit element" row.
- `reports.service.spec.ts`: the stream emits the new header row; `siteIds`/`onlyRecceIds` scoping still narrows
  (existing tests stay green); a photo cell is a hyperlink with the right target + geo suffix.

### A3. Repoint the ASM approval-queue export
- `api/src/approval/approval.service.ts` `recordsXlsx`: delegate to `reports.outletExecutionXlsxStream(user, {mode},
  { siteIds })` with the stage's matched outlet ids (reuse `recordsPlan` to resolve the ids), instead of
  `DRILLDOWN_XLSX_HEADERS`/`drilldownXlsxRow`. Keep the filename. The thin `drilldownXlsxRow` path can stay for any
  non-outlet surface but is no longer used for this export.
- Test: `approval.service.spec.ts` — `recordsXlsx` now emits the full 56-column header (scoped to the stage's
  outlets), role-gated as before.

### A4. How to verify A
`cd api && npm run typecheck && npm test && npm run build`. Runtime: hit `GET /v1/reports/outlet-execution.xlsx`
(admin), the drill-down export, the vendor-HO export, and the ASM records export; open each in Excel and confirm
the 56-column layout + working photo links + per-element values.

---

## Workstream B — ASM Id fields (outlet master + ASM user)

New `asmIdCode String?` (nullable, non-unique passthrough — see Decisions) on **Site** and **User**.

### B1. Schema + migration
- `api/prisma/schema.prisma`: `Site.asmIdCode String?` (near `rsName`), `User.asmIdCode String?` (near `promoterCode`).
- One additive migration (nullable column ×2). `prisma generate` before gating.

### B2. Sites (`api/src/sites/`)
- `dto/create-site.dto.ts` + `dto/update-site.dto.ts`: `@IsOptional() @IsString() @MaxLength(60) asmIdCode?`.
- `sites.service.ts`: `create()` data (+`asmIdCode: dto.asmIdCode ?? null`), `update()` patch
  (`if (dto.asmIdCode !== undefined) data.asmIdCode = dto.asmIdCode`), `snapshot()` (+`asmIdCode`), bulk-upload
  parse loop (`const asmIdCode = get('asm_id')`), error/success row interfaces (+`asm_id` / `asmIdCode` + present),
  upsert create/update blocks (update uses blank-preserve: `...(r.present.asmIdCode ? { asmIdCode } : {})`),
  `buildErrorFile` row map.
- `sites.constants.ts`: add `'asm_id'` to `SITE_UPLOAD_HEADERS` + `SITE_ERROR_HEADERS`. (Template auto-derives.)

### B3. Users (`api/src/users/`)
- `dto/create-user.dto.ts` + `dto/update-user.dto.ts`: optional `asmIdCode?`.
- `users.service.ts`: `PUBLIC_SELECT` (+`asmIdCode`), create/update data, bulk parse + error/success rows + upsert.
  **Policy (see Decisions):** write `asm_id` on the existing-user UPDATE branch too (informational, not auth-sensitive).
- `users.constants.ts`: `'asm_id'` into `USER_UPLOAD_HEADERS` + `USER_ERROR_HEADERS`.

### B4. FE
- Outlet create/edit form (`platform/src/app/admin/sites/*`) + user create/edit form
  (`platform/src/app/admin/users/*`): an "ASM Id" text input; admin lib types (+`asmIdCode`).

### B5. Tests + verify
- `sites.service` / `users.service` specs: create/update persists `asmIdCode`; bulk upload parses `asm_id`, creates
  with it, update blank-preserves; error/template headers include `asm_id`. Runtime: add an outlet + user with ASM Id
  via UI + via upload; confirm it shows in the report (col 4).

---

## Workstream C — Auditor element-change (reclassify → install-HO → re-audit)

**Net-new workflow.** Reclassify = change `ReccePosm.posmTypeId`, **type only, auto-clear dimensions** (unit type →
`dimensions=null`; sized type → leave `dimensions=null` for later), with the GSB gate re-checked.

### C1. State model (new, to avoid colliding with the audit-reject HO escalation)
Add to **`Installation`** (schema):
- `reclassifyStatus HoReviewStatus @default(NONE)` (reuse the enum: NONE/PENDING/APPROVED/REJECTED).
- `reclassifyProposedById String?` (the auditor) + relation.
- Per-element proposal: `InstallPosm.proposedPosmTypeId String?` (+ relation to `PosmType`) — stages the new type
  per element without destroying the original `ReccePosm.posmTypeId` until HO commits.
- Additive migration.

### C2. Transitions (all = the canonical status-guarded `$transaction` + `AuditLog`)
1. **Auditor proposes reclassification** (new `POST /v1/audit/installations/:id/reclassify`, `@Roles AUDITOR…`):
   body = per-element `{ slotNo, posmTypeId }[]`. Guard `status=SUBMITTED`. Validate each new type is in-tenant +
   active; re-check the **GSB gate** against `site.gsbAllowed`. Write `InstallPosm.proposedPosmTypeId`,
   `Installation.reclassifyStatus=PENDING`, `reclassifyProposedById`. Do **not** approve/reject the audit. The
   install now appears in the install-HO queue under the reclassify filter.
2. **Install-HO reviews** (`ho-review`): extend the queue to also surface `reclassifyStatus=PENDING` (distinct from
   the audit-reject escalation). HO **approve** → commit: set `ReccePosm.posmTypeId = proposedPosmTypeId`,
   `dimensions=null` (auto-clear), clear the proposal, `reclassifyStatus=APPROVED`, and **return to auditor**:
   leave `Installation.status=SUBMITTED` so it re-enters the audit queue with the corrected element. HO **reject** →
   ~~`reclassifyStatus=REJECTED`, clear the proposal, no type change; back to the auditor unchanged.~~
   **SUPERSEDED (owner decision 2026-11-07): HO reject is FINAL.** HO remarks are REQUIRED (blank → 400); in one
   status-guarded transaction the proposal is cleared (no type change) and the WHOLE installation is rejected,
   terminal — `reclassifyStatus=REJECTED`, `status=AUDIT_REJECTED`, `hoReviewStatus=REJECTED`, `hoReviewedById/At`,
   `hoRejectionReason=<remarks>` (the same end state as HO upholding an audit rejection). Auditor sign-off fields
   (`auditedById/At`, `rejectionReasonCode/Reason`) stay null. It leaves every queue; re-audit / re-propose / HO
   re-decide all 409. See `docs/ARCHITECTURE.md` §5 Installation step 4.
3. **Auditor re-audits** the corrected installation normally (approve/reject) — existing transitions.

### C3. Ripples to handle (verified consumers)
- GSB gate re-check on the proposed type (C2.1).
- Dimensions auto-clear on commit (C2.2) — so `Total Dimm`/`W×H` read blank for a reclassified element until set.
- Reports: `Element 1/2 Audited` columns read the **committed** element name; analytics element-mix groupBy shifts
  after commit (acceptable — reflects the correction).
- `InstallPosm.proposedPosmTypeId` has no uniqueness concern; `ImageHash`/install-gate unaffected.

### C4. FE
- Auditor detail (`platform/src/app/audit/installations/[id]/page.tsx`): a per-element **type picker** (active
  `PosmType`s) + a "Propose reclassification" action; `lib/audit/api.ts` `+reclassifyInstallation`.
- Install-HO detail (`platform/src/app/admin/ho-review/[id]/page.tsx`): show the proposed vs current element, an
  "Apply & return to auditor" and "Reject change" action (2026-11-07: "Reject change" opens a REQUIRED-remarks dialog
  warning "Rejecting the element change is final — the installation will be rejected."; decided records show the
  terminal outcome + HO remarks); `lib/ho-review/api.ts` wrappers; the queue page shows a
  "reclassification" badge to distinguish from audit-reject escalations.

### C5. Tests
- `audit-review.service.spec.ts`: reclassify proposes per-element types, validates tenant/active + GSB, sets
  PENDING, is 409 if not SUBMITTED; a reclassify to a GSB type at a non-GSB outlet is rejected.
- `ho-review.service.spec.ts`: approve commits `posmTypeId` + clears dims + returns to SUBMITTED; reject discards;
  both guarded (P2025→409); the two HO reasons (audit-reject escalation vs reclassification) don't cross-trigger.
- FE lib tests for the new wrappers.
- **Dual adversarial audit** (auth/identity/destructive path: it mutates an approved recce) + a UI/UX lane.

### C6. How to verify C
Runtime, real roles: auditor proposes a reclassify → appears in HO queue tagged "reclassification" → HO approves →
element type changed, dims cleared, back in the audit queue → auditor approves → report shows the new element name
in "Element N Audited" + "Element N". Then the reject path.

---

## Decisions to confirm before build (recommendations in **bold**)

1. **`asmIdCode` uniqueness** — **non-unique passthrough string** on Site + User (no `@@unique`). It's a label on
   the report, not an identity key. (If you want it to uniquely identify an ASM, say so and I'll mirror `promoterCode`'s
   per-tenant uniqueness + collision checks.)
2. **`asm_id` on the user bulk-upload UPDATE branch** — **write it on update too** (it's informational, not
   auth-sensitive, so it doesn't risk the mass-eviction/last-admin guards the way role/vendor would).
3. **Status label wording** — Recce Status = **Not started / Pending / In-process / Approved / Rejected**; Audit
   Status = **Pending / Audit Completed / Rejected**. Confirm the exact words.
4. **Element 1/2 Audited when not yet audited** — show the **current (recce) element name** (pre-filled), so the
   column is never blank for an un-audited row.

## Sequencing / orchestration

Built together, in this order to keep each piece gate-green and independently verifiable:
1. **WS-B** (ASM Id fields) — smallest, unblocks col 4. Migration + DTOs + upload + FE + tests.
2. **WS-A** (report overhaul) — the shared builder + readPhoto + ASM-records repoint + tests. Covers admin /
   vendor-HO / drill-down / ASM exports at once.
3. **WS-C** (auditor element-change) — schema + audit/HO transitions + FE + **dual audit**. It feeds the two
   "Element N Audited" columns, which A reads (A can ship with those columns showing the recce element name until C lands).

Orchestrated: parallel sub-agents write each workstream on disjoint files; the orchestrator runs the full gates,
the independent adversarial audit (dual on WS-C), runtime-verifies per role, then commits. No push/deploy without
the owner's go; prod cutover owner-gated.
