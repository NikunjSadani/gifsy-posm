-- CreateIndex: installations had NO index leading with "siteId" (only the unique "recceId"), so every
-- per-outlet installs lookup (the admin map's pin detail GET /v1/analytics/geo/site/:id, Prisma nested
-- `site.installs` selects, and the sites → installations ON DELETE CASCADE) seq-scanned the table.
-- Additive only; no data change. Name matches Prisma's default for @@index([siteId]) so `migrate diff`
-- stays clean. (The geo map aggregate itself hash-joins and does not depend on it.)
CREATE INDEX "installations_siteId_idx" ON "installations"("siteId");
