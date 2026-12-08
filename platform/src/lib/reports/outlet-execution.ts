/* ─── Outlet Execution ("Recce") Report — typed API client ────────────────────
   The admin per-recce execution report. The backend now returns a CURATED, typed cell
   contract (not raw text columns) so the on-screen table can render inline photo thumbnails,
   colored status chips and GPS pins:
     - GET /api/reports/outlet-execution        → { columns, rows, total, page, limit }
     - GET /api/reports/outlet-execution.xlsx    → downloadable .xlsx (all matching rows, incl.
                                                    excel-only audit-trail columns)
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import { BLOB_REVOKE_DELAY_MS } from '@/lib/download-file';

/** The visual tone of a status chip (drives its color). */
export type CellTone = 'approved' | 'pending' | 'rejected' | 'neutral';

/** The report variant (the All | Recce | Installed toggle). Same columns for every value; it decides
 *  WHICH outlets/rows the server lists:
 *   - `all` (default) — every outlet, incl. a "Not started" row for an outlet with no recce;
 *   - `recce`         — only outlets with ≥1 recce, only actual recce rows;
 *   - `installed`     — only outlets with ≥1 installed recce (+ the before/after PPT slide). */
export type ReportMode = 'all' | 'recce' | 'installed';

/** The .xlsx filename stem per mode (`all` keeps the pre-toggle `recce-report` name). */
export function xlsxFileStem(mode: ReportMode | undefined): string {
  if (mode === 'installed') return 'installation-report';
  if (mode === 'recce') return 'recce-only-report';
  return 'recce-report';
}

/** The column groups, in their canonical left→right display order. `audit` columns are
 *  export-only (see `Column.excelOnly`) — the on-screen table skips them. `install` is present only
 *  in the installed-mode column set. */
export type ColumnGroup =
  | 'outlet'
  | 'location'
  | 'profile'
  | 'element1'
  | 'element2'
  | 'install'
  | 'overall'
  | 'audit'
  /** Element cost / payment columns — sent by the API ONLY to CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN (never AUDITOR / VENDOR_HO / ASM). */
  | 'cost';

/** A server-described column. The server owns the full column set, order, grouping, which are
 *  pinned sticky-left, and which are excel-only — the UI never hardcodes columns. */
export interface Column {
  key: string;
  label: string;
  group: ColumnGroup;
  /** Rendered sticky to the left edge so it stays visible while the rest scrolls. */
  pinned?: boolean;
  /** Present only in the .xlsx export (audit-trail approver/date columns) — the on-screen
   *  table omits it to stay uncongested. */
  excelOnly?: boolean;
  /** Cell alignment hint — `right` for money / numeric columns (e.g. the HO-admin-only
   *  "Element 1 Cost" / "Installation Cost" columns). Absent → left. */
  align?: 'left' | 'right';
}

/** A single curated cell. The `t` discriminant picks the renderer. */
export type Cell =
  | { t: 'text'; v: string }
  | { t: 'status'; v: string; tone: CellTone }
  /** A photo. `markup` (recce photos only) is the raw stored on-image annotation; the cell draws it
   *  as the element-placement box over the thumbnail + lightbox (parsed defensively). Install photos
   *  carry no markup → no box. */
  | { t: 'photo'; key: string; viewPath: string; lat?: number; lng?: number; markup?: unknown }
  | { t: 'empty' };

/** One report row (one recce). `cells` is keyed by `Column.key`. */
export interface Row {
  id: string;
  outletCode: string;
  outletName: string;
  cells: Record<string, Cell>;
}

/** One page of the report. Paging is BY REPORT ROW (one per recce, + a "Not started" row per no-recce
 *  outlet in `all` mode): `total` = the row count, `totalOutlets` = the distinct outlets behind them. */
export interface OutletReportResult {
  columns: Column[];
  rows: Row[];
  total: number;
  totalOutlets?: number;
  page: number;
  limit: number;
}

export interface OutletReportFilters {
  siteCode?: string;
  town?: string;
  region?: string;
  state?: string;
  vendorId?: string;
  /** The report variant. Omitted/`all` → every outlet; `recce` / `installed` narrow the outlets. */
  mode?: ReportMode;
  /** Click-to-sort column (any non-photo column key — see {@link isSortableColumn}); omitted → the
   *  server's default order (outlet code asc). Applied server-side across all pages + the .xlsx. */
  sortBy?: SortableColumnKey;
  sortDir?: SortDir;
  /** On-screen fetch only: true ONLY for the Refresh button — the server skips its ~60 s cached row
   *  ORDER (which page turns reuse) and re-orders from the DB now. Never sent by the .xlsx download
   *  (the export is always fresh). */
  fresh?: boolean;
  page?: number;
  limit?: number;
}

/**
 * The 4 PHOTO columns — the ONLY report columns that are not click-to-sortable (mirrors the API's
 * `PHOTO_COLUMN_KEYS`; its `REPORT_SORT_KEYS` whitelist = every other column, anything else → 400).
 * Every other column sorts server-side, exactly across all pages (paging is by report row).
 */
export const PHOTO_COLUMN_KEYS = ['el1RecceImage', 'el2RecceImage', 'el1InstallImage', 'el2InstallImage'] as const;
/** A click-to-sort column key (any non-photo report column). */
export type SortableColumnKey = string;
export type SortDir = 'asc' | 'desc';

/**
 * The HO-admin-only (CLIENT_ADMIN / GIFSY_ADMIN) cost columns (api `COST_COLUMNS`, group `cost`). NOT sortable — the API's
 * `REPORT_SORT_KEYS` excludes them (a sort on one would 400). The three money columns right-align.
 */
export const COST_COLUMN_KEYS = ['el1Cost', 'el2Cost', 'installCost', 'paymentStatus'] as const;
export const MONEY_COLUMN_KEYS = ['el1Cost', 'el2Cost', 'installCost'] as const;

export function isSortableColumn(key: string): key is SortableColumnKey {
  return (
    !!key &&
    !(PHOTO_COLUMN_KEYS as readonly string[]).includes(key) &&
    !(COST_COLUMN_KEYS as readonly string[]).includes(key)
  );
}

/** A column's alignment: the server's `align` hint when sent, else right for the known money columns. */
export function columnAlign(c: Pick<Column, 'key' | 'align'>): 'left' | 'right' {
  if (c.align) return c.align;
  return (MONEY_COLUMN_KEYS as readonly string[]).includes(c.key) ? 'right' : 'left';
}

/**
 * The header count text: rows AND outlets, honestly (paging is by row; an outlet can have several
 * rows), e.g. "1,812 rows · 1,503 outlets". Falls back to rows only when the server sent no outlet count.
 */
export function reportCountLabel(total: number, totalOutlets: number | undefined): string {
  const n = (v: number) => v.toLocaleString('en-IN');
  const rows = `${n(total)} row${total === 1 ? '' : 's'}`;
  if (totalOutlets == null) return rows;
  return `${rows} · ${n(totalOutlets)} outlet${totalOutlets === 1 ? '' : 's'}`;
}

/** The header-click cycle for one column: unsorted → asc → desc → back to the default order (null). */
export function nextSort(
  current: { by: SortableColumnKey; dir: SortDir } | null,
  key: SortableColumnKey,
): { by: SortableColumnKey; dir: SortDir } | null {
  if (!current || current.by !== key) return { by: key, dir: 'asc' };
  if (current.dir === 'asc') return { by: key, dir: 'desc' };
  return null;
}

function toParams(f: OutletReportFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.siteCode?.trim()) p.set('siteCode', f.siteCode.trim());
  if (f.town?.trim()) p.set('town', f.town.trim());
  if (f.region?.trim()) p.set('region', f.region.trim());
  if (f.state?.trim()) p.set('state', f.state.trim());
  if (f.vendorId) p.set('vendorId', f.vendorId);
  // `all` is the server default → omitted (byte-identical to the pre-toggle request).
  if (f.mode === 'recce' || f.mode === 'installed') p.set('mode', f.mode);
  // No sort → no params (the server keeps its default order: outlet code asc).
  if (f.sortBy && isSortableColumn(f.sortBy)) {
    p.set('sortBy', f.sortBy);
    p.set('sortDir', f.sortDir === 'desc' ? 'desc' : 'asc');
  }
  return p;
}

/** Fetch one on-screen page of the report. */
export function fetchOutletReport(f: OutletReportFilters = {}): Promise<ApiResponse<OutletReportResult>> {
  const p = toParams(f);
  if (f.fresh) p.set('fresh', '1');
  p.set('page', String(f.page ?? 1));
  p.set('limit', String(f.limit ?? 50));
  return api.get<OutletReportResult>(`/api/reports/outlet-execution?${p.toString()}`);
}

/**
 * Browser `<img src>` for a photo cell's backend view-path. The report streams photos through
 * the auth-gated `/api/media/view` proxy (the session cookie is injected same-origin). The
 * contract hands a proxy-relative path (e.g. `/media/view?key=…`), so the browser URL is
 * `"/api" + viewPath`. Defensive: an already `/api`-prefixed value passes through, a legacy
 * `/v1/…` backend surface is remapped onto `/api/…`, and a bare path still gets an `/api` prefix.
 */
export function reportMediaSrc(viewPath: string): string {
  const p = (viewPath ?? '').trim();
  if (!p) return '';
  if (p.startsWith('/api/')) return p;
  if (p.startsWith('/v1/')) return `/api/${p.slice('/v1/'.length)}`;
  if (p.startsWith('/')) return `/api${p}`;
  return `/api/${p}`;
}

/** Google Maps link for a photo cell's capture location. */
export function gpsMapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps?q=${lat},${lng}`;
}

/** Hard cap on outlets per PowerPoint export (mirrors the backend 1–20 rule; raised from 3 on 2026-11-07). */
export const PPTX_MAX_OUTLETS = 20;

/**
 * An IST (Asia/Kolkata) `YYYY-MM-DD` stamp for the download filename, so it matches the IST dates
 * shown everywhere in the report (NOT UTC `toISOString()`, which rolls a day early for late-evening
 * IST). `en-CA` formats as `YYYY-MM-DD`.
 */
export function istDateStamp(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Download the full report as .xlsx. Fetches the auth-gated stream (cookie injected by the /api
 * proxy) into a blob and triggers a browser save. The export includes every column — pinned,
 * scrollable AND excel-only audit columns. Returns an error string on failure, else null.
 */
export async function downloadOutletReportXlsx(f: OutletReportFilters = {}): Promise<string | null> {
  const p = toParams(f);
  // Pass our own origin so the backend (behind the Next proxy, blind to the public origin) can make
  // the in-sheet photo links ABSOLUTE on this app's `/api` surface — clickable from the opened Excel
  // file in this same logged-in browser. The backend validates it and falls back to a relative link.
  if (typeof window !== 'undefined' && window.location?.origin) {
    p.set('origin', window.location.origin);
  }
  try {
    const res = await fetch(`/api/reports/outlet-execution.xlsx?${p.toString()}`, {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) {
      return res.status === 403
        ? 'You are not allowed to download this report.'
        : `Download failed (${res.status}).`;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${xlsxFileStem(f.mode)}-${istDateStamp()}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke LATE: Safari/iOS can fail a blob download whose URL is revoked straight after the click.
    setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS);
    return null;
  } catch {
    return 'Could not download the report. Please try again.';
  }
}

/**
 * Download the Recce Report as a PowerPoint (.pptx) for the SELECTED outlets — one slide per outlet,
 * 1–PPTX_MAX_OUTLETS (20) outlets. Fetches the auth-gated stream (cookie injected by the /api proxy)
 * into a blob and triggers a browser save. Returns an error string on failure, else null. The bound is validated
 * both here (fast feedback) and on the backend (authoritative 400).
 */
export async function downloadOutletReportPptx(
  outletCodes: string[],
  // `all` + `recce` → the recce slide; `installed` → the before/after slide. The deck covers exactly
  // the selected outlets either way.
  mode: ReportMode = 'all',
): Promise<string | null> {
  const codes = Array.from(new Set(outletCodes.map((c) => c.trim()).filter(Boolean)));
  if (codes.length === 0) return 'Select at least one outlet for a PPT export.';
  if (codes.length > PPTX_MAX_OUTLETS) return `PPT export is limited to ${PPTX_MAX_OUTLETS} outlets.`;
  const p = new URLSearchParams();
  p.set('outletCodes', codes.join(','));
  if (mode === 'installed') p.set('mode', 'installed');
  try {
    const res = await fetch(`/api/reports/outlet-execution.pptx?${p.toString()}`, {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) {
      if (res.status === 403) return 'You are not allowed to download this report.';
      if (res.status === 400) return `Select 1–${PPTX_MAX_OUTLETS} outlets for a PPT export.`;
      return `Download failed (${res.status}).`;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${mode === 'installed' ? 'installation' : 'recce'}-report-${istDateStamp()}.pptx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS);
    return null;
  } catch {
    return 'Could not download the report. Please try again.';
  }
}
