-- Data normalisation (no schema change): an OPTIONAL nullable outlet text field that is blank ('' or
-- spaces only) becomes NULL. The admin Edit Outlet form sent a trimmed '' for a cleared optional field
-- and SitesService.update stored it verbatim, so the Recce Report's `nulls: 'last'` sort (and any
-- "is set" check) put those '' rows FIRST in ascending order. SitesService create/update now store
-- NULL for blanks (blankToNull), like the bulk upload engine and the manual-recce outlet create.
--
-- Columns: the nullable String fields that are optional on every write path. Untouched: "code" and
-- "name" (required, non-null) and "rsCode"/"beatName" (mandatory for an outlet; never blankable on
-- edit). Non-blank values are left exactly as stored (no trimming). "updatedAt" is NOT bumped — this
-- is a representation fix, not an edit. Idempotent: re-running matches no rows.
UPDATE "sites" SET
  "phone"     = CASE WHEN btrim("phone")     = '' THEN NULL ELSE "phone"     END,
  "region"    = CASE WHEN btrim("region")    = '' THEN NULL ELSE "region"    END,
  "state"     = CASE WHEN btrim("state")     = '' THEN NULL ELSE "state"     END,
  "cluster"   = CASE WHEN btrim("cluster")   = '' THEN NULL ELSE "cluster"   END,
  "town"      = CASE WHEN btrim("town")      = '' THEN NULL ELSE "town"      END,
  "rsName"    = CASE WHEN btrim("rsName")    = '' THEN NULL ELSE "rsName"    END,
  "asmIdCode" = CASE WHEN btrim("asmIdCode") = '' THEN NULL ELSE "asmIdCode" END,
  "channel"   = CASE WHEN btrim("channel")   = '' THEN NULL ELSE "channel"   END,
  "address"   = CASE WHEN btrim("address")   = '' THEN NULL ELSE "address"   END,
  "pincode"   = CASE WHEN btrim("pincode")   = '' THEN NULL ELSE "pincode"   END
WHERE btrim("phone") = '' OR btrim("region") = '' OR btrim("state") = '' OR btrim("cluster") = ''
   OR btrim("town") = '' OR btrim("rsName") = '' OR btrim("asmIdCode") = '' OR btrim("channel") = ''
   OR btrim("address") = '' OR btrim("pincode") = '';
