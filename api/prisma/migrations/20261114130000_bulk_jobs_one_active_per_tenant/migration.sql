-- One ACTIVE (QUEUED/RUNNING) outlet bulk job per TENANT, across BOTH kinds — an outlet upload and a
-- bulk deactivation must never run concurrently for the same tenant (audit 2026-11-14). Replaces the
-- per-(clientId, kind) partial unique index from 20261114120000_bulk_jobs. A P2002 on it maps to the
-- 409 "… is already in progress". Prisma can't model a partial unique index (documented on BulkJob).
-- Safe on existing data: the old index already allowed at most one active job per kind, and any
-- tenant with an active upload AND an active deactivation at apply time would fail this CREATE —
-- check first: SELECT "clientId" FROM bulk_jobs WHERE status IN ('QUEUED','RUNNING') GROUP BY 1 HAVING count(*) > 1;

-- DropIndex
DROP INDEX IF EXISTS "bulk_jobs_one_active_per_kind";

-- CreateIndex
CREATE UNIQUE INDEX "bulk_jobs_one_active_per_tenant" ON "bulk_jobs"("clientId")
    WHERE "status" IN ('QUEUED', 'RUNNING');
