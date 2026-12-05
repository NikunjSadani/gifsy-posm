-- Element costs, rate approval & payment reports — ADDITIVE ONLY. docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §4.
-- New: 3 enums, 4 tables, and ONE nullable column + index + FK on an existing table:
--   element_rates         — per vendor × state(key) × element-type rate; DRAFT → SUBMITTED → APPROVED.
--                           "approvedUnit" is set only on approve, with "approvedPaise"/"approvedVersion".
--   element_rate_events   — immutable rate history (who / when / from → to paise / reason).
--   payment_reports       — one FINAL generated report per row; per-tenant sequence (clientId, number).
--   payment_report_lines  — one PAID installed element; "installPosmId" UNIQUE = never paid twice.
--   installations."vendorId" (nullable, FK vendors RESTRICT, indexed) — the INSTALLING vendor frozen at
--                           submit (payments are attributed to it). Back-filled below.
-- No existing column / index / constraint is altered or dropped. Money is integer paise (BIGINT);
-- quantities DECIMAL(12,2). FKs are RESTRICT (sites are only soft-deleted in the app; the e2e fixture
-- cleanup script deletes payment rows + rates first).

-- CreateEnum
CREATE TYPE "ElementRateUnit" AS ENUM ('SQFT', 'PIECE');

-- CreateEnum
CREATE TYPE "ElementRateStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED');

-- CreateEnum
CREATE TYPE "ElementRateAction" AS ENUM ('CREATED', 'EDITED', 'SUBMITTED', 'APPROVED', 'SENT_BACK', 'UNLOCKED', 'UPLOADED');

-- AlterTable
ALTER TABLE "installations" ADD COLUMN     "vendorId" TEXT;

-- CreateTable
CREATE TABLE "element_rates" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "stateKey" TEXT NOT NULL,
    "stateLabel" TEXT NOT NULL,
    "posmTypeId" TEXT NOT NULL,
    "unit" "ElementRateUnit" NOT NULL,
    "draftPaise" BIGINT,
    "approvedPaise" BIGINT,
    "approvedUnit" "ElementRateUnit",
    "approvedVersion" INTEGER NOT NULL DEFAULT 0,
    "status" "ElementRateStatus" NOT NULL DEFAULT 'DRAFT',
    "submittedById" TEXT,
    "submittedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "element_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "element_rate_events" (
    "id" TEXT NOT NULL,
    "rateId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "action" "ElementRateAction" NOT NULL,
    "fromPaise" BIGINT,
    "toPaise" BIGINT,
    "reason" TEXT,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "element_rate_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_reports" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "vendorIds" TEXT[],
    "lineCount" INTEGER NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "heldCount" INTEGER NOT NULL,
    "heldItems" JSONB NOT NULL DEFAULT '[]',
    "generatedById" TEXT NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_report_lines" (
    "id" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "installPosmId" TEXT NOT NULL,
    "installationId" TEXT NOT NULL,
    "recceId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "stateLabel" TEXT NOT NULL,
    "posmTypeId" TEXT NOT NULL,
    "elementName" TEXT NOT NULL,
    "unit" "ElementRateUnit" NOT NULL,
    "qty" DECIMAL(12,2) NOT NULL,
    "ratePaise" BIGINT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "rateId" TEXT NOT NULL,
    "rateVersion" INTEGER NOT NULL,
    "slotNo" INTEGER NOT NULL,
    "outletCode" TEXT NOT NULL,
    "outletName" TEXT NOT NULL,
    "vendorCode" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL,
    "elementCode" TEXT NOT NULL,
    "vendorNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_report_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "element_rates_clientId_status_idx" ON "element_rates"("clientId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "element_rates_clientId_vendorId_stateKey_posmTypeId_key" ON "element_rates"("clientId", "vendorId", "stateKey", "posmTypeId");

-- CreateIndex
CREATE INDEX "element_rate_events_rateId_createdAt_idx" ON "element_rate_events"("rateId", "createdAt");

-- CreateIndex
CREATE INDEX "element_rate_events_clientId_idx" ON "element_rate_events"("clientId");

-- CreateIndex
CREATE INDEX "payment_reports_clientId_generatedAt_idx" ON "payment_reports"("clientId", "generatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "payment_reports_clientId_number_key" ON "payment_reports"("clientId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "payment_report_lines_installPosmId_key" ON "payment_report_lines"("installPosmId");

-- CreateIndex
CREATE INDEX "payment_report_lines_reportId_idx" ON "payment_report_lines"("reportId");

-- CreateIndex
CREATE INDEX "payment_report_lines_clientId_vendorId_idx" ON "payment_report_lines"("clientId", "vendorId");

-- CreateIndex
CREATE INDEX "installations_vendorId_idx" ON "installations"("vendorId");

-- AddForeignKey
ALTER TABLE "installations" ADD CONSTRAINT "installations_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_posmTypeId_fkey" FOREIGN KEY ("posmTypeId") REFERENCES "posm_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rates" ADD CONSTRAINT "element_rates_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rate_events" ADD CONSTRAINT "element_rate_events_rateId_fkey" FOREIGN KEY ("rateId") REFERENCES "element_rates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "element_rate_events" ADD CONSTRAINT "element_rate_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_reports" ADD CONSTRAINT "payment_reports_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_reports" ADD CONSTRAINT "payment_reports_generatedById_fkey" FOREIGN KEY ("generatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_report_lines" ADD CONSTRAINT "payment_report_lines_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "payment_reports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_report_lines" ADD CONSTRAINT "payment_report_lines_installPosmId_fkey" FOREIGN KEY ("installPosmId") REFERENCES "install_posms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_report_lines" ADD CONSTRAINT "payment_report_lines_rateId_fkey" FOREIGN KEY ("rateId") REFERENCES "element_rates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_report_lines" ADD CONSTRAINT "payment_report_lines_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_report_lines" ADD CONSTRAINT "payment_report_lines_posmTypeId_fkey" FOREIGN KEY ("posmTypeId") REFERENCES "posm_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Back-fill (BEST EFFORT): existing installations get the submitter's vendor AS OF THIS MIGRATION —
-- the vendor at the original submit time was never recorded. Correct unless a field user was moved to
-- another vendor between installing and this migration. A submitter with no vendor stays NULL (payments
-- then fall back to the submitter's current vendor → the outlet's vendor, flagged). New installations
-- set it at submit (installation.service create). Tenant-safe: the user row is joined by id and must be
-- in the SAME tenant as the installation.
UPDATE "installations" AS i
SET "vendorId" = u."vendorId"
FROM "users" AS u
WHERE u."id" = i."submittedById"
  AND u."clientId" = i."clientId"
  AND u."vendorId" IS NOT NULL
  AND i."vendorId" IS NULL;
