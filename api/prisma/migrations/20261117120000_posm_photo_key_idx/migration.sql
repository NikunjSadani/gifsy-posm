-- CreateIndex: expression indexes on the evidence photo's object key inside the `photo` JSON
-- (MediaValue {key, geo?}). GET /v1/media/view resolves a photo key → its owning ReccePosm /
-- InstallPosm on EVERY view (vendor-fleet check + watermark caption, which is also the derived-
-- rendition cache key). Those lookups had no usable index and seq-scanned both tables per thumbnail.
--
-- The app queries them with raw SQL `WHERE "photo"->>'key' = $1` (PosmMediaService.findEvidencePhoto)
-- because Prisma's JSON-path filter compiles to `(photo #> ARRAY[$1]::text[])::jsonb = $2`, which no
-- expression index can serve (parameterised path). Verified with EXPLAIN on the local DB: index scan
-- for the `->>` form, incl. under a forced generic plan; the Prisma form stays a seq scan.
--
-- Additive only; no data change. Non-unique (a key is normally owned by one row, but nothing
-- enforces that and the lookups use LIMIT 1). Prisma can't model expression indexes, so they are
-- absent from schema.prisma — a generated migration that emits `DROP INDEX` for them MUST be edited
-- before commit (see docs/ARCHITECTURE.md §13, hand-written indexes).
CREATE INDEX IF NOT EXISTS "recce_posms_photo_key_idx" ON "recce_posms" (("photo"->>'key'));
CREATE INDEX IF NOT EXISTS "install_posms_photo_key_idx" ON "install_posms" (("photo"->>'key'));
