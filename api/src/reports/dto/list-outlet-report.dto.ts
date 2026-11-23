import { IsOptional, IsString, IsInt, IsIn, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import {
  REPORT_MODES,
  REPORT_SORT_DIRS,
  REPORT_SORT_KEYS,
  type ReportMode,
  type ReportSortDir,
  type ReportSortKey,
} from '../outlet-execution.helper';

/**
 * Filters for the Outlet Execution Report (GET /v1/reports/outlet-execution[.xlsx]). All optional;
 * text filters are case-insensitive `contains`. page/limit apply to the on-screen JSON view only
 * (the .xlsx export returns every matching row up to a hard server cap).
 */
export class ListOutletReportDto {
  @IsOptional()
  @IsString()
  siteCode?: string;

  @IsOptional()
  @IsString()
  town?: string;

  @IsOptional()
  @IsString()
  region?: string;

  @IsOptional()
  @IsString()
  state?: string;

  @IsOptional()
  @IsString()
  vendorId?: string;

  /**
   * Comma-separated outlet codes for the PPT export (GET /v1/reports/outlet-execution.pptx) — 1–20
   * codes (PPTX_MAX_OUTLETS), validated in the service (else 400). Ignored by the JSON table + xlsx paths.
   */
  @IsOptional()
  @IsString()
  outletCodes?: string;

  /**
   * The report variant (the screen's All | Recce | Installed toggle) — same full column layout for
   * every value; it decides WHICH outlets/rows are listed:
   *   - `all` (default) — every outlet incl. a "Not started" row for an outlet with no recce;
   *   - `recce`         — only outlets with ≥1 recce, only actual recce rows;
   *   - `installed`     — only outlets with ≥1 installed recce, only recces with an installation
   *                       (+ the before/after slide for .pptx; `all`/`recce` use the recce slide).
   * `@IsIn` rejects any OTHER value with a 400 (never silently widened) — only an OMITTED `mode`
   * defaults to `all` (the service's `reportMode` normalises `undefined` → `all`, byte-identical to the
   * pre-toggle default).
   */
  @IsOptional()
  @IsIn([...REPORT_MODES])
  mode?: ReportMode;

  /**
   * Click-to-sort on ANY non-photo report column (server-side, exact across every page — paging is by
   * report row; the .xlsx download follows it). Whitelisted to {@link REPORT_SORT_KEYS} — any other
   * value (incl. a photo column) is a 400. Outlet-level keys map to a fixed Prisma `orderBy`; every
   * other key is sorted by the service's row sort-key pass (raw input never reaches the query).
   * Omitted ⇒ the default order (outlet code asc, id asc, then the outlet's recces app-first /
   * oldest-first). Ignored by .pptx.
   */
  @IsOptional()
  @IsIn([...REPORT_SORT_KEYS])
  sortBy?: ReportSortKey;

  /** Sort direction for `sortBy` (default `asc`); ignored when `sortBy` is omitted. */
  @IsOptional()
  @IsIn([...REPORT_SORT_DIRS])
  sortDir?: ReportSortDir;

  /**
   * The caller's browser origin (`window.location.origin`), sent ONLY by the .xlsx download so the
   * backend — which sits behind the Next proxy and can't know the public origin — can build ABSOLUTE
   * photo hyperlinks (`<origin>/api/media/view?key=…`) that open from Excel. Validated as a plausible
   * `http(s)://host` before use (invalid ⇒ relative-link fallback); never affects the JSON view.
   */
  @IsOptional()
  @IsString()
  origin?: string;

  /**
   * `fresh=1` — the screen's Refresh button: bypass (and replace) the ~60 s cached row ORDER so the
   * page reflects the DB right now. Page turns omit it and reuse the cached order. Only `1` accepted.
   */
  @IsOptional()
  @IsIn(['1'])
  fresh?: '1';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}
