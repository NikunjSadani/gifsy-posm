/**
 * outlet-execution.helper.ts — the PURE column contract + row builder for the Outlet Execution
 * Report. No Nest/Prisma imports so it is trivially unit-testable; the service loads the Sites with
 * the right includes and hands each one here.
 *
 * COLUMN OVERHAUL (2026-11-06): the report is now ONE fixed 57-column layout (the owner's
 * `Book3` contract, + Beat Name / Address / Pincode added 2026-11-18; 2026-11-23 the 4 per-element
 * Recce/Installation ID columns (internal row ids) were replaced by "Recce Done By" + "Installation
 * Done By" (the submitter's vendor employee ID) — see docs/plans/REPORT-COLUMNS-AND-AUDIT-RECLASSIFY-PLAN.md §2). The same
 * builder feeds the admin xlsx, the vendor-HO xlsx (fleet-scoped, same endpoint), the analytics
 * drill-down xlsx (which delegates here) AND the ASM approval-queue records export. There is no
 * longer a separate "recce" vs "installed" column set — every row carries both the recce columns
 * and the installation columns, blank when that stage has not happened.
 *
 * A row's `cells` is a map keyed by the column `key`; each cell is a small discriminated union
 * ({@link Cell}) so the FE can render text, a toned status chip, or a tappable photo (with its
 * geotag) without re-deriving anything. One ROW PER RECCE (unchanged grain):
 *   - an app-only outlet (1 app recce)       → 1 row;
 *   - an outlet with 1 app + N manual recces → 1 + N rows (outlet-identity cells repeat; each row's
 *                                                element + status cells are THAT recce's own facts);
 *   - an outlet with NO recce yet            → still 1 row (a neutral "Not started" recce status).
 *
 * Column ORDER is the order of {@link CURATED_COLUMNS}; the FE reads that array for the header.
 */

// The ONE install-outcome predicate (pure function; its module's Prisma import is only for the where forms).
import { isInstallHoOverruled } from '../common/install-outcome';
import { reportOutletCode } from '../common/provisional-code';

// ── Column + cell contract (authoritative — the FE builds to this verbatim) ────────────────────

/**
 * PAGING (owner decision 2026-11-23, "page by recce row"): the screen pages by REPORT ROW (50 rows per
 * page; `total` = row count, `totalOutlets` = distinct outlets) and every non-photo column is
 * click-to-sortable, sorted exactly across all pages — see the service's outletExecution.
 */

/** The display group a column belongs to (drives the FE's grouped header). */
export type ColumnGroup =
  | 'outlet'
  | 'location'
  | 'profile'
  | 'element1'
  | 'element2'
  | 'install'
  | 'overall'
  | 'audit'
  /** Element cost / payment columns — ONLY for CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN callers. */
  | 'cost';

/** The report variant (the screen's All | Recce | Installed toggle). Every value resolves to the SAME
 *  full column layout (see {@link columnsForMode}); the mode only decides WHICH outlets/rows are listed
 *  (see {@link buildOutletExecutionRows} + the service's Site `where`):
 *   - `all`       — every outlet, one row per recce, plus a "Not started" row for a no-recce outlet
 *                   (the default; the pre-2026-11-18 "recce" behaviour);
 *   - `recce`     — only outlets with at least one recce; only actual recce rows (no "Not started");
 *   - `installed` — only outlets with at least one installed recce; only recces with an installation. */
export type ReportMode = 'all' | 'recce' | 'installed';

/** Every accepted report mode (the DTO's `@IsIn` list). */
export const REPORT_MODES: readonly ReportMode[] = ['all', 'recce', 'installed'];

/**
 * The OUTLET-LEVEL report columns — each backed 1:1 by a Site field (or the vendor relation's name),
 * so the service sorts them with a fixed Prisma `orderBy` (fast, DB-side). Every OTHER sortable column
 * (recce / element / install / approval / audit / remarks …) is a per-ROW fact and is sorted by the
 * service's row sort-key pass instead (see {@link cellSortValue}). Both paths page by REPORT ROW.
 */
export const OUTLET_SORT_KEYS = [
  'region',
  'state',
  'cluster',
  'asmId',
  'rsCode',
  'rsName',
  'outletCode',
  'outletName',
  'beatName',
  'outletStatus',
  'address',
  'pincode',
  'lat',
  'lng',
  'outletUploadDate',
  'vendor',
] as const;
export type OutletSortKey = (typeof OUTLET_SORT_KEYS)[number];

/** The 4 PHOTO columns (their cells are `t: 'photo'`) — the only columns that are NOT sortable. */
export const PHOTO_COLUMN_KEYS = ['el1RecceImage', 'el2RecceImage', 'el1InstallImage', 'el2InstallImage'] as const;

/** A click-to-sort column key — any {@link CURATED_COLUMNS} key except a photo column. */
export type ReportSortKey = string;
export type ReportSortDir = 'asc' | 'desc';
export const REPORT_SORT_DIRS: readonly ReportSortDir[] = ['asc', 'desc'];

/** One column of the report. */
export interface ReportColumn {
  key: string;
  label: string;
  group: ColumnGroup;
  pinned?: boolean;
  excelOnly?: boolean;
}

/** A status-chip tone — the FE maps these to colours. */
export type StatusTone = 'approved' | 'pending' | 'rejected' | 'neutral';

/** A single cell value — a discriminated union on `t`. */
export type Cell =
  | { t: 'text'; v: string }
  | { t: 'status'; v: string; tone: StatusTone }
  /**
   * A tappable photo. `markup` (RECCE photos only) is the raw stored on-image annotation
   * (`ReccePosm.markup`); the FE draws it as the element-placement box over the thumbnail + the
   * lightbox (parsed defensively there). INSTALL photos carry no markup (InstallPosm has none).
   */
  | { t: 'photo'; key: string; viewPath: string; lat?: number; lng?: number; markup?: unknown }
  | { t: 'empty' };

/** One report row — one recce (outlet identity repeated across an outlet's recces). */
export interface ReportRow {
  /** Stable unique id: the recce id, or `site-<siteId>` for a no-recce outlet. */
  id: string;
  outletCode: string;
  outletName: string;
  cells: Record<string, Cell>;
}

/**
 * The ONE ordered column contract (owner's Book3 spec §2). Applies verbatim to the admin / vendor-HO
 * / analytics-drill-down xlsx AND the repointed ASM approval-queue export. Per-element recce columns,
 * then the installation columns, then the approval/audit trail, then the per-element photo links.
 */
export const CURATED_COLUMNS: ReportColumn[] = [
  // Outlet master identity + geography.
  { key: 'region', label: 'Region', group: 'outlet' },
  { key: 'state', label: 'State', group: 'outlet' },
  { key: 'cluster', label: 'Cluster', group: 'outlet' },
  { key: 'asmId', label: 'ASM Id', group: 'outlet' },
  { key: 'rsCode', label: 'RS Code', group: 'outlet' },
  { key: 'rsName', label: 'RS Name', group: 'outlet' },
  { key: 'outletCode', label: 'Outlet Code', group: 'outlet' },
  { key: 'outletName', label: 'Outlet Name', group: 'outlet' },
  { key: 'nameToPrint', label: 'Name to be Printed', group: 'outlet' },
  { key: 'beatName', label: 'Beat Name', group: 'outlet' },
  { key: 'outletStatus', label: 'Outlet Status', group: 'location' },
  { key: 'address', label: 'Address', group: 'location' },
  { key: 'pincode', label: 'Pincode', group: 'location' },
  { key: 'lat', label: 'Lat', group: 'location' },
  { key: 'lng', label: 'Long', group: 'location' },
  { key: 'outletUploadDate', label: 'Outlet Upload Date', group: 'location' },
  { key: 'vendor', label: 'Vendor', group: 'location' },
  { key: 'source', label: 'Source', group: 'profile' },
  { key: 'recceStatus', label: 'Recce Status', group: 'profile' },
  // WHO submitted the recce — the field user's vendor employee ID (User.promoterCode); see doneByLabel.
  { key: 'recceDoneBy', label: 'Recce Done By', group: 'profile' },
  // Element 1 — recce.
  { key: 'el1Type', label: 'Element 1 Recce', group: 'element1' },
  { key: 'el1Dims', label: 'Element 1 Dimm (LXH) / Unit', group: 'element1' },
  { key: 'el1TotalDimm', label: 'Element 1 Total Dimm(sqft)/unit', group: 'element1' },
  { key: 'el1RecceDate', label: 'Element 1 Recce Date', group: 'element1' },
  { key: 'el1RecceLatLong', label: 'Element 1 Recce Lat Long', group: 'element1' },
  // Element 2 — recce.
  { key: 'el2Type', label: 'Element 2 Recce', group: 'element2' },
  { key: 'el2Dims', label: 'Element 2 Dimm (LXH) / Unit', group: 'element2' },
  { key: 'el2TotalDimm', label: 'Element 2 Total Dimm(sqft)/unit', group: 'element2' },
  { key: 'el2RecceDate', label: 'Element 2 Recce Date', group: 'element2' },
  { key: 'el2RecceLatLong', label: 'Element 2 Recce Lat Long', group: 'element2' },
  // Installation.
  { key: 'installStatus', label: 'Installation Status', group: 'install' },
  // WHO submitted the installation (the installer's User.promoterCode); blank when not installed.
  { key: 'installDoneBy', label: 'Installation Done By', group: 'install' },
  { key: 'el1InstallDate', label: 'Element 1 Installation Date', group: 'install' },
  { key: 'el1InstallLatLong', label: 'Element 1 Installation Lat Long', group: 'install' },
  { key: 'el2InstallDate', label: 'Element 2 Installation Date', group: 'install' },
  { key: 'el2InstallLatLong', label: 'Element 2 Installation Lat Long', group: 'install' },
  // Variation distances (recce photo ↔ outlet; install photo ↔ recce).
  { key: 'el1RecceVar', label: 'Element 1 Recce Variation Distance', group: 'install' },
  { key: 'el2RecceVar', label: 'Element 2 Recce Variation Distance', group: 'install' },
  { key: 'el1InstallVar', label: 'Element 1 Installation Variation Distance', group: 'install' },
  { key: 'el2InstallVar', label: 'Element 2 Installation Variation Distance', group: 'install' },
  // Approval / audit trail.
  { key: 'asmApprovalDate', label: 'ASM Approval Date', group: 'audit' },
  { key: 'asmApprovedBy', label: 'ASM Approved By', group: 'audit' },
  { key: 'hoApprovalDate', label: 'HO Approval Date', group: 'audit' },
  { key: 'hoApprovalBy', label: 'HO Approval By', group: 'audit' },
  { key: 'auditApprovalDate', label: 'Audit Approval Date', group: 'audit' },
  { key: 'auditApprovalBy', label: 'Audit Approval By', group: 'audit' },
  { key: 'auditStatus', label: 'Audit Status', group: 'audit' },
  { key: 'el1Audited', label: 'Element 1 Audited', group: 'audit' },
  { key: 'el2Audited', label: 'Element 2 Audited', group: 'audit' },
  { key: 'installHoApprovalDate', label: 'Install HO Approval Date', group: 'audit' },
  { key: 'installHoApprovalBy', label: 'Install HO Approval By', group: 'audit' },
  // Overall.
  { key: 'directInstall', label: 'Direct Installation', group: 'overall' },
  { key: 'remarks', label: 'Remarks', group: 'overall' },
  // Per-element photo links (trailing, matching the spec's "Image Link", split per element).
  { key: 'el1RecceImage', label: 'Element 1 Recce Image', group: 'element1' },
  { key: 'el2RecceImage', label: 'Element 2 Recce Image', group: 'element2' },
  { key: 'el1InstallImage', label: 'Element 1 Install Image', group: 'install' },
  { key: 'el2InstallImage', label: 'Element 2 Install Image', group: 'install' },
];

/**
 * The column contract. Every mode returns the SAME full layout {@link CURATED_COLUMNS}
 * (the report is always the full layout). The `mode` is kept only for call-site compatibility
 * (and to drive the row filter in {@link buildOutletExecutionRows}).
 */
export function columnsForMode(_mode: ReportMode): ReportColumn[] {
  return CURATED_COLUMNS;
}

/**
 * The 4 COST columns (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5) — commercial data, so they are NOT
 * part of {@link CURATED_COLUMNS}: they are appended (right after "Remarks", before the trailing photo
 * links) ONLY for a caller allowed to see costs ({@link canSeeElementCosts}). A VENDOR_HO's report —
 * screen JSON and .xlsx — and every other consumer of the shared builder (analytics drill-down xlsx,
 * ASM approval-records xlsx) keep the exact 57-column layout. Their cells are filled by the payments
 * module (`ElementCostService.costCellsForRecces`), never by the row builder.
 *   - el1Cost / el2Cost — "₹1,234.50" (approved rate × final quantity, or the PAID snapshot amount);
 *     a status chip "Rate missing" / "No state" / "Size missing" when it can't be costed; empty when
 *     that element isn't installed.
 *   - installCost — the sum of the installed elements' amounts; a status chip with the first problem
 *     when any installed element can't be costed; empty when not installed.
 *   - paymentStatus — "Unpaid" / "Paid PR-000N" / "Rate missing" / "No state" / "Size missing" /
 *     "Not payable" (several distinct element statuses are joined with " · "); empty when not installed.
 * NOT sortable (not in {@link REPORT_SORT_KEYS}; the DTO 400s them) — costs aren't part of the cached
 * row-order pass.
 */
export const COST_COLUMNS: ReportColumn[] = [
  { key: 'el1Cost', label: 'Element 1 Cost', group: 'cost' },
  { key: 'el2Cost', label: 'Element 2 Cost', group: 'cost' },
  { key: 'installCost', label: 'Installation Cost', group: 'cost' },
  { key: 'paymentStatus', label: 'Payment Status', group: 'cost' },
];

/** The roles that may see the report's cost columns (owner 2026-12-05: HO admins only; owner O2,
 *  2026-12-08: the Auditor Admin too — "the same reports as Kwality HO, including the cost columns"). */
export const COST_VIEWER_ROLES: readonly string[] = ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN'];

/** True when this role may see the cost columns. AUDITOR / VENDOR_HO / VENDOR_FIELD / ASM → false. */
export function canSeeElementCosts(role: string | null | undefined): boolean {
  return !!role && COST_VIEWER_ROLES.includes(role);
}

/**
 * The report's column layout for a caller: {@link columnsForMode}, plus {@link COST_COLUMNS} inserted
 * right after "Remarks" when `includeCosts` is true. With `includeCosts` false this returns the SAME
 * array instance as columnsForMode (byte-identical output for everyone else).
 */
export function reportColumns(mode: ReportMode, includeCosts: boolean): ReportColumn[] {
  const base = columnsForMode(mode);
  if (!includeCosts) return base;
  const at = base.findIndex((c) => c.key === 'remarks');
  return [...base.slice(0, at + 1), ...COST_COLUMNS, ...base.slice(at + 1)];
}

/**
 * The click-to-sort WHITELIST (the DTO's `@IsIn` list — anything else → 400): EVERY report column
 * except the 4 photo columns, in column order. Sorting is server-side across all pages (paging is by
 * REPORT ROW) and the .xlsx follows the same order.
 */
export const REPORT_SORT_KEYS: readonly string[] = CURATED_COLUMNS.map((c) => c.key).filter(
  (k) => !(PHOTO_COLUMN_KEYS as readonly string[]).includes(k),
);

/** True when `key` is an outlet-level column the service can sort with a DB `orderBy`. */
export function isOutletSortKey(key: string | undefined): key is OutletSortKey {
  return !!key && (OUTLET_SORT_KEYS as readonly string[]).includes(key);
}

// ── Row sort keys (per-row columns) ─────────────────────────────────────────────────────────

/** How a column's DISPLAYED value is compared: real date, number, or (natural) text. */
export type SortKind = 'date' | 'number' | 'text';

const DATE_SORT_COLUMNS = new Set([
  'outletUploadDate',
  'el1RecceDate',
  'el2RecceDate',
  'el1InstallDate',
  'el2InstallDate',
  'asmApprovalDate',
  'hoApprovalDate',
  'auditApprovalDate',
  'installHoApprovalDate',
]);
const NUMBER_SORT_COLUMNS = new Set([
  'lat',
  'lng',
  'el1TotalDimm',
  'el2TotalDimm',
  'el1RecceVar',
  'el2RecceVar',
  'el1InstallVar',
  'el2InstallVar',
]);

export function sortKindFor(key: string): SortKind {
  if (DATE_SORT_COLUMNS.has(key)) return 'date';
  if (NUMBER_SORT_COLUMNS.has(key)) return 'number';
  return 'text';
}

/** A row's comparable sort value; `null` = blank (always sorted LAST, in both directions). */
export type SortValue = number | string | null;

/**
 * The sort value of a BUILT cell — derived from exactly what the report displays, so the order
 * always matches the screen/xlsx: a date cell ("DD-MM-YYYY[ HH:mm]", IST) becomes a sortable
 * YYYYMMDDHHmm number; a number cell ("3.2 m", "12.5", "19.240000") its numeric value; anything else
 * the shown text (status chips by their LABEL). An empty cell / blank text / unparseable value → null.
 */
export function cellSortValue(cell: Cell | undefined, kind: SortKind): SortValue {
  if (!cell || (cell.t !== 'text' && cell.t !== 'status')) return null;
  const v = cell.v.trim();
  if (!v) return null;
  if (kind === 'date') {
    const m = /^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2}))?$/.exec(v);
    if (!m) return null;
    return Number(`${m[3]}${m[2]}${m[1]}${m[4] ?? '00'}${m[5] ?? '00'}`);
  }
  if (kind === 'number') {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }
  return v;
}

/** Natural, case-insensitive text order ("A2" < "A10"), shared so the sort is cheap at 50k rows. */
const TEXT_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * Compare two sort values for direction `dir`; blanks (null) go LAST in BOTH directions. Returns 0 on
 * a tie (the caller applies its stable outlet-code / site-id / row-order tiebreak).
 */
export function compareSortValues(a: SortValue, b: SortValue, dir: ReportSortDir): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const c =
    typeof a === 'number' && typeof b === 'number'
      ? a - b
      : TEXT_COLLATOR.compare(String(a), String(b));
  return dir === 'desc' ? -c : c;
}

/**
 * Which heavier relations the row sort-key pass must load to build `key`'s cell faithfully (the pass
 * always loads the site identity + every recce's scalars + its installation's scalars; these flags
 * add only what the column reads): `posms` for the per-element columns, `users` for the approver
 * name / approver-gated date columns.
 */
export function rowSortNeeds(key: string): { posms: boolean; users: boolean; submitters: boolean } {
  return {
    posms: /^el[12]/.test(key),
    users: /^(asm|ho|audit|installHo)Approv/.test(key),
    // "Recce Done By" / "Installation Done By" read the recce / installation submitter.
    submitters: key === 'recceDoneBy' || key === 'installDoneBy',
  };
}

// ── Minimal source shapes (a subset of the Prisma includes the service passes) ────────────────

export interface RepPosmType {
  name: string | null;
  /** DIMENSION (W×H) vs UNIT (count only) — drives the "Total Dimm(sqft)/unit" derivation. */
  measurement?: string | null;
}
/** The user who SUBMITTED a recce / installation (`Recce.submittedBy` "RecceSubmitter" /
 *  `Installation.submittedBy` "InstallSubmitter"). `promoterCode` = the vendor employee ID. */
export interface RepSubmitter {
  promoterCode: string | null;
  name?: string | null;
}
/** The installed-POSM photo linked 1:1 to its ReccePosm. Optional so recce-only fixtures can omit it. */
export interface RepInstallPosm {
  id?: string;
  photo: unknown; // MediaValue { key, geo? }
  captureLat?: unknown;
  captureLng?: unknown;
  geoFenceOk?: boolean | null;
  distanceFromRecce?: unknown; // recce↔install distance (metres, Prisma Decimal | number | null)
}
export interface RepReccePosm {
  slotNo: number;
  posmType: RepPosmType | null;
  /** Snapshot of the AS-RECCED type name, set the first time an auditor reclassifies the element. When
   *  present it feeds "Element N Recce" (what the rep originally recced); `posmType.name` then carries
   *  the corrected/audited type for "Element N Audited". Null = never reclassified. */
  originalElementName?: string | null;
  dimensions: unknown; // {width,height,unit} entered by the rep, or null for a UNIT element
  photo: unknown; // MediaValue { key, geo? }
  /** The normalised on-image install-area annotation (rect/path, 0..1). The recce photo cell + the
   *  lightbox draw the box; the xlsx path ignores it. Optional so pure fixtures can omit it. */
  markup?: unknown;
  /** The install photo that fulfils this recce element. Null/absent when not installed yet. */
  installPosm?: RepInstallPosm | null;
}
/** One installation of a recce. Optional on RepRecce (null until the outlet is installed). */
export interface RepInstallation {
  status: string; // SUBMITTED | AUDIT_APPROVED | AUDIT_REJECTED
  capturedAt?: Date | string | null;
  receivedAt?: Date | string | null;
  submittedBy?: RepSubmitter | null; // the installer (VENDOR_FIELD) → "Installation Done By"
  auditedBy?: { name: string | null } | null;
  auditedAt?: Date | string | null;
  rejectionReasonCode?: string | null;
  rejectionReason?: string | null;
  /** HO/Admin escalation outcome, ORTHOGONAL to `status` (NONE | PENDING | APPROVED | REJECTED). */
  hoReviewStatus?: string | null;
  hoReviewedBy?: { name?: string | null; promoterCode?: string | null } | null;
  hoReviewedAt?: Date | string | null;
  hoRejectionReason?: string | null;
  /** Direct-install flag — drives the "Direct Installation" column (Yes/No). */
  isDirect?: boolean | null;
}
export interface RepRecce {
  id: string;
  /** APP = the one in-app recce; MANUAL = a field-typed recce (skips ASM → HO). Drives "Source". */
  recceMode: string;
  status: string;
  hoReviewStatus: string;
  /** Outlet name as observed by the rep at recce time → "Name to be Printed" (falls back to site). */
  observedOutletName?: string | null;
  capturedAt: Date | string | null;
  receivedAt: Date | string | null;
  /** Representative capture geotag (Prisma Decimal | number | null). Optional (pure fixtures). */
  captureLat?: unknown;
  captureLng?: unknown;
  // Approval audit stamps.
  reviewedAt: Date | string | null;
  hoReviewedAt: Date | string | null;
  rejectionReasonCode?: string | null;
  rejectionReason?: string | null;
  hoRejectionReasonCode?: string | null;
  hoRejectionReason?: string | null;
  submittedBy: RepSubmitter | null; // the recce's field user → "Recce Done By"
  approvedBy: { name: string | null } | null;
  hoReviewedBy: { name: string | null } | null;
  posms: (RepReccePosm & { id: string })[];
  /** The installation fulfilling this recce. Null/absent until the outlet is installed. */
  installation?: RepInstallation | null;
}
export interface RepSite {
  id: string;
  code: string;
  name: string;
  region?: string | null;
  state?: string | null;
  cluster?: string | null;
  town?: string | null;
  rsCode: string | null;
  rsName: string | null;
  /** External ASM identifier (owner-supplied passthrough) → the "ASM Id" column. */
  asmIdCode?: string | null;
  channel?: string | null;
  /** Outlet-master beat → "Beat Name"; postal address → "Address"; PIN → "Pincode". Optional (pure
   *  fixtures); a null/absent value renders an empty text cell like the other optional text columns. */
  beatName?: string | null;
  address?: string | null;
  pincode?: string | null;
  /** Outlet reference geotag (the geo-fence anchor) → "Lat"/"Long" + recce variation distance. */
  lat?: unknown;
  lng?: unknown;
  /** Outlet-master create time → "Outlet Upload Date". */
  createdAt?: Date | string | null;
  /** The vendor (fleet) servicing this outlet. Optional (pure fixtures); null when unassigned. */
  vendor?: { name: string | null } | null;
  /** The outlet-master status (SiteStatus). Optional (pure fixtures → neutral "Unknown"). */
  status?: string | null;
  /** All recces for the outlet (1 app + N manual). Each becomes one report row. */
  recces: RepRecce[];
}

// ── Small pure formatters ─────────────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Built ONCE (constructing an Intl.DateTimeFormat per cell is the dominant cost when the row sort-key
// pass / a large xlsx formats tens of thousands of dates); formatting output is unchanged.
const IST_DATE_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const IST_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit', month: '2-digit', year: 'numeric',
});

/** Deterministic IST date-time ("DD-MM-YYYY HH:mm"), or "" when absent/invalid. */
export function fmtDateTime(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return '';
  const parts = IST_DATE_TIME.formatToParts(date);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}`;
}

/** Deterministic IST calendar date ("DD-MM-YYYY"), or "" when absent/invalid. */
export function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return '';
  const parts = IST_DATE.formatToParts(date);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${g('day')}-${g('month')}-${g('year')}`;
}

/**
 * Format a stored ReccePosm `dimensions` JSON ({width,height,unit}) as "{w} × {h} {unit}". Returns
 * 'NA' when dimensions are absent / malformed / a UNIT element (no numeric width+height).
 */
export function dimsLabel(dims: unknown): string {
  if (dims && typeof dims === 'object' && !Array.isArray(dims)) {
    const d = dims as Record<string, unknown>;
    const w = num(d.width);
    const h = num(d.height);
    if (w != null && h != null) {
      const unit = typeof d.unit === 'string' && d.unit.trim() ? d.unit.trim() : '';
      return unit ? `${w} × ${h} ${unit}` : `${w} × ${h}`;
    }
  }
  return 'NA';
}

/**
 * EXACT linear conversion → feet for every dimension unit the recce capture accepts (recce.service
 * AREA_UNIT_TO_FT), as an integer ratio feet = value × num / den (1 ft = 12 in = 30.48 cm = 304.8 mm =
 * 0.3048 m). Exact ratios replace the former rounded float factors (0.0328084…), so the area is the same
 * on every path and never carries float noise.
 */
const UNIT_TO_FT_RATIO: Record<string, readonly [bigint, bigint]> = {
  ft: [1n, 1n], feet: [1n, 1n], foot: [1n, 1n],
  in: [1n, 12n], inch: [1n, 12n], inches: [1n, 12n],
  cm: [25n, 762n], // 1 / 30.48
  mm: [5n, 1524n], // 1 / 304.8
  m: [1250n, 381n], meter: [1250n, 381n], metre: [1250n, 381n], // 1 / 0.3048
};

/** A finite JS number → its exact decimal value as (mantissa, scale): value = m / 10^scale. */
function exactDecimal(n: number): { m: bigint; scale: number } | null {
  if (!Number.isFinite(n)) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(n));
  if (!match) return null;
  const [, sign, int, frac = '', exp = '0'] = match;
  let m = BigInt(`${int}${frac}`);
  let scale = frac.length - Number(exp);
  if (scale < 0) {
    m *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { m: sign ? -m : m, scale };
}

/**
 * "Total Dimm(sqft)/unit" — for a DIMENSION element the total area in square feet (W×H normalised to
 * feet, mirroring the recce max-area math), rounded to 2 dp; for a UNIT element the unit count ("1"
 * per element line — a UNIT element stores no dimensions). "" when nothing renderable. (Display only:
 * an unknown/blank unit is still shown as if feet, as before — the COST path refuses it instead, see
 * {@link elementArea}.)
 */
export function totalDimmLabel(dimensions: unknown, measurement: string | null | undefined): string {
  if (measurement === 'UNIT') return '1'; // one unit per element line (UNIT stores no W×H)
  const centi = areaSqFtCenti(dimensions);
  return centi == null ? '' : String(centi / 100);
}

/**
 * THE area formula, shared by the report's "Total Dimm" column and the element-cost quantity: W × H
 * normalised to feet with the EXACT unit ratio, in hundredths of a sq ft, rounded HALF-UP (away from
 * zero) with integer maths — no float noise. Returns `{ centi, unit }`, where `unit` says whether the
 * recorded unit was a known one ('known'), blank ('blank') or unrecognised ('unknown' — then `rawUnit`
 * carries it); for blank/unknown the area is computed AS IF feet (the report's long-standing display
 * default). Null when there is no numeric width + height.
 */
export function elementArea(
  dimensions: unknown,
): { centi: number; unit: 'known' | 'blank' | 'unknown'; rawUnit: string } | null {
  if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) return null;
  const d = dimensions as Record<string, unknown>;
  const w = num(d.width);
  const h = num(d.height);
  if (w == null || h == null) return null;
  const rawUnit = typeof d.unit === 'string' ? d.unit.trim() : '';
  const ratio = UNIT_TO_FT_RATIO[rawUnit.toLowerCase()];
  const [fn, fd] = ratio ?? [1n, 1n];
  const W = exactDecimal(w);
  const H = exactDecimal(h);
  if (!W || !H) return null;
  // centi = 100 · W · H · (fn/fd)²  =  N / D
  const N = 100n * W.m * H.m * fn * fn;
  const D = 10n ** BigInt(W.scale + H.scale) * fd * fd;
  const neg = N < 0n;
  const absN = neg ? -N : N;
  const rounded = (2n * absN + D) / (2n * D); // half-up
  const centi = Number(neg ? -rounded : rounded);
  return { centi, unit: ratio ? 'known' : rawUnit ? 'unknown' : 'blank', rawUnit };
}

/** {@link elementArea}'s hundredths only (report display: an unknown/blank unit reads as feet). */
export function areaSqFtCenti(dimensions: unknown): number | null {
  return elementArea(dimensions)?.centi ?? null;
}

/**
 * Read {key, lat?, lng?, capturedAt?} out of a stored MediaValue (bare key string OR {key, geo}),
 * defensively. `capturedAt` is the photo's own shutter time (ISO string) when the geo carried one.
 */
export function readPhoto(
  photo: unknown,
): { key: string; lat?: number; lng?: number; capturedAt?: string } {
  if (typeof photo === 'string') return { key: photo };
  if (photo && typeof photo === 'object') {
    const key = (photo as { key?: unknown }).key;
    const out: { key: string; lat?: number; lng?: number; capturedAt?: string } = {
      key: typeof key === 'string' ? key : '',
    };
    const geo = (photo as { geo?: unknown }).geo;
    if (geo && typeof geo === 'object') {
      const lat = num((geo as { lat?: unknown }).lat);
      const lng = num((geo as { lng?: unknown }).lng);
      if (lat != null) out.lat = lat;
      if (lng != null) out.lng = lng;
      const capturedAt = (geo as { capturedAt?: unknown }).capturedAt;
      if (typeof capturedAt === 'string' && capturedAt.trim()) out.capturedAt = capturedAt;
    }
    return out;
  }
  return { key: '' };
}

/** A "lat, lng" label (6 dp each), or "" when either coordinate is absent. */
export function geoLatLngLabel(lat: unknown, lng: unknown): string {
  const la = num(lat);
  const ln = num(lng);
  if (la == null || ln == null) return '';
  return `${la.toFixed(6)}, ${ln.toFixed(6)}`;
}

/** A single coordinate formatted to 6 dp (the "Lat"/"Long" columns), or "" when absent. */
export function coordLabel(v: unknown): string {
  const n = num(v);
  return n == null ? '' : n.toFixed(6);
}

/**
 * Great-circle distance (metres) between an outlet reference point and a photo's geotag, or null
 * when any coordinate is missing. Used for the per-element Recce Variation Distance.
 */
export function haversineMeters(
  siteLat: unknown,
  siteLng: unknown,
  photoGeo: { lat?: number; lng?: number } | null | undefined,
): number | null {
  const lat1 = num(siteLat);
  const lng1 = num(siteLng);
  const lat2 = photoGeo ? num(photoGeo.lat) : null;
  const lng2 = photoGeo ? num(photoGeo.lng) : null;
  if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) return null;
  const R = 6_371_000; // metres
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** A distance in metres → "<n> m" (1 dp), or "" when null. */
function metresLabel(m: number | null): string {
  return m == null ? '' : `${m.toFixed(1)} m`;
}

// ── Cell constructors ───────────────────────────────────────────────────────────────────────

const text = (v: string | null | undefined): Cell => ({ t: 'text', v: v ?? '' });
const empty = (): Cell => ({ t: 'empty' });
const statusCell = (v: string, tone: StatusTone): Cell => ({ t: 'status', v, tone });

/**
 * A `photo` cell (auth-gated view path, same shape the approval/analytics services build), or
 * `empty` when there is no stored key. The geotag (lat/lng) rides along when the photo carried one.
 * `markup` (RECCE photos only) is attached ONLY when present, so an install / un-annotated photo
 * cell stays identical to before (no `markup` key) — the FE then draws no box over it.
 */
function photoCell(photo: unknown, markup?: unknown): Cell {
  const { key, lat, lng } = readPhoto(photo);
  if (!key) return empty();
  const cell: Cell = {
    t: 'photo',
    key,
    viewPath: `/v1/media/view?key=${encodeURIComponent(key)}`,
  };
  if (lat != null) cell.lat = lat;
  if (lng != null) cell.lng = lng;
  if (markup != null) cell.markup = markup;
  return cell;
}

/**
 * The outlet-master status chip (Site.status). ACTIVE → green "Active"; INACTIVE → neutral
 * "Inactive"; SUSPENDED → red "Suspended" (future value, mapped defensively). Absent/unknown →
 * neutral "Unknown" (never a crash).
 */
export function outletStatusCell(status: string | null | undefined): Cell {
  switch (status) {
    case 'ACTIVE':
      return statusCell('Active', 'approved');
    case 'INACTIVE':
      return statusCell('Inactive', 'neutral');
    case 'SUSPENDED':
      return statusCell('Suspended', 'rejected');
    default:
      return statusCell(status && status.trim() ? status.trim() : 'Unknown', 'neutral');
  }
}

/**
 * The Recce Status label (owner's vocabulary): Not started (no recce) / Pending (SUBMITTED, awaiting
 * ASM — an APP recce still in the ASM stage) / In-process (awaiting HO — hoReviewStatus PENDING) /
 * Approved (HO signed off) / Rejected.
 */
export function recceStatusLabel(recce: RepRecce | null): string {
  if (!recce) return 'Not started';
  if (recce.status === 'REJECTED') return 'Rejected';
  if (recce.hoReviewStatus === 'APPROVED') return 'Approved';
  if (recce.hoReviewStatus === 'PENDING') return 'In-process';
  return 'Pending'; // SUBMITTED, awaiting ASM (hoReviewStatus NONE)
}

/** The Recce Status chip (label + tone). */
export function recceStatusCell(recce: RepRecce | null): Cell {
  const v = recceStatusLabel(recce);
  const tone: StatusTone =
    v === 'Approved' ? 'approved' : v === 'Rejected' ? 'rejected' : v === 'Not started' ? 'neutral' : 'pending';
  return statusCell(v, tone);
}

/** The Installation Status chip: "Installed" when the recce has an installation, else "Not installed". */
export function installStatusCell(inst: RepInstallation | null | undefined): Cell {
  return inst
    ? statusCell('Installed', 'approved')
    : statusCell('Not installed', 'pending');
}

/** Audit Status label for an audit reject that HO overruled (final approved — common/install-outcome). */
export const AUDIT_OVERRULED_LABEL = 'Rejected (overruled by HO)';

/**
 * The Audit Status label (owner's vocabulary): "" when there is no installation; Pending (SUBMITTED,
 * awaiting audit); Audit Completed (AUDIT_APPROVED); Rejected (AUDIT_REJECTED). The column stays the RAW
 * auditor outcome (owner: separate audit + HO columns), but an audit reject HO overruled reads
 * "Rejected (overruled by HO)" so a row the Audited tile counts never shows a bare "Rejected".
 */
export function auditStatusLabel(inst: RepInstallation | null | undefined): string {
  if (!inst) return '';
  if (inst.status === 'AUDIT_APPROVED') return 'Audit Completed';
  if (isInstallHoOverruled(inst)) return AUDIT_OVERRULED_LABEL;
  if (inst.status === 'AUDIT_REJECTED') return 'Rejected';
  return 'Pending'; // SUBMITTED
}

/** The Audit Status chip (empty when no installation). An HO-overruled reject is neutral, never red. */
export function auditStatusCell(inst: RepInstallation | null | undefined): Cell {
  if (!inst) return empty();
  const v = auditStatusLabel(inst);
  const tone: StatusTone =
    v === 'Audit Completed'
      ? 'approved'
      : v === AUDIT_OVERRULED_LABEL
        ? 'neutral'
        : v === 'Rejected'
          ? 'rejected'
          : 'pending';
  return statusCell(v, tone);
}

/** Human labels for the controlled reject-reason vocabulary (keeps "POSM" casing). */
const REJECT_REASON_LABELS: Record<string, string> = {
  BLURRY: 'Blurry',
  WRONG_SITE: 'Wrong Site',
  POSM_NOT_VISIBLE: 'POSM not visible',
  GEO_MISMATCH: 'Geo Mismatch',
  DUPLICATE_PHOTO: 'Duplicate Photo',
  WRONG_POSM: 'Wrong POSM',
  DIMENSIONS_MISMATCH: 'Dimensions Mismatch',
  OTHER: 'Other',
};

/** A reject reason → its human label: the coded label preferred, else the free-text note, else "". */
function reasonText(code: string | null | undefined, free: string | null | undefined): string {
  if (code && REJECT_REASON_LABELS[code]) return REJECT_REASON_LABELS[code];
  if (code && code.trim()) return code.trim();
  return (free ?? '').trim();
}

/**
 * The "Remarks" column — every rejection reason across the stages, each tagged with its stage,
 * joined by "; ". e.g. "Audit: Wrong POSM"; an audit reject HO overruled reads
 * "Audit (overruled by HO): Wrong POSM". Empty when nothing was rejected.
 */
export function remarksLabel(
  recce: RepRecce | null,
  installation: RepInstallation | null | undefined,
): string {
  const parts: string[] = [];
  // FIX 5: only emit a stage segment when that stage actually has a reason text. An HO-stage recce
  // reject sets status=REJECTED with the reason in the HO fields (recce-level reasonCode/reason null),
  // so the recce branch below would otherwise push a dangling "Recce:" alongside the real "HO: …".
  if (recce) {
    if (recce.status === 'REJECTED') {
      const r = reasonText(recce.rejectionReasonCode, recce.rejectionReason);
      if (r) parts.push(`Recce: ${r}`);
    }
    if (recce.hoReviewStatus === 'REJECTED') {
      const r = reasonText(recce.hoRejectionReasonCode, recce.hoRejectionReason);
      if (r) parts.push(`HO: ${r}`);
    }
  }
  if (installation) {
    if (installation.status === 'AUDIT_REJECTED') {
      const r = reasonText(installation.rejectionReasonCode, installation.rejectionReason);
      // An HO overrule keeps the auditor's reason for the record but marks it as no longer active.
      if (r) parts.push(isInstallHoOverruled(installation) ? `Audit (overruled by HO): ${r}` : `Audit: ${r}`);
    }
    if (installation.hoReviewStatus === 'REJECTED') {
      const r = reasonText(null, installation.hoRejectionReason);
      if (r) parts.push(`Install HO: ${r}`);
    }
  }
  return parts.join('; ');
}

/** A reviewer's display name — `name` preferred, promoterCode as fallback, "" when neither. */
export function reviewerLabel(
  r: { name?: string | null; promoterCode?: string | null } | null | undefined,
): string {
  if (!r) return '';
  return (r.name ?? '').trim() || (r.promoterCode ?? '').trim() || '';
}

/** Suffix shown after a submitter's name when they have no vendor employee ID (promoterCode). */
export const NO_EMPLOYEE_ID_SUFFIX = ' (no employee ID)';

/**
 * "Recce Done By" / "Installation Done By": the submitter's vendor employee ID (`promoterCode`).
 * A submitter WITHOUT one is never silently blank — their name + " (no employee ID)" (or "Unknown
 * user (no employee ID)" when the name is blank too). No submitter at all → "".
 */
export function doneByLabel(u: RepSubmitter | null | undefined): string {
  if (!u) return '';
  const code = (u.promoterCode ?? '').trim();
  if (code) return code;
  const name = (u.name ?? '').trim();
  return `${name || 'Unknown user'}${NO_EMPLOYEE_ID_SUFFIX}`;
}

/**
 * A browser-supplied origin is trusted for building an xlsx hyperlink only when it is a plausible
 * bare `http(s)://host[:port]` — scheme + authority, no path / query / fragment / whitespace.
 */
export function isPlausibleOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false;
  return /^https?:\/\/[^/\s?#]+\/?$/.test(origin.trim());
}

/**
 * Build the .xlsx photo hyperlink target. Excel cannot resolve a relative URL, so when the FE passes
 * its own `origin` (validated by {@link isPlausibleOrigin}) this returns an ABSOLUTE link on the
 * public app origin and the `/api` surface — `<origin>/api/media/view?key=…`. With no / an invalid
 * origin it DEGRADES to the original relative `viewPath`.
 */
export function mediaHyperlinkTarget(viewPath: string, origin: unknown): string {
  const p = (viewPath ?? '').trim();
  if (!isPlausibleOrigin(origin)) return viewPath;
  const base = origin.trim().replace(/\/+$/, '');
  let rel: string;
  if (p.startsWith('/api/')) rel = p;
  else if (p.startsWith('/v1/')) rel = `/api/${p.slice('/v1/'.length)}`;
  else if (p.startsWith('/')) rel = `/api${p}`;
  else rel = `/api/${p}`;
  return `${base}${rel}`;
}

/** "App" / "Manual" for the row's recce source; "" for a no-recce row. */
export function sourceLabel(recce: RepRecce | null): string {
  if (!recce) return '';
  return recce.recceMode === 'MANUAL' ? 'Manual' : 'App';
}

// ── The row builder ─────────────────────────────────────────────────────────────────────────

/**
 * Deterministic row order within an outlet: the APP recce first, then MANUAL recces oldest-first by
 * `receivedAt`, with `id` as the final tiebreaker so paging can never skip or duplicate a row.
 */
function recceSortKey(r: RepRecce): [number, number, string] {
  const modeRank = r.recceMode === 'MANUAL' ? 1 : 0; // APP before MANUAL
  const t = r.receivedAt ? new Date(r.receivedAt).getTime() : 0;
  return [modeRank, Number.isFinite(t) ? t : 0, r.id];
}

/**
 * Build ALL report rows for a loaded Site — one row per recce (see the file header for the grain).
 *
 * `all` mode (default): an outlet with no recce still yields one ("Not started") row.
 * `recce` mode: one row per ACTUAL recce — a no-recce outlet yields zero rows (the service's Site
 * `where` already excludes such outlets; this keeps the row builder consistent on its own).
 * `installed` mode: ONE ROW PER RECCE THAT HAS AN INSTALLATION — recces without an installation are
 * filtered out, so an outlet with no installed recce yields zero rows.
 *
 * `onlyRecceIds` (optional, record-strict): keep only rows for these recce ids (the analytics
 * drill-down status tiles). When set, a no-recce outlet contributes NO row.
 */
export function buildOutletExecutionRows(
  site: RepSite,
  mode: ReportMode = 'all',
  onlyRecceIds?: ReadonlySet<string>,
  /** SORT-KEY mode — see {@link buildRecceRow}; rows/order are identical, only cells are trimmed. */
  onlyColumn?: string,
): ReportRow[] {
  let recces = [...site.recces].sort((a, b) => {
    const [am, at, ai] = recceSortKey(a);
    const [bm, bt, bi] = recceSortKey(b);
    if (am !== bm) return am - bm;
    if (at !== bt) return at - bt;
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
  if (onlyRecceIds) recces = recces.filter((r) => onlyRecceIds.has(r.id));
  if (mode === 'installed') {
    recces = recces.filter((r) => !!r.installation);
    return recces.map((r) => buildRecceRow(site, r, mode, onlyColumn));
  }
  // Only `all` (unfiltered) emits the neutral "Not started" row for an outlet with no recce.
  if (recces.length === 0) return onlyRecceIds || mode === 'recce' ? [] : [buildRecceRow(site, null, mode, onlyColumn)];
  return recces.map((r) => buildRecceRow(site, r, mode, onlyColumn));
}

/**
 * Build one report row for a single recce of a site (or `null` for a no-recce outlet). Every
 * per-recce cell reflects the row's OWN recce — never a sibling's. Element 1/2 map to recce POSM
 * slots 1/2, each with its own InstallPosm (1:1). The row carries ALL 57 columns; installation /
 * approval cells are blank when that stage has not happened.
 */
export function buildRecceRow(
  site: RepSite,
  recce: RepRecce | null,
  _mode: ReportMode = 'all',
  /** SORT-KEY mode (the service's row sort pass): only `onlyColumn`'s cell is guaranteed — the
   *  per-element cells of the other slot / side are skipped. Never used for a displayed row. */
  onlyColumn?: string,
): ReportRow {
  const bySlot = new Map<number, RepReccePosm & { id: string }>();
  for (const p of recce?.posms ?? []) bySlot.set(p.slotNo, p);

  const inst = recce?.installation ?? null;

  // ASM audit: the approver relation is set ONLY on ASM approve, so its presence gates the ASM
  // pair — blank for rejects + manual. HO audit: the HO reviewer relation is set on approve AND
  // reject, so gate the HO pair on an APPROVED outcome specifically.
  const asmApproved = !!recce?.approvedBy;
  const hoApproved = recce?.hoReviewStatus === 'APPROVED';
  // Install audit / install-HO pairs: gate on a terminal outcome.
  const installAudited =
    !!inst?.auditedBy && (inst.status === 'AUDIT_APPROVED' || inst.status === 'AUDIT_REJECTED');
  const installHoApproved = inst?.hoReviewStatus === 'APPROVED';

  const cells: Record<string, Cell> = {
    // Outlet master identity + geography.
    region: text(site.region),
    state: text(site.state),
    cluster: text(site.cluster),
    asmId: text(site.asmIdCode),
    rsCode: text(site.rsCode),
    rsName: text(site.rsName),
    // Shown/exported as "Provisional — Outlet ID pending" for a walk-in's MAN-<uuid> placeholder;
    // the row's raw `outletCode` (below) stays the real key for selection / PPT export.
    outletCode: text(reportOutletCode(site.code, site.status)),
    outletName: text(site.name),
    nameToPrint: text((recce?.observedOutletName ?? '').trim() || site.name),
    beatName: text(site.beatName),
    outletStatus: outletStatusCell(site.status),
    address: text(site.address),
    pincode: text(site.pincode),
    lat: text(coordLabel(site.lat)),
    lng: text(coordLabel(site.lng)),
    outletUploadDate: text(fmtDate(site.createdAt ?? null)),
    vendor: text(site.vendor?.name),
    source: recce ? text(sourceLabel(recce)) : empty(),
    recceStatus: recceStatusCell(recce),
    recceDoneBy: recce ? text(doneByLabel(recce.submittedBy)) : empty(),
    // Installation + approval/audit trail.
    installStatus: installStatusCell(inst),
    installDoneBy: inst ? text(doneByLabel(inst.submittedBy)) : empty(),
    asmApprovalDate: asmApproved ? text(fmtDateTime(recce!.reviewedAt)) : empty(),
    asmApprovedBy: asmApproved ? text(recce!.approvedBy?.name) : empty(),
    hoApprovalDate: hoApproved ? text(fmtDateTime(recce!.hoReviewedAt)) : empty(),
    hoApprovalBy: hoApproved ? text(recce!.hoReviewedBy?.name) : empty(),
    auditApprovalDate: installAudited ? text(fmtDateTime(inst!.auditedAt ?? null)) : empty(),
    auditApprovalBy: installAudited ? text(inst!.auditedBy?.name) : empty(),
    auditStatus: auditStatusCell(inst),
    installHoApprovalDate: installHoApproved ? text(fmtDateTime(inst!.hoReviewedAt ?? null)) : empty(),
    installHoApprovalBy: installHoApproved ? text(reviewerLabel(inst!.hoReviewedBy)) : empty(),
    directInstall: inst ? text(inst.isDirect ? 'Yes' : 'No') : empty(),
    remarks: text(remarksLabel(recce, inst)),
  };

  // Per-element (slot 1 / slot 2) recce + install cells. In SORT-KEY mode (`onlyColumn`) only the
  // slot + side (recce vs install) that column lives in is built — the same code, just less of it.
  const onlySlot = onlyColumn ? /^el([12])/.exec(onlyColumn)?.[1] : undefined;
  const slots = !onlyColumn ? [1, 2] : onlySlot ? [Number(onlySlot)] : [];
  const onlyInstallSide = !!onlyColumn && /^el[12]Install/.test(onlyColumn);
  for (const slot of slots) {
    const rp = bySlot.get(slot) ?? null;
    const present = rp !== null;
    const k = `el${slot}`;
    const ip = rp?.installPosm ?? null;
    const installGeo = ip ? readPhoto(ip.photo) : null;
    if (!onlyColumn || onlyInstallSide) {
      // Install side (built first so SORT-KEY mode can stop here for an install column).
      cells[`${k}InstallDate`] = ip
        ? text(fmtDateTime(installGeo!.capturedAt ?? inst?.capturedAt ?? null))
        : empty();
      // Lat/Long from the install photo geo, falling back to the InstallPosm capture coordinates.
      const ilat = installGeo?.lat ?? num(ip?.captureLat) ?? undefined;
      const ilng = installGeo?.lng ?? num(ip?.captureLng) ?? undefined;
      cells[`${k}InstallLatLong`] = ip ? text(geoLatLngLabel(ilat, ilng)) : empty();
      cells[`${k}InstallVar`] = ip ? text(metresLabel(num(ip.distanceFromRecce))) : empty();
      cells[`${k}InstallImage`] = ip ? photoCell(ip.photo) : empty();
      if (onlyInstallSide) continue;
    }
    const recceGeo = present ? readPhoto(rp!.photo) : null;

    // Recce side. "Element N Recce" shows what the rep ORIGINALLY recced: the originalElementName
    // snapshot when the element was later reclassified, else the live type name (FIX 5). "Element N
    // Audited" below keeps reading the live posmType.name, so the two columns diverge after a reclassify.
    cells[`${k}Type`] = present ? text(rp!.originalElementName ?? rp!.posmType?.name) : empty();
    cells[`${k}Dims`] = present ? text(dimsLabel(rp!.dimensions)) : empty();
    cells[`${k}TotalDimm`] = present ? text(totalDimmLabel(rp!.dimensions, rp!.posmType?.measurement)) : empty();
    cells[`${k}RecceDate`] = present
      ? text(fmtDateTime(recceGeo!.capturedAt ?? recce!.capturedAt ?? null))
      : empty();
    cells[`${k}RecceLatLong`] = present ? text(geoLatLngLabel(recceGeo!.lat, recceGeo!.lng)) : empty();
    cells[`${k}RecceVar`] = present
      ? text(metresLabel(haversineMeters(site.lat, site.lng, recceGeo)))
      : empty();
    // "Element N Audited" = the element's CURRENT recce type name (never blank while present; a
    // committed reclassification naturally flows through posmType.name).
    cells[`${k}Audited`] = present ? text(rp!.posmType?.name) : empty();
    cells[`${k}RecceImage`] = present ? photoCell(rp!.photo, rp!.markup) : empty();
  }

  return {
    id: recce ? recce.id : `site-${site.id}`,
    outletCode: site.code,
    outletName: site.name,
    cells,
  };
}
