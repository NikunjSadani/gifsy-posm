/* ─── POSM Analytics — typed API client + pure helpers ────────────────────────
   Thin wrappers over the backend `/v1/analytics/*` endpoints, reached through the
   same-origin `/api/*` proxy (which maps `/api`→`/v1` and injects the bearer cookie).
   All endpoints are role-scoped SERVER-SIDE: an admin (GIFSY_ADMIN / CLIENT_ADMIN)
   sees the whole tenant; a VENDOR_HO sees only their own fleet. The frontend sends
   the same requests for both — the backend narrows the data.

   Pure helpers (percentage formatting, funnel math, stage colours, geo-fence copy,
   URL builders) live here and are unit-tested — no React, no fetch.
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import type { ApprovalRecord, ElementTypeBreakdown } from '@/lib/review/api';
import { appendRecceMode, type RecceModeFilter } from './recce-mode';

// Re-export the drill-down record shapes so analytics call sites (and the shared
// MetricDrilldownSheet) can import them from one place. The backend's
// `/v1/analytics/drilldown` rows are byte-identical to the approval records.
export type { ApprovalRecord, ElementTypeBreakdown };

// ─── Domain types (mirror the AnalyticsService response shapes) ────────────────

// The Execution-funnel All / App / Manual vocabulary lives in its own import-free module (shared
// with the ASM review client); re-exported here so analytics call sites import from one place.
export * from './recce-mode';

/** GET /api/analytics/summary */
export interface SummaryWaterfall {
  totalSites: number;
  recced: number;
  /**
   * ASM-approved: status APPROVED, regardless of the HO review stage. `null` under
   * `recceMode=MANUAL` (manual recces skip the ASM — the funnel renders it as N/A).
   */
  approved: number | null;
  /** HO-approved / installable: status APPROVED && hoReviewStatus APPROVED (subset of `approved`). */
  hoApproved: number;
  installed: number;
  audited: number;
}

export interface SummaryKpis {
  recceApprovalRatePct: number | null;
  installAuditApprovalRatePct: number | null;
  geoFencePassRatePct: number | null;
  avgTurnaroundDays: number | null;
  pendingRecceReview: number;
  /** Recces awaiting Head-Office sign-off (app ASM-approved-awaiting-HO + manual awaiting-HO). */
  pendingHoReview: number;
  pendingInstallAudit: number;
  rejectedRecce: number;
  rejectedInstall: number;
}

/** Recce-event split by entry path (app = recce total − manual). */
export interface SummaryByRecceMode {
  app: number;
  manual: number;
}

export interface SummaryManual {
  openTasks: number;
  pendingReview: number;
}

/**
 * One element type's execution funnel at ELEMENT grain (element LINES, not recces) — the summary
 * funnel broken down per PosmType. Mirrors the backend `ElementFunnel` shape. `pendingInstall` is
 * derived server-side as max(hoApproved − installed, 0). Rendered by the shared `ElementFunnel`
 * component on the ASM console + the Vendor-HO dashboard only.
 */
export interface ElementFunnelRow {
  code: string;
  name: string;
  recced: number;
  asmApproved: number;
  hoApproved: number;
  pendingInstall: number;
  installed: number;
}

export interface AnalyticsSummary {
  waterfall: SummaryWaterfall;
  kpis: SummaryKpis;
  byRecceMode: SummaryByRecceMode;
  /** The funnel broken down per element type (PosmType), element-grain. Ordered recced desc, name. */
  elementFunnels: ElementFunnelRow[];
  manual: SummaryManual;
  /** Echo of the `recceMode` the waterfall was computed for (absent on an older backend → ALL). */
  recceMode?: RecceModeFilter;
}

/** GET /api/analytics/vendor-scorecards */
export interface VendorScorecard {
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  sites: number;
  recced: number;
  /** ASM-approved: status APPROVED, regardless of HO. */
  approved: number;
  /** HO-approved / installable: status APPROVED && hoReviewStatus APPROVED (subset of `approved`). */
  hoApproved: number;
  installed: number;
  audited: number;
  /** ASM-approval rate (ASM-approved among decided) — NOT the HO/installable rate. */
  recceApprovalRatePct: number | null;
  geoFencePassPct: number | null;
  avgTurnaroundDays: number | null;
  rejectedCount: number;
}

export interface VendorScorecardsResult {
  items: VendorScorecard[];
}

/** GET /api/analytics/geo?stage=recce|install */
export type FurthestStage =
  | 'NONE'
  | 'RECCED'
  | 'ASM_APPROVED'
  | 'HO_APPROVED'
  | 'INSTALLED'
  | 'AUDITED';

/**
 * One plotted outlet, DECODED from the compact wire tuple. Only what the map needs to place +
 * colour a pin; the outlet's name / code / town / vendor / status are fetched on tap
 * (`fetchGeoSite`), never shipped for every outlet.
 */
export interface GeoPoint {
  siteId: string;
  lat: number;
  lng: number;
  furthestStage: FurthestStage;
}

/** The wire tuple: `[siteId, lat, lng, stageIndex]` (stageIndex indexes `GeoWire.stages`). */
export type GeoWireTuple = [siteId: string, lat: number, lng: number, stageIndex: number];

/** GET /api/analytics/geo raw payload (compact; decoded by `decodeGeo`). */
export interface GeoWire {
  /** index → stage name (STAGE_ORDER vocabulary). */
  stages: string[];
  points: GeoWireTuple[];
  /** Outlets in scope (may exceed `points.length` when `truncated`). */
  total: number;
  /** True only when the backend capped the set (GEO_POINT_CAP). */
  truncated: boolean;
}

export interface GeoResult {
  points: GeoPoint[];
  /** Outlets in scope server-side (≥ points.length). */
  total: number;
  /** True when the backend capped the point set (GEO_POINT_CAP) — surface an honest notice. */
  truncated: boolean;
}

/** Server-side cap on the map's point payload (mirrors the API). */
export const GEO_POINT_CAP = 50_000;

/** GET /api/analytics/geo/site/:id — one outlet's details, fetched when its pin is tapped. */
export interface GeoSiteDetail {
  siteId: string;
  code: string;
  name: string;
  town: string | null;
  vendorName: string | null;
  furthestStage: FurthestStage;
  latestStatus: string | null;
  /** Human-readable status for display (e.g. "Audit rejected → HO approved"); falls back to latestStatus. */
  latestStatusLabel: string | null;
}

/** What the map hands its `onSelect` drill-in: the tapped outlet's details + its position. */
export type GeoSelection = GeoSiteDetail & { lat: number; lng: number };

/** GET /api/analytics/records?stage=recce|install&status=&page=&limit= */
export interface AnalyticsRecord {
  id: string;
  siteCode: string;
  siteName: string;
  vendorName: string;
  status: string;
  capturedAt: string | null;
  geoFenceOk: boolean | null;
  /** Backend-relative view paths (`/v1/media/view?...`); render via `toAnalyticsMediaUrl`. */
  photos: string[];
}

export interface RecordsResult {
  items: AnalyticsRecord[];
  total: number;
  page: number;
  limit: number;
}

export type AnalyticsStage = 'recce' | 'install';

/**
 * The drill-down metric vocabulary for the unified analytics drill-down sheet. Every drillable
 * tile on the admin/vendor analytics dashboard maps to exactly one of these, which the backend
 * `/v1/analytics/drilldown` endpoint resolves to the underlying outlet records (role-scoped).
 */
export type AnalyticsMetric =
  | 'total-outlets'
  | 'recce'
  | 'asm-approved'
  | 'ho-approved'
  | 'installed'
  | 'audited'
  | 'pending-asm-review'
  | 'pending-ho-review'
  | 'pending-install-audit'
  | 'rejected-recce'
  | 'rejected-install'
  | 'recces-app'
  | 'recces-manual';

/**
 * GET /api/analytics/drilldown — one KEYSET page of outlet records behind a metric (+ element
 * rollup, first page only). No `page` index: the sheet walks pages by the last row's id (`afterId`).
 */
export interface AnalyticsDrilldownResult {
  items: ApprovalRecord[];
  byElementType: ElementTypeBreakdown[];
  total: number;
  limit: number;
}

// ─── Stage presentation (colours + labels) ─────────────────────────────────────

/**
 * Marker / legend colour by the FURTHEST stage a site reached — a practical execution
 * heatmap: grey = untouched, warming through amber/blue/violet to green = fully audited.
 */
export const STAGE_COLORS: Record<FurthestStage, string> = {
  NONE: '#9ca3af', // grey-400
  RECCED: '#f59e0b', // amber-500
  ASM_APPROVED: '#3b82f6', // blue-500 — ASM approved (not yet installable)
  HO_APPROVED: '#6366f1', // indigo-500 — HO approved (installable)
  INSTALLED: '#8b5cf6', // violet-500
  AUDITED: '#22c55e', // green-500
};

/** Human labels for the furthest-stage vocabulary (legend + tooltips). */
export const STAGE_LABELS: Record<FurthestStage, string> = {
  NONE: 'Not started',
  RECCED: 'Recce',
  ASM_APPROVED: 'ASM approved',
  HO_APPROVED: 'HO approved',
  INSTALLED: 'Installed',
  AUDITED: 'Audited',
};

/** Ordered stages for a stable legend. */
export const STAGE_ORDER: FurthestStage[] = [
  'NONE',
  'RECCED',
  'ASM_APPROVED',
  'HO_APPROVED',
  'INSTALLED',
  'AUDITED',
];

/** Colour for a furthest-stage value; falls back to grey for an unknown value. */
export function stageColor(stage: FurthestStage | string | null | undefined): string {
  if (stage && stage in STAGE_COLORS) return STAGE_COLORS[stage as FurthestStage];
  return STAGE_COLORS.NONE;
}

// ─── Percentage / number formatting (honest copy) ──────────────────────────────

/**
 * Format a percentage for display. A missing / not-applicable rate (null / undefined /
 * NaN) renders as an em-dash "—" — NEVER a misleading "0%". A real 0 stays "0%".
 */
export function formatPct(pct: number | null | undefined): string {
  if (pct == null || Number.isNaN(pct)) return '—';
  return `${Math.round(pct)}%`;
}

/**
 * Compute a conversion percentage numerator/denominator. Returns null (→ "—") when the
 * denominator is 0 or missing, so a "0 of 0" ratio is honestly blank rather than "0%".
 *
 * NOT clamped (owner decision D4, FUNNEL-RECCE-MODE-TOGGLE-PLAN.md): the old 100% cap hid real
 * data (e.g. HO > ASM approved because manual recces skip the ASM). The funnel now picks an honest
 * denominator per recce mode instead (see `buildFunnel`), and a value above 100% — e.g. Recce vs
 * Total outlets, since rows count RECCES and an outlet can carry several — is shown as-is.
 * Anything that needs a bounded value (a bar width) must clamp itself — see `barPct`.
 */
export function conversionPct(numerator: number, denominator: number): number | null {
  if (!denominator || denominator <= 0) return null;
  return (numerator / denominator) * 100;
}

/** A bar width (% of full width): `conversionPct` clamped to [0, 100]; null when there is no base. */
export function barPct(numerator: number, denominator: number): number | null {
  const pct = conversionPct(numerator, denominator);
  return pct == null ? null : Math.max(0, Math.min(100, pct));
}

/** Format an average-turnaround value in days. Null / NaN → "—"; otherwise "N.N d". */
export function formatDays(days: number | null | undefined): string {
  if (days == null || Number.isNaN(days)) return '—';
  return `${days.toFixed(1)} d`;
}

// ─── Waterfall funnel math ─────────────────────────────────────────────────────

export type FunnelStageKey =
  | 'totalSites'
  | 'recced'
  | 'approved'
  | 'hoApproved'
  | 'installed'
  | 'audited';

export interface FunnelStage {
  key: FunnelStageKey;
  label: string;
  /** The stage count; null when the stage doesn't apply (ASM approved under MANUAL) or is absent. */
  count: number | null;
  /** Bar width as a % of the funnel's top (totalSites), clamped to 100; null when totalSites is 0. */
  pctOfTotal: number | null;
  /** Conversion % from the stage's reference stage (UNCLAMPED); null for the first stage / 0 base. */
  conversionFromPrev: number | null;
  /** The drill-down metric this stage opens — every applicable funnel stage is drillable. */
  metric: AnalyticsMetric;
  /**
   * True when the stage doesn't exist for the selected recce mode (ASM approved under MANUAL —
   * manual recces skip the ASM, D3). The row stays in place, greyed, and is NOT clickable.
   */
  notApplicable?: boolean;
  /**
   * Whether the stage's drill-down + Excel narrow by the funnel's recce mode. False only for
   * Total outlets (the outlet universe is the same in every mode, D2).
   */
  modeScoped: boolean;
}

/**
 * Turn the summary waterfall counts into an ordered 6-stage funnel with bar widths (share of
 * total sites, clamped) and step conversion percentages (unclamped). The order is
 * Total outlets → Recce → ASM approved → HO approved → Installed → Audited, so an ASM-approved
 * recce is never conflated with an installable (HO-approved) one. Pure + deterministic so the
 * admin and vendor funnels render identically.
 *
 * `mode` is the recce mode the counts were computed for (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md):
 *   - MANUAL: manual recces skip the ASM, so the ASM-approved stage is `notApplicable` (D3).
 *   - HO "% of prev" (D4): vs ASM approved under APP (HO ⊆ ASM there); vs Recce under ALL and
 *     MANUAL (the ASM stage is partial / absent, so it isn't an honest base).
 * Total outlets is mode-independent (D2) and its drill-down never carries the mode.
 */
export function buildFunnel(w: SummaryWaterfall, mode: RecceModeFilter = 'ALL'): FunnelStage[] {
  const total = w.totalSites;
  const pctOfTotal = (n: number) => barPct(n, total);
  const asmNa = mode === 'MANUAL';
  const asmApproved = asmNa ? null : w.approved ?? null;
  const hoBase = mode === 'APP' ? asmApproved ?? 0 : w.recced;
  return [
    {
      key: 'totalSites',
      label: 'Total outlets',
      count: w.totalSites,
      pctOfTotal: total > 0 ? 100 : null,
      conversionFromPrev: null,
      metric: 'total-outlets',
      modeScoped: false,
    },
    {
      key: 'recced',
      label: 'Recce',
      count: w.recced,
      pctOfTotal: pctOfTotal(w.recced),
      conversionFromPrev: conversionPct(w.recced, w.totalSites),
      metric: 'recce',
      modeScoped: true,
    },
    {
      key: 'approved',
      label: 'ASM approved',
      count: asmApproved,
      pctOfTotal: asmApproved == null ? null : pctOfTotal(asmApproved),
      conversionFromPrev: asmApproved == null ? null : conversionPct(asmApproved, w.recced),
      metric: 'asm-approved',
      modeScoped: true,
      ...(asmNa ? { notApplicable: true } : {}),
    },
    {
      key: 'hoApproved',
      label: 'HO approved',
      count: w.hoApproved,
      pctOfTotal: pctOfTotal(w.hoApproved),
      conversionFromPrev: conversionPct(w.hoApproved, hoBase),
      metric: 'ho-approved',
      modeScoped: true,
    },
    {
      key: 'installed',
      label: 'Installed',
      count: w.installed,
      pctOfTotal: pctOfTotal(w.installed),
      // Conversion is measured from HO approved (the installable set), not ASM approved.
      conversionFromPrev: conversionPct(w.installed, w.hoApproved),
      metric: 'installed',
      modeScoped: true,
    },
    {
      key: 'audited',
      label: 'Audited',
      count: w.audited,
      pctOfTotal: pctOfTotal(w.audited),
      conversionFromPrev: conversionPct(w.audited, w.installed),
      metric: 'audited',
      modeScoped: true,
    },
  ];
}

// ─── Geo-fence honest rendering ────────────────────────────────────────────────

export type GeoFenceTone = 'ok' | 'bad' | 'unknown';

export interface GeoFenceLabel {
  label: string;
  tone: GeoFenceTone;
}

/**
 * Honest geo-fence status for a captured record. We NEVER claim GPS is "verified":
 *   true  → "Inside geo-fence"      (ok)
 *   false → "Outside geo-fence"     (bad)
 *   null  → "Location not verified" (unknown)
 */
export function geoFenceLabel(ok: boolean | null | undefined): GeoFenceLabel {
  if (ok === true) return { label: 'Inside geo-fence', tone: 'ok' };
  if (ok === false) return { label: 'Outside geo-fence', tone: 'bad' };
  return { label: 'Location not verified', tone: 'unknown' };
}

// ─── URL builders ──────────────────────────────────────────────────────────────

/**
 * Same-origin xlsx export URL. Rendered as an `<a href>` so the browser downloads the
 * attachment and the edge proxy injects auth — never fetched with a manual bearer header.
 * The backend export is always Summary + Vendor-Scorecards (no stage scoping), so the URL
 * carries no query params — the signature no longer implies a stage-scoped export.
 */
export function exportUrl(): string {
  return '/api/analytics/export';
}

/**
 * Same-origin .xlsx export URL for ONE drilled metric's FULL (uncapped) enriched set, carrying the
 * same `metric` (+ optional admin `vendorId`) as the open drill-down sheet. Rendered as an
 * `<a href download>` so the edge proxy injects auth and the browser streams the attachment; a
 * VENDOR_HO / ASM download is fleet- / territory-scoped SERVER-SIDE (an injected vendorId is ignored).
 */
export function drilldownExportUrl(
  metric: string,
  opts: { vendorId?: string; recceMode?: RecceModeFilter } = {},
): string {
  const params = new URLSearchParams();
  params.set('metric', metric);
  const vendorId = opts.vendorId?.trim();
  if (vendorId) params.set('vendorId', vendorId);
  // An Execution-funnel row's export narrows by the funnel's recce mode (ALL is omitted).
  appendRecceMode(params, opts.recceMode);
  // Pass this app's origin so the full-column report's photo hyperlinks resolve as ABSOLUTE links
  // (the backend sits behind the proxy and can't know it); the server validates/sanitises it.
  if (typeof window !== 'undefined' && window.location?.origin) {
    params.set('origin', window.location.origin);
  }
  return `/api/analytics/drilldown.xlsx?${params.toString()}`;
}

/**
 * Serialise records-drilldown filters to a query string (leading `?` when non-empty).
 * Blank status is dropped; page 0 is preserved (not treated as absent). An optional `vendorId`
 * narrows the list SERVER-SIDE (admin vendor drill-down) so `total`/pagination stay correct.
 */
export function recordsQueryString(filters: {
  stage: AnalyticsStage;
  status?: string;
  vendorId?: string;
  page?: number;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  params.set('stage', filters.stage);
  const status = filters.status?.trim();
  if (status) params.set('status', status);
  const vendorId = filters.vendorId?.trim();
  if (vendorId) params.set('vendorId', vendorId);
  if (filters.page != null) params.set('page', String(filters.page));
  if (filters.limit != null) params.set('limit', String(filters.limit));
  return `?${params.toString()}`;
}

/**
 * Translate a backend media view-path (`/v1/media/view?key=…`) into the browser proxy path
 * (`/api/media/view?key=…`). An already-`/api`-prefixed or absolute value is returned as-is.
 */
export function toAnalyticsMediaUrl(viewPath: string): string {
  if (!viewPath) return viewPath;
  if (viewPath.startsWith('/api/')) return viewPath;
  if (viewPath.startsWith('/v1/')) return `/api${viewPath.slice(3)}`;
  return viewPath;
}

// ─── Network calls ─────────────────────────────────────────────────────────────

/**
 * GET the headline funnel + KPI + manual summary (role-scoped server-side). `recceMode` (APP /
 * MANUAL) narrows the WATERFALL only — callers use a mode-scoped summary for the Execution funnel
 * and the plain (ALL) summary for the KPI tiles / element funnel (D7). ALL is omitted from the URL.
 */
export function fetchSummary(opts: { recceMode?: RecceModeFilter } = {}): Promise<ApiResponse<AnalyticsSummary>> {
  const params = new URLSearchParams();
  appendRecceMode(params, opts.recceMode);
  const qs = params.toString();
  return api.get<AnalyticsSummary>(`/api/analytics/summary${qs ? `?${qs}` : ''}`);
}

/**
 * GET the Execution-funnel waterfall for one recce mode (the `summary` endpoint, mode-scoped). Used
 * ONLY by the funnel card — KPI tiles / element funnel keep the plain summary (D7). If the backend
 * echoes a different `recceMode` than requested (an API that ignored the filter), this fails loudly
 * rather than showing ALL numbers under an App / Manual label. A missing echo is tolerated.
 */
export async function fetchFunnelWaterfall(mode: RecceModeFilter): Promise<ApiResponse<SummaryWaterfall>> {
  const res = await fetchSummary({ recceMode: mode });
  if (!res.success) return res;
  const echoed = res.data.recceMode;
  if (echoed && echoed !== mode) {
    return { success: false, error: 'The funnel filter is not available right now. Please try again later.' };
  }
  return { success: true, data: res.data.waterfall };
}

/** GET vendor scorecards (admin = all vendors; VENDOR_HO = only their own row). */
export function fetchVendorScorecards(): Promise<ApiResponse<VendorScorecardsResult>> {
  return api.get<VendorScorecardsResult>('/api/analytics/vendor-scorecards');
}

function isFurthestStage(s: unknown): s is FurthestStage {
  return typeof s === 'string' && Object.prototype.hasOwnProperty.call(STAGE_COLORS, s);
}

/**
 * Decode the compact geo payload into typed points. A tuple with a non-finite / out-of-range
 * coordinate or a blank id is dropped (it can't be plotted); an unknown or out-of-range stage
 * index falls back to NONE (grey), matching `stageColor`'s fallback. Pure.
 */
export function decodeGeo(wire: GeoWire): GeoResult {
  const stages = Array.isArray(wire?.stages) ? wire.stages : [];
  const raw = Array.isArray(wire?.points) ? wire.points : [];
  const points: GeoPoint[] = [];
  for (const t of raw) {
    if (!Array.isArray(t)) continue;
    const [siteId, lat, lng, idx] = t;
    if (typeof siteId !== 'string' || !siteId) continue;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    const name = typeof idx === 'number' ? stages[idx] : undefined;
    points.push({ siteId, lat, lng, furthestStage: isFurthestStage(name) ? name : 'NONE' });
  }
  const total = typeof wire?.total === 'number' && Number.isFinite(wire.total) ? Math.max(wire.total, points.length) : points.length;
  return { points, total, truncated: wire?.truncated === true };
}

/**
 * The honest "capped" notice, or null. Shown only when the backend flagged the set as truncated
 * AND it really holds fewer outlets than are in scope — e.g. "Showing 50,000 of 61,204 outlets".
 */
export function geoTruncationNote(shown: number, total: number, truncated: boolean | undefined): string | null {
  if (!truncated || total <= shown) return null;
  return `Showing ${shown.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} outlets`;
}

/** GET geo points for the map (compact payload, decoded), coloured by furthest stage. */
export async function fetchGeo(stage: AnalyticsStage): Promise<ApiResponse<GeoResult>> {
  const res = await api.get<GeoWire>(`/api/analytics/geo?stage=${encodeURIComponent(stage)}`);
  if (!res.success) return res;
  return { success: true, data: decodeGeo(res.data) };
}

/** GET one outlet's details for a tapped map pin (role-scoped server-side). */
export async function fetchGeoSite(siteId: string): Promise<ApiResponse<GeoSiteDetail>> {
  const res = await api.get<GeoSiteDetail>(`/api/analytics/geo/site/${encodeURIComponent(siteId)}`);
  if (!res.success) return res;
  const d = res.data;
  return {
    success: true,
    data: {
      ...d,
      town: d.town ?? null,
      vendorName: d.vendorName ?? null,
      latestStatus: d.latestStatus ?? null,
      latestStatusLabel: d.latestStatusLabel ?? d.latestStatus ?? null,
      furthestStage: isFurthestStage(d.furthestStage) ? d.furthestStage : 'NONE',
    },
  };
}

/**
 * Serialise a drill-down query to a query string (leading `?`). `metric` is always present; an
 * optional `vendorId` narrows the list SERVER-SIDE to one vendor (admin scorecard-row drill-down)
 * so `total` stays correct. Paging is KEYSET: an optional `afterId` (the last row the client
 * holds) asks the server for the next page AFTER it. Blank vendorId / afterId are dropped.
 */
export function drilldownQueryString(
  metric: string,
  opts: { vendorId?: string; afterId?: string; limit?: number; recceMode?: RecceModeFilter } = {},
): string {
  const params = new URLSearchParams();
  params.set('metric', metric);
  const vendorId = opts.vendorId?.trim();
  if (vendorId) params.set('vendorId', vendorId);
  const afterId = opts.afterId?.trim();
  if (afterId) params.set('afterId', afterId);
  if (opts.limit != null) params.set('limit', String(opts.limit));
  appendRecceMode(params, opts.recceMode);
  return `?${params.toString()}`;
}

/**
 * GET one page of the unified metric drill-down (role-scoped server-side). Backs the shared
 * MetricDrilldownSheet across every drillable tile on the analytics dashboards; returns the page's
 * `items`, a `byElementType` rollup (first page only), and the server-wide `total`. Paging is
 * KEYSET — pass `afterId` (the last loaded row's id) to fetch the next page.
 */
export function fetchAnalyticsDrilldown(
  metric: string,
  opts: { vendorId?: string; afterId?: string; limit?: number; recceMode?: RecceModeFilter } = {},
): Promise<ApiResponse<AnalyticsDrilldownResult>> {
  return api.get<AnalyticsDrilldownResult>(`/api/analytics/drilldown${drilldownQueryString(metric, opts)}`);
}

/** GET a paginated page of drill-down evidence records. */
export function fetchRecords(filters: {
  stage: AnalyticsStage;
  status?: string;
  vendorId?: string;
  page?: number;
  limit?: number;
}): Promise<ApiResponse<RecordsResult>> {
  return api.get<RecordsResult>(`/api/analytics/records${recordsQueryString(filters)}`);
}
