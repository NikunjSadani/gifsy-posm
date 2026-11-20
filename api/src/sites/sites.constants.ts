/**
 * Site bulk-upload column contract.
 *
 * The template is a single-sheet .xlsx whose first row is these headers (matched
 * case-INSENSITIVELY on ingest — a user may re-type "Code" / "CODE"). Data rows
 * start at spreadsheet row 2, so a row at zero-based index `i` reports as row
 * `i + 2` in the rejection report.
 *
 * REQUIRED: `code`, `name`. Everything else is optional; `vendor_code` and
 * `asm_email` are RESOLVED to a Vendor / ASM User inside the caller's tenant
 * (an unknown value is a per-row error, never a silent null). `gsb_allowed` is a
 * Yes/No flag (the per-outlet GSB element allow-list). The outlet `phone` field is
 * NOT part of this template — it stays on the schema / admin form / lookup only.
 */
export const SITE_UPLOAD_HEADERS = [
  'code',
  'name',
  'lat',
  'lng',
  'region',
  'state',
  'cluster',
  'town',
  'rs_code',
  'rs_name',
  'asm_id',
  'beat_name',
  'channel',
  'address',
  'pincode',
  'vendor_code',
  'asm_email',
  'gsb_allowed',
  'status',
] as const;

/** Columns whose presence is asserted before any row is processed. */
export const SITE_UPLOAD_REQUIRED_HEADERS = ['code', 'name'] as const;

/**
 * Header row of the base64 SUCCESS report returned by a bulk upload — the rows that were
 * imported, each labelled `Created` (the code did not exist in the tenant before this batch)
 * or `Updated` (an existing code). Lets an admin confirm exactly what the upload changed.
 * `beat_name` / `address` / `pincode` are the values AS SAVED — on an Updated row a blank cell keeps
 * the stored value, so the report shows that stored value (read back from the UPDATE), not the blank.
 */
export const SITE_SUCCESS_HEADERS = ['code', 'name', 'beat_name', 'address', 'pincode', 'action'] as const;

/**
 * Bulk-DEACTIVATE column contract. A single-sheet .xlsx whose ONLY required column is `code`
 * (matched case-INSENSITIVELY on ingest). Each code is resolved to a Site in the caller's tenant
 * and, if ACTIVE, deactivated via the same soft-delete the single endpoint uses.
 */
export const SITE_DEACTIVATE_HEADERS = ['code'] as const;
export const SITE_DEACTIVATE_REQUIRED_HEADERS = ['code'] as const;

/** Header row of the bulk-deactivate rejection report (bad / missing / unknown codes + reason). */
export const SITE_DEACTIVATE_ERROR_HEADERS = ['row_number', 'code', 'error_remarks'] as const;

/**
 * Header row of the bulk-deactivate SUCCESS report — the codes acted on, each labelled
 * `Deactivated` (was ACTIVE, now INACTIVE) or `Already inactive` (a no-op success), with the
 * outlet's current `beat_name` / `address` / `pincode`.
 */
export const SITE_DEACTIVATE_SUCCESS_HEADERS = ['code', 'name', 'beat_name', 'address', 'pincode', 'action'] as const;

/**
 * Nearby query (`GET /v1/sites?near=<lat>,<lng>&radiusKm=<r>`) — the field Nearby map loads ONLY
 * the outlets around the rep (one request) instead of draining the whole fleet page by page.
 * Default radius 2 km (owner 2026-11-15; the map's radius chips offer 1 / 2 / 5 / 10 / 25 / 50 km —
 * 25 + 50 added 2026-11-20); bounds 0.1–50 km; at most 500 rows returned (nearest first) with
 * `truncated: true` when more outlets fall inside the radius. Each row carries the work flags the
 * map's tabs need (recceToDo, readyToInstall).
 */
export const NEARBY_DEFAULT_RADIUS_KM = 2;
export const NEARBY_MIN_RADIUS_KM = 0.1;
export const NEARBY_MAX_RADIUS_KM = 50;
export const NEARBY_MAX_RESULTS = 500;
/**
 * Most CANDIDATE rows (id + lat + lng only) one nearby box read may pull from the DB. A 50 km box in a
 * dense area — or an un-assumed platform-wide admin — could otherwise read tens of thousands of rows.
 * When a read hits it, the circle is shrunk (area halved, up to NEARBY_CANDIDATE_SHRINK_STEPS times) so
 * the nearest outlets stay exact, and the response says `candidatesCapped` / `truncated`.
 */
export const NEARBY_MAX_CANDIDATES = 20_000;
export const NEARBY_CANDIDATE_SHRINK_STEPS = 4;
/**
 * Upper bound on the caller's OWN ready-to-install / re-capture recces read for the nearby priority
 * set (submitter-scoped, so normally tiny) — defence-in-depth so that read is never unbounded.
 */
export const NEARBY_MAX_OWN_WORK = 5_000;

/**
 * Header row of the base64 rejection report returned by a bulk upload. Mirrors the
 * source columns (so a user can fix in place) plus `row_number` and `error_remarks`.
 */
export const SITE_ERROR_HEADERS = [
  'row_number',
  'code',
  'name',
  'lat',
  'lng',
  'region',
  'state',
  'cluster',
  'town',
  'rs_code',
  'rs_name',
  'asm_id',
  'beat_name',
  'channel',
  'address',
  'pincode',
  'vendor_code',
  'asm_email',
  'gsb_allowed',
  'status',
  'error_remarks',
] as const;
