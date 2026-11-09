/* ─── Execution-funnel recce-mode toggle (All / App / Manual) ───────────────────
   Pure vocabulary + query helpers shared by the analytics client (`/api/analytics/*`) and the ASM
   review client (`/api/approval/*`). Kept in its own module (no imports) so both API clients can
   use it without an import cycle. See docs/plans/FUNNEL-RECCE-MODE-TOGGLE-PLAN.md (D1–D8).
─────────────────────────────────────────────────────────────────────────────── */

/**
 * The Execution-funnel source filter: every funnel row below "Total outlets" counts only APP
 * recces, only MANUAL recces, or both. Sent to the backend as `recceMode=APP|MANUAL`; `ALL` is the
 * default and is OMITTED from the query (byte-identical to the pre-toggle request). Scope = the
 * Execution funnel + its drill-downs/Excel ONLY (D7) — KPI tiles, the element funnel, scorecards
 * and the map are never filtered.
 */
export type RecceModeFilter = 'ALL' | 'APP' | 'MANUAL';

export const RECCE_MODE_FILTERS: readonly RecceModeFilter[] = ['ALL', 'APP', 'MANUAL'];

export const RECCE_MODE_LABELS: Record<RecceModeFilter, string> = {
  ALL: 'All',
  APP: 'App',
  MANUAL: 'Manual',
};

/**
 * Parse the page URL's `?mode=` value (`all|app|manual`, case-insensitive). Anything missing or
 * unknown falls back to `ALL` — a stale/garbled link never breaks the dashboard.
 */
export function parseRecceModeParam(value: string | null | undefined): RecceModeFilter {
  const v = value?.trim().toUpperCase();
  return v === 'APP' || v === 'MANUAL' ? v : 'ALL';
}

/** The page-URL `?mode=` value for a filter (lower-case), or null for ALL (the param is dropped). */
export function recceModeUrlValue(mode: RecceModeFilter): string | null {
  return mode === 'ALL' ? null : mode.toLowerCase();
}

/** Append `recceMode` to an API query when it narrows (APP / MANUAL); ALL / undefined adds nothing. */
export function appendRecceMode(params: URLSearchParams, mode: RecceModeFilter | null | undefined): void {
  if (mode === 'APP' || mode === 'MANUAL') params.set('recceMode', mode);
}

/** Copy for the not-applicable ASM-approved stage under MANUAL (D3). */
export const ASM_NOT_APPLICABLE_LABEL = 'N/A — manual recces skip ASM';

/**
 * The drill-down scope for an Execution-funnel row: the narrowing mode (APP / MANUAL, or undefined
 * for ALL / a mode-independent row) and a sheet title suffixed with the mode so the sheet — and the
 * numbers in it — are honest about the filter (e.g. "HO approved · Manual").
 */
export function funnelDrillScope(
  label: string,
  recceMode?: RecceModeFilter,
): { title: string; recceMode?: RecceModeFilter } {
  if (recceMode === 'APP' || recceMode === 'MANUAL') {
    return { title: `${label} · ${RECCE_MODE_LABELS[recceMode]}`, recceMode };
  }
  return { title: label };
}

/** The funnel caption (D1): rows count recces (installs per recce), not distinct outlets. */
export const FUNNEL_COUNTS_CAPTION = 'Counts recces, not outlets';
