/* ─── Auditor console — typed API client ──────────────────────────────────────
   Wraps the backend REVIEW lane (`/v1/audit/*`, reached through the same-origin
   `/api/*` proxy) for the Auditor console. The Auditor is the final QA gate: it
   reviews SUBMITTED installations (the field vendor's "after" photos against the
   approved recce "before" photos) and APPROVES or REJECTS each one.

   Endpoints (all via the `/api` → `/v1` proxy, which injects the caller's bearer):
     - GET  /api/audit/installations                 → the SUBMITTED review queue
     - POST /api/audit/installations/:id/approve     → SUBMITTED → AUDIT_APPROVED
     - POST /api/audit/installations/:id/reject      → SUBMITTED → AUDIT_REJECTED

   NOTE (media): each photo is a MediaRef whose `viewPath` is the backend
   `/v1/media/view?key=…`. The browser renders it via the `/api/media/view?key=…`
   proxy path (see `toApiMediaUrl`). The bytes stream is auth-gated — see the
   console's MediaImage component for the honest load/failure handling.

   NOTE (detail source): the auditor DETAIL view reads one installation by id from
   `GET /api/audit/installations/:id` — the auditor/admin-scoped single-record endpoint
   that returns the same per-POSM compare payload for an installation in ANY status. (The
   `GET /v1/installation/:id` endpoint is `@Roles('VENDOR_FIELD')`-only and would 403 for an
   AUDITOR, so it is not used.) This works for a record past the queue's page cap or one
   already audited — the queue-scan approach could not.
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import type { RecceMarkup } from '@/lib/markup';

// ── Wire types (mirror the backend AuditReviewService payloads) ───────────────

/** A render-ready media reference as returned by the backend. */
export interface MediaRef {
  key: string;
  /** Backend view path, e.g. `/v1/media/view?key=…`. Render via `toApiMediaUrl`. */
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/** The controlled reject-reason vocabulary (mirrors the Prisma `RejectReasonCode` enum). */
export type RejectReasonCode =
  | 'BLURRY'
  | 'WRONG_SITE'
  | 'POSM_NOT_VISIBLE'
  | 'GEO_MISMATCH'
  | 'DUPLICATE_PHOTO'
  | 'WRONG_POSM'
  | 'DIMENSIONS_MISMATCH'
  | 'OTHER';

/**
 * The soft per-photo integrity signals the backend persists at capture and the auditor
 * reads. All fields are optional / best-effort — treat a missing field as "not flagged".
 */
export interface QualityFlags {
  blur?: boolean;
  blank?: boolean;
  lowLight?: boolean;
  overexposed?: boolean;
  duplicate?: boolean;
  lowAccuracy?: boolean;
  clockSkew?: boolean;
  geoCrossCheck?: boolean;
  siteToRecceMeters?: number | null;
  siteToInstallMeters?: number | null;
  recceToInstallMeters?: number | null;
  /** Before/after aHash Hamming distance (bits of 256); < 5 ⇒ beforeAfterDiffOk false. */
  beforeAfterHamming?: number | null;
  [key: string]: unknown;
}

/** A minimal element-type reference (as embedded in a compare row). */
export interface ElementTypeRef {
  id: string;
  code: string;
  name: string;
}

/** One recce-vs-install comparison row — the per-image review unit. */
export interface CompareRow {
  installPosmId: string;
  reccePosmId: string;
  /** The recce slot (1 or 2) — the target key for a reclassification. */
  slotNo: number;
  posmType: ElementTypeRef;
  /**
   * Workstream C: the auditor-proposed NEW element type when a reclassification is pending for this
   * element (null otherwise). While set, the element's type change is awaiting install-HO approval.
   */
  proposedPosmType: ElementTypeRef | null;
  dimensions: unknown;
  reccePhoto: MediaRef | null;
  installPhoto: MediaRef | null;
  /**
   * Raw stored recce markup (WHERE the install was proposed) or null. Declared as the parsed
   * shape for documentation, but the value is UNVALIDATED off the wire — always render it via
   * `<MarkupOverlay>`, whose `parseMarkup` is the single validation point (a legacy/garbage
   * value degrades to no overlay rather than a crash). Never trust the fields without parsing.
   */
  recceMarkup: RecceMarkup | null;
  installGeo: { lat: number | null; lng: number | null };
  /** true = inside fence · false = outside fence · null = not verified. */
  geoFenceOk: boolean | null;
  distanceFromRecce: number | null;
  /**
   * true = differs from recce (ok) · false = NEAR-IDENTICAL to the recce photo (a reviewer
   * similarity flag — never blocks the submit) · null = not verifiable. The measured fingerprint
   * distance rides in `qualityFlags.beforeAfterHamming` (bits of 256; null when unverifiable).
   */
  beforeAfterDiffOk: boolean | null;
  qualityFlags: QualityFlags | null;
}

/** The reclassify lifecycle on an installation (mirrors the Prisma `HoReviewStatus` enum). */
export type ReclassifyStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

/** One installation awaiting audit, with its full compare payload. */
export interface QueueItem {
  id: string;
  status: string;
  /**
   * Workstream C: PENDING while an auditor-proposed element reclassification is awaiting install-HO
   * review. The detail view goes read-only (no new proposal, no approve/reject) while PENDING.
   */
  reclassifyStatus: ReclassifyStatus;
  /** HO outcome on the installation (NONE | PENDING | APPROVED | REJECTED). Optional: older API. */
  hoReviewStatus?: ReclassifyStatus;
  /** HO's remarks when HO rejected (an upheld audit rejection or a declined element change). */
  hoRejectionReason?: string | null;
  /**
   * Owner decision 2026-11-07: true when HO REJECTED the auditor's element change, which closes the
   * installation as rejected (final). The console shows the terminal state instead of "already audited".
   */
  reclassifyRejectedFinal?: boolean;
  /**
   * The tenant's geofence radius R (metres) — the distance pills colour by it (≤R / ≤2R / >2R).
   * Optional: absent on an older API → the fixed {@link DEFAULT_FENCE_RADIUS_METERS} default.
   */
  fenceRadiusMeters?: number;
  version: number;
  site: {
    id: string;
    code: string;
    name: string;
    town: string | null;
    lat: number | null;
    lng: number | null;
  };
  submittedBy: { id: string; name: string } | null;
  /**
   * Multi-auditor (plan §4.5): the AUDITOR who owns this item in the queue; null = waiting with no
   * auditor. Optional: absent on an older API.
   */
  assignedAuditor?: { id: string; name: string } | null;
  /** When it was (last) given to the assigned auditor (ISO); null when unassigned / pre-launch. */
  assignedAt?: string | null;
  capturedAt: string | null;
  receivedAt: string;
  recceGeo: {
    lat: number | null;
    lng: number | null;
    accuracy: number | null;
    geoFenceOk: boolean | null;
  };
  compare: CompareRow[];
}

/** The paginated queue envelope (already unwrapped from `{ success, data }`). */
export interface QueueResult {
  items: QueueItem[];
  total: number;
  page: number;
  limit: number;
}

/** Filters accepted by the queue endpoint. */
export interface QueueFilters {
  siteCode?: string;
  town?: string;
  /**
   * HO / Auditor Admin only: one auditor's id, or `'unassigned'` for items with no auditor. Empty =
   * everyone. Never sent by the auditor screens — an AUDITOR only ever receives their own items.
   */
  assignedAuditorId?: string;
  page?: number;
  limit?: number;
}

/** Body for the reject endpoint. `reasonCode` is required; `reason` is an optional note. */
export interface RejectBody {
  reasonCode: RejectReasonCode;
  reason?: string;
}

/** One per-element reclassification instruction (type-only; dimensions auto-clear on HO commit). */
export interface ReclassifyChange {
  slotNo: number;
  posmTypeId: string;
}

/** Body for the reclassify endpoint — at least one change (one per changed slot). */
export interface ReclassifyBody {
  changes: ReclassifyChange[];
}

/** An active element type as offered in the reclassification picker. */
export interface ElementTypeOption {
  id: string;
  code: string;
  name: string;
  isGsb: boolean;
  isActive: boolean;
}

// ── Reject-reason presentation ────────────────────────────────────────────────

/** Ordered reason options with human labels for the reject dialog. */
export const REJECT_REASONS: { code: RejectReasonCode; label: string }[] = [
  { code: 'BLURRY', label: 'Blurry / poor-quality photo' },
  { code: 'WRONG_SITE', label: 'Wrong outlet' },
  { code: 'POSM_NOT_VISIBLE', label: 'Element not visible' },
  { code: 'GEO_MISMATCH', label: 'Geo-location mismatch' },
  { code: 'DUPLICATE_PHOTO', label: 'Duplicate photo' },
  { code: 'WRONG_POSM', label: 'Wrong Element' },
  { code: 'DIMENSIONS_MISMATCH', label: 'Dimensions mismatch' },
  { code: 'OTHER', label: 'Other (add a note)' },
];

/** Human label for a reason code (falls back to a title-cased code). */
export function reasonLabel(code: RejectReasonCode): string {
  const found = REJECT_REASONS.find((r) => r.code === code);
  if (found) return found.label;
  return code
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// ── Pure presentation helpers (unit-tested) ───────────────────────────────────

export type GeoStatus = 'inside' | 'outside' | 'unverified';

/** Honest geo-fence verdict from the backend's `geoFenceOk` tri-state. */
export function geoStatus(geoFenceOk: boolean | null | undefined): GeoStatus {
  if (geoFenceOk === true) return 'inside';
  if (geoFenceOk === false) return 'outside';
  return 'unverified';
}

/** Truthful geo-status label — never claims "verified" when the backend didn't confirm it. */
export function geoStatusLabel(geoFenceOk: boolean | null | undefined): string {
  switch (geoStatus(geoFenceOk)) {
    case 'inside':
      return 'Inside geo-fence';
    case 'outside':
      return 'Outside geo-fence';
    default:
      return 'Geo not verified';
  }
}

/** Human distance label ("—" when unknown, "12 m", "1.4 km"). */
export function distanceLabel(meters: number | null | undefined): string {
  if (meters == null || !Number.isFinite(meters)) return '—';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

/**
 * Fallback geofence radius (metres) when the API did not send the tenant's `fenceRadiusMeters` —
 * mirrors the API's DEFAULT_FENCE_RADIUS_METERS (100 m) used by `readPosmCaptureConfig`.
 */
export const DEFAULT_FENCE_RADIUS_METERS = 100;

/** Severity band of a recce↔install distance against the tenant geofence radius R. */
export type DistanceBand = 'near' | 'warn' | 'far' | 'unknown';

/**
 * ≤ R → near (green); ≤ 2R → warn (amber); > 2R → far (red); unknown distance → unknown (grey).
 * An absent / non-positive radius falls back to {@link DEFAULT_FENCE_RADIUS_METERS}. Banded on the
 * ROUNDED metres the pill displays, so "100 m" at R = 100 reads green (not amber off 100.4 m).
 */
export function distanceBand(meters: number | null | undefined, radiusMeters?: number | null): DistanceBand {
  if (meters == null || !Number.isFinite(meters)) return 'unknown';
  const r = radiusMeters != null && Number.isFinite(radiusMeters) && radiusMeters > 0 ? radiusMeters : DEFAULT_FENCE_RADIUS_METERS;
  const m = Math.round(meters);
  if (m <= r) return 'near';
  if (m <= 2 * r) return 'warn';
  return 'far';
}

/** How many elements have no known recce↔install distance (null / non-finite). */
export function unknownDistanceCount(rows: Pick<CompareRow, 'distanceFromRecce'>[]): number {
  return rows.filter((r) => r.distanceFromRecce == null || !Number.isFinite(r.distanceFromRecce)).length;
}

/** The largest known recce↔install distance across an installation's elements (null if none known). */
export function maxDistanceFromRecce(rows: Pick<CompareRow, 'distanceFromRecce'>[]): number | null {
  let max: number | null = null;
  for (const r of rows) {
    const d = r.distanceFromRecce;
    if (d != null && Number.isFinite(d) && (max == null || d > max)) max = d;
  }
  return max;
}

/** A coordinate pair rendered as fixed-precision text, or null when incomplete. */
export function formatLatLng(lat: number | null | undefined, lng: number | null | undefined): string | null {
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/**
 * Translate a backend media view-path (`/v1/media/view?key=…`) into the browser-facing
 * proxy path (`/api/media/view?key=…`). Any already-`/api`-prefixed or absolute value is
 * returned unchanged.
 */
export function toApiMediaUrl(viewPath: string): string {
  if (!viewPath) return viewPath;
  if (viewPath.startsWith('/api/')) return viewPath;
  if (viewPath.startsWith('/v1/')) return `/api${viewPath.slice(3)}`;
  return viewPath;
}

/** Build the browser media URL for a stored object key. */
export function mediaUrlFromKey(key: string): string {
  return `/api/media/view?key=${encodeURIComponent(key)}`;
}

/** The named soft-flag booleans, in display order, with human labels. */
const FLAG_LABELS: { key: keyof QualityFlags; label: string }[] = [
  { key: 'blur', label: 'Blurry' },
  { key: 'blank', label: 'Blank' },
  { key: 'lowLight', label: 'Low light' },
  { key: 'overexposed', label: 'Overexposed' },
  { key: 'duplicate', label: 'Duplicate' },
  { key: 'lowAccuracy', label: 'Low GPS accuracy' },
  { key: 'clockSkew', label: 'Clock skew' },
  { key: 'geoCrossCheck', label: 'Geo cross-check' },
];

/** The set of raised soft flags (only the booleans that are strictly `true`). */
export function activeQualityFlags(flags: QualityFlags | null | undefined): string[] {
  if (!flags) return [];
  return FLAG_LABELS.filter((f) => flags[f.key] === true).map((f) => f.label);
}

/** Below this many differing aHash bits (of 256) the install photo counts as near-identical (API floor). */
export const BEFORE_AFTER_MIN_HAMMING = 5;

/**
 * The ONE before/after similarity verdict, shared by the per-element badge (before-after.tsx) and the
 * queue's "N to check" count ({@link hasIntegrityWarning}) so the two can never disagree:
 *   - 'similar'    — a MEASURED fingerprint distance (`qualityFlags.beforeAfterHamming`) below the floor;
 *   - 'unverified' — the check could not run (`beforeAfterDiffOk` null);
 *   - 'ok'         — anything else, INCLUDING a legacy `beforeAfterDiffOk: false` with no measured
 *                    distance (an older check we can no longer substantiate → no badge, not counted).
 */
export function beforeAfterSimilarity(
  row: Pick<CompareRow, 'beforeAfterDiffOk' | 'qualityFlags'>,
): 'similar' | 'unverified' | 'ok' {
  const h = row.qualityFlags?.beforeAfterHamming;
  if (typeof h === 'number' && Number.isFinite(h)) return h < BEFORE_AFTER_MIN_HAMMING ? 'similar' : 'ok';
  if (row.beforeAfterDiffOk == null) return 'unverified';
  return 'ok';
}

/** Whether a compare row carries any auditor-relevant warning (flags, outside/unverified geo, similar/unverified photo). */
export function hasIntegrityWarning(row: Pick<CompareRow, 'geoFenceOk' | 'beforeAfterDiffOk' | 'qualityFlags'>): boolean {
  if (geoStatus(row.geoFenceOk) !== 'inside') return true;
  if (beforeAfterSimilarity(row) !== 'ok') return true;
  return activeQualityFlags(row.qualityFlags).length > 0;
}

// ── Multi-auditor: the "moved" conflict ────────────────────────────────────────

/**
 * The API's exact 409 message when an AUDITOR acts on an installation that was moved to another
 * auditor (rebalance / deactivation) while they had it open (plan §4.5).
 */
export const MOVED_TO_ANOTHER_AUDITOR_MESSAGE = 'This installation was moved to another auditor — refresh your queue.';

/** Is this failed response the "moved to another auditor" 409? */
export function isMovedToAnotherAuditor(res: { success: boolean; status?: number; error?: string }): boolean {
  return !res.success && res.status === 409 && /moved to another auditor/i.test(res.error ?? '');
}

// ── Endpoint wrappers ─────────────────────────────────────────────────────────

/** Fetch one page of the SUBMITTED audit queue. */
export function fetchAuditQueue(filters: QueueFilters = {}): Promise<ApiResponse<QueueResult>> {
  const params = new URLSearchParams();
  if (filters.siteCode?.trim()) params.set('siteCode', filters.siteCode.trim());
  if (filters.town?.trim()) params.set('town', filters.town.trim());
  if (filters.assignedAuditorId) params.set('assignedAuditorId', filters.assignedAuditorId);
  params.set('page', String(filters.page ?? 1));
  params.set('limit', String(filters.limit ?? 50));
  return api.get<QueueResult>(`/api/audit/installations?${params.toString()}`);
}

/**
 * Fetch one installation by id for the detail view, via the auditor/admin-scoped
 * `GET /api/audit/installations/:id`. It applies the same tenant scoping as the queue and
 * returns an installation in ANY status, so the detail page works for a record past the
 * queue's page cap or one already audited. A `404` (`success:false`, `status:404`) means the
 * installation doesn't exist or is outside this auditor's tenant scope.
 */
export function fetchInstallation(id: string): Promise<ApiResponse<QueueItem>> {
  return api.get<QueueItem>(`/api/audit/installations/${encodeURIComponent(id)}`);
}

/** Approve an installation (SUBMITTED → AUDIT_APPROVED). */
export function approveInstallation(id: string): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/audit/installations/${encodeURIComponent(id)}/approve`, {});
}

/** Reject an installation (SUBMITTED → AUDIT_REJECTED) with a required reason code. */
export function rejectInstallation(id: string, body: RejectBody): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/audit/installations/${encodeURIComponent(id)}/reject`, body);
}

/**
 * Workstream C — propose an element reclassification during audit. Sends one `{ slotNo, posmTypeId }`
 * per changed element. The backend validates tenant/active + the GSB gate, stages the proposal, and
 * routes the installation to the install-side HO queue (it does NOT approve/reject the audit).
 */
export function reclassifyInstallation(id: string, body: ReclassifyBody): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/audit/installations/${encodeURIComponent(id)}/reclassify`, body);
}

/**
 * The active element-type catalogue for the reclassification picker. Reads the shared
 * `/api/posm-types` reference endpoint (the AUDITOR role is permitted; the service returns ACTIVE
 * types only for non-admins). Already-inactive types are filtered defensively here too.
 */
export async function fetchElementTypes(): Promise<ApiResponse<ElementTypeOption[]>> {
  const res = await api.get<ElementTypeOption[]>('/api/posm-types');
  if (res.success) {
    return { ...res, data: res.data.filter((t) => t.isActive) };
  }
  return res;
}
