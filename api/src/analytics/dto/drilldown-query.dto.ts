import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { RecceModeFilter } from '../../common/recce-mode-filter';

/**
 * The drillable Analytics tiles. Each value maps (in AnalyticsService.drilldown) to a scoped
 * `where` that EXACTLY reproduces the count the matching summary tile shows, so a tile and its
 * drill-down list can never diverge. Kebab-case string values are the query contract.
 */
export enum DrilldownMetric {
  /** Scoped outlet universe (Site). byElementType []. */
  TOTAL_OUTLETS = 'total-outlets',
  /** All scoped recces (any status/mode) — the funnel's recce-event total. */
  RECCE = 'recce',
  /** ASM-approved: APPROVED app recces (APP-only — a MANUAL recce skips ASM). */
  ASM_APPROVED = 'asm-approved',
  /** HO-approved / installable: APPROVED && hoReviewStatus APPROVED. */
  HO_APPROVED = 'ho-approved',
  /** All scoped installations. */
  INSTALLED = 'installed',
  /** Audited installations (AUDIT_APPROVED, or AUDIT_REJECTED overruled by HO — common/install-outcome). */
  AUDITED = 'audited',
  /** ASM review queue: SUBMITTED app recces (APP-only — MANUAL skips ASM). */
  PENDING_ASM_REVIEW = 'pending-asm-review',
  /** HO review queue: APP ASM-approved+HO-pending OR MANUAL SUBMITTED+HO-pending. */
  PENDING_HO_REVIEW = 'pending-ho-review',
  /** Installations awaiting audit (SUBMITTED). */
  PENDING_INSTALL_AUDIT = 'pending-install-audit',
  /** Rejected recces (REJECTED). */
  REJECTED_RECCE = 'rejected-recce',
  /** Rejected installations (AUDIT_REJECTED not overruled by HO — HO pending / upheld / none). */
  REJECTED_INSTALL = 'rejected-install',
  /** App recces (recceMode APP). */
  RECCES_APP = 'recces-app',
  /** Manual recces (recceMode MANUAL). */
  RECCES_MANUAL = 'recces-manual',
}

/**
 * Query for GET /v1/analytics/drilldown — the sheet-shaped per-tile record list. Paging is
 * KEYSET (cursor), not offset: the client passes the id of the last row it already holds and the
 * server returns the next `limit` rows AFTER it. `@Type` is explicit (not relying on
 * enableImplicitConversion) so `limit` coerces deterministically before the bounds run.
 */
export class DrilldownQueryDto {
  /** Which tile to drill into. Required; enum-validated (an unknown value → 400). */
  @IsEnum(DrilldownMetric)
  metric!: DrilldownMetric;

  /**
   * Admin drill-down: narrow to ONE vendor's records (for a vendor-scorecard-row click).
   * Honoured ONLY for CLIENT_ADMIN / GIFSY_ADMIN. For a VENDOR_HO / ASM it is IGNORED — that
   * caller stays fail-closed to their own scope (they can never surface a foreign fleet).
   */
  @IsOptional()
  @IsString()
  vendorId?: string;

  /**
   * This app's origin (e.g. https://app.kwality.in), passed by the FE so the .xlsx export's photo
   * hyperlinks resolve as ABSOLUTE links. The report builder validates/sanitises it; an absent or
   * implausible value degrades to a relative link.
   */
  @IsOptional()
  @IsString()
  origin?: string;

  /**
   * Keyset cursor: the id of the LAST row the client already holds. Omitted on the first page;
   * each subsequent page passes it so the server seeks PAST that row (cursor paging). This is
   * immune to the duplicate/skip that OFFSET paging suffers when rows are inserted or deleted
   * between fetches. An id that no longer exists simply yields an empty page (the sheet stops).
   */
  @IsOptional()
  @IsString()
  afterId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  /**
   * Execution-funnel All / App / Manual toggle (default ALL = unfiltered). Narrows recce metrics by
   * `recceMode` and installation metrics by `recce.recceMode`; IGNORED for `total-outlets` (D2). It
   * only ever narrows the caller's resolved scope. Unknown value → 400.
   */
  @IsOptional()
  @IsEnum(RecceModeFilter, {
    message: `recceMode must be one of: ${Object.values(RecceModeFilter).join(', ')}`,
  })
  recceMode?: RecceModeFilter;
}
