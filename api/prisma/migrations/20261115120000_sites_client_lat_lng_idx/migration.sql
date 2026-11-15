-- CreateIndex: the field Nearby map's query (GET /v1/sites?near=<lat>,<lng>&radiusKm=<r>) prefilters
-- outlets with a lat/lng BOUNDING BOX inside the tenant: "clientId" = $1 AND lat BETWEEN … AND lng
-- BETWEEN … . This composite lets Postgres range-scan lat within the tenant and test lng from the index
-- (rows with NULL lat/lng never match a range and sit outside the scanned range). Additive only; no data
-- change. Name matches Prisma's default for @@index([clientId, lat, lng]) so `migrate diff` stays clean.
CREATE INDEX "sites_clientId_lat_lng_idx" ON "sites"("clientId", "lat", "lng");
