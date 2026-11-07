-- AlterTable
ALTER TABLE "install_posms" ADD COLUMN     "proposedPosmTypeId" TEXT;

-- AlterTable
ALTER TABLE "installations" ADD COLUMN     "reclassifyProposedById" TEXT,
ADD COLUMN     "reclassifyStatus" "HoReviewStatus" NOT NULL DEFAULT 'NONE';

-- AlterTable
ALTER TABLE "sites" ADD COLUMN     "asmIdCode" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "asmIdCode" TEXT;

-- CreateIndex
CREATE INDEX "installations_clientId_reclassifyStatus_idx" ON "installations"("clientId", "reclassifyStatus");

-- AddForeignKey
ALTER TABLE "installations" ADD CONSTRAINT "installations_reclassifyProposedById_fkey" FOREIGN KEY ("reclassifyProposedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "install_posms" ADD CONSTRAINT "install_posms_proposedPosmTypeId_fkey" FOREIGN KEY ("proposedPosmTypeId") REFERENCES "posm_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
