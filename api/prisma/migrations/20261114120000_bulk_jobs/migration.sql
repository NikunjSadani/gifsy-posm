-- Background bulk jobs (outlet bulk upload / bulk deactivate) — ADDITIVE ONLY.
-- docs/plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md

-- CreateEnum
CREATE TYPE "BulkJobKind" AS ENUM ('SITE_UPLOAD', 'SITE_DEACTIVATE');

-- CreateEnum
CREATE TYPE "BulkJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "bulk_jobs" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "kind" "BulkJobKind" NOT NULL,
    "status" "BulkJobStatus" NOT NULL DEFAULT 'QUEUED',
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "processedRows" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "resultKey" TEXT,
    "errorMessage" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "bulk_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bulk_jobs_clientId_kind_status_idx" ON "bulk_jobs"("clientId", "kind", "status");

-- CreateIndex
CREATE INDEX "bulk_jobs_clientId_createdAt_idx" ON "bulk_jobs"("clientId", "createdAt");

-- One ACTIVE (QUEUED/RUNNING) job per tenant per kind — closes the check-then-insert race between two
-- concurrent uploads (its P2002 is mapped to the 409 "already in progress"). Prisma can't model a
-- partial unique index, so it lives here (documented on the BulkJob model).
CREATE UNIQUE INDEX "bulk_jobs_one_active_per_kind" ON "bulk_jobs"("clientId", "kind")
    WHERE "status" IN ('QUEUED', 'RUNNING');

-- AddForeignKey
ALTER TABLE "bulk_jobs" ADD CONSTRAINT "bulk_jobs_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
