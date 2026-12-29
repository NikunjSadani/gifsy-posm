/* ─── Admin masters — shared domain types ────────────────────────────────────
   Mirror the backend entity shapes returned by the /v1 masters endpoints
   (see api/src/{vendors,users,posm-types,sites}). Decimal columns (site lat/lng)
   serialise to JSON *strings*, so those fields are `string | number | null`.
─────────────────────────────────────────────────────────────────────────────── */

/** Roles a tenant admin may provision (GIFSY_ADMIN is intentionally NOT provisionable). */
export const MANAGED_ROLES = [
  'CLIENT_ADMIN',
  'ASM',
  'AUDITOR',
  'AUDITOR_ADMIN',
  'VENDOR_HO',
  'VENDOR_FIELD',
] as const;
export type ManagedRole = (typeof MANAGED_ROLES)[number];

/** The two roles that MUST carry a vendorId (and only these). */
export const VENDOR_ROLES: readonly ManagedRole[] = ['VENDOR_FIELD', 'VENDOR_HO'];

export function isVendorRole(role: string): boolean {
  return role === 'VENDOR_FIELD' || role === 'VENDOR_HO';
}

/** Human labels for the role picker. */
export const ROLE_LABELS: Record<ManagedRole, string> = {
  CLIENT_ADMIN: 'Client Admin',
  ASM: 'ASM (Area Sales Manager)',
  AUDITOR: 'Auditor',
  AUDITOR_ADMIN: 'Auditor Admin',
  VENDOR_HO: 'Vendor — Head Office',
  VENDOR_FIELD: 'Vendor — Field',
};

export interface Vendor {
  id: string;
  clientId: string;
  code: string;
  name: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PosmDimensions {
  width: number;
  height: number;
  unit: string;
}

/**
 * How an element is measured at recce:
 *  - DIMENSION — capture a width × height (sq ft); may carry default dimensions + a max-size cap.
 *  - UNIT      — capture just a photo (no size); has no dimensions or cap.
 */
export type PosmMeasurement = 'DIMENSION' | 'UNIT';

export interface PosmType {
  id: string;
  clientId: string;
  code: string;
  name: string;
  defaultDimensions?: PosmDimensions | null;
  /** Reference-photo media key for the field catalogue (view via /api/media/view?key=). */
  imageKey?: string | null;
  /** GSB elements can be recced only at outlets where GSB is allowed (default false). */
  isGsb: boolean;
  /** Dimension-based (sq ft) vs unit-based capture (default 'DIMENSION'). */
  measurement: PosmMeasurement;
  /** Max width × height (sq ft) a recce may claim for a DIMENSION element; null = no limit. */
  maxAreaSqFt: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUser {
  id: string;
  clientId: string;
  phone: string | null;
  name: string;
  role: ManagedRole;
  email: string | null;
  vendorId: string | null;
  promoterCode: string | null;
  /** External ASM identifier (report "ASM Id" column) — optional, non-unique passthrough. */
  asmIdCode: string | null;
  isActive: boolean;
  /** Read-only: an admin-set password the user has not replaced yet (they must change it at sign-in). */
  mustChangePassword?: boolean;
  /** Read-only: false = this login never gets a forgot-password email (admin issued it with no change required). */
  emailResetAllowed?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SiteStatus = 'ACTIVE' | 'INACTIVE';

export interface Site {
  id: string;
  clientId?: string;
  code: string;
  name: string;
  phone: string | null;
  /** Prisma Decimal → serialised as a string over JSON; may also be null. */
  lat: string | number | null;
  lng: string | number | null;
  region: string | null;
  state: string | null;
  cluster: string | null;
  town: string | null;
  rsCode: string | null;
  /** Human RS/distributor name (sits alongside the RS code). */
  rsName: string | null;
  /** External ASM identifier (report "ASM Id" column) — optional, non-unique passthrough. */
  asmIdCode: string | null;
  beatName: string | null;
  channel: string | null;
  address: string | null;
  /** Postal pincode (sits alongside address). */
  pincode: string | null;
  vendorId: string | null;
  asmUserId: string | null;
  /** Whether the GSB element type may be captured at this outlet (default false). */
  gsbAllowed: boolean;
  status: SiteStatus;
  createdAt?: string;
  updatedAt?: string;
}

export interface SiteListResult {
  sites: Site[];
  total: number;
  page: number;
  limit: number;
}

export interface SiteFilters {
  name?: string;
  code?: string;
  town?: string;
  rsCode?: string;
  vendorId?: string;
  /** Server-side status filter; omit for all statuses. */
  status?: SiteStatus;
  page?: number;
  limit?: number;
}

/**
 * POST /v1/users/bulk-upload + /v1/users/bulk-deactivate (synchronous) response.
 * The OUTLET bulk upload/deactivate are background jobs (202 { jobId }) — see bulk-jobs.ts.
 */
export interface BulkUploadResult {
  batchId: string;
  rowCount: number;
  successCount: number;
  errorCount: number;
  /** base64 .xlsx rejection report; null when every row succeeded. */
  errorFileBase64: string | null;
  /** base64 .xlsx success report (processed rows + action); null when successCount is 0. */
  successFileBase64: string | null;
  /**
   * Users bulk upload (multi-auditor): the users WERE saved, but re-sharing auditor work afterwards
   * failed. The panel shows `rebalanceMessage` as a persistent warning.
   */
  rebalanceFailed?: boolean;
  rebalanceMessage?: string;
  /**
   * Users bulk upload: rows for EXISTING users that carried a password — ignored (owner decision: an
   * upload sets passwords for NEW users only; existing users keep theirs). Shown when > 0.
   */
  passwordsIgnoredForExisting?: number;
}

/** The bulk-upload template columns (first row of the .xlsx). Mirrors api SITE_UPLOAD_HEADERS. */
export const SITE_UPLOAD_HEADERS = [
  'code',
  'name',
  'phone',
  'lat',
  'lng',
  'region',
  'state',
  'cluster',
  'town',
  'rs_code',
  'beat_name',
  'channel',
  'address',
  'vendor_code',
  'asm_phone',
  'status',
] as const;

/** The user bulk-upload template columns. Mirrors api USER_UPLOAD_HEADERS. */
export const USER_UPLOAD_HEADERS = [
  'email',
  'name',
  'role',
  'phone',
  'vendor_code',
  'promoter_code',
  'asm_id',
  'password',
  // Optional yes/no (blank/absent = yes) — NEW users with a password only.
  'require_password_change',
] as const;
export const USER_UPLOAD_REQUIRED_HEADERS = ['email', 'name', 'role'] as const;

export const SITE_UPLOAD_REQUIRED_HEADERS = ['code', 'name'] as const;
