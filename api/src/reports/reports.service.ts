import { BadRequestException, ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import PptxGenJS from 'pptxgenjs';
import { Jimp, defaultFormats } from 'jimp';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from '../notifications/msg91.service';
import { PosmMediaService } from '../capture/posm-media.service';
import { sniffImageMime } from '../media/watermark.util';
import { decodeRefusal, JPEG_DECODE_OPTS } from '../common/image-guard';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  DEFAULT_SLIDE_LAYOUT,
  planRecceSlide,
  planInstalledSlide,
  pptxDimsLabel,
  type PlanElementInput,
  type SlidePlan,
} from './outlet-pptx.helper';
import {
  readPhoto,
  reportColumns,
  canSeeElementCosts,
  COST_COLUMNS,
  cellSortValue,
  compareSortValues,
  isOutletSortKey,
  rowSortNeeds,
  sortKindFor,
  type OutletSortKey,
  type RepRecce,
  type ReportMode,
  type ReportSortDir,
  type SortValue,
} from './outlet-execution.helper';
import {
  EmailReportsConfig,
  DEFAULT_ASM_RECCE_REMINDER,
  mergeEmailReportsConfig,
  readEmailReportsConfig,
} from './reports.config';
import { istDateLabel, istDateOnlyUtc, istHour } from './reports.time';
import { UpdateEmailReportsConfigDto } from './dto/update-email-reports-config.dto';
import { ListOutletReportDto } from './dto/list-outlet-report.dto';
import { tenantScope, vendorScope } from '../common/tenant-scope';
import { ASM_REJECTED_WHERE } from '../common/asm-rejected';
import { findSitesByOutletCodes, outletCodeKey, sameOutletCode } from '../common/outlet-code';
import { displayOutletCode, PROVISIONAL_CODE_PREFIX } from '../common/provisional-code';
import { streamXlsx, type HyperlinkCell } from '../common/xlsx';
import { ElementCostService } from '../payments/element-cost.loader';
import type { Readable } from 'node:stream';
import {
  buildOutletExecutionRows,
  mediaHyperlinkTarget,
  type Cell,
  type ReportColumn,
  type ReportRow,
  type RepSite,
} from './outlet-execution.helper';

/** Rows pulled per DB round-trip while streaming the xlsx — bounds peak memory, not the total. */
const OUTLET_EXPORT_BATCH = 1_000;

/** The header band colour (a clean brand-ish green) for the Recce Report PPT slides. */
const PPTX_HEADER_GREEN = '1F7A3D';
/**
 * Max outlets per PPT export (owner spec; raised 3 → 20 on 2026-11-07). Keeps the in-memory deck of
 * downscaled, quality-75 base64 JPEGs bounded (a 20-outlet deck measured ~2.5 MB).
 */
export const PPTX_MAX_OUTLETS = 20;
/**
 * JPEG quality for embedded slide photos. jimp's encoder defaults to 100; 75 measured ~4× smaller
 * decks at the same build time with no visible loss on a slide.
 */
export const PPTX_JPEG_QUALITY = 75;
/**
 * Longest-side cap (px) for an embedded recce photo. Phone photos are multi-thousand-px; downscaling
 * to this before the JPEG re-encode bounds each slide's image bytes (and peak memory) for EVERY
 * export, while staying sharp on a 13.33in-wide slide. Aspect is always preserved (scaleToFit).
 */
const PPTX_IMG_MAX_PX = 1280;

/**
 * jimp image decoders, built ONCE from jimp's bundled default formats and used DIRECTLY (not via
 * `Jimp.read`, which lazily `import()`s the pure-ESM `file-type` — throwing under the CommonJS Jest
 * VM). Mirrors the decode path in `media/watermark.util`. A webp / PDF / corrupt buffer has no
 * decoder → the element renders caption-only rather than crashing the export.
 */
let PPTX_DECODERS: Map<
  string,
  (buffer: Buffer) => Promise<{ data: Buffer; width: number; height: number }>
> | null = null;
function pptxDecoders() {
  if (!PPTX_DECODERS) {
    PPTX_DECODERS = new Map();
    for (const make of defaultFormats) {
      const fmt = make();
      if (fmt.decode) PPTX_DECODERS.set(fmt.mime, fmt.decode as never);
    }
  }
  return PPTX_DECODERS;
}

/**
 * The ONE Prisma include that feeds the full 57-column Outlet Execution Report row builder (column
 * overhaul 2026-11-06 — the report is always the full layout now, so there is a single include for
 * both modes). ONE ROW PER RECCE: load ALL of the outlet's recces (1 app + N manual). A Site
 * `findMany` with this `include` returns ALL Site scalars (region/state/cluster/asmIdCode/lat/lng/
 * createdAt/rsCode/rsName/status/beatName/address/pincode/…) so the outlet-master columns need no explicit select. `include`
 * (not `select`) on the recce returns ALL Recce scalars — recceMode, status, hoReviewStatus,
 * observedOutletName, capturedAt/receivedAt, the ASM/HO approval stamps + rejection reasons — so the
 * RepRecce fields flow through. Loaded explicitly: the USER relations (submittedBy promoterCode + name,
 * approvedBy + hoReviewedBy names), each ReccePosm's `posmType` (name + measurement) and its 1:1
 * InstallPosm (all scalars — id, photo, capture geo, distanceFromRecce), and the installation (all
 * scalars — status, dates, isDirect, hoReviewStatus, rejection reasons — plus the installer / auditor
 * / HO-reviewer user relations). Recces are ordered app-first then manual oldest-first for a stable,
 * page-safe row order.
 */
/** The recce / installation SUBMITTER fields the "… Done By" columns read (see doneByLabel) — shared
 *  by the display include AND the row sort-key select so a sort can never differ from the display. */
const SUBMITTER_SELECT = { select: { promoterCode: true, name: true } } as const;

const OUTLET_REPORT_INCLUDE = {
  // The servicing vendor's name feeds the "Vendor" report column (the vendorId filter targets this
  // relation) — select only `name`, never the whole Vendor row.
  vendor: { select: { name: true } },
  recces: {
    orderBy: [{ recceMode: 'asc' }, { receivedAt: 'asc' }, { id: 'asc' }],
    include: {
      // "Recce Done By" = promoterCode (name feeds the "<name> (no employee ID)" fallback). MUST
      // mirror rowSortSelect's SUBMITTER select so the sort order == what is displayed.
      submittedBy: SUBMITTER_SELECT,
      approvedBy: { select: { name: true } },
      hoReviewedBy: { select: { name: true } },
      // `include` returns ALL ReccePosm scalars (id + markup JSON included); posmType carries the
      // name AND measurement (DIMENSION/UNIT) for the Total-Dimm column; installPosm (all scalars)
      // gives the per-element install id, photo geo + distanceFromRecce.
      posms: {
        include: {
          posmType: { select: { name: true, measurement: true } },
          installPosm: true,
        },
      },
      // The installation `include` returns ALL its scalars (status, capturedAt, auditedAt, isDirect,
      // hoReviewStatus, hoReviewedAt, rejection reasons); only the USER relations are explicit.
      installation: {
        include: {
          submittedBy: SUBMITTER_SELECT, // "Installation Done By"
          auditedBy: { select: { name: true } },
          hoReviewedBy: { select: { name: true } },
        },
      },
    },
  },
} satisfies Prisma.SiteInclude;

/** The report include — the single full include (both modes load everything the 57-column layout
 *  needs; `mode` only drives the row filter in the helper). */
function outletReportInclude(_mode: ReportMode): Prisma.SiteInclude {
  return OUTLET_REPORT_INCLUDE;
}

/** Normalise the DTO's `mode` query param to the report variant. An omitted mode is `all` (the
 *  pre-toggle default: every outlet incl. "Not started"); the DTO 400s any unknown value. */
function reportMode(mode: string | undefined): ReportMode {
  return mode === 'installed' ? 'installed' : mode === 'recce' ? 'recce' : 'all';
}

/**
 * The per-mode outlet narrowing for the report's Site `where` — pushed into the query so `total`,
 * paging and the "N outlets" header count ONLY the outlets the mode lists (the row builder applies
 * the matching row filter, so the two can never disagree):
 *   - `all`       → no narrowing (every outlet, incl. no-recce "Not started" ones);
 *   - `recce`     → outlets with ≥1 recce;
 *   - `installed` → outlets with ≥1 recce that has an installation.
 */
export function reportModeSiteWhere(mode: ReportMode): Prisma.SiteWhereInput {
  if (mode === 'installed') return { recces: { some: { installation: { isNot: null } } } };
  if (mode === 'recce') return { recces: { some: {} } };
  return {};
}

/** The default report order (no `sortBy`): outlet code asc, then the unique `id` tiebreaker. */
const DEFAULT_OUTLET_ORDER: Prisma.SiteOrderByWithRelationInput[] = [{ code: 'asc' }, { id: 'asc' }];

/**
 * The click-to-sort WHITELIST: report column key → the Site `orderBy` for a direction. The ONLY way a
 * `sortBy` reaches Prisma (the DTO's `@IsIn` already 400s anything else; an unmapped key falls back to
 * the default order here too). Nullable Site columns put blanks LAST in both directions (`nulls:
 * 'last'`) so empty cells never flood page 1. `vendor` sorts by the related Vendor's name — Vendor.name
 * is non-null so Prisma offers no `nulls` option there, and Postgres would place vendor-less outlets
 * LAST for asc but FIRST for desc. So BOTH outlet-level ordering queries (the screen's order /
 * ReportOrderCache entry and the .xlsx id snapshot) also select `vendorId` on a vendor sort and pass
 * the full ordered list through {@link vendorlessLast}, which moves the vendor-less outlets (one
 * contiguous, id-ordered block in the DB result) to the END — blanks LAST in both directions, like
 * every other column, from ONE query (no second snapshot to drift). `outletStatus` sorts by the
 * SiteStatus enum's declaration order.
 */
const OUTLET_SORT_MAP: Record<OutletSortKey, (dir: ReportSortDir) => Prisma.SiteOrderByWithRelationInput> = {
  region: (sort) => ({ region: { sort, nulls: 'last' } }),
  state: (sort) => ({ state: { sort, nulls: 'last' } }),
  cluster: (sort) => ({ cluster: { sort, nulls: 'last' } }),
  asmId: (sort) => ({ asmIdCode: { sort, nulls: 'last' } }),
  rsCode: (sort) => ({ rsCode: { sort, nulls: 'last' } }),
  rsName: (sort) => ({ rsName: { sort, nulls: 'last' } }),
  outletCode: (sort) => ({ code: sort }),
  outletName: (sort) => ({ name: sort }),
  beatName: (sort) => ({ beatName: { sort, nulls: 'last' } }),
  outletStatus: (sort) => ({ status: sort }),
  address: (sort) => ({ address: { sort, nulls: 'last' } }),
  pincode: (sort) => ({ pincode: { sort, nulls: 'last' } }),
  // Lat / Long display the same Decimal at 6 dp, so the numeric DB order IS the displayed order.
  lat: (sort) => ({ lat: { sort, nulls: 'last' } }),
  lng: (sort) => ({ lng: { sort, nulls: 'last' } }),
  outletUploadDate: (sort) => ({ createdAt: sort }),
  vendor: (sort) => ({ vendor: { name: sort } }),
};

/**
 * Rows the report emits per outlet, counted IN THE DB (`_count` of the outlet's recces): `all` /
 * `recce` → every recce (all mode adds 1 "Not started" row when the count is 0 — see
 * {@link rowsForCount}); `installed` → only recces WITH an installation. Mirrors
 * buildOutletExecutionRows' row filter exactly, so the row paging can't disagree with the rows built.
 */
function reportRowCountSelect(mode: ReportMode): true | { where: Prisma.RecceWhereInput } {
  return mode === 'installed' ? { where: { installation: { isNot: null } } } : true;
}
function rowsForCount(mode: ReportMode, recceCount: number): number {
  return mode === 'all' ? Math.max(1, recceCount) : recceCount;
}

/** Sites per round-trip in the row sort-key pass — bounds peak memory to one light batch + the keys. */
const ROW_SORT_KEY_BATCH = 2_000;

/**
 * The LIGHT select for the row sort-key pass: only what the row builder needs to enumerate rows (in
 * their within-outlet order + the mode / record filters) and to build the SORTED column's cell —
 * site identity + geo + name, every recce's scalars, its installation's scalars; the per-element
 * posms (+ install posms) and the approver/auditor user names ONLY when the column reads them
 * ({@link rowSortNeeds}). Never the recce markup or any other heavy JSON.
 */
function rowSortSelect(sortBy: string) {
  const needs = rowSortNeeds(sortBy);
  const userName = { select: { name: true } } as const;
  return {
    id: true,
    code: true,
    name: true,
    status: true,
    lat: true,
    lng: true,
    recces: {
      select: {
        id: true,
        recceMode: true,
        status: true,
        hoReviewStatus: true,
        observedOutletName: true,
        capturedAt: true,
        receivedAt: true,
        reviewedAt: true,
        hoReviewedAt: true,
        rejectionReasonCode: true,
        rejectionReason: true,
        hoRejectionReasonCode: true,
        hoRejectionReason: true,
        ...(needs.users ? { approvedBy: userName, hoReviewedBy: userName } : {}),
        ...(needs.submitters ? { submittedBy: SUBMITTER_SELECT } : {}),
        ...(needs.posms
          ? {
              posms: {
                select: {
                  id: true,
                  slotNo: true,
                  originalElementName: true,
                  dimensions: true,
                  photo: true,
                  posmType: { select: { name: true, measurement: true } },
                  installPosm: {
                    select: { id: true, photo: true, captureLat: true, captureLng: true, distanceFromRecce: true },
                  },
                },
              },
            }
          : {}),
        installation: {
          select: {
            status: true,
            capturedAt: true,
            auditedAt: true,
            rejectionReasonCode: true,
            rejectionReason: true,
            hoReviewStatus: true,
            hoReviewedAt: true,
            hoRejectionReason: true,
            isDirect: true,
            ...(needs.users
              ? // MUST mirror OUTLET_REPORT_INCLUDE's user selects (name only): reviewerLabel falls back
                // to promoterCode, so loading more here would sort by a value the screen never shows.
                { auditedBy: userName, hoReviewedBy: userName }
              : {}),
            ...(needs.submitters ? { submittedBy: SUBMITTER_SELECT } : {}),
          },
        },
      },
    },
  } satisfies Prisma.SiteSelect;
}

/** One report row's position in a row-level sort: its outlet, row id, within-outlet index, key. */
interface RowSortEntry {
  siteId: string;
  code: string;
  rowId: string;
  idx: number;
  value: SortValue;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The cacheable ORDERED row index of one report query — ids + counts only (never row data / photos):
 * `outlets` = outlets in DB sort order with their row counts (default / outlet-level sort); `rows` =
 * every report row in per-row sort order.
 */
export type ReportOrder =
  | { kind: 'outlets'; outlets: { id: string; n: number }[] }
  | { kind: 'rows'; entries: { siteId: string; rowId: string }[]; totalOutlets: number };

/** Page turns reuse an order for this long (the screen's Refresh sends `fresh=1` to bypass it). */
export const REPORT_ORDER_TTL_MS = 60_000;
/** At most this many cached orders … */
export const REPORT_ORDER_MAX_ENTRIES = 50;
/** … holding at most this many ids in total (~100 B each → ≤ ~30 MB), whichever bound bites first. */
export const REPORT_ORDER_MAX_ITEMS = 300_000;

/**
 * A tiny per-instance LRU + TTL cache of {@link ReportOrder}s for the on-screen report's page turns.
 * Keys are built by the caller from EVERYTHING that defines the result (caller role + user id + the
 * fully-resolved scoped `where` + mode + sort), so an entry can never be served to another tenant,
 * fleet or user. The .xlsx export never reads it (always fresh).
 */
export class ReportOrderCache {
  private readonly map = new Map<string, { order: ReportOrder; at: number; size: number }>();
  private items = 0;

  constructor(
    private readonly ttlMs = REPORT_ORDER_TTL_MS,
    private readonly maxEntries = REPORT_ORDER_MAX_ENTRIES,
    private readonly maxItems = REPORT_ORDER_MAX_ITEMS,
  ) {}

  get(key: string, now = Date.now()): ReportOrder | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (now - hit.at > this.ttlMs) {
      this.delete(key);
      return undefined;
    }
    // LRU touch: re-insert so Map order = least- → most-recently used.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.order;
  }

  set(key: string, order: ReportOrder, now = Date.now()): void {
    const size = order.kind === 'rows' ? order.entries.length : order.outlets.length;
    this.delete(key);
    if (size > this.maxItems) return; // too big to keep — served fresh every time
    this.map.set(key, { order, at: now, size });
    this.items += size;
    while (this.map.size > this.maxEntries || this.items > this.maxItems) {
      const oldest = this.map.keys().next().value as string;
      this.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }

  private delete(key: string): void {
    const hit = this.map.get(key);
    if (!hit) return;
    this.items -= hit.size;
    this.map.delete(key);
  }
}

/**
 * The report's Site `orderBy` for the DTO's `sortBy`/`sortDir`. No (or an unmapped) `sortBy` → the
 * default order EXACTLY (code asc, id asc). A sort ALWAYS ends with the unique `{ id: 'asc' }`
 * tiebreaker (Site.code is unique only per tenant, and region/state/… repeat freely), so skip/take
 * paging is deterministic and never skips or duplicates an outlet across pages. `outletCode` keeps a
 * code tie (platform-wide view) ordered by id too.
 */
export function outletReportOrderBy(
  sortBy: string | undefined,
  sortDir: string | undefined,
): Prisma.SiteOrderByWithRelationInput[] {
  const build = sortBy && Object.prototype.hasOwnProperty.call(OUTLET_SORT_MAP, sortBy)
    ? OUTLET_SORT_MAP[sortBy as OutletSortKey]
    : undefined;
  if (!build) return DEFAULT_OUTLET_ORDER.map((o) => ({ ...o }));
  const dir: ReportSortDir = sortDir === 'desc' ? 'desc' : 'asc';
  return [build(dir), { id: 'asc' }];
}

/**
 * Vendor sort only: STABLY move the vendor-less outlets to the end of an already-DB-ordered list
 * (`[{ vendor: { name } }, { id: 'asc' }]`). In that DB result the vendor-less outlets tie on a NULL
 * name, so they form ONE contiguous block already ordered by the `id` tiebreak (first for desc, last
 * for asc); a stable partition keeps both halves' DB order exactly. Any other sort → unchanged.
 */
export function vendorlessLast<T extends { vendorId?: string | null }>(sortBy: string | undefined, rows: T[]): T[] {
  if (sortBy !== 'vendor') return rows;
  return [...rows.filter((r) => r.vendorId != null), ...rows.filter((r) => r.vendorId == null)];
}

/** The raw digest counts for one tenant (all tenant-scoped, never cross-tenant). */
export interface DigestCounts {
  pendingRecceReview: number;
  pendingHoReview: number;
  pendingInstallAudit: number;
  openManualTasks: number;
  manualPendingReview: number;
  staleRecces: number;
  staleInstalls: number;
  /** Recces ASM-approved in the last 24h (status APPROVED, regardless of HO). */
  approvedRecceLast24h: number;
  /** Recces HO-approved (installable) in the last 24h (status APPROVED && hoReviewStatus APPROVED). */
  hoApprovedRecceLast24h: number;
  rejectedRecceLast24h: number;
}

/** The digest-type discriminator stored on EmailDigestLog (idempotency ledger). */
const DAILY_DIGEST = 'DAILY_DIGEST';

/**
 * ReportsService — the automated per-tenant email digest (pending work + stale-item reminders).
 *
 * Config lives on `Client.settings.emailReports` (settings-backed, merged without clobbering
 * siblings). Counts are computed DIRECTLY with tenant-scoped Prisma counts (NOT via
 * AnalyticsService) — every query pins ONE clientId, so a digest can never leak another tenant's
 * rows. Delivery reuses the chassis MSG91 SMTP transport (Msg91Service.sendEmail), which has a
 * DEV bypass that LOGS instead of sending when MSG91_SMTP_PASS is unset (fully testable locally).
 *
 * The hourly cron (see reports.cron.ts) calls {@link runDailyDigestCron}; idempotency is the
 * `EmailDigestLog` unique ledger (clientId, digestType, forDate) — a P2002 means "already sent
 * today" so a restart / double-fire never double-emails.
 */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly msg91: Msg91Service,
    private readonly posmMedia: PosmMediaService,
    // Element-cost columns (payments module). Optional so the many unit tests that build the service
    // by hand keep working; without it the report simply never carries cost columns.
    @Optional() private readonly elementCosts?: ElementCostService,
  ) {}

  // ── Config (tenant-scoped by the caller's clientId) ───────────────────────────────

  /** GET /v1/reports/config — the tenant's emailReports config (defaults when unset). */
  async getConfig(user: JwtPayload): Promise<EmailReportsConfig> {
    const client = await this.prisma.client.findUnique({
      where: { id: user.clientId },
      select: { settings: true },
    });
    return readEmailReportsConfig(client?.settings);
  }

  /**
   * PUT /v1/reports/config — validate (DTO) + de-dup recipients (case-insensitive), MERGE into
   * Client.settings without clobbering sibling keys, return the saved config. Field-level rules
   * (valid emails, hour 0–23, thresholds >= 1) are enforced by the DTO; this normalizes.
   */
  async putConfig(
    user: JwtPayload,
    dto: UpdateEmailReportsConfigDto,
  ): Promise<EmailReportsConfig> {
    const config: EmailReportsConfig = {
      enabled: dto.enabled,
      recipients: this.dedupeEmails(dto.recipients),
      sendHourLocal: dto.sendHourLocal,
      staleRecceHours: dto.staleRecceHours,
      staleInstallHours: dto.staleInstallHours,
      asmRecceReminders: dto.asmRecceReminders ?? DEFAULT_ASM_RECCE_REMINDER,
    };

    // Read-modify-write the settings blob so the emailReports key merges in WITHOUT clobbering
    // posmCapture / geoFence / any other sibling setting on the same tenant. Wrapped in an
    // interactive transaction (re-read + merge + write on one connection) to shrink the
    // lost-update window against a concurrent settings writer. NOTE: this is a mitigation, not
    // a hard lock — a fully race-safe fix (SELECT … FOR UPDATE / JSON-path write) is a broader
    // settings-layer concern shared by every settings editor; tracked as a residual.
    await this.prisma.$transaction(async (tx) => {
      const client = await tx.client.findUnique({
        where: { id: user.clientId },
        select: { settings: true },
      });
      const merged = mergeEmailReportsConfig(client?.settings, config);
      await tx.client.update({
        where: { id: user.clientId },
        data: { settings: merged as Prisma.InputJsonValue },
      });
    });
    return config;
  }

  // ── Preview + manual send ─────────────────────────────────────────────────────────

  /** GET /v1/reports/preview — the rendered digest HTML + raw counts, WITHOUT sending. */
  async preview(user: JwtPayload): Promise<{ html: string; counts: DigestCounts }> {
    const now = new Date();
    const config = await this.getConfig(user);
    const { name } = await this.tenantName(user.clientId);
    const counts = await this.computeCounts(user.clientId, config, now);
    const html = this.buildDigestHtml(name, counts, now);
    return { html, counts };
  }

  /**
   * POST /v1/reports/send-now — build + email the digest to the configured recipients NOW (admin
   * test). Does NOT consult / insert the idempotency ledger (it is a manual test send, exempt
   * from the once-per-day guard). 400 when no recipients are configured.
   */
  async sendNow(
    user: JwtPayload,
  ): Promise<{ sent: boolean; recipients: string[]; html: string }> {
    const now = new Date();
    const config = await this.getConfig(user);
    if (config.recipients.length === 0) {
      throw new BadRequestException('no recipients configured');
    }
    const { name } = await this.tenantName(user.clientId);
    const counts = await this.computeCounts(user.clientId, config, now);
    const html = this.buildDigestHtml(name, counts, now);
    const subject = this.subject(name, now);

    await this.msg91.sendEmail({ to: config.recipients, subject, html });
    this.logger.log(
      `send-now: digest for "${name}" (${user.clientId}) sent to ${config.recipients.length} recipient(s)`,
    );
    return { sent: true, recipients: config.recipients, html };
  }

  // ── Scheduled sweep (called by the hourly cron) ────────────────────────────────────

  /**
   * Hourly idempotent sweep. For EACH client whose emailReports is enabled AND whose
   * sendHourLocal === the current IST hour AND has >= 1 recipient: claim today's slot in the
   * EmailDigestLog unique ledger, then build + send. A P2002 on the claim means the digest was
   * already sent today (restart / double-fire) → skip. Every tenant is wrapped so one failure
   * never aborts the loop. `now` is injectable for tests (defaults to real time).
   */
  async runDailyDigestCron(now: Date = new Date()): Promise<void> {
    const currentHour = istHour(now);
    const forDate = istDateOnlyUtc(now);

    let clients: { id: string; name: string; settings: unknown }[];
    try {
      clients = await this.prisma.client.findMany({
        select: { id: true, name: true, settings: true },
      });
    } catch (e) {
      this.logger.error(`digest cron: failed to list clients: ${this.reason(e)}`);
      return;
    }

    for (const client of clients) {
      try {
        const config = readEmailReportsConfig(client.settings);
        if (!config.enabled) continue;
        // Fire from the configured hour ONWARD (not only exactly at it), so a transient send
        // failure earlier in the day is retried on the next hourly tick until it succeeds —
        // at-least-once WITHIN the day. The ledger (claimed below, rolled back on failure)
        // still makes it exactly-once on success: after a successful send every later hour
        // P2002s and skips. A digest that never succeeds by day-end is dropped (forDate rolls).
        if (currentHour < config.sendHourLocal) continue;
        if (config.recipients.length === 0) {
          this.logger.log(
            `digest cron: "${client.name}" (${client.id}) is enabled at hour ${currentHour} but has 0 recipients — skipping`,
          );
          continue;
        }

        // Build BEFORE claiming the ledger so the snapshot in meta is accurate; the claim is the
        // idempotency point. (Building is read-only, so a lost race just discards the work.)
        const counts = await this.computeCounts(client.id, config, now);

        // Idempotency claim — INSERT today's ledger row. A P2002 means another fire (or a prior
        // run today) already sent, so skip WITHOUT emailing. The row is only created AFTER the
        // recipients check, so a logged row always implies a real send attempt.
        try {
          await this.prisma.emailDigestLog.create({
            data: {
              clientId: client.id,
              digestType: DAILY_DIGEST,
              forDate,
              meta: { recipients: config.recipients, counts } as unknown as Prisma.InputJsonValue,
            },
          });
        } catch (e) {
          if (this.isUniqueViolation(e)) {
            this.logger.log(
              `digest cron: "${client.name}" (${client.id}) already sent for ${forDate.toISOString().slice(0, 10)} — skipping`,
            );
            continue;
          }
          throw e;
        }

        const html = this.buildDigestHtml(client.name, counts, now);
        const subject = this.subject(client.name, now);
        try {
          await this.msg91.sendEmail({ to: config.recipients, subject, html });
        } catch (sendErr) {
          // The claim was committed before the send; roll it back so a LATER hour today re-tries
          // (never lose a day's digest to a transient SMTP failure). A rare duplicate on a
          // partial failure is an acceptable trade for a reminder digest.
          await this.prisma.emailDigestLog
            .delete({
              where: { clientId_digestType_forDate: { clientId: client.id, digestType: DAILY_DIGEST, forDate } },
            })
            .catch(() => undefined);
          this.logger.error(
            `digest cron: send failed for "${client.name}" (${client.id}) — rolled back the claim to retry this day: ${this.reason(sendErr)}`,
          );
          continue;
        }
        this.logger.log(
          `digest cron: sent "${client.name}" (${client.id}) to ${config.recipients.length} recipient(s)`,
        );
      } catch (e) {
        // One tenant's failure must NEVER abort the sweep for the others.
        this.logger.error(
          `digest cron: tenant ${client.id} failed: ${this.reason(e)}`,
        );
      }
    }
  }

  // ── Per-ASM pending-recce reminders (threshold-triggered) ──────────────────────────

  /**
   * Email EACH ASM the list of THEIR outlets whose recce is still pending their approval beyond the
   * tenant's `thresholdHours`, with days-pending per outlet. Threshold-triggered (runs every hourly
   * tick); a per-recce `lastRemindedAt` ledger re-reminds a given recce at most every
   * `reminderIntervalHours`, so an ASM is not spammed. Targeted to the ASM's own email — tenant-
   * scoped on every query. One tenant's (or one ASM's) failure never aborts the rest.
   */
  async runAsmRecceReminders(now: Date = new Date()): Promise<void> {
    let clients: { id: string; name: string; settings: unknown }[];
    try {
      clients = await this.prisma.client.findMany({ select: { id: true, name: true, settings: true } });
    } catch (e) {
      this.logger.error(`asm-reminder cron: failed to list clients: ${this.reason(e)}`);
      return;
    }

    for (const client of clients) {
      try {
        const cfg = readEmailReportsConfig(client.settings).asmRecceReminders;
        if (!cfg.enabled) continue;

        const thresholdCutoff = new Date(now.getTime() - cfg.thresholdHours * 3_600_000);
        const remindCutoff = new Date(now.getTime() - cfg.reminderIntervalHours * 3_600_000);

        // Eligible: a SUBMITTED recce (pending ASM approval) in this tenant, received before the
        // threshold, on a site that HAS an assigned ASM, and not reminded within the interval.
        const recces = await this.prisma.recce.findMany({
          where: {
            clientId: client.id,
            status: 'SUBMITTED',
            // APP-only: a MANUAL recce skips the ASM stage (field → HO directly), so it must never
            // be reminded to an ASM as "pending your approval" even when attached to an ASM-owned
            // outlet. hoReviewStatus NONE additionally excludes a RESUBMITTED APP recce (SUBMITTED +
            // APP but HO-bound) — it skipped ASM on resubmit, so the ASM must not be nagged for it.
            // Mirrors the ASM queue filter (approval.service.listQueue: SUBMITTED + APP + NONE).
            recceMode: 'APP',
            hoReviewStatus: 'NONE',
            receivedAt: { lte: thresholdCutoff },
            site: { asmUserId: { not: null } },
            OR: [{ lastRemindedAt: null }, { lastRemindedAt: { lte: remindCutoff } }],
          },
          select: {
            id: true,
            receivedAt: true,
            site: {
              select: {
                code: true, name: true, town: true, asmUserId: true,
                asm: { select: { email: true, name: true, isActive: true } },
              },
            },
          },
        });
        if (recces.length === 0) continue;

        // Group by the assigned ASM — only ACTIVE ASMs with an email can be mailed (others stay
        // eligible, un-stamped, so they are picked up once that ASM has an email/is reactivated).
        interface Grp { email: string; name: string; ids: string[]; items: { label: string; days: number; hours: number }[] }
        const byAsm = new Map<string, Grp>();
        for (const r of recces) {
          const asm = r.site.asm;
          if (!asm || !asm.isActive || !asm.email) continue;
          const hours = Math.floor((now.getTime() - r.receivedAt.getTime()) / 3_600_000);
          const days = Math.floor(hours / 24);
          const key = r.site.asmUserId as string;
          let g = byAsm.get(key);
          if (!g) { g = { email: asm.email, name: asm.name, ids: [], items: [] }; byAsm.set(key, g); }
          g.ids.push(r.id);
          g.items.push({ label: `${r.site.name} (${displayOutletCode(r.site.code)})${r.site.town ? ` — ${r.site.town}` : ''}`, days, hours });
        }

        // Idempotency window = the reminder-INTERVAL bucket (epoch-aligned), NOT the hour. Keying the
        // ledger to the full interval (like the daily digest keys to the whole day) makes the CLAIM
        // the sole cross-tick guard: two instances in the same window collide on the unique key, and a
        // post-send fault that fails to stamp `lastRemindedAt` still can't re-send within the window
        // because the claim row persists. `lastRemindedAt` is then just a belt-and-suspenders filter.
        const windowMs = cfg.reminderIntervalHours * 3_600_000;
        const periodKey = String(Math.floor(now.getTime() / windowMs));

        for (const [asmUserId, g] of byAsm.entries()) {
          // Longest-pending first — the most urgent at the top.
          g.items.sort((a, b) => b.hours - a.hours);

          // Idempotency CLAIM — insert this ASM's ledger row for the current tick BEFORE emailing.
          // A P2002 means another instance/fire already claimed this (clientId, asmUserId, periodKey)
          // → skip WITHOUT sending, which kills the multi-instance duplicate-email race. Mirrors the
          // daily digest's EmailDigestLog claim. (`lastRemindedAt` stays the across-tick throttle.)
          try {
            await this.prisma.asmReminderLog.create({
              data: { clientId: client.id, asmUserId, periodKey, itemCount: g.items.length },
            });
          } catch (claimErr) {
            if (this.isUniqueViolation(claimErr)) {
              this.logger.log(`asm-reminder: "${client.name}" → ${g.email} already sent for ${periodKey} — skipping`);
              continue;
            }
            throw claimErr;
          }

          const subject = `${g.items.length} recce${g.items.length === 1 ? '' : 's'} pending your approval — ${client.name}`;
          const html = this.buildAsmReminderHtml(client.name, g.name, g.items, now);

          // SEND is the only failure that rolls back the claim: a genuine SMTP failure means no email
          // went out, so release the window and let a later tick retry (at-least-once).
          try {
            await this.msg91.sendEmail({ to: [g.email], subject, html });
          } catch (sendErr) {
            await this.prisma.asmReminderLog
              .delete({ where: { clientId_asmUserId_periodKey: { clientId: client.id, asmUserId, periodKey } } })
              .catch(() => undefined);
            this.logger.error(`asm-reminder: send failed for ${g.email} (${client.id}) — rolled back the claim: ${this.reason(sendErr)}`);
            continue;
          }

          // The email WENT OUT. Stamp the included recces as reminded — but if THIS write fails, do NOT
          // roll back the claim: the interval-bucket claim row already prevents a re-send for this window,
          // so a failed stamp degrades to the ledger guard instead of causing a repeating duplicate email.
          try {
            await this.prisma.recce.updateMany({ where: { id: { in: g.ids } }, data: { lastRemindedAt: now } });
          } catch (stampErr) {
            this.logger.error(`asm-reminder: emailed ${g.email} but failed to stamp lastRemindedAt (ledger still guards the window): ${this.reason(stampErr)}`);
          }
          this.logger.log(`asm-reminder: "${client.name}" → ${g.email} (${g.items.length} pending)`);
        }
      } catch (e) {
        this.logger.error(`asm-reminder cron: tenant ${client.id} failed: ${this.reason(e)}`);
      }
    }
  }

  /**
   * Retention sweep for the idempotency ledgers (AsmReminderLog + EmailDigestLog). A ledger row only
   * matters inside its own window (an hour-to-day idempotency bucket), so anything older than
   * `retentionDays` is dead weight and safe to delete — it can never affect a current claim. Keeps the
   * two append-only ledgers from growing unbounded. Called once a day from the cron; failure is logged,
   * never thrown.
   */
  async pruneStaleLedgers(now: Date = new Date(), retentionDays = 30): Promise<void> {
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 3_600_000);
    try {
      const [reminders, digests] = await Promise.all([
        this.prisma.asmReminderLog.deleteMany({ where: { sentAt: { lt: cutoff } } }),
        this.prisma.emailDigestLog.deleteMany({ where: { sentAt: { lt: cutoff } } }),
      ]);
      if (reminders.count || digests.count) {
        this.logger.log(
          `ledger prune: removed ${reminders.count} asm-reminder + ${digests.count} digest row(s) older than ${retentionDays}d`,
        );
      }
    } catch (e) {
      this.logger.error(`ledger prune failed: ${this.reason(e)}`);
    }
  }

  /** Build the per-ASM reminder email — a table of pending outlets + how long each has waited. */
  buildAsmReminderHtml(
    tenantName: string,
    asmName: string,
    items: { label: string; days: number; hours: number }[],
    now: Date,
  ): string {
    const esc = (s: string) => this.escapeHtml(s);
    const age = (it: { days: number; hours: number }) =>
      it.days >= 1 ? `${it.days} day${it.days === 1 ? '' : 's'}` : `${it.hours}h`;
    const rows = items
      .map(
        (it) =>
          `<tr><td style="padding:8px 12px;border-bottom:1px solid #eee;">${esc(it.label)}</td>` +
          `<td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap;font-weight:600;color:${it.days >= 3 ? '#b91c1c' : '#b45309'};">${age(it)}</td></tr>`,
      )
      .join('');
    return (
      `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;max-width:640px;">` +
      `<p>Hi ${esc(asmName)},</p>` +
      `<p>You have <strong>${items.length}</strong> recce${items.length === 1 ? '' : 's'} pending your approval for <strong>${esc(tenantName)}</strong>. Please review and approve (or reject) them.</p>` +
      `<table style="border-collapse:collapse;width:100%;font-size:14px;margin:12px 0;">` +
      `<thead><tr><th style="text-align:left;padding:8px 12px;border-bottom:2px solid #ddd;">Outlet</th>` +
      `<th style="text-align:right;padding:8px 12px;border-bottom:2px solid #ddd;">Pending</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>` +
      `<p style="color:#666;font-size:12px;">Items pending 3+ days are shown in red. This is an automated reminder — reply is not monitored.</p>` +
      `</div>`
    );
  }

  // ── Counts (tenant-scoped — the isolation chokepoint) ──────────────────────────────

  /**
   * The digest counts for ONE tenant. EVERY query pins `clientId`, so no count can include
   * another tenant's rows. Stale windows and the last-24h windows are computed from `now`
   * (injectable) so the numbers are deterministic in tests.
   */
  async computeCounts(
    clientId: string,
    config: EmailReportsConfig,
    now: Date,
  ): Promise<DigestCounts> {
    const staleRecceBefore = new Date(now.getTime() - config.staleRecceHours * 3_600_000);
    const staleInstallBefore = new Date(now.getTime() - config.staleInstallHours * 3_600_000);
    const since24h = new Date(now.getTime() - 24 * 3_600_000);

    const [
      pendingRecceReview,
      pendingHoReview,
      pendingInstallAudit,
      openManualTasks,
      manualPendingReview,
      staleRecces,
      staleInstalls,
      approvedRecceLast24h,
      hoApprovedRecceLast24h,
      rejectedRecceLast24h,
    ] = await Promise.all([
      // Recces awaiting ASM review — APP recces STILL in the ASM stage, mirroring the ASM queue
      // (approval.service: status SUBMITTED + recceMode APP + hoReviewStatus NONE). A MANUAL recce
      // (hoReviewStatus PENDING) and a RESUBMITTED app recce (SUBMITTED + APP but HO-bound,
      // hoReviewStatus PENDING) are both excluded here, so neither double-counts against the
      // pendingHoReview line below.
      this.prisma.recce.count({ where: { clientId, status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' } }),
      // Recces sitting in the HO queue — mirrors the recce-ho-review queue filter: ANY recce at
      // hoReviewStatus PENDING (status-agnostic). Covers APP ASM-approved (status APPROVED), MANUAL
      // (status SUBMITTED), AND resubmitted APP (status SUBMITTED). Disjoint from pendingRecceReview
      // (pinned to hoReviewStatus NONE), so no recce is counted on both lines.
      this.prisma.recce.count({
        where: { clientId, hoReviewStatus: 'PENDING' },
      }),
      this.prisma.installation.count({ where: { clientId, status: 'SUBMITTED' } }),
      this.prisma.manualTask.count({ where: { clientId, status: 'OPEN' } }),
      this.prisma.manualTaskSubmission.count({ where: { clientId, status: 'SUBMITTED' } }),
      this.prisma.recce.count({
        where: { clientId, status: 'SUBMITTED', receivedAt: { lt: staleRecceBefore } },
      }),
      this.prisma.installation.count({
        where: { clientId, status: 'SUBMITTED', receivedAt: { lt: staleInstallBefore } },
      }),
      // ASM-approved in the last 24h — status APPROVED by the reviewedAt (ASM) stamp, regardless
      // of HO. Keyed on reviewedAt (the ASM decision time), matching the "Recces rejected" line.
      this.prisma.recce.count({
        where: { clientId, status: 'APPROVED', reviewedAt: { gte: since24h } },
      }),
      // HO-approved (installable) in the last 24h — status APPROVED && hoReviewStatus APPROVED,
      // keyed on the HO decision time (hoReviewedAt), so it counts the HO sign-off, not the ASM one.
      this.prisma.recce.count({
        where: {
          clientId,
          status: 'APPROVED',
          hoReviewStatus: 'APPROVED',
          hoReviewedAt: { gte: since24h },
        },
      }),
      // Recces rejected in the last 24h, each keyed on ITS OWN decision time: an ASM rejection
      // (APP + REJECTED + hoReviewStatus NONE — terminal, D6) by the ASM `reviewedAt`, PLUS an HO
      // rejection (hoReviewStatus REJECTED) by `hoReviewedAt`. An HO-rejected recce keeps its ASM
      // `reviewedAt` (D5), so keying it on that would count an HO rejection via the ASM date.
      this.prisma.recce.count({
        where: {
          clientId,
          OR: [
            { ...ASM_REJECTED_WHERE, reviewedAt: { gte: since24h } },
            { status: 'REJECTED', hoReviewStatus: 'REJECTED', hoReviewedAt: { gte: since24h } },
          ],
        },
      }),
    ]);

    return {
      pendingRecceReview,
      pendingHoReview,
      pendingInstallAudit,
      openManualTasks,
      manualPendingReview,
      staleRecces,
      staleInstalls,
      approvedRecceLast24h,
      hoApprovedRecceLast24h,
      rejectedRecceLast24h,
    };
  }

  // ── HTML rendering (self-contained, inline styles, no external assets) ─────────────

  /** The subject line: `POSM daily digest — <tenant> — <YYYY-MM-DD (IST)>`. */
  private subject(tenantName: string, now: Date): string {
    return `Elements daily digest — ${tenantName} — ${istDateLabel(now)}`;
  }

  /**
   * Render the digest as a self-contained HTML email — header, a small counts table, and a
   * "needs attention" callout when stale counts > 0. Inline styles only (email clients strip
   * <style>/external CSS); every dynamic value is HTML-escaped.
   */
  buildDigestHtml(tenantName: string, counts: DigestCounts, now: Date): string {
    const date = istDateLabel(now);
    const staleTotal = counts.staleRecces + counts.staleInstalls;
    const esc = (s: string) => this.escapeHtml(s);

    const row = (label: string, value: number, emphasize = false): string => {
      const valStyle = emphasize && value > 0
        ? 'color:#b91c1c;font-weight:700;'
        : 'color:#111827;font-weight:600;';
      return `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#374151;font-size:14px;">${esc(label)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-size:14px;${valStyle}">${value}</td>
        </tr>`;
    };

    const callout = staleTotal > 0
      ? `
      <div style="margin:16px 0;padding:12px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;">
        <div style="color:#b91c1c;font-weight:700;font-size:14px;margin-bottom:4px;">⚠ Needs attention</div>
        <div style="color:#7f1d1d;font-size:13px;">
          ${counts.staleRecces} stale recce${counts.staleRecces === 1 ? '' : 's'}
          and ${counts.staleInstalls} stale installation${counts.staleInstalls === 1 ? '' : 's'}
          have been waiting past their review threshold.
        </div>
      </div>`
      : '';

    return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="max-width:560px;margin:0 auto;padding:24px;">
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
        <div style="background:#111827;padding:20px 24px;">
          <div style="color:#ffffff;font-size:18px;font-weight:700;">Elements daily digest</div>
          <div style="color:#9ca3af;font-size:13px;margin-top:2px;">${esc(tenantName)} &middot; ${esc(date)}</div>
        </div>
        <div style="padding:20px 24px;">
          ${callout}
          <div style="color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Pending work</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:20px;">
            ${row('Recces awaiting review', counts.pendingRecceReview)}
            ${row('Recces awaiting HO approval', counts.pendingHoReview)}
            ${row('Installations awaiting audit', counts.pendingInstallAudit)}
            ${row('Open manual tasks', counts.openManualTasks)}
            ${row('Manual submissions awaiting review', counts.manualPendingReview)}
            ${row('Stale recces (past threshold)', counts.staleRecces, true)}
            ${row('Stale installations (past threshold)', counts.staleInstalls, true)}
          </table>
          <div style="color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Last 24 hours</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            ${row('Recces ASM-approved', counts.approvedRecceLast24h)}
            ${row('Recces HO-approved (installable)', counts.hoApprovedRecceLast24h)}
            ${row('Recces rejected', counts.rejectedRecceLast24h)}
          </table>
        </div>
        <div style="padding:16px 24px;border-top:1px solid #e5e7eb;color:#9ca3af;font-size:12px;">
          Automated digest from the Element platform. Manage recipients in Settings &rarr; Email reports.
        </div>
      </div>
    </div>
  </body>
</html>`;
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────

  /** Case-insensitive de-dup, preserving first-seen order + original casing. */
  private dedupeEmails(recipients: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of recipients) {
      const email = r.trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(email);
    }
    return out;
  }

  private async tenantName(clientId: string): Promise<{ name: string }> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { name: true },
    });
    return { name: client?.name ?? 'Tenant' };
  }

  private isUniqueViolation(e: unknown): boolean {
    return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
  }

  private reason(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  private escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ── Outlet Execution Report (owner spec 2026-09-30) ─────────────────────────────────

  /**
   * Vendor FLEET confinement for EVERY report surface (JSON / .xlsx / .pptx), modeled EXACTLY on
   * analytics.resolveScope. Returns the vendorId a vendor-role caller (VENDOR_HO / VENDOR_FIELD) is
   * pinned to — AND it into the Site `where` so that caller can see ONLY their own fleet — or null
   * for a non-vendor role (where the tenant scope alone governs: CLIENT_ADMIN tenant-wide, un-assumed
   * GIFSY platform-wide).
   *
   * FAIL-CLOSED: a vendor-role token that (defensively) carries NO vendorId throws a 403 — it must
   * NEVER fall through to an unconfined, fleet-leaking read. Distinguish by ROLE, not the bare null
   * (see vendorScope's contract): null from a vendor role = deny, null from a non-vendor = tenant-governed.
   */
  private vendorFleetId(user: JwtPayload): string | null {
    const isVendor = user.role === 'VENDOR_HO' || user.role === 'VENDOR_FIELD';
    const v = vendorScope(user); // vendorId for a vendor role, else null
    if (isVendor && !v) {
      throw new ForbiddenException('Vendor login is not associated with a fleet');
    }
    return isVendor ? v : null;
  }

  /**
   * The tenant/vendor `where` for the report. Tenant-scoped like the admin dashboards: a
   * CLIENT_ADMIN / assumed operator is pinned to their tenant; an un-assumed GIFSY_ADMIN is
   * platform-wide (scope === undefined ⇒ no clientId filter). Text filters are ci-`contains`.
   *
   * VENDOR confinement (fail-closed, modeled on analytics.resolveScope): a VENDOR_HO / VENDOR_FIELD
   * caller is pinned to their OWN fleet (`vendorId`) on top of the tenant scope — and a vendor with
   * no vendorId is denied. A vendor's `?vendorId` filter is IGNORED (it can never widen OR re-point
   * scope to a sibling fleet); only an admin's `?vendorId` narrows.
   */
  private outletReportWhere(user: JwtPayload, q: ListOutletReportDto): Prisma.SiteWhereInput {
    const where: Prisma.SiteWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    if (q.siteCode) {
      // The report shows walk-in placeholders as "Provisional — …", so typing "provisional" (what the
      // user SEES) finds them — they're stored as `MAN-<uuid>`. Anything else matches the raw code.
      where.code = /^\s*provisional/i.test(q.siteCode)
        ? { startsWith: PROVISIONAL_CODE_PREFIX }
        : { contains: q.siteCode, mode: 'insensitive' };
    }
    if (q.town) where.town = { contains: q.town, mode: 'insensitive' };
    if (q.region) where.region = { contains: q.region, mode: 'insensitive' };
    if (q.state) where.state = { contains: q.state, mode: 'insensitive' };
    // Vendor pin FIRST (fail-closed): a vendor sees only their fleet and any injected `?vendorId` is
    // ignored. Only when the caller is NOT a vendor does an admin `?vendorId` narrow the view.
    const fleetId = this.vendorFleetId(user);
    if (fleetId) where.vendorId = fleetId;
    else if (q.vendorId) where.vendorId = q.vendorId;
    // Mode narrowing (All | Recce | Installed): restrict to the outlets the mode lists, so `total`
    // and paging count exactly those outlets (the row builder then emits the matching rows). AND-ed
    // onto the tenant / fleet / text scope above — it only ever NARROWS.
    Object.assign(where, reportModeSiteWhere(reportMode(q.mode)));
    return where;
  }

  /**
   * The ROW SORT-KEY pass for a per-row column (anything not in OUTLET_SORT_KEYS): walk EVERY in-scope
   * outlet (same `where` — tenant, fleet pin, filters, mode, drill-down siteIds) in light id-cursor
   * batches, enumerate its rows with the REAL row builder (same within-outlet order + mode /
   * `onlyRecceIds` filters) over a minimal select ({@link rowSortSelect}), and keep only each row's
   * sort value — derived from the built cell ({@link cellSortValue}), so the order is exactly what is
   * displayed. Sorted with blanks LAST in both directions and a stable tiebreak (outlet code, site id,
   * the row's within-outlet position). Peak memory = one light batch + one small entry per row.
   */
  private async rowSortEntries(
    where: Prisma.SiteWhereInput,
    mode: ReportMode,
    sortBy: string,
    dir: ReportSortDir,
    onlyRecceIds?: ReadonlySet<string>,
  ): Promise<RowSortEntry[]> {
    const kind = sortKindFor(sortBy);
    const select = rowSortSelect(sortBy);
    const entries: RowSortEntry[] = [];
    let cursorId: string | undefined;
    for (;;) {
      const sites = await this.prisma.site.findMany({
        where,
        orderBy: { id: 'asc' },
        take: ROW_SORT_KEY_BATCH,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        select,
      });
      for (const s of sites) {
        const rows = buildOutletExecutionRows(s as unknown as RepSite, mode, onlyRecceIds, sortBy);
        rows.forEach((r, idx) =>
          entries.push({ siteId: s.id, code: s.code, rowId: r.id, idx, value: cellSortValue(r.cells[sortBy], kind) }),
        );
      }
      if (sites.length < ROW_SORT_KEY_BATCH) break;
      cursorId = sites[sites.length - 1].id;
    }
    entries.sort(
      (a, b) =>
        compareSortValues(a.value, b.value, dir) ||
        cmpStr(a.code, b.code) ||
        cmpStr(a.siteId, b.siteId) ||
        a.idx - b.idx,
    );
    return entries;
  }

  /**
   * Load the FULL report data for just the outlets behind `slice` (one `id in` query, scope ANDed on)
   * and return their built rows in `slice` order. A row that vanished since the key pass (outlet /
   * recce deleted mid-request) is simply dropped.
   */
  private async loadRowsForEntries(
    where: Prisma.SiteWhereInput,
    mode: ReportMode,
    slice: readonly { siteId: string; rowId: string }[],
    onlyRecceIds?: ReadonlySet<string>,
  ): Promise<ReportRow[]> {
    const siteIds = [...new Set(slice.map((e) => e.siteId))];
    if (siteIds.length === 0) return [];
    const sites = await this.prisma.site.findMany({
      where: { AND: [where, { id: { in: siteIds } }] },
      include: outletReportInclude(mode),
    });
    const byRowId = new Map<string, ReportRow>();
    for (const s of sites) {
      for (const r of buildOutletExecutionRows(s as unknown as RepSite, mode, onlyRecceIds)) byRowId.set(r.id, r);
    }
    return slice.map((e) => byRowId.get(e.rowId)).filter((r): r is ReportRow => r !== undefined);
  }

  /** Per-instance LRU of ordered row indexes for the on-screen report (see outletExecution). */
  private readonly reportOrderCache = new ReportOrderCache();

  /** A sorted row sort-key list → the cacheable row order (ids only; the sort values are dropped). */
  private toRowOrder(entries: RowSortEntry[]): ReportOrder {
    return {
      kind: 'rows',
      entries: entries.map((e) => ({ siteId: e.siteId, rowId: e.rowId })),
      totalOutlets: new Set(entries.map((e) => e.siteId)).size,
    };
  }

  /** DEFAULT / outlet-level order: outlet ids + per-outlet row counts in DB sort order (one light query). */
  private async outletOrder(
    where: Prisma.SiteWhereInput,
    mode: ReportMode,
    sortBy: string | undefined,
    sortDir: string | undefined,
  ): Promise<ReportOrder> {
    const counted = await this.prisma.site.findMany({
      where,
      orderBy: outletReportOrderBy(sortBy, sortDir),
      select: {
        id: true,
        // vendorId only for a Vendor sort — vendorlessLast moves the vendor-less outlets to the end.
        ...(sortBy === 'vendor' ? { vendorId: true } : {}),
        _count: { select: { recces: reportRowCountSelect(mode) } },
      },
    });
    const outlets: { id: string; n: number }[] = [];
    for (const s of vendorlessLast(sortBy, counted as { id: string; vendorId?: string | null; _count?: { recces: number } }[])) {
      const n = rowsForCount(mode, s._count?.recces ?? 0);
      if (n > 0) outlets.push({ id: s.id, n });
    }
    return { kind: 'outlets', outlets };
  }

  /**
   * GET /v1/reports/outlet-execution — one page of the report for the on-screen table. Paging is BY
   * REPORT ROW (owner decision 2026-11-23): one row per recce, plus — `all` mode only — one
   * "Not started" row per outlet with no recce. `total` = the row count, `totalOutlets` = the distinct
   * outlets those rows belong to, and page N holds `limit` rows (an outlet's recces may straddle a
   * page boundary). Two exact orderings:
   *   - DEFAULT / an OUTLET-LEVEL sort: the DB orders the outlets (fixed whitelisted `orderBy`, `id`
   *     tiebreaker) and counts each outlet's rows (`_count`, mode-filtered) in ONE light query; the
   *     page's outlets are then loaded in full and their rows sliced to the page window (rows keep the
   *     builder's within-outlet order).
   *   - Any other (per-row) column: the row sort-key pass ({@link rowSortEntries}), then only the
   *     page's outlets are loaded in full.
   */
  async outletExecution(user: JwtPayload, q: ListOutletReportDto, opts: { includeCosts?: boolean } = {}) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(500, Math.max(1, q.limit ?? 50));
    const mode = reportMode(q.mode);
    const where = this.outletReportWhere(user, q);
    const withCosts = this.withCosts(user, opts.includeCosts);
    const columns = reportColumns(mode, withCosts);
    const start = (page - 1) * limit;
    const rowSort = !!q.sortBy && !isOutletSortKey(q.sortBy);
    const dir: ReportSortDir = q.sortDir === 'desc' ? 'desc' : 'asc';

    // The ORDERED row index (ids + counts only — never row data/photos) is cached ~60 s so page turns
    // don't redo the ordering pass. The key is EVERYTHING that defines the result: the caller (role +
    // user id) and the fully-resolved `where` (tenant scope, vendor fleet pin, every filter, the mode
    // narrowing) + the sort. `fresh` (the screen's Refresh button) bypasses AND replaces the entry.
    const cacheKey = JSON.stringify([
      user.role,
      user.sub,
      where,
      mode,
      q.sortBy ?? null,
      q.sortBy ? dir : null,
    ]);
    let order = q.fresh ? undefined : this.reportOrderCache.get(cacheKey);
    if (!order) {
      order = rowSort
        ? this.toRowOrder(await this.rowSortEntries(where, mode, q.sortBy!, dir))
        : await this.outletOrder(where, mode, q.sortBy, q.sortDir);
      this.reportOrderCache.set(cacheKey, order);
    }

    if (order.kind === 'rows') {
      const rows = await this.loadRowsForEntries(where, mode, order.entries.slice(start, start + limit));
      if (withCosts) await this.attachCostCells(user, rows);
      return { columns, rows, total: order.entries.length, totalOutlets: order.totalOutlets, page, limit };
    }

    let total = 0;
    let firstOffset = 0;
    const pageSiteIds: string[] = [];
    for (const s of order.outlets) {
      const n = s.n;
      if (total + n > start && total < start + limit) {
        if (pageSiteIds.length === 0) firstOffset = start - total;
        pageSiteIds.push(s.id);
      }
      total += n;
    }
    const totalOutlets = order.outlets.length;
    let rows: ReportRow[] = [];
    if (pageSiteIds.length > 0) {
      const loaded = await this.prisma.site.findMany({
        where: { AND: [where, { id: { in: pageSiteIds } }] },
        include: outletReportInclude(mode),
      });
      const byId = new Map(loaded.map((s) => [s.id, s]));
      rows = pageSiteIds
        .map((id) => byId.get(id))
        .filter((s) => s !== undefined)
        .flatMap((s) => buildOutletExecutionRows(s as unknown as RepSite, mode))
        .slice(firstOffset, firstOffset + limit);
    }
    if (withCosts) await this.attachCostCells(user, rows);
    return { columns, rows, total, totalOutlets, page, limit };
  }

  /**
   * Cost columns gate (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5): ONLY when the caller explicitly
   * asked for them (the reports controller does, for the Recce Report screen + xlsx) AND the caller's
   * role may see costs (CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN only — never AUDITOR / VENDOR_HO /
   * VENDOR_FIELD / ASM)
   * AND the payments module is wired. Every other consumer (analytics drill-down xlsx, ASM approval
   * records xlsx) passes nothing → the unchanged 57-column layout.
   */
  private withCosts(user: JwtPayload, requested: boolean | undefined): boolean {
    return !!requested && canSeeElementCosts(user.role) && !!this.elementCosts;
  }

  /**
   * Fill the 4 cost cells on each row (in place) — one batched lookup per page / export batch. A row
   * whose recce has no installation (or a "Not started" row) gets empty cells, so every row always
   * carries every cost key.
   */
  private async attachCostCells(user: JwtPayload, rows: ReportRow[]): Promise<void> {
    if (!this.elementCosts || rows.length === 0) return;
    const cells = await this.elementCosts.costCellsForRecces(rows.map((r) => r.id), tenantScope(user));
    for (const r of rows) {
      const c = cells.get(r.id);
      for (const col of COST_COLUMNS) r.cells[col.key] = c?.[col.key] ?? { t: 'empty' };
    }
  }

  /**
   * Project one curated report row onto the .xlsx record (keyed by column LABEL, which is what
   * streamXlsx uses as both the header and the per-row lookup). ALL columns are included — the
   * excel-only `audit` group too (the FE table skips those, but the download is a full audit trail).
   * A `photo` cell becomes a clickable {@link HyperlinkCell} ("Photo", or "Photo (lat, lng)" when the
   * capture carried a geotag) pointing at the auth-gated view path; every other cell is plain text.
   */
  private rowToXlsxRecord(
    row: ReportRow,
    origin: string | undefined,
    columns: ReportColumn[],
  ): Record<string, string | HyperlinkCell> {
    const rec: Record<string, string | HyperlinkCell> = {};
    for (const col of columns) {
      rec[col.label] = this.cellToXlsx(row.cells[col.key], origin);
    }
    return rec;
  }

  /**
   * One cell → a string or a hyperlink sentinel for the xlsx writer. For a photo, the link target is
   * made ABSOLUTE on the caller's app origin + `/api` surface (via {@link mediaHyperlinkTarget}) so a
   * logged-in user can click it straight from Excel; with no/invalid origin it degrades to the raw
   * relative view-path. The display text (cellSafe-guarded downstream) still carries the geotag.
   */
  private cellToXlsx(cell: Cell | undefined, origin: string | undefined): string | HyperlinkCell {
    if (!cell) return '';
    switch (cell.t) {
      case 'text':
      case 'status':
        return cell.v;
      case 'photo': {
        const geo =
          cell.lat != null && cell.lng != null
            ? ` (${cell.lat.toFixed(5)}, ${cell.lng.toFixed(5)})`
            : '';
        return {
          __hyperlink: true,
          text: `Photo${geo}`,
          target: mediaHyperlinkTarget(cell.viewPath, origin),
        };
      }
      case 'empty':
      default:
        return '';
    }
  }

  /**
   * GET /v1/reports/outlet-execution.xlsx — EVERY matching row as a streamed .xlsx (no row cap).
   * Rows follow the screen's click-to-sort (`sortBy`/`sortDir`, same whitelist as the JSON view) or the
   * default code order. Default order: pulled in {@link OUTLET_EXPORT_BATCH}-sized pages by a stable
   * `id` cursor (unique, so inserts during a long export can't skip or duplicate rows); an outlet-level
   * sort pages over an ordered id snapshot instead, and a per-row column sort over the sorted row
   * sort-key entries (see below) — the same row order the screen pages through. Either way rows are written straight to the response
   * stream, so peak memory is one batch regardless of tenant size. The explicit header list keeps a
   * zero-row export as a header-only sheet. Returns a Readable the controller hands to StreamableFile.
   */
  outletExecutionXlsxStream(
    user: JwtPayload,
    q: ListOutletReportDto,
    // Optional narrowing for the analytics drill-down export: restrict to these SITE IDS (exact cuid —
    // `id in`), and/or keep only rows for these RECCE ids (record-strict status tiles). Both only
    // ever NARROW the already-scoped query; an empty `siteIds` → `id in []` → zero rows.
    // `includeCosts`: ONLY the Recce Report's own xlsx route sets it (role-gated again in withCosts);
    // the analytics drill-down + ASM approval-records exports never do → unchanged 57 columns.
    opts: { siteIds?: ReadonlySet<string>; onlyRecceIds?: ReadonlySet<string>; includeCosts?: boolean } = {},
  ): Readable {
    const mode = reportMode(q.mode);
    const where = this.outletReportWhere(user, q);
    if (opts.siteIds) where.id = { in: [...opts.siteIds] }; // exact outlet scoping for the drill-down export
    const withCosts = this.withCosts(user, opts.includeCosts);
    const columns = reportColumns(mode, withCosts);
    const include = outletReportInclude(mode);
    const onlyRecceIds = opts.onlyRecceIds;
    // The FE passes its own `window.location.origin` so photo links can be ABSOLUTE on the public
    // app surface (the backend sits behind the Next proxy and can't reliably know it). Validated +
    // remapped per-cell in mediaHyperlinkTarget; an absent/invalid origin degrades to a relative link.
    const origin = q.origin;
    const rowsToRecords = async (rows: ReportRow[]) => {
      if (withCosts) await this.attachCostCells(user, rows);
      return rows.map((r) => this.rowToXlsxRecord(r, origin, columns));
    };
    const toRecords = (sites: unknown[]) =>
      rowsToRecords(sites.flatMap((s) => buildOutletExecutionRows(s as RepSite, mode, onlyRecceIds)));

    let nextBatch: () => Promise<Record<string, string | HyperlinkCell>[]>;
    if (!q.sortBy) {
      // DEFAULT order (code asc, id asc) — unchanged: an `id` cursor over the same orderBy.
      let cursorId: string | undefined;
      let exhausted = false;
      nextBatch = async () => {
        // streamXlsx ends on the first EMPTY batch, so keep advancing the cursor until a batch yields
        // rows or the cursor is exhausted — a whole batch of outlets can emit ZERO rows (e.g. the
        // drill-down's record-strict `onlyRecceIds`), which must not cut the file short.
        while (!exhausted) {
          const sites = await this.prisma.site.findMany({
            where,
            orderBy: outletReportOrderBy(undefined, undefined),
            take: OUTLET_EXPORT_BATCH,
            ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
            include,
          });
          if (sites.length < OUTLET_EXPORT_BATCH) exhausted = true;
          if (sites.length > 0) cursorId = sites[sites.length - 1].id;
          const records = await toRecords(sites);
          if (records.length > 0) return records;
        }
        return [];
      };
    } else if (!isOutletSortKey(q.sortBy)) {
      // PER-ROW column sort: the same row sort-key pass as the screen (identical scope + mode +
      // drill-down `onlyRecceIds`, identical comparator), then the full data for each
      // OUTLET_EXPORT_BATCH-row slice is loaded by `id in` and emitted in exactly the sorted order.
      const sortBy = q.sortBy;
      const dir: ReportSortDir = q.sortDir === 'desc' ? 'desc' : 'asc';
      let entries: RowSortEntry[] | null = null;
      let offset = 0;
      nextBatch = async () => {
        if (entries === null) entries = await this.rowSortEntries(where, mode, sortBy, dir, onlyRecceIds);
        while (offset < entries.length) {
          const slice = entries.slice(offset, offset + OUTLET_EXPORT_BATCH);
          offset += slice.length;
          const rows = await this.loadRowsForEntries(where, mode, slice, onlyRecceIds);
          const records = await rowsToRecords(rows);
          if (records.length > 0) return records;
        }
        return [];
      };
    } else {
      // OUTLET-LEVEL click-to-sort order: an ID SNAPSHOT, not a cursor. Prisma's cursor paging compares the
      // cursor row's orderBy values, which mis-pages on a NULL sort value (`= NULL` is never true →
      // rows after a blank region/state/… would be silently skipped). So: ONE light query takes every
      // matching Site id in the exact (whitelisted, id-tiebroken) sort order — ids only, no include,
      // a few MB even for 100k outlets — then each batch loads its slice by `id in` and is re-ordered
      // to the snapshot. Every outlet appears exactly once (no skip/dup even if rows are inserted or
      // edited mid-export; a site deleted mid-export just drops out of its batch).
      const orderBy = outletReportOrderBy(q.sortBy, q.sortDir);
      let ids: string[] | null = null;
      let offset = 0;
      nextBatch = async () => {
        if (ids === null) {
          // Same ordering as the screen's outletOrder: a Vendor sort also selects vendorId and moves
          // the vendor-less outlets to the end (vendorlessLast) — identical order, screen vs file.
          const snap = await this.prisma.site.findMany({
            where,
            orderBy,
            select: q.sortBy === 'vendor' ? { id: true, vendorId: true } : { id: true },
          });
          ids = vendorlessLast(q.sortBy, snap as { id: string; vendorId?: string | null }[]).map((s) => s.id);
        }
        // streamXlsx ends on the first EMPTY batch, so keep pulling slices until one yields rows (a
        // slice can come back empty if its outlets were deleted mid-export) or the snapshot is done.
        while (offset < ids.length) {
          const slice = ids.slice(offset, offset + OUTLET_EXPORT_BATCH);
          offset += slice.length;
          const loaded = await this.prisma.site.findMany({
            where: { AND: [where, { id: { in: slice } }] },
            include,
          });
          const byId = new Map(loaded.map((s) => [s.id, s]));
          const records = await toRecords(slice.map((id) => byId.get(id)).filter((s) => s !== undefined));
          if (records.length > 0) return records;
        }
        return [];
      };
    }

    // The export includes EVERY column for the mode — the install group + excel-only audit groups
    // included (col.label is both the header and the per-row key streamXlsx projects onto).
    return streamXlsx({
      sheetName: mode === 'installed' ? 'Installation Report' : 'Recce Report',
      headers: columns.map((c) => c.label),
      nextBatch,
    });
  }

  // ── Recce Report PowerPoint export (owner spec 2026-10-24) ──────────────────────────

  /**
   * GET /v1/reports/outlet-execution.pptx — a PowerPoint with ONE SLIDE PER OUTLET (1–PPTX_MAX_OUTLETS, i.e. 1–20 outlets).
   * Each slide has a wide green header band (identity + "(W X H) - date - GPS", GPS linking to Google
   * Maps) and, on the LEFT, the recce element photo(s) at natural aspect with the element-placement
   * box drawn as a thin green rectangle mapped from the stored markup. The right half is left as the
   * seam for the future INSTALLED variant (Phase C).
   *
   * Tenant-scoped like the rest of the report (a CLIENT_ADMIN / assumed operator is pinned to their
   * tenant; an un-assumed GIFSY_ADMIN is platform-wide). Photo bytes are read SERVER-SIDE through the
   * same media/storage driver the `/v1/media/view` endpoint uses (never an HTTP call to our own API),
   * embedded as base64 JPEG (quality PPTX_JPEG_QUALITY). Bounded memory: capped at PPTX_MAX_OUTLETS
   * slides × ≤2 elements (×2 photos in installed mode) of downscaled (≤PPTX_IMG_MAX_PX) images.
   */
  async outletExecutionPptx(
    user: JwtPayload,
    outletCodesRaw: string | undefined,
    mode: ReportMode = 'all',
  ): Promise<Buffer> {
    const pptx = await this.buildRecceDeck(user, outletCodesRaw, mode);
    // nodebuffer output → a Node Buffer ready for StreamableFile. (The media-encode step inside
    // `write` does a dynamic `import('node:fs')`, which only works under real Node — see the deck
    // builder's unit tests + the standalone boot smoke for why the two are split.)
    return (await pptx.write({ outputType: 'nodebuffer' })) as Buffer;
  }

  /**
   * Build the Recce Report deck (validate → load sites tenant-scoped → one slide per outlet), WITHOUT
   * writing it. Split out from {@link outletExecutionPptx} so the slide structure is unit-testable:
   * building (addSlide/addText/addImage/addShape) is pure in-memory bookkeeping, whereas `write()`
   * invokes pptxgenjs's media encoder, which `import()`s node built-ins (fine under real Node, but it
   * throws under the CommonJS Jest VM). Returns the populated PptxGenJS instance.
   */
  async buildRecceDeck(
    user: JwtPayload,
    outletCodesRaw: string | undefined,
    mode: ReportMode = 'all',
  ): Promise<PptxGenJS> {
    const codes = this.parsePptxOutletCodes(outletCodesRaw);

    // Tenant scope, mirroring outletReportWhere: pin clientId unless the caller is platform-wide.
    const where: Prisma.SiteWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    // VENDOR fleet pin (fail-closed), IDENTICAL to outletReportWhere: a VENDOR_HO / VENDOR_FIELD is
    // confined to their own fleet, so a vendor can NEVER PPT-export a sibling fleet's outlet by code
    // (the code alone is not a key — it must also be in their fleet). A vendor with no vendorId 403s.
    const fleetId = this.vendorFleetId(user);
    if (fleetId) where.vendorId = fleetId;

    // Outlet IDs match case-insensitively: an exact functional lower("code") match (index-backed,
    // common/outlet-code) → ids, AND-ed onto the scope above. Slides are ordered + de-duped by the
    // folded code below.
    const ids = (await findSitesByOutletCodes(this.prisma, codes, scope)).map((r) => r.id);
    where.id = { in: ids };

    const sites = (await this.prisma.site.findMany({
      where,
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
      include: outletReportInclude(mode),
    })) as unknown as RepSite[];

    // Order the slides by the caller's requested code order (nice UX); a platform-wide GIFSY read can
    // match the same code in >1 tenant, so there may be more than `codes.length` sites — keep them all
    // (still bounded: ≤PPTX_MAX_OUTLETS codes, images fetched + released one element at a time).
    const ordered: RepSite[] = [];
    for (const code of codes) {
      for (const s of sites) if (sameOutletCode(s.code, code)) ordered.push(s);
    }

    // Bound the RESULTING sites, not just the codes: an un-assumed GIFSY platform-wide read can match
    // the same code in >1 tenant (Site.code is unique only per tenant), so N codes could resolve to
    // more than N sites. Cap to PPTX_MAX_OUTLETS in the deterministic (requested-code, then code+id)
    // order above so a platform-wide export can never materialise more than PPTX_MAX_OUTLETS slides.
    const capped = ordered.slice(0, PPTX_MAX_OUTLETS);

    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: 'RECCE_WIDE', width: DEFAULT_SLIDE_LAYOUT.slideW, height: DEFAULT_SLIDE_LAYOUT.slideH });
    pptx.layout = 'RECCE_WIDE';

    for (const site of capped) {
      const plan = await this.buildOutletSlidePlan(user, site, mode);
      this.renderRecceSlide(pptx, plan);
    }
    return pptx;
  }

  /**
   * Parse + validate the `outletCodes` query (comma-separated). 1–PPTX_MAX_OUTLETS distinct non-empty
   * codes, else a 400 with the owner's message. De-dupes (case-sensitively — outlet codes are exact keys).
   */
  private parsePptxOutletCodes(raw: string | undefined): string[] {
    // De-duped on the FOLDED Outlet ID (first spelling wins) — `a8,A8` is one outlet, one slide.
    const byKey = new Map<string, string>();
    for (const c of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      if (!byKey.has(outletCodeKey(c))) byKey.set(outletCodeKey(c), c);
    }
    const codes = [...byKey.values()];
    if (codes.length < 1 || codes.length > PPTX_MAX_OUTLETS) {
      throw new BadRequestException(`Select 1–${PPTX_MAX_OUTLETS} outlets for a PPT export.`);
    }
    return codes;
  }

  /**
   * Build the pure slide plan for one outlet: pick its recce (APP first, else oldest manual), resolve
   * each present element's photo bytes (via the media service), and hand the decoded elements to the
   * pure {@link planRecceSlide}. An outlet with no recce — or a recce with no usable element photo —
   * yields an `empty` plan (a "No recce captured" slide), never a crash.
   */
  private async buildOutletSlidePlan(
    user: JwtPayload,
    site: RepSite,
    // `all` and `recce` both render the recce slide; only `installed` renders the before/after slide.
    mode: ReportMode = 'all',
  ): Promise<SlidePlan> {
    const recce = this.pickPrimaryRecce(site);
    if (!recce) {
      // No recce at all → an empty slide ("No recce captured"), for either layout.
      return mode === 'installed'
        ? planInstalledSlide({
            outletName: site.name, town: site.town ?? null, state: site.state ?? null,
            recceDate: null, installDate: null, geo: null, elements: [],
          })
        : planRecceSlide({
            outletName: site.name, town: site.town ?? null, state: site.state ?? null,
            recceDate: null, geo: null, elements: [],
          });
    }

    // Present elements in slot order (1 then 2). Each needs its recce photo bytes decoded; in installed
    // mode its install photo bytes are decoded too (via the SAME media path, downscaled identically).
    const posms = [...recce.posms].sort((a, b) => a.slotNo - b.slotNo);
    const elements: PlanElementInput[] = [];
    for (const p of posms) {
      const { key } = readPhoto(p.photo);
      const image = key ? await this.decodeImageForSlide(user, key) : null;
      const el: PlanElementInput = {
        slotNo: p.slotNo,
        posmTypeName: p.posmType?.name ?? null,
        dimsInner: pptxDimsLabel(p.dimensions),
        markup: p.markup,
        image: image ?? undefined,
      };
      if (mode === 'installed' && p.installPosm) {
        const { key: ikey } = readPhoto(p.installPosm.photo);
        const installImage = ikey ? await this.decodeImageForSlide(user, ikey) : null;
        el.installImage = installImage ?? undefined;
      }
      elements.push(el);
    }

    if (mode === 'installed') {
      const inst = recce.installation ?? null;
      return planInstalledSlide({
        outletName: site.name,
        town: site.town ?? null,
        state: site.state ?? null,
        recceDate: recce.capturedAt ?? recce.receivedAt,
        installDate: inst ? (inst.capturedAt ?? inst.receivedAt ?? null) : null,
        geo: this.resolveRecceGeo(recce),
        elements,
      });
    }

    return planRecceSlide({
      outletName: site.name,
      town: site.town ?? null,
      state: site.state ?? null,
      recceDate: recce.capturedAt ?? recce.receivedAt,
      geo: this.resolveRecceGeo(recce),
      elements,
    });
  }

  /**
   * The recce to feature on an outlet's slide: the APP recce if present (the single in-app recce),
   * otherwise the oldest MANUAL recce. Mirrors the per-outlet grain of the report (which sorts
   * APP-first then manual oldest-first); the PPT shows one recce per outlet, so it takes the first.
   */
  private pickPrimaryRecce(site: RepSite): RepRecce | null {
    if (!site.recces || site.recces.length === 0) return null;
    const sorted = [...site.recces].sort((a, b) => {
      const am = a.recceMode === 'MANUAL' ? 1 : 0;
      const bm = b.recceMode === 'MANUAL' ? 1 : 0;
      if (am !== bm) return am - bm;
      const at = a.receivedAt ? new Date(a.receivedAt).getTime() : 0;
      const bt = b.receivedAt ? new Date(b.receivedAt).getTime() : 0;
      if (at !== bt) return at - bt;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return sorted[0];
  }

  /**
   * The capture geotag for the GPS header link: the first element photo that carries a geo, else the
   * recce's representative capture lat/lng. Null when nothing is geotagged (the GPS link is omitted).
   */
  private resolveRecceGeo(recce: RepRecce): { lat: number; lng: number } | null {
    for (const p of recce.posms ?? []) {
      const { lat, lng } = readPhoto(p.photo);
      if (lat != null && lng != null) return { lat, lng };
    }
    const lat = Number(recce.captureLat);
    const lng = Number(recce.captureLng);
    if (recce.captureLat != null && recce.captureLng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
      return { lat, lng };
    }
    return null;
  }

  /**
   * Read a photo's bytes through the SAME media service the `/v1/media/view` endpoint uses (tenant-
   * enforced from the object key's folder; an un-assumed GIFSY reads any tenant), decode via jimp's
   * bundled decoders to get the natural dimensions, and re-encode to a bounded JPEG base64 data URL
   * for embedding. Returns null (caption-only element, no crash) when the photo is missing, oversized,
   * or not a jimp-decodable image (e.g. webp/PDF). Never throws.
   */
  private async decodeImageForSlide(
    user: JwtPayload,
    key: string,
  ): Promise<{ dataUrl: string; natW: number; natH: number } | null> {
    try {
      const { bytes } = await this.posmMedia.viewMedia(user, key);
      const mime = sniffImageMime(bytes);
      if (!mime) return null;
      const decode = pptxDecoders().get(mime);
      if (!decode) return null;
      // Decode-bomb guard (header dims > cap / unreadable) → caption-only element, never decoded.
      const refusal = decodeRefusal(bytes);
      if (refusal) {
        this.logger.warn(`pptx: skipping photo ${key} — ${refusal}`);
        return null;
      }
      const bitmap = await (decode as (b: Buffer, o?: unknown) => Promise<{ data: Buffer; width: number; height: number }>)(
        bytes,
        mime === 'image/jpeg' ? JPEG_DECODE_OPTS : undefined,
      );
      const img = Jimp.fromBitmap(bitmap);
      const natW = img.bitmap.width;
      const natH = img.bitmap.height;
      if (!(natW > 0) || !(natH > 0)) return null;
      // Downscale an oversized photo to a sane longest side BEFORE re-encoding, so the embedded JPEG
      // (and the whole deck) stays bounded in size/memory for all exports. scaleToFit preserves
      // aspect; the guard means a small photo is never upscaled. The natural aspect that the box math
      // relies on is unchanged, so markup boxes still land correctly.
      if (Math.max(natW, natH) > PPTX_IMG_MAX_PX) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (img as any).scaleToFit({ w: PPTX_IMG_MAX_PX, h: PPTX_IMG_MAX_PX });
      }
      const outW = img.bitmap.width;
      const outH = img.bitmap.height;
      // Re-encode to JPEG so the embedded image is always a PowerPoint-supported format (webp/gif are
      // normalised away), at the (possibly downscaled) size and PPTX_JPEG_QUALITY (not jimp's 100).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const jpeg: Buffer = await (img as any).getBuffer('image/jpeg', { quality: PPTX_JPEG_QUALITY });
      return { dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, natW: outW, natH: outH };
    } catch (e) {
      this.logger.warn(`pptx: could not embed photo ${key}: ${this.reason(e)}`);
      return null;
    }
  }

  /**
   * Render one slide plan onto the deck: the green header band with the two centred title lines (the
   * GPS run hyperlinked), then either a "No recce captured" note or, for each element, the photo at
   * its fitted rect, the green stroke box over it (when markup exists), and the caption below.
   */
  private renderRecceSlide(pptx: PptxGenJS, plan: SlidePlan): void {
    const L = DEFAULT_SLIDE_LAYOUT;
    const slide = pptx.addSlide();

    // Header band + centred title. Line 1 is bold; line 2 is a run list so the "GPS" run can be a
    // hyperlink. The band fill is set on the text box so it spans the full slide width.
    const hasLine2 = plan.line2.length > 0;
    const runs: PptxGenJS.TextProps[] = [
      { text: plan.line1, options: { bold: true, fontSize: 17, breakLine: hasLine2 } },
    ];
    plan.line2.forEach((seg, i) => {
      runs.push({
        text: seg.text,
        options: {
          fontSize: 13,
          breakLine: i === plan.line2.length - 1,
          ...(seg.link
            ? { hyperlink: { url: seg.link, tooltip: 'Open in Google Maps' }, underline: { style: 'sng' }, color: 'FFFFFF' }
            : {}),
        },
      });
    });
    slide.addText(runs, {
      x: 0,
      y: 0,
      w: '100%',
      h: L.headerH,
      align: 'center',
      valign: 'middle',
      color: 'FFFFFF',
      fill: { color: PPTX_HEADER_GREEN },
    });

    if (plan.empty) {
      slide.addText('No recce captured', {
        x: 0,
        y: L.headerH,
        w: '100%',
        h: L.slideH - L.headerH,
        align: 'center',
        valign: 'middle',
        fontSize: 20,
        color: '888888',
      });
      return;
    }

    for (const el of plan.elements) {
      if (el.dataUrl && el.imageRect) {
        slide.addImage({
          data: el.dataUrl,
          x: el.imageRect.x,
          y: el.imageRect.y,
          w: el.imageRect.w,
          h: el.imageRect.h,
        });
      }
      // Draw EACH markup shape faithfully over the photo (matching the FE MarkupOverlay): a rect is a
      // thin green rectangle outline; a freehand path is a green polyline via custom geometry. NO fill.
      // object-fit: contain means every shape is mapped onto the fitted image rect, so each lands
      // exactly where the on-screen overlay draws. Degenerate shapes were dropped by the planner.
      for (const box of el.boxes) {
        if (box.kind === 'rect') {
          slide.addShape(pptx.ShapeType.rect, {
            x: box.rect.x,
            y: box.rect.y,
            w: box.rect.w,
            h: box.rect.h,
            fill: { type: 'none' },
            line: { color: PPTX_HEADER_GREEN, width: 1.5 },
          });
        } else {
          // custom-geometry polyline — the shape box is the fitted image rect and the points are
          // LOCAL to it (inches from its top-left), which is what pptxgenjs expects. `custGeom` is a
          // real runtime ShapeType (absent from the shipped .d.ts enum), so cast the literal.
          slide.addShape('custGeom' as unknown as PptxGenJS.ShapeType, {
            x: box.box.x,
            y: box.box.y,
            w: box.box.w,
            h: box.box.h,
            fill: { type: 'none' },
            line: { color: PPTX_HEADER_GREEN, width: 1.5 },
            points: box.points.map((p, i) =>
              i === 0 ? { x: p.x, y: p.y, moveTo: true } : { x: p.x, y: p.y },
            ),
          });
        }
      }
      slide.addText(el.caption, {
        x: el.captionRect.x,
        y: el.captionRect.y,
        w: el.captionRect.w,
        h: el.captionRect.h,
        align: 'center',
        valign: 'middle',
        fontSize: 11,
        color: '444444',
      });

      // Installed variant — the RIGHT (install) side: the install photo (plain, no box) or an
      // "Awaiting installation" placeholder, plus the "After · Installed" caption. These fields are
      // undefined for a recce-only slide, so this is a no-op there.
      if (el.installImageRect) {
        if (el.installDataUrl) {
          slide.addImage({
            data: el.installDataUrl,
            x: el.installImageRect.x,
            y: el.installImageRect.y,
            w: el.installImageRect.w,
            h: el.installImageRect.h,
          });
        } else if (el.installPlaceholder) {
          slide.addText('Awaiting installation', {
            x: el.installImageRect.x,
            y: el.installImageRect.y,
            w: el.installImageRect.w,
            h: el.installImageRect.h,
            align: 'center',
            valign: 'middle',
            fontSize: 14,
            italic: true,
            color: '999999',
            fill: { color: 'F3F4F6' },
            line: { color: 'DDDDDD', width: 1, dashType: 'dash' },
          });
        }
      }
      if (el.installCaption && el.installCaptionRect) {
        slide.addText(el.installCaption, {
          x: el.installCaptionRect.x,
          y: el.installCaptionRect.y,
          w: el.installCaptionRect.w,
          h: el.installCaptionRect.h,
          align: 'center',
          valign: 'middle',
          fontSize: 11,
          color: '444444',
        });
      }
    }
  }
}
