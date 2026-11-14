# gifsy-posm — Architecture (authoritative reference)

This is the single source of truth for how the system works. If code and this document disagree, the
code wins and this document is wrong — fix it in the same pass (working agreement #7). Line references
are hints, not guarantees; grep the named symbol if a line has moved.

Scope and history live elsewhere: see [README.md](../README.md) for orientation, [docs/README.md](README.md)
for the documentation index, and `docs/plans/*` for point-in-time build/cutover records.

---

## 1. System overview

A multi-tenant platform for field execution of **POSM** (point-of-sale material; the UI calls each item
an **"Element"** — the code and database still say `posm`/`PosmType`, deliberately, so do not "fix" that
mismatch).

- **API** (`api/`) — NestJS 11 + Prisma 7 over PostgreSQL. Owns the database and all business logic.
  Global route prefix **`/v1`** (`api/src/main.ts`).
- **Frontend** (`platform/`) — Next.js 16 (App Router) PWA. A thin, per-tenant-branded client; it holds
  no business logic. The browser calls same-origin `/api/*`, which Next rewrites server-side to
  `${NEXT_PUBLIC_API_URL}/v1/*` (`platform/next.config.ts`).
- **Database** — PostgreSQL `posm_<env>` on the **shared** Cloud SQL instance `opshub-db`
  (project `opshub-506704`, region `asia-south1`), reached cross-project via the Cloud SQL connector.
- **Media** — recce/install photos stored in GCS (`STORAGE_DRIVER=gcs`; `local` disk for dev), streamed
  back watermarked and auth-gated through `GET /v1/media/view`.
- **Email** — MSG91 SMTP, for **transactional email only** (scheduled reports + reminders). It is **not**
  used for login; OTP was removed on 2026-10-01.
- **Tenancy** — one row in `Client` per tenant. The live tenant is **Kwality** (`clientId = kwality`),
  served at `https://kwalityvisibility.gifsy.in`.

---

## 2. Roles & authentication

### Roles (`UserRole`)
| Role | Who | Can |
|---|---|---|
| `GIFSY_ADMIN` | platform operator | everything; **bypasses every `@Roles` check** (`guards/roles.guard.ts`); platform-wide reads when un-assumed |
| `CLIENT_ADMIN` | tenant admin | full admin of their own tenant |
| `ASM` | area sales manager | approve/reject recces **in their territory** (`site.asmUserId = user.sub`) |
| `AUDITOR` | auditor | approve/reject installations (their tenant) |
| `VENDOR_HO` | vendor head office | read-only, **confined to their vendor fleet** |
| `VENDOR_FIELD` | field rep | capture recces + installations for their vendor fleet |

### Auth model
- **Login = email + password** (`POST /v1/auth/login`). Bcrypt verify (cost 10), minimum-8 passwords,
  **account lockout** after repeated failures (`MAX_LOGIN_ATTEMPTS`, `lockedUntil`), **uniform 401** for
  unknown-user / no-password / wrong-password (no account enumeration; a dummy-hash compare equalises
  timing). Passwords are **admin-managed** — there is no self-service reset; a user with a null
  `passwordHash` cannot sign in. See `api/src/auth/auth.service.ts`, `api/src/common/password.ts`.
- **`clientId` scopes the login** — the frontend sends `NEXT_PUBLIC_CLIENT_ID`, which must equal the
  seeded `Client.id`.
- **Rolling 7-day session** — a short-lived access token (httpOnly `token` cookie, `JWT_EXPIRES_IN=60m`)
  plus a 7-day sliding refresh token (httpOnly `refresh_token` cookie). `POST /v1/auth/refresh` does
  **single-use rotation with reuse-detection**; `UserSession.refreshTokenHash` is unique. Cookies are
  `Secure` under `NODE_ENV=production` (so staging/prod must be reached over https). The access token is
  never readable by JavaScript; only a non-sensitive `user` object sits in `localStorage` for client
  routing.
- **Kill switch** — `POST /v1/auth/logout-all` stamps `User.sessionsInvalidBefore`; any token issued
  earlier is rejected. Deactivating a user, changing their role/vendor, or resetting their password all
  evict live sessions.
- **Assume-tenant** — `POST /v1/auth/assume-tenant` lets a `GIFSY_ADMIN` operate inside one tenant's
  context. The assumed scope is **not persisted on the session**, so it reverts on the next refresh
  (~hourly).

### Guard chain
Wired as `APP_GUARD`s in `api/src/app.module.ts`, in order: **Throttler → JwtAuth → Roles → Tenant →
Permission**. `@Public()` opts a route out of JWT. Notes:
- `TenantGuard` 403s if the token carries no `clientId`.
- **`@Roles(...)` is the authorization gate on every route** (the role floor on each controller; 56
  usages). A finer-grained RBAC layer exists — `PermissionGuard` + `@RequirePermission(p)`, which is
  **fail-closed by design** (it always enforces where a route carries `@RequirePermission`, and the old
  `RBAC_ENFORCEMENT` master switch has been removed) — but **no controller route currently carries
  `@RequirePermission`, so the permission guard is a no-op in practice** and `@Roles` does the real work.
  The `RBAC_ENFORCEMENT` env var is set to `false` for parity but has no effect.
- The default throttle is 60/min; it is **not** skipped in production (fail-closed), only in dev/test.

---

## 3. Tenancy & scoping contract (the invariant every service applies)

Reads and writes are confined through helpers in `api/src/common/tenant-scope.ts`:

- `tenantScope(user)` — `user.clientId`, or `undefined` (platform-wide) **only** for an un-assumed
  `GIFSY_ADMIN`.
- `platformWide(user)` — true **only** for an un-assumed `GIFSY_ADMIN`. Used to **refuse writes** that
  need a tenant context (e.g. `POST /v1/sites`, user/site create & bulk ops) when there is none.
- `vendorScope(user)` — the `vendorId` a `VENDOR_FIELD`/`VENDOR_HO` is pinned to; `null` for non-vendor
  roles. **Fail-closed contract:** a vendor role with no `vendorId` must match *nothing*, never widen to
  the whole tenant.
- `ASM` is additionally pinned to their territory (`site.asmUserId = user.sub`).

Every list/detail/export funnels through these (e.g. `sites.service.ts scopedWhere`, `analytics
resolveScope`), and **export streams carry the same `where`** so a download can never exceed the
on-screen scope.

---

## 4. Data model (`api/prisma/schema.prisma`)

PostgreSQL, Prisma 7. The connection URL is **not** in the `datasource` block — it comes from
`api/prisma.config.ts` + the pg adapter via `DATABASE_URL`. Domain tables are `@@map`-ed to snake_case;
columns stay camelCase.

### Chassis
- **Client** — a tenant. `slug @unique`. `features` / `branding` / `settings` are `Json`; the per-tenant
  capture/geo-fence config (`settings.posmCapture`) and email-report config (`settings.emailReports`)
  live inside `settings`.
- **User** — every human login. `email?`, `passwordHash?` (null ⇒ login disabled), `failedLoginAttempts`,
  `lockedUntil?`, `phone?` (optional contact, **not** a login id), `role`, `vendorId?` (set for vendor
  roles), `promoterCode?`, `isActive`, `sessionsInvalidBefore?`. **Uniques (all per-tenant, NULLs
  distinct):** `@@unique([clientId, email])`, `@@unique([clientId, phone])`, `@@unique([clientId, promoterCode])`.
- **UserSession** — rolling session. `refreshTokenHash @unique`, `rotatedFromId`, `expiresAt`,
  `revokedAt`, `lastSeenAt`.
- **AuditLog** — immutable append-only trail (`action`, `entityType`/`entityId`, `oldValues`/`newValues`/
  `metadata`, ip/userAgent).
- *(OTP removed 2026-10-01 — the former `OtpCode` model and `OtpPurpose`/`OtpChannel` enums are gone.)*

### Masters
- **Vendor** — `@@unique([clientId, code])`, `isActive`.
- **Site** — the **Outlet master** (`code` = Outlet ID). Authoritative geo `lat`/`lng` (Decimal).
  `rsCode`/`rsName`, and the Outlet-Execution-Report fields `region`/`state`/`cluster`/`beatName`/
  `channel`/`address`/`pincode` (all nullable). **`gsbAllowed Boolean @default(false)`** — the per-outlet
  GSB allow-list. `vendorId?` (servicing fleet), `asmUserId?` (approving ASM), `status` (ACTIVE/INACTIVE).
  `@@unique([clientId, code])` **plus** a raw functional unique index `sites_clientId_code_ci_key` ON
  `("clientId", lower("code"))` (migration `20261109120000_site_code_ci_unique`; Prisma can't model it).
  **Outlet ID uniqueness + matching is CASE-INSENSITIVE and TRIMMED** (`k1` / ` K1 ` = `K1`); the stored
  code keeps the casing it was entered with. Every code→Site resolution (manual-recce create/attach,
  `GET /sites/lookup`, HO `approveManual` collision/attach, admin create/update, outlet bulk upload +
  bulk deactivate, the Recce PPT export) goes through `findSitesByOutletCodes` in
  `api/src/common/outlet-code.ts`: a parameterised `$queryRaw` exact functional match `lower("code") IN
  (lower($n), …)` (tenant-pinned → uses the index; **never** Prisma `mode: 'insensitive'`, which is
  ILIKE — `_`/`%` wildcards, `\` escapes, a trailing `\` errors, no index use). It returns ids; each
  caller ANDs `id IN (…)` onto its existing scoped Prisma where (tenant/vendor/ASM/exclude-self).
  A P2002 on a Site code write → 409 "An outlet with this Outlet ID already exists." The reserved
  provisional prefix `MAN-` is refused case-/space-insensitively on every user write
  (`isReservedOutletCode`); an admin update may re-send a provisional code only byte-identical.
- **PosmType** — the Element-type master. `code`, `name`, `defaultDimensions?`, `imageKey?`, `isActive`,
  and the **element-type config**: `isGsb Boolean @default(false)` (the GSB-gated element; replaced the
  old hardcoded `code==='GSB'`), `measurement ElementMeasurement @default(DIMENSION)`, `maxAreaSqFt?`.
  `@@unique([clientId, code])`.

### Pipeline
- **Recce** — one survey submission. `submittedById`, `status` (default SUBMITTED), **`recceMode` (APP |
  MANUAL, default APP)**, `version`, `observedOutletName?` (as-observed; never written back to the
  master). Capture geo (`captureLat/Lng/Accuracy`, `distanceMeters`, `geoFenceOk?` where null =
  unverifiable). ASM fields (`approvedById?`, `reviewedAt?`, `rejectionReasonCode?`/`rejectionReason?`),
  **recce-HO fields** (`hoReviewStatus` default NONE, `hoReviewedById?`, `hoReviewedAt?`,
  `hoRejectionReasonCode?`/`hoRejectionReason?`), and `lastRemindedAt?`. **Uniqueness:** a raw **partial
  unique index `recces_app_one_per_site WHERE recceMode = 'APP'`** — at most one live APP recce per
  outlet; MANUAL recces are unlimited.
- **ReccePosm** — a planned Element (max 2 per recce). `slotNo`, `posmTypeId`, `dimensions` (null for UNIT
  elements), `photo`, `markup?` (on-image annotation), `qualityFlags?`. `@@unique([recceId, slotNo])`.
- **Installation** — one per recce. **`recceId @unique`** (one install per recce). `submittedById`,
  `status` (SUBMITTED | AUDIT_APPROVED | AUDIT_REJECTED), `version`, auditor fields, **install-HO fields**
  (`hoReviewStatus`, `hoReviewedById?`, `hoReviewedAt?`, `hoRejectionReason?` — note install has **no**
  rejection reason *code*, unlike recce), and **`isDirect Boolean @default(false)`** (dormant
  "direct installation" flag).
- **InstallPosm** — the installed-Element photo. **`reccePosmId @unique`** (1:1 to its recce Element).
  `captureLat/Lng`, `geoFenceOk?`, `distanceFromRecce?`, `beforeAfterDiffOk?`, `qualityFlags?`.
- **ImageHash** — tenant-wide content-hash dedupe. `ownerKind` (`RECCE` | `INSTALL` | `MANUAL`), `ownerId`,
  `hash` (SHA-256). **`@@unique([clientId, hash])`** — any exact-byte reuse within a tenant collides at
  the database (closes the read-then-write race).

### Ad-hoc survey module (distinct from the pipeline)
- **ManualTask** / **ManualTaskSubmission** — an admin-built ad-hoc form (`formSchema` reuses the capture
  engine) assigned to a fleet (or all), filled by field reps, reviewed by admins. `@@unique([taskId,
  submittedById])` (one live submission per task+submitter). **This is NOT the manual recce** — see §11.

### Idempotency ledgers
- **EmailDigestLog** — `@@unique([clientId, digestType, forDate])`, guards once-per-day digests.
- **AsmReminderLog** — `@@unique([clientId, asmUserId, periodKey])`, guards the per-ASM pending-recce
  reminder (an IST-hour bucket); `Recce.lastRemindedAt` is the separate across-tick throttle.

### Background jobs
- **BulkJob** (`bulk_jobs`) — one outlet bulk upload / deactivate: `kind` SITE_UPLOAD|SITE_DEACTIVATE,
  `status` QUEUED → RUNNING → SUCCEEDED|FAILED, file/report storage keys, counts (`created`, `updated`
  [deactivate: deactivated], `skipped` [deactivate: already inactive], `errorCount`), `processedRows`,
  `createdById`. Raw partial unique index `bulk_jobs_one_active_per_tenant` (clientId) WHERE status
  IN (QUEUED, RUNNING) = ONE active outlet job per tenant across both kinds (§10).

### Enums
`UserRole` (GIFSY_ADMIN, CLIENT_ADMIN, ASM, AUDITOR, VENDOR_HO, VENDOR_FIELD) · `AuditAction` (CREATE,
UPDATE, DELETE, LOGIN, LOGOUT, APPROVE, REJECT, EXPORT, IMPORT) · `SiteStatus` (ACTIVE, INACTIVE) ·
`ElementMeasurement` (DIMENSION, UNIT) · `RecceStatus` (SUBMITTED, APPROVED, REJECTED) · `RecceMode`
(APP, MANUAL) · `InstallationStatus` (SUBMITTED, AUDIT_APPROVED, AUDIT_REJECTED) · `HoReviewStatus`
(NONE, PENDING, APPROVED, REJECTED — shared by both HO stages) · `RejectReasonCode` (BLURRY, WRONG_SITE,
POSM_NOT_VISIBLE, GEO_MISMATCH, DUPLICATE_PHOTO, WRONG_POSM, DIMENSIONS_MISMATCH, OTHER) ·
`ManualTaskState` (OPEN, CLOSED) · `ManualSubmissionStatus` (SUBMITTED, APPROVED, REJECTED).

---

## 5. Pipeline state machines (the most rot-prone facts — keep exact)

A recce carries **two orthogonal axes**: `status ∈ {SUBMITTED, APPROVED, REJECTED}` and `hoReviewStatus
∈ {NONE, PENDING, APPROVED, REJECTED}`.

### Recce — APP path
1. `POST /v1/recce` → `status=SUBMITTED, recceMode=APP, hoReviewStatus=NONE`.
2. **ASM** (queue = SUBMITTED + APP + hoReviewStatus NONE): approve → `status=APPROVED, approvedById set,
   hoReviewStatus=PENDING`; reject → `status=REJECTED` + reason code, `hoReviewStatus` left `NONE`.
   **An ASM rejection is TERMINAL for the APP flow only** (owner D6 final, 2026-11-07): the marker `APP +
   REJECTED + hoReviewStatus NONE` (ASM-only — an HO reject always sets `hoReviewStatus=REJECTED`) closes
   the outlet's APP flow (`api/src/common/asm-rejected.ts`). 409 "Rejected by ASM — this is final; no
   further app recces at this outlet." on: resubmit of that ASM-rejected APP recce, and a new APP recce at
   the outlet. **MANUAL recces are fully unaffected** ("manual is outside the app flow"): manual create
   (incl. resolving to that outlet by Outlet ID), manual resubmit, HO attach of a walk-in and HO approve
   never consult the rule. The outlet leaves the field "Recce to do" (app) list (`GET /sites?pendingRecce=
   true`, rows AND total). `asmRejectedFinal` has two meanings: on **SITE** payloads (`GET /sites` rows —
   one batched lookup per page — `GET /sites/:id`, `GET /sites/lookup`, and the top-level flag of `GET
   /recce/for-site/:siteId`) = "the APP flow at this outlet is closed by an ASM rejection"; on **RECCE**
   payloads (recce detail/list, `for-site`'s `recce`) = true ONLY for the ASM-rejected APP recce itself (a
   manual recce at that outlet → false). `for-site` never offers the ASM-rejected APP recce but still
   returns an HO-rejected MANUAL recce at that outlet.
3. **HO recce review** (queue = any hoReviewStatus PENDING): approve → `hoReviewStatus=APPROVED` (and
   `status=APPROVED`) — **this unlocks installation**; reject → `status=REJECTED, hoReviewStatus=REJECTED`.

Drill-down funnel badge (`common/drilldown-record.ts`): a SUBMITTED recce with `hoReviewStatus=PENDING`
(MANUAL, or an HO-rejected re-capture) is rung `HO_REVIEW_PENDING` → "HO approval pending" (only a
SUBMITTED + NONE recce reads "ASM approval pending"); on the geo map it stays in the `RECCED` bucket.

### Recce — MANUAL path (walk-in / off-master)
1. `POST /v1/recce/manual` → `status=SUBMITTED, recceMode=MANUAL, hoReviewStatus=PENDING` — **skips ASM
   entirely.** The outlet is resolved-or-created: attach to an existing outlet by Outlet ID (matched
   case-insensitively + trimmed — `k1` attaches to `K1`), create a new one with `code = outletId`, or
   mint a provisional `MAN-<uuid>` code.
2. **HO recce review** `approveManual`: Outlet ID is mandatory (unless the attached outlet already has a
   real code), checked for collisions case-insensitively (409 naming the clash, or attach-to-existing
   when requested; re-confirming the outlet's own code in another case is not a rename); on
   approve sets both `status=APPROVED` and `hoReviewStatus=APPROVED`.

### Recce — resubmit (both modes)
`POST /v1/recce/:id/resubmit` (only an **HO-rejected** recce, APP or MANUAL — the ASM-rejected APP recce
is terminal, see above; the status-guarded write excludes the ASM-reject marker): the Element **count** is pinned (type
and dimensions are editable and re-validated); sets `status=SUBMITTED, hoReviewStatus=PENDING, version++`,
clears the ASM reject reason + the HO fields, but **keeps the ASM approval (`approvedById`, `reviewedAt`)**
(owner D5) — so once HO re-approves, the recce counts as ASM-approved again (under App, HO ⊆ ASM). **A
resubmitted recce — APP or MANUAL — goes straight to the HO queue; it does not return to ASM** (every ASM
lane — queue, bulk approve, approve/reject guard, reminders, "pending ASM" counts — pins
`hoReviewStatus=NONE`, so a SUBMITTED recce carrying `approvedById` never appears there).

### Installation
Axes: `status ∈ {SUBMITTED, AUDIT_APPROVED, AUDIT_REJECTED}` and `hoReviewStatus ∈ {NONE, PENDING,
APPROVED, REJECTED}`.
1. `POST /v1/installation` → `status=SUBMITTED`. **Install gate:** the chosen recce must be
   `status=APPROVED && hoReviewStatus=APPROVED` and not already installed. `recceId` is optional (defaults
   to the outlet's single APP recce; required when an outlet has multiple installable manual recces).
2. **Auditor:** approve → `AUDIT_APPROVED`; reject → `AUDIT_REJECTED` **and** `hoReviewStatus=PENDING`
   (escalate). The auditor's `AUDIT_REJECTED` is never rewritten.
3. **HO escalation** (only after AUDIT_REJECTED): approve → `hoReviewStatus=APPROVED` (overrides the
   reject; `status` stays `AUDIT_REJECTED`); reject → `hoReviewStatus=REJECTED` (upholds; terminal).
   "Audit Status" and "HO Approval Status" are reported as two independent facts.
4. **Auditor element change (reclassify)** — a third axis `reclassifyStatus ∈ {NONE, PENDING, APPROVED,
   REJECTED}`. While SUBMITTED the auditor may propose a new element type per slot (staged on
   `InstallPosm.proposedPosmTypeId`) → `reclassifyStatus=PENDING`, status stays SUBMITTED, the audit
   approve/reject is locked (409) and the row sits in the **install-HO queue** (kind `RECLASSIFY`).
   - HO **apply** → commits the type to `ReccePosm` (UNIT dims cleared), `reclassifyStatus=APPROVED`,
     status stays SUBMITTED → back in the audit queue for a final audit.
   - HO **reject — FINAL** (owner decision 2026-11-07): HO **remarks are required** (`reason`, trimmed,
     1–500 chars; blank → 400). One status-guarded transaction (`where reclassifyStatus=PENDING AND
     status=SUBMITTED`, lost race → 409) clears the staged proposal (no type change) and sets
     `reclassifyStatus=REJECTED`, `status=AUDIT_REJECTED`, `hoReviewStatus=REJECTED`, `hoReviewedById/At`,
     `hoRejectionReason=<remarks>` — the **same terminal end state as an HO-upheld audit rejection**. It
     deliberately does NOT write `auditedById/auditedAt/rejectionReasonCode/rejectionReason` (the auditor
     never settled the audit), so the report's Audit Approval Date/By stay blank, Audit Status reads
     "Rejected", Remarks reads `Install HO: <remarks>`, and the funnel/drill-downs read "Install
     rejected". It leaves every queue and every further transition 409s (audit approve/reject/propose
     need SUBMITTED; HO approve/reject need `hoReviewStatus=PENDING`); no re-install (one installation
     per recce). Marker for UIs: `reclassifyRejectedFinal` (`common/reclassify-rejected.ts`: reclassify
     REJECTED + AUDIT_REJECTED + HO REJECTED + no auditor reason code).

The auditor + install-HO detail reads also return `fenceRadiusMeters` (the tenant's
`posmCapture.geoFence.radiusMeters`, default 100 — the same source as the install capture fence); the
consoles colour each element's recce↔install distance pill by it (≤R green, ≤2R amber, >2R red).

---

## 6. Module → route → role matrix (`api/src/`)

All routes are under `/v1`. "Floor" = the `@Roles` on the controller; `GIFSY_ADMIN` passes every check.

### `auth`
| Route | Roles | Notes |
|---|---|---|
| `POST /auth/login` | public (throttled ~10/min) | email+password → tokens; uniform 401; lockout |
| `POST /auth/refresh` | public | single-use rotation + reuse-detection + kill-switch |
| `GET /auth/me` | authenticated | minimal identity |
| `POST /auth/logout-all` | authenticated | revoke all sessions |
| `POST /auth/assume-tenant` | GIFSY_ADMIN | operator context switch (not persisted) |

### `sites` — Outlet master (fail-closed `scopedWhere`)
| Route | Roles | Notes |
|---|---|---|
| `GET /sites` | all read roles | scoped list; non-admins pinned to ACTIVE; `pendingRecce` + rs/beat filters |
| `GET /sites/bulk-upload/template`, `POST /sites/bulk-upload` | admin | **background job** (§10): `.xlsx` only (`.xls` → 400 "save as .xlsx"), 8 MB / 25,000-row cap → 400; **202 `{ jobId }`**; 409 (+`data.jobId`) while one runs. New outlet **requires rs_code + beat**; blank-preserve updates; `gsb_allowed` Yes/No; a case-variant of an existing code UPDATES that outlet (stored code kept); in-file case-variants = duplicate row |
| `GET/POST /sites/bulk-deactivate(/template)` | admin | **background job**, same contract; set-based soft-delete with the same status change + per-site `DEACTIVATE` audit as `performDeactivate` |

### `bulk-jobs` — background outlet bulk upload / deactivate (admin; tenant-scoped, cross-tenant id → 404)
| Route | Notes |
|---|---|
| `GET /bulk-jobs/:id` | `{ id, kind, status, fileName, totalRows, processedRows, created, updated, skipped, errorCount, hasResult, errorMessage, createdAt, startedAt, finishedAt, createdByName }`; a job QUEUED > 3 min ("could not be started") or RUNNING > 15 min ("timed out") is persisted + returned FAILED |
| `GET /bulk-jobs/:id/result` | the compressed report `.xlsx` (sheets `Errors` + `Imported`/`Deactivated`, same columns as the old base64 files); reports are kept **30 days** (bucket lifecycle on `bulk-jobs/`), then 404 |
| `GET /bulk-jobs?kind=SITE_UPLOAD\|SITE_DEACTIVATE&limit=10` | `{ jobs }`, newest first (limit 1–50) |
| `POST /sites`, `PATCH /sites/:id`, `POST /sites/:id/deactivate` | admin | create/update/soft-delete (un-assumed GIFSY_ADMIN refused); code trimmed, case-insensitive clash → 409 |
| `GET /sites/filter-options/{rs-codes,beats}` | admin + VENDOR_FIELD | dependent dropdowns |
| `GET /sites/lookup?outletId=` | admin + VENDOR_FIELD | case-insensitive, trimmed Outlet-ID resolution (manual-recce prefill) |
| `GET /sites/:id` | admin + VENDOR_FIELD | scoped single (vendor-pinned) |

### Other masters
- **`vendors`** (admin): list / get / create / update / deactivate.
- **`posm-types`** (admin writes): CRUD; `GET` list + `GET :id` widened to all read roles incl.
  VENDOR_FIELD (the field picks an Element at recce; non-admins see ACTIVE only).
- **`users`** (admin): list / get / create / update / deactivate + bulk-upload(+template) +
  bulk-deactivate(+template). Invariants: vendor-linkage (vendor role ⇒ active vendorId; non-vendor ⇒
  none); last-active-admin + self-lockout guards; deactivate / role-or-vendor change / password reset
  **evict all sessions**; **bulk upsert keys on `(clientId, email)`** and an existing login updates only
  name/phone/promoter/password (never role/vendor/isActive); GIFSY_ADMIN emails reserved from upload.

### Pipeline
- **`recce`** (floor VENDOR_FIELD): `POST /recce` (APP), `POST /recce/manual`, `GET /recce`,
  `GET /recce/for-site/:siteId`, `GET /recce/:id`, `POST /recce/:id/resubmit`.
- **`approval`** — ASM console (floor ASM + admins; ASM scoped to `site.asmUserId`): `GET /approval/recces`
  (APP-only queue), `GET /approval/waterfall`, `GET /approval/records(.xlsx)`, `GET /approval/recces/:id`,
  `POST /approval/recces/bulk-approve`, `POST /approval/recces/:id/{approve,reject}`.
- **`recce-ho-review`** — HO recce review (floor CLIENT_ADMIN + GIFSY_ADMIN; AUDITOR excluded):
  `GET /recce-ho-review/recces?mode=all|app|manual`, `GET …/:id`, `POST …/:id/{approve,reject}`.
- **`installation`** (floor VENDOR_FIELD): `POST /installation` (install gate),
  `GET /installation/installable?siteId=`, `GET /installation/:id`.
- **`audit-review`** — auditor console (floor AUDITOR + admins; tenant-scoped; per-image, no bulk):
  `GET /audit/installations`, `GET …/:id`, `POST …/:id/{approve,reject}`.
- **`ho-review`** — HO escalation of audit-rejected installs (floor CLIENT_ADMIN + GIFSY_ADMIN):
  `GET /ho-review/installations`, `GET …/:id`, `POST …/:id/{approve,reject}`.

### Read / reporting / config
- **`analytics`** (floor CLIENT_ADMIN, GIFSY_ADMIN, VENDOR_HO, ASM; export drops ASM; `resolveScope`):
  `GET /analytics/{summary, vendor-scorecards, geo, records, drilldown, drilldown.xlsx, export}`.
- **Execution-funnel All / App / Manual toggle** (`recceMode=ALL|APP|MANUAL`, optional, default ALL,
  anything else → 400) on `GET /analytics/summary`, `/analytics/drilldown(.xlsx)`, `/approval/waterfall`,
  `/approval/records(.xlsx)`. Recce stages AND `{recceMode}`, install stages AND `{recce:{recceMode}}`, on
  top of the caller's scope (never widens it); ALL = byte-identical queries. The outlet universe
  (`totalSites` / `total-outlets` / `outlets`) ignores it. `summary` filters ONLY `waterfall` (KPIs,
  `byRecceMode`, `elementFunnels`, the analytics export stay unfiltered), echoes `recceMode`, and returns
  `waterfall.approved: null` under MANUAL (manual recces skip ASM); `/approval/waterfall` echoes the mode
  and likewise returns `approved: null` under MANUAL. Helper: `api/src/common/recce-mode-filter.ts`.
  Both drill-down Excels (`/analytics/drilldown.xlsx`, `/approval/records.xlsx`) are RECORD-STRICT for the
  status stages (`onlyRecceIds` = the matched recces / installations' recces) → Excel rows = list total.
- **`reports`** (floor admin): `GET/PUT /reports/config`, `GET /reports/preview`, `POST /reports/send-now`
  (throttled); digest "Recces rejected" = ASM rejections by `reviewedAt` + HO rejections by `hoReviewedAt`;
  Outlet Execution Report `GET /reports/outlet-execution(.xlsx/.pptx)` widened to VENDOR_HO
  (fleet-confined). Hourly `@Cron` digest, idempotent via `EmailDigestLog`.
- **`settings`** (floor admin): `GET/PUT /settings/capture` — per-tenant geo-fence config into
  `Client.settings.posmCapture`.
- **`media`** (all authenticated): `POST /media/upload` (5 MB, magic-byte sniff, stores original bytes,
  returns instant quality flags), `GET /media/view` (tenant + vendor-fleet-confined; watermark composited
  on the fly, stored object untouched).
- **`manual`** — the ad-hoc survey module (see §11).

---

## 7. Anti-fraud & integrity model

- **Geo-fence — fail-closed.** When the tenant fence is enabled and the site has a reference location, a
  fix that is outside the fence **or unverifiable** is a hard 403 (recce and install capture). The fence
  **defaults disabled** on malformed/empty settings (`common/posm-config.helper.ts`). Config lives in
  `Client.settings.posmCapture` (enforce flag, radius, GPS-accuracy cap).
- **Duplicate-photo.** `ImageHash @@unique([clientId, hash])` (SHA-256). On **installation** a reuse is a
  **hard block** (unique-violation → 409; a before==after match also blocks). On recce/manual it is an
  **advisory flag** only.
- **Before ≠ after** perceptual check on install (`beforeAfterDiffOk`).
- **Watermark on view** — the stored object is the untouched original; `GET /v1/media/view` composites a
  watermark per request and confines access to the viewer's tenant + fleet.
- **GSB gate** — an Element with `isGsb=true` may be recced only where `Site.gsbAllowed=true`; enforced in
  the shared `recce.service prepare()` for APP create, MANUAL create, and resubmit. A provisional walk-in
  defaults `gsbAllowed=false`.
- **Element measurement / size cap** — `measurement=UNIT` elements are Element+photo only (square box, no
  W×H); `DIMENSION` elements carry W×H and an optional `maxAreaSqFt` cap enforced admin + recce + backend.
- **Accepted residuals:** crop/rotate can evade the perceptual hash; a PWA cannot attest that a GPS fix is
  not spoofed (the fence checks *where*, not spoofing). GPS-vs-IP cross-check was deliberately not built.

---

## 8. Concurrency & idempotency patterns

- **Status-guarded transitions.** Every state change is an `update where { id, status/hoReviewStatus }`;
  a Prisma `P2025` (no row matched the expected state) is remapped to **409**, so two concurrent approvals
  can't both win. The transition and its `AuditLog` row commit in one `$transaction`.
- **Idempotency ledgers.** `EmailDigestLog` (once-per-day digests) and `AsmReminderLog` (per-ASM-hour
  reminders) make the cron jobs safe to re-run.
- **Outlet bulk upload / deactivate** (background job, §10): invalid ROWS become report rows; the valid
  rows + the `IMPORT` audit row are saved in ONE all-or-nothing transaction (a DB failure saves nothing
  and fails the job). ONE active outlet job per tenant across both kinds (partial unique index → 409
  naming what is running + its `jobId`); the worker claims
  `QUEUED → RUNNING` status-guarded, so a duplicate execution is a no-op. (The **user** bulk upload is
  still synchronous: one `$transaction` with an `IMPORT` audit row.)
- **Export scoping** reuses the exact read `where`, so a download can never exceed the on-screen scope
  (fail-closed xlsx/pptx streams).

---

## 9. Configuration surfaces

- `Client.settings.posmCapture` — geo-fence config (read/write via `settings/capture`).
- `Client.settings.emailReports` — scheduled-report config (recipients, IST send hour, stale thresholds),
  managed from `/admin/reports`.
- `Client.features` / `Client.branding` — per-tenant feature flags + branding (tenant-themed FE).

---

## 10. Masters & ingestion

Site, Vendor, PosmType and User each have single-record CRUD and (Site + User) Excel bulk-upload /
bulk-deactivate. Rules that matter:
- **Blank-preserve updates** — a blank cell on an update row never clears an existing value.
- **New outlet requires `rs_code` + `beat`**; `gsb_allowed` parses Yes/No (blank ⇒ false).
- **User upsert keys on `(clientId, email)`**, email required; an existing login updates only
  name/phone/promoter/password. (An older plan described a phone-keyed upload — that is superseded.)
- Users: 5 MB / 5000-row caps, synchronous. Every import writes an `IMPORT` audit row.
- **Outlets: a background job** ([plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md](plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md);
  module `api/src/bulk-jobs/`). `POST /sites/bulk-upload|bulk-deactivate` validates (`.xlsx`, ≤ 8 MB,
  required columns, ≤ 25,000 rows via a streamed count), stores the file at
  `bulk-jobs/<clientId>/<jobId>.xlsx`, creates a `BulkJob` (QUEUED) and returns 202 `{ jobId }`. The
  worker — Cloud Run Job `posm-bulk-worker-<env>` (`node dist/bulk-worker.js`, started per job via the
  Cloud Run Admin API with `BULK_JOB_ID`; **in-process** when `BULK_WORKER_JOB` is unset, i.e. local) —
  streams the sheet (zip read from its central directory + Node zlib — NOT ExcelJS's unzipper-based
  WorkbookReader, which hung on staging after the last row of a 17k-row compressed sheet — with ExcelJS's
  XML tokeniser; blank rows skipped, stops at row 25,001; one log line per phase), resolves existing codes / vendors
  / ASMs with one batched query each, applies the same row rules and messages as before, and saves in
  ONE transaction: new outlets via `INSERT … SELECT FROM unnest(arrays)` with app-generated cuids
  (`common/cuid.ts`, Prisma's cuid-v1 format), existing ones via `UPDATE … FROM unnest(arrays)` where a
  blank cell travels as NULL and `COALESCE` keeps the stored value. Progress (`processedRows`) every
  1,000 rows; the report — built from what the save ACTUALLY did (e.g. an outlet deactivated by
  someone else meanwhile is "Already inactive") — is written compressed inside the save transaction.
  Report row numbers are the real sheet rows. `.xls` → 400 "save as .xlsx"; an encrypted/password
  workbook → 400. **Retention:** the input file is deleted when the job finishes; reports live under
  `bulk-jobs/` and are deleted after 30 days by the bucket lifecycle rule. API memory 1 GiB.
  Ops: [plans/ENVIRONMENTS.md §3a](plans/ENVIRONMENTS.md).

---

## 11. Manual recce vs the manual-task module (do not conflate)

- **Manual recce** = a second *recce* entry path for walk-in / off-master outlets. It flows through the
  normal pipeline (skipping ASM) via `POST /v1/recce/manual` and the `recce` + `recce-ho-review` modules.
- **Manual-task module** (`manual/`) = an entirely separate **ad-hoc survey** feature: an admin builds a
  form, assigns it to a fleet, field reps fill it, admins review it. It has its own `ManualTask` /
  `ManualTaskSubmission` tables and `/admin/manual` + `/field/tasks` screens. It is not part of the recce
  pipeline.

---

## 12. Frontend (`platform/`)

- **Proxy.** `platform/next.config.ts` rewrites `/api/:path*` → `${NEXT_PUBLIC_API_URL}/v1/:path*`
  (`beforeFiles`, so the backend always wins over any local route). Same-origin, so no CORS for the app.
- **Edge proxy** `platform/src/proxy.ts` (Next 16's renamed middleware) runs on every request: derives
  `x-tenant-slug` from the host, verifies the httpOnly `token` cookie (`jose`), **role-gates page routes**
  (`ROLE_ROUTES`), strips any inbound `Authorization` and injects the Bearer token + `x-user-*` headers
  for `/api/*`, and **silently refreshes** an expired access token on full-page navigation using the 7-day
  refresh cookie. Public paths: `/auth/login`, `/api/auth/login`, `/version`, `/_next`, `/favicon.ico`.
- **Session on the FE** — cookie writes / refresh / logout are server actions
  (`lib/auth-actions.ts`, `lib/auth-refresh.ts`); `SessionExpiryGuard` (in the root layout) catches a
  `/api` 401, attempts a silent refresh, else bounces to `/auth/login`.
- **PWA** — installable (manifest + iOS home-screen), **online-only (no service worker)**; `output:
  "standalone"` for the Cloud Run image. `UpdateNudge` compares the baked `NEXT_PUBLIC_BUILD_ID` against
  live `/version` to flag a stale tab after a deploy.

### Route / screen map
- **Auth / shared:** `/` (→ `/auth/login`), `/auth/login`, `/help` (role-aware guides; admins get a role switcher).
- **Field PWA** (`/field/*`, VENDOR_FIELD + VENDOR_HO): `/field` (→ sites), `/field/sites`
  ("Recce to do", with inline RS + Beat filter), `/field/work` ("Installation" — rep's recces by status),
  `/field/recce/[siteId]` (recce capture), `/field/install/[recceId]` + `/field/install/select/[siteId]`
  (install capture + picker), `/field/catalogue` (reference Element photos), `/field/nearby` (map of the
  fleet's sites, filterable), `/field/manual` (manual recce), `/field/tasks` + `/field/tasks/[id]`
  (ad-hoc tasks), `/field/filter` (legacy → sites).
- **ASM review** (`/review/*`, ASM + admins): `/review` (dashboard + funnel drill-down),
  `/review/recces` (approval queue, bulk-approve), `/review/recces/[id]` (detail, approve/reject).
- **Auditor** (`/audit/*`, AUDITOR + admins): `/audit` (dashboard), `/audit/installations` (queue),
  `/audit/installations/[id]` (before/after, approve/reject).
- **Vendor HO** (`/vendor/*`, VENDOR_HO): `/vendor` (fleet dashboard), `/vendor/execution-report`
  (fleet-scoped report).
- **Admin** (`/admin/*`, CLIENT_ADMIN + GIFSY_ADMIN): `/admin` (→ analytics), `/admin/analytics`,
  `/admin/vendors`, `/admin/sites`, `/admin/posm-types`, `/admin/users`, `/admin/settings`,
  `/admin/reports`, `/admin/execution-report`, `/admin/ho-review(/[id])` (install escalation),
  `/admin/recce-ho-review(/[id])` (recce HO review), `/admin/manual` + `/admin/manual/new` +
  `/admin/manual/[id]` + `/admin/manual/submissions/[id]` (ad-hoc tasks).

---

## 13. Environments & deploy (cross-reference, not duplicated here)

Three environments (local, staging, production) on GCP project `gifsy-posm`, region `asia-south1`:
- **staging** auto-deploys on push to `develop`; **production** is a manual `workflow_dispatch` on `main`.
- Per-SHA images in Artifact Registry repo `posm`; migrations run via the `posm-migrate-<env>` Cloud Run
  Job (`prisma migrate deploy`, `--wait`) **before** services roll; deploy auth via Workload Identity
  Federation.
- **Hand-written indexes Prisma can't model — never let a generated migration drop them:**
  `sites_clientId_code_ci_key` (functional unique on `("clientId", lower("code"))`, migration
  `20261109120000_site_code_ci_unique`) and `recces_app_one_per_site` (partial unique `WHERE
  "recceMode" = 'APP'`, migration `20261009163819_add_manual_recce`). They are absent from
  `schema.prisma`, so `prisma migrate dev` / `migrate diff` may emit `DROP INDEX` for them — any such
  statement in a newly generated migration MUST be edited out before it is committed.
- **A red test suite skips the deploy**, so always confirm the serving image SHA from Cloud Run — never a
  branch HEAD.

Full topology, the "how to tell what's serving" commands, and a serving-SHA log:
[docs/plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md). Operations (bootstrap/rollback/rotation/restore):
[docs/plans/DEPLOY-RUNBOOK.md](plans/DEPLOY-RUNBOOK.md). Every env var + secret:
[docs/plans/DEPLOY-ENV-VARS.md](plans/DEPLOY-ENV-VARS.md). IaC: [terraform/README.md](../terraform/README.md).

---

## 14. Gates & working discipline

- **API gate:** `cd api && npm run typecheck && npm test && npm run build`.
- **Frontend gate:** `cd platform && npm run typecheck && npm test && npm run lint && npm run build`.
- **E2E:** `cd platform && npm run e2e` (Playwright; real-login-per-role; runs against a local stack or
  staging — see [platform/e2e/README.md](../platform/e2e/README.md)).
- The deploy pipeline runs the same gates (`.github/workflows/test.yml`); a red suite blocks the deploy.
- Money/auth/identity/destructive paths get a dual adversarial audit; user-facing changes get a UI/UX
  review lane (working agreement #5).
