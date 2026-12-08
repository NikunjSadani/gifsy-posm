-- Multi-auditor workload split + Auditor Admin — ADDITIVE ONLY. docs/plans/MULTI-AUDITOR-PLAN.md §3.
-- New: enum value UserRole.AUDITOR_ADMIN; installations."assignedAuditorId" + "assignedAt" (nullable,
-- FK users SET NULL, indexed); table auditor_rotations (one row per tenant: whose turn is next).
-- Launch backfill (owner rule 4): every SUBMITTED installation is dealt in turn, oldest first, across
-- that tenant's ACTIVE auditors (re-checks / items with HO go back to their proposing auditor when still
-- active), each logged with reason LAUNCH. A tenant with 0 active auditors stays unassigned (banner).
-- No existing column / index / constraint is altered or dropped.

-- AlterEnum (the new value is not USED in this migration, so it is safe inside the transaction)
ALTER TYPE "UserRole" ADD VALUE 'AUDITOR_ADMIN';

-- AlterTable
ALTER TABLE "installations" ADD COLUMN "assignedAuditorId" TEXT,
ADD COLUMN "assignedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "auditor_rotations" (
    "clientId" TEXT NOT NULL,
    "lastAuditorId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auditor_rotations_pkey" PRIMARY KEY ("clientId")
);

-- CreateIndex
CREATE INDEX "installations_clientId_status_assignedAuditorId_idx" ON "installations"("clientId", "status", "assignedAuditorId");

-- AddForeignKey
ALTER TABLE "installations" ADD CONSTRAINT "installations_assignedAuditorId_fkey" FOREIGN KEY ("assignedAuditorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auditor_rotations" ADD CONSTRAINT "auditor_rotations_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Launch backfill — ONE statement (data-modifying CTEs share the same snapshot):
--  1. pinned: a re-check (reclassifyProposedById set AND reclassifyStatus APPROVED) or an item with HO
--     (reclassifyStatus PENDING) goes to its proposer when that user is an ACTIVE AUDITOR of the same
--     client (rule 7 — the auditor who proposed the change sees it again);
--  2. every other SUBMITTED item is dealt in turn, oldest first (receivedAt, id), across that client's
--     active auditors (rotation order createdAt, id) — pinned items do not take a turn;
--  3. one audit-log row per backfilled item (action UPDATE, entityType INSTALLATION, metadata
--     {clientId, event INSTALLATION_ASSIGNED, from null, to, reason LAUNCH}, actor null = system) —
--     the same shape the engine writes; id = 'launch_' || installation id (deterministic, unique);
--  4. auditor_rotations.lastAuditorId = the auditor who received the LAST dealt-in-turn item, so new
--     work continues the rotation (a client with only pinned items gets no row → rotation starts at 0).
WITH auditors AS (
  SELECT "id", "clientId",
         (ROW_NUMBER() OVER (PARTITION BY "clientId" ORDER BY "createdAt", "id") - 1) AS pos,
         COUNT(*) OVER (PARTITION BY "clientId") AS n
  FROM "users"
  WHERE "role" = 'AUDITOR' AND "isActive" = true
),
pinned AS (
  SELECT i."id" AS install_id, a."id" AS auditor_id
  FROM "installations" i
  JOIN auditors a ON a."id" = i."reclassifyProposedById" AND a."clientId" = i."clientId"
  WHERE i."status" = 'SUBMITTED' AND i."assignedAuditorId" IS NULL
    AND (i."reclassifyStatus" = 'PENDING'
         OR (i."reclassifyStatus" = 'APPROVED' AND i."reclassifyProposedById" IS NOT NULL))
),
pending AS (
  SELECT i."id", i."clientId",
         (ROW_NUMBER() OVER (PARTITION BY i."clientId" ORDER BY i."receivedAt", i."id") - 1) AS rn
  FROM "installations" i
  WHERE i."status" = 'SUBMITTED' AND i."assignedAuditorId" IS NULL
    AND NOT EXISTS (SELECT 1 FROM pinned pn WHERE pn.install_id = i."id")
),
dealt AS (
  SELECT pn.install_id, pn.auditor_id, false AS in_turn, NULL::bigint AS rn, NULL::text AS client_id
  FROM pinned pn
  UNION ALL
  SELECT p."id", a."id", true, p.rn, p."clientId"
  FROM pending p
  JOIN auditors a ON a."clientId" = p."clientId" AND a.pos = p.rn % a.n
),
assigned AS (
  UPDATE "installations" i
  SET "assignedAuditorId" = d.auditor_id, "assignedAt" = CURRENT_TIMESTAMP
  FROM dealt d
  WHERE i."id" = d.install_id
  RETURNING i."id", i."clientId", i."assignedAuditorId"
),
logged AS (
  INSERT INTO "audit_logs" ("id", "actorId", "action", "entityType", "entityId", "oldValues", "newValues", "metadata", "createdAt")
  SELECT 'launch_' || s."id", NULL, 'UPDATE'::"AuditAction", 'INSTALLATION', s."id",
         jsonb_build_object('assignedAuditorId', NULL::text),
         jsonb_build_object('assignedAuditorId', s."assignedAuditorId"),
         jsonb_build_object(
           'clientId', s."clientId",
           'event', 'INSTALLATION_ASSIGNED',
           'from', NULL::text,
           'to', s."assignedAuditorId",
           'reason', 'LAUNCH'
         ),
         CURRENT_TIMESTAMP
  FROM assigned s
  RETURNING 1
)
INSERT INTO "auditor_rotations" ("clientId", "lastAuditorId", "updatedAt")
SELECT DISTINCT ON (d.client_id) d.client_id, d.auditor_id, CURRENT_TIMESTAMP
FROM dealt d
WHERE d.in_turn
ORDER BY d.client_id, d.rn DESC;
