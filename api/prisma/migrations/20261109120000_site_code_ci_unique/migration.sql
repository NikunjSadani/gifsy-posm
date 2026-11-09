-- CreateIndex: Outlet IDs (sites.code) are unique per tenant CASE-INSENSITIVELY — `k1` and `K1` are
-- the same outlet. A functional unique index on lower("code"); Prisma can't express it in the schema
-- block, so it is declared here (and documented on the Site model). The existing case-sensitive
-- "sites_clientId_code_key" unique is kept (Prisma's @@unique / the clientId_code upsert key).
-- Stored codes are NOT rewritten. Pre-checked 2026-11-09: staging + prod hold ZERO codes that differ
-- only by case (and none with leading/trailing spaces), so this applies cleanly; if it ever fails on
-- another DB, resolve the case-duplicate outlets first.
CREATE UNIQUE INDEX "sites_clientId_code_ci_key" ON "sites"("clientId", lower("code"));
