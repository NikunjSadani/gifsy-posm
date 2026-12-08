# Multi-auditor workload split + Auditor Admin — plan

**Status:** ✅ BUILT + VERIFIED LOCALLY on branch `feat/multi-auditor` (uncommitted), 2026-12-08.
Steps 1–10 done:
- **Gates:** API jest 1706 passed; platform vitest 1191 passed; tsc, build and lint clean on both.
- **Local signed-in check (`posm_dev`):** 13/13 areas pass — 12 real field submissions split in turns,
  own-queue, 409 "moved", Auditor Admin read-only, leave / re-join, re-check, 0 auditors, payments,
  rates, reports with costs, snapshot figures vs SQL. Tenant isolation is untestable locally (one tenant)
  → check on staging.
- **Migration:** tested on a copy of `posm_demo` (39 pending items assigned + logged; the 4 with HO went
  to their proposers).
- **Audits:** dual audit (permissions/money + split engine) and a UI/UX audit; all confirmed findings
  fixed. Owner decisions taken during the audits: extras on a join go to whoever already holds more;
  items with HO are excluded from pending/oldest and shown as "Waiting on HO".

**Next:** commit, then staging (owner OK) + a signed-in staging check incl. tenant isolation, then the
training video, then prod (owner OK).

**In one line:** installations waiting for audit are shared out automatically and equally between
active auditors. A new **Auditor Admin** login watches the team (view only), runs payments and
enters rates. Auditors only audit.

---

## 1. Owner decisions (2026-12-08)

| # | Question | Decision |
|---|---|---|
| 1 | What is one piece of work? | **One installation visit** (all its elements and photos). Recces stay with the ASM and are not part of this. |
| — | How is work shared? | **Equally by count** among ACTIVE auditors. Speed does not matter: a fast auditor does **not** get more work. |
| 2 | A new auditor joins (created, re-activated, or role changed to Auditor) | **Rebalance all pending work** so every active auditor holds the same amount. |
| 3 | Work doesn't divide evenly | **Take turns.** The extra item goes to the next auditor in the rotation. |
| 4 | Installations already waiting on launch day | **Split equally** on launch. |
| 5 | An auditor is deactivated (or their role is changed away from Auditor) | Their pending items are **shared among the remaining auditors**, taking turns. Items they already audited stay credited to them. |
| 6 | An auditor is on leave | **Nothing special.** Their items wait for them. There is no "away" status. To free their queue, deactivate the login (rule 5). |
| 7 | Re-check (an HO-approved element change sends the installation back to audit) | Goes back to the **same auditor**. If that auditor is no longer active, it is assigned like new work. |
| 8 | Who is the Auditor Admin? | **A new role, `AUDITOR_ADMIN`**, for the auditing-agency lead. **One or more** are allowed. |
| 9 | What can the Auditor Admin do with installations? | **View only.** Sees every auditor's queue. Cannot move items and cannot audit. |
| 10 | Who enters element rates? | **Auditors AND the Auditor Admin.** Kwality HO approves, sends back or unlocks, as today. |
| 11 | Payments | **Auditor Admin only** for payment preview and generate (generating locks items as billed). Auditors **lose** preview and generate. Payment history and Excel downloads go to the Auditor Admin and HO, and auditors lose them too. |
| 12 | Performance snapshot | For each auditor, filtered by date range: **counts, speed, daily trend, overruled by HO**. |
| O1 | What "overruled by HO" counts | **Only rejections HO overturned** (auditor rejected, HO approved). Element-change requests HO turned down are **not** counted. |
| O2 | Reports for the Auditor Admin | **Yes, the same reports as Kwality HO, including the cost columns.** |
| O2a | HO analytics dashboards for the Auditor Admin? | **No.** Reports only; the team snapshot is their dashboard. |
| O2b | Email digest (recipients, preview, send-now) | **Auditor Admin cannot see it at all.** Recipients are decided by Kwality HO. |
| O3 | Who sees the team snapshot | **Auditor Admin and Kwality HO** (GIFSY_ADMIN too, for support). Auditors do not. |

### Kept as today (not changed by the answers above)
- **Kwality HO (CLIENT_ADMIN) and GIFSY_ADMIN can still audit any installation from the audit queue.**
  The audit is credited to whoever does it, and the item leaves the assigned auditor's queue.
- Auditors still never see report cost columns. Cost columns become visible to CLIENT_ADMIN,
  GIFSY_ADMIN **and AUDITOR_ADMIN** (O2).
- The HO escalation chain is unchanged: an auditor's REJECT escalates to HO, and HO can approve it
  (overturning the rejection) or reject it (final).

---

## 2. How the system works today (verified in code, 2026-12-08)

- `UserRole` enum (`api/prisma/schema.prisma:61`): GIFSY_ADMIN, CLIENT_ADMIN, ASM, AUDITOR, VENDOR_HO,
  VENDOR_FIELD. There is no limit on how many AUDITOR users a tenant can have.
- **Audit queue** (`api/src/audit-review/audit-review.service.ts` `listQueue`, ~line 88): every
  `Installation` with `status = SUBMITTED` for the tenant, oldest first. It is **one shared queue** and
  is not per auditor.
- **Audit writes** (approve ~l.218, reject ~l.250, reclassify ~l.372) are guarded:
  `where { id, status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' } }`. If two people act at once,
  the second gets a 409.
- **Fields already recorded:** `auditedById`, `auditedAt`, `reclassifyProposedById`,
  `hoReviewStatus`, `hoReviewedById`, `receivedAt`.
- **Installations are created** in `api/src/installation/installation.service.ts` `create()` (~l.76;
  the `tx.installation.create` is at ~l.130). There is **one installation per recce** (`recceId @unique`),
  and there is **no vendor resubmit** of an installation.
- **The only re-check path:** an auditor proposes an element-type change (reclassify), HO approves it
  (`ho-review.service.ts` ~l.260–293), and the installation stays `SUBMITTED` and returns to the audit queue.
- **HO can overturn an auditor:**
  - audit REJECT → HO approve sets `hoReviewStatus = APPROVED` while `status` stays `AUDIT_REJECTED`
    (schema comment l.462–463);
  - auditor's reclassify proposal → HO reject sets `reclassifyStatus = REJECTED`
    (`ho-review.service.ts` ~l.384/411).
- **Permissions**
  - Rates (`element-rates.controller.ts`): enter / edit / submit / upload are `@Roles('AUDITOR')`, and
    the service re-checks `user.role !== 'AUDITOR'` (`element-rates.service.ts:158`).
  - Payments (`payments.controller.ts`): preview / generate are `@Roles('AUDITOR')`, re-checked in the
    service (`payments.service.ts:242`). Summary / history / xlsx are AUDITOR + CLIENT_ADMIN + GIFSY_ADMIN.
- The reports module (`reports.controller.ts`) is CLIENT_ADMIN / GIFSY_ADMIN / VENDOR_HO. **Auditors have
  no report access today.** The only downloads auditors have are payment history and Excel.
- Role lists to extend: `users/dto/create-user.dto.ts`, `users/users.constants.ts` (bulk upload),
  `common/rbac/can.ts`, `users/user-activity.ts` (`SENSITIVE_ROLES`), and on the platform
  `lib/auth-client.ts`, `proxy.ts`, `lib/admin/types.ts`, `app/admin/users/page.tsx`,
  `e2e/support/roles.ts`, `lib/help/content.ts`.

---

## 3. Data model changes (migration `2026121xxxxxxx_multi_auditor`)

```prisma
enum UserRole { ... AUDITOR_ADMIN }  // auditing-agency lead; view-only on queues, runs payments, enters rates

model Installation {
  ...
  assignedAuditorId String?    // the AUDITOR who owns this item in the queue; null = waiting with no auditor
  assignedAt        DateTime?  // when it was (last) assigned — the start of the "speed" clock
  assignedAuditor   User?      @relation("InstallAssignee", fields: [assignedAuditorId], references: [id])
  @@index([clientId, status, assignedAuditorId])
}

/// One row per tenant: whose turn is next in the rotation (rule 3).
model AuditorRotation {
  clientId      String   @id
  lastAuditorId String?  // the auditor who received the most recent item
  updatedAt     DateTime @updatedAt
}
```

- **Rotation order:** active AUDITOR users of the tenant sorted by `createdAt`, then `id`. The next
  auditor is the one after `lastAuditorId`, wrapping round. If `lastAuditorId` is no longer active, start
  from the first auditor after where it would sort.
- **Launch backfill (rule 4)** runs inside the migration SQL. For each client, every `SUBMITTED`
  installation, ordered by `receivedAt`, is dealt in turn (`row_number() % n`) across that client's
  active auditors, and `assignedAt` is set to now. A client with 0 active auditors stays unassigned
  (see §4.6). Prod has 0 installations today, so this mainly matters for staging.
- Every assignment change writes an **audit-log row** (`INSTALLATION_ASSIGNED` / `INSTALLATION_REASSIGNED`,
  with from, to and reason: `NEW`, `REBALANCE_JOIN`, `AUDITOR_LEFT`, `RECHECK`, `LAUNCH`).

---

## 4. The split engine — `api/src/audit-assignment/audit-assignment.service.ts` (new)

Every function runs inside a transaction holding `pg_advisory_xact_lock(hash('audit-assign:' + clientId))`,
so two events for one tenant can never double-assign or skip a turn.

### 4.1 New installation (rules 1, 3)
In `installation.service.ts` `create()`, inside the same transaction as `tx.installation.create`:
`assignNext(tx, clientId)` picks the next active auditor in the rotation, sets `assignedAuditorId` and
`assignedAt`, and moves `AuditorRotation.lastAuditorId` forward. With 0 active auditors, the item is
left unassigned (§4.6).

### 4.2 Auditor joins (rule 2)
Triggered when a user becomes an active AUDITOR: created, re-activated, or role changed into AUDITOR.
This covers both on-screen creation and bulk upload in `users.service.ts`.

`rebalance(tx, clientId)` works as follows:
1. Take every **movable** pending item: `status SUBMITTED`, `reclassifyStatus` not `PENDING` (those are
   with HO), and **not a re-check** (rule 7: re-checks stay with their auditor). Include unassigned items.
2. The target per auditor is total ÷ N. Auditors next in the rotation get the extra items.
3. **Move as few items as possible.** Only auditors above target give items away, and they give their
   **newest** items, because auditors usually work oldest-first. Unassigned items are placed first.

### 4.3 Auditor leaves (rule 5)
Triggered by deactivation or a role change away from AUDITOR. Their `SUBMITTED` items (excluding
reclassify-`PENDING`, which belong to HO for now) are dealt, oldest first, across the remaining active
auditors using the rotation. With nobody left, the items become unassigned (§4.6).

### 4.4 Re-check (rule 7)
In `ho-review.service.ts`, where HO **approves** a reclassify (the installation returns to audit),
reassign to `reclassifyProposedById` if that user is still an active AUDITOR. Otherwise use `assignNext`.
A re-check is marked by having a non-null `reclassifyProposedById` and `reclassifyStatus = APPROVED`.

### 4.5 Auditing and ownership
- `listQueue`: an AUDITOR sees **only** `assignedAuditorId = me`. CLIENT_ADMIN and GIFSY_ADMIN see all,
  with an "Assigned to" column and filter. AUDITOR_ADMIN sees all in read-only mode (§5).
- Approve, reject and reclassify for an AUDITOR add `assignedAuditorId: user.sub` to the guarded
  `where`. If the item moved, the result is **409 "This installation was moved to another auditor —
  refresh your queue."** It must never fail silently.
- CLIENT_ADMIN and GIFSY_ADMIN keep auditing any item, as today.

### 4.6 No active auditors — call it out loudly (no silent pass-through)
Unassigned pending items show as a red banner on the HO dashboard and the Auditor Admin snapshot:
**"N installations are waiting with no auditor assigned — add or re-activate an auditor."** The next
auditor to join picks them up through rebalance (§4.2).

---

## 5. Auditor Admin (`AUDITOR_ADMIN`)

| Area | Auditor Admin | Auditor | HO (CLIENT_ADMIN) |
|---|---|---|---|
| Audit queue | **See all, read-only** (no approve, reject, reclassify or move) | Own items only; audits them | All; can audit any item |
| Element rates | Enter / edit / submit / upload | Enter / edit / submit / upload | Approve / send back / unlock |
| Payment preview + generate | **Yes (only role)** | **No (removed)** | No |
| Payment history / Excel / summary | Yes | **No (removed)** | Yes |
| Team performance snapshot | Yes | No | Yes |
| Reports (all reports HO can open, incl. downloads) | **Yes** (O2) | No | Yes |
| Report cost columns | **Yes** (O2) | No | Yes |

- **User management:** CLIENT_ADMIN and GIFSY_ADMIN can create Auditor Admins on screen and by bulk
  upload. AUDITOR_ADMIN is added to `SENSITIVE_ROLES`, so its creation, role changes and password
  resets appear on the user-activity tab.
- **Login landing:** a new `/auditor-admin` area with tabs **Team**, **Queues**, **Rates** and
  **Payments**. Auditors keep `/audit` but lose the Payments tab.
- **Payments ownership check:** `payments.service.ts:242` changes `role !== 'AUDITOR'` to
  `role !== 'AUDITOR_ADMIN'`. GIFSY_ADMIN still cannot generate.
- **Rates ownership check:** `element-rates.service.ts:158` allows `AUDITOR` **or** `AUDITOR_ADMIN`.

---

## 6. Performance snapshot — `GET /v1/audit/team-stats?from&to` (AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN)

One row per auditor, including deactivated auditors who have activity in the range, shown as "inactive".

| Figure | How it is counted |
|---|---|
| Assigned | installations with `assignedAt` in range and `assignedAuditorId = X` (current owner) |
| Approved / Rejected | `auditedById = X`, `auditedAt` in range, by status |
| Element changes proposed | `reclassifyProposedById = X`, proposed in range |
| Pending now | `assignedAuditorId = X`, `status SUBMITTED` (date range not applied) |
| Average time to decide | mean of `auditedAt − assignedAt` for items X decided in range |
| Oldest pending | age of X's oldest pending item (from `assignedAt`) |
| Daily trend | approved + rejected per day per auditor in range (table + simple bar chart) |
| **Overruled by HO** | rejections HO overturned: `auditedById = X`, `status AUDIT_REJECTED`, `hoReviewStatus APPROVED`, `hoReviewedAt` in range (O1). Turned-down element changes are not counted. |

Visible to AUDITOR_ADMIN, CLIENT_ADMIN and GIFSY_ADMIN (O3). AUDITOR gets 403.

---

## 7. Build steps (TDD — write the failing test first in each step)

| # | Step | Files | Tests first | Hours |
|---|---|---|---|---|
| 1 | Plan doc (this file) | `docs/plans/MULTI-AUDITOR-PLAN.md` | — | 1 ✅ |
| 2 | Schema + migration + launch backfill SQL; `prisma generate` | `schema.prisma`, new migration | backfill deals evenly; 0-auditor client stays unassigned | 1.5 |
| 3 | Split engine: assignNext, rebalance, auditorLeft, recheck, advisory lock; hooks in installation create, users create/update/deactivate/bulk, HO reclassify-approve | new `audit-assignment/`, `installation.service.ts`, `users.service.ts`, `ho-review.service.ts` | 100/4 = 25 each; 10/4 = 3,3,2,2 then next batch starts at the 2s; join rebalance moves the fewest, newest items; leave shares out; re-check goes to the same auditor, or a new one if inactive; re-checks are never moved by rebalance; 2 concurrent creates never take the same turn | 4 |
| 4 | Own-queue filter + 409 "moved" guard; HO "Assigned to" column/filter | `audit-review.service.ts`, `/audit` page | auditor sees only own items; acting on a moved item gets 409 with the message; HO can still audit any item | 1.5 |
| 5 | AUDITOR_ADMIN role: enum everywhere, user create + bulk upload, rbac, sensitive roles, login landing, `/auditor-admin` read-only Queues | role lists in §2, platform area | every role-list test; Auditor Admin gets 403 on approve/reject/reclassify | 3 |
| 6 | Permission moves: payments to AUDITOR_ADMIN only; rates to AUDITOR + AUDITOR_ADMIN; auditors lose the Payments tab | `payments.*`, `element-rates.*`, `/audit/layout.tsx` | AUDITOR gets 403 on preview/generate/history/xlsx; AUDITOR_ADMIN gets 200; GIFSY_ADMIN cannot generate; both roles can enter rates | 2 |
| 6b | Reports for AUDITOR_ADMIN incl. cost columns (O2): add the role to `reports.controller.ts` (class + method `@Roles`), the cost-visibility helpers (`outlet-execution.helper.ts:241`, `reports.service.ts:1271`, `payments/element-cost.loader.ts:193`), and the platform reports nav | reports + platform | AUDITOR_ADMIN gets 200 with cost columns; AUDITOR still 403; VENDOR_HO still has no costs | 1.5 |
| 7 | Team snapshot API + screen, plus the no-auditor banner | new endpoint, `/auditor-admin` Team tab, HO dashboard | each figure in §6 on fixed fixtures (dates relative to now) | 4 |
| 8 | Full gates: api + platform tests, type-check, build (one suite at a time) | — | — | 2 |
| 9 | Local runtime check signed in as each role: 4 auditors, Auditor Admin, HO; join, leave and re-check scenarios; a 409 on a moved item | scratchpad E2E | evidence: responses + screenshots | 2 |
| 10 | Independent audit: **dual** (payment permissions = money path) + UI/UX lane | sub-agents | fix every confirmed finding | 3 |
| 11 | Docs: ARCHITECTURE, ENVIRONMENTS, Help & Guides (Auditor Admin workflow), training video | docs, `lib/help/content.ts`, `training-videos/` | — | 2 |
| 12 | Staging release + signed-in check with a test Auditor Admin — **owner OK first** | — | — | 1.5 |
| 13 | Prod release — **owner OK first**, backup first | — | — | 1 |
| | **Total** | | | **≈ 30 h** (1 done) |

---

## 8. Things that could go wrong, and how the plan handles them

- **Item moves while an auditor has it open:** the guarded write returns 409 with a plain message (§4.5).
- **Two installations submitted at the same moment:** the per-tenant advisory lock keeps turns exact.
- **Bulk upload creates 5 auditors at once:** one rebalance runs after the whole batch, not 5 in a row.
- **All auditors deactivated:** items become unassigned and the red banner shows (§4.6). Nothing is lost.
- **An auditor is on leave for weeks:** their items wait (owner rule 6). The only release is
  deactivation. This is documented in the Help guide so the Auditor Admin knows.
- **Speed figure after a rebalance:** `assignedAt` resets when an item moves, so the receiving auditor
  isn't charged for time it spent with someone else.

## 9. Open questions for the owner

None. O1–O3 were answered on 2026-12-08 (see §1). The defaults in §4 (rebalance moves the fewest,
newest items; no-auditor banner; 409 "moved" message; HO can still audit) were listed to the owner.
