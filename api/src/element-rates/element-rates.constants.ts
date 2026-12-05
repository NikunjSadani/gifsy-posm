/**
 * Element-rate Excel upload contract (plan D7). A single-sheet .xlsx whose first row holds these
 * headers (matched case-INSENSITIVELY, trimmed). Every data row becomes / overwrites a DRAFT rate;
 * a row whose rate is SUBMITTED or APPROVED (locked) is REJECTED in the error report.
 *   vendor_code   — Vendor.code (case-insensitive), must exist in the tenant
 *   state         — the outlet state the rate applies to (matched ignoring case + spaces)
 *   element_code  — PosmType.code (case-insensitive), must exist in the tenant
 *   unit          — optional check: "sqft" (size-measured element) or "piece" (unit element); blank =
 *                   taken from the element type; a mismatch is a row error
 *   rate          — rupees, > 0, ≤ 2 decimals, ≤ 10,00,000 (a leading ₹ / commas are tolerated)
 */
export const RATE_UPLOAD_HEADERS = ['vendor_code', 'state', 'element_code', 'unit', 'rate'] as const;
/** `unit` may be blank, so it is not required to be present as a column either. */
export const RATE_UPLOAD_REQUIRED_HEADERS = ['vendor_code', 'state', 'element_code', 'rate'] as const;

export const RATE_UPLOAD_ERROR_HEADERS = [
  'row_number', 'vendor_code', 'state', 'element_code', 'unit', 'rate', 'error_remarks',
] as const;
export const RATE_UPLOAD_SUCCESS_HEADERS = [
  'row_number', 'vendor_code', 'state', 'element_code', 'unit', 'rate', 'action', 'warning',
] as const;

export const MAX_RATE_UPLOAD_ROWS = 5000;
/** Hard safety cap on a sheet's recorded extent (formatted rows included) — far above any real file. */
export const MAX_RATE_SHEET_EXTENT_ROWS = 200_000;
export const MAX_RATE_UPLOAD_BYTES = 5 * 1024 * 1024;
