import { ForbiddenException, Injectable, NotFoundException, StreamableFile } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope, vendorScope } from '../common/tenant-scope';
import { readMediaValue } from '../capture/visibility-types';
import { buildXlsx } from '../common/xlsx';
import {
  type DrilldownRecordItem,
  type ElementTypeCount,
  type ElementLineInput,
  summarizeElements,
  recceLifecycleLabel,
  installLifecycleLabel,
  siteStatusLabel,
  siteFunnelStage,
  latestRecceFunnelStage,
  recceFunnelStage,
  installFunnelStage,
  funnelBadge,
  funnelStageToGeo,
  recceStatusTone,
  installStatusTone,
  SITE_STATUS_TONE,
} from '../common/drilldown-record';
import { GeoQueryDto } from './dto/geo-query.dto';
import { type GeoRow, geoPayload, geoSql } from './geo-stage';
import {
  installApprovedAt,
  installAuditedWhere,
  installRejectedWhere,
  isInstallAudited,
  isInstallRejected,
} from '../common/install-outcome';
import { RecordsQueryDto } from './dto/records-query.dto';
import { DrilldownMetric, DrilldownQueryDto } from './dto/drilldown-query.dto';
import { ReportsService } from '../reports/reports.service';
import { ListOutletReportDto } from '../reports/dto/list-outlet-report.dto';
import {
  RecceModeFilter,
  recceModeOf,
  withRecceMode,
  withInstallRecceMode,
} from '../common/recce-mode-filter';

export type { DrilldownRecordItem, ElementTypeCount } from '../common/drilldown-record';

/**
 * One element type's execution funnel at ELEMENT grain (ReccePosm / InstallPosm ROWS, not recces).
 * Each stage mirrors the summary funnel's where-clause but counts element lines of this PosmType,
 * scoped identically to the rest of summary. `pendingInstall` is derived (hoApproved − installed,
 * floored at 0). Returned in the `summary` response as `elementFunnels`.
 */
export interface ElementFunnel {
  code: string;
  name: string;
  /** ReccePosm of this type in scoped recces (ANY status). */
  recced: number;
  /** ReccePosm of this type whose recce is status APPROVED && approvedById set (ASM-signed-off). */
  asmApproved: number;
  /** ReccePosm of this type whose recce is status APPROVED && hoReviewStatus APPROVED (installable). */
  hoApproved: number;
  /** Derived: max(hoApproved − installed, 0) — installable element lines not yet installed. */
  pendingInstall: number;
  /** InstallPosm of this type in scoped installs (counted via the reccePosm back-relation). */
  installed: number;
}

/**
 * A resolved read-scope for the caller, applied UNIFORMLY to every analytics query. It is the
 * single security chokepoint of this module — build once (`resolveScope`), then AND the right
 * predicate into every count / findMany / groupBy so no endpoint can leak a fleet or a tenant.
 *
 *   CLIENT_ADMIN / assumed GIFSY_ADMIN → tenant-wide (`clientId` pinned).
 *   un-assumed GIFSY_ADMIN            → platform-wide (`clientId` undefined).
 *   VENDOR_HO / VENDOR_FIELD          → confined to their OWN fleet (`vendorId`), FAIL-CLOSED.
 *   ASM                               → confined to their territory (`site.asmUserId = sub`).
 *
 * Recce/Installation carry NO vendorId column, so vendor/ASM confinement rides the `site`
 * relation there; Site itself carries `vendorId`/`asmUserId` directly.
 */
interface Scope {
  /** Tenant filter, or undefined for a platform-wide (un-assumed OWNER) read. */
  clientId: string | undefined;
  /** Non-null only for a vendor role — the fleet the caller is confined to. */
  vendorId: string | null;
  /** True for an ASM (territory-confined via site.asmUserId). */
  isAsm: boolean;
  asmUserId: string;
  site: Prisma.SiteWhereInput;
  recce: Prisma.RecceWhereInput;
  install: Prisma.InstallationWhereInput;
  manualTask: Prisma.ManualTaskWhereInput;
  manualSub: Prisma.ManualTaskSubmissionWhereInput;
}

/**
 * AnalyticsService — read-only reporting over the existing pipeline (Site → Recce → ASM
 * approval → Installation → audit) plus the manual-task lane. Powers the admin analytics
 * dashboard AND the read-only Vendor-HO console over the SAME endpoints, role-scoped.
 *
 * No writes. Every query is scoped through {@link resolveScope} and bounded (see the Wave-4
 * note on JS-side turnaround averaging). A VENDOR_HO never sees another fleet's numbers; a
 * tenant-A admin never sees tenant-B; an un-assumed OWNER sees the platform.
 */
@Injectable()
export class AnalyticsService {
  /**
   * PERF (Wave-4): vendor-scorecard COUNTS are exact (Prisma groupBy, no cap) attributed to
   * vendors via a siteId→vendorId map. Only the turnaround AVERAGE keeps a BOUNDED JS fetch,
   * because it spans two tables (Installation ↔ Recce) with no column to GROUP BY. That fetch is
   * scoped AND capped (ROW_CAP) so it stays bounded today; at ~50k AUDIT_APPROVED rows it should
   * move into SQL (a view / raw aggregate).
   */
  private static readonly ROW_CAP = 20_000;
  /**
   * Geo map hard cap (contract): `truncated` past this many points. The payload is compact
   * `[siteId, lat, lng, stageIndex]` (~40 B/point) and the stage is computed in SQL, so 50k is cheap.
   */
  static readonly GEO_CAP = 50_000;
  /** Fields the turnaround average reads (outcome + both end-of-clock stamps + recce start). */
  private static readonly TURNAROUND_SELECT = {
    status: true,
    hoReviewStatus: true,
    auditedAt: true,
    hoReviewedAt: true,
    recce: { select: { receivedAt: true } },
  } as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
  ) {}

  // ── Scoping chokepoint ─────────────────────────────────────────────────────────

  /** Build the caller's uniform read-scope. FAIL-CLOSED for a vendor role with no vendorId. */
  private resolveScope(user: JwtPayload): Scope {
    const clientId = tenantScope(user); // undefined only for an un-assumed GIFSY_ADMIN
    const isVendor = user.role === 'VENDOR_HO' || user.role === 'VENDOR_FIELD';
    const vScope = vendorScope(user); // vendorId for a vendor role, else null
    // FAIL-CLOSED: a vendor login that (defensively) carries no vendorId must see NOTHING —
    // never fall through to an unscoped, tenant-wide read that would leak sibling fleets.
    if (isVendor && !vScope) {
      throw new ForbiddenException('Vendor login is not associated with a fleet');
    }
    const vendorId = isVendor ? vScope : null;
    const isAsm = user.role === 'ASM';
    const asmUserId = user.sub;

    // Site carries vendorId + asmUserId directly.
    const site: Prisma.SiteWhereInput = {};
    if (clientId !== undefined) site.clientId = clientId;
    if (vendorId) site.vendorId = vendorId;
    if (isAsm) site.asmUserId = asmUserId;

    // Recce/Installation carry clientId directly; vendor/ASM confinement rides the site relation.
    const siteRel: Prisma.SiteWhereInput = {};
    if (vendorId) siteRel.vendorId = vendorId;
    if (isAsm) siteRel.asmUserId = asmUserId;
    const hasSiteRel = Object.keys(siteRel).length > 0;

    const recce: Prisma.RecceWhereInput = {};
    if (clientId !== undefined) recce.clientId = clientId;
    if (hasSiteRel) recce.site = { ...siteRel };

    const install: Prisma.InstallationWhereInput = {};
    if (clientId !== undefined) install.clientId = clientId;
    if (hasSiteRel) install.site = { ...siteRel };

    // Manual tasks carry NO asmUserId/site (no territory dimension) — an ASM is tenant-scoped
    // there. A vendor sees tasks targeted at their fleet OR at all fleets (vendorId null).
    const manualTask: Prisma.ManualTaskWhereInput = {};
    if (clientId !== undefined) manualTask.clientId = clientId;
    if (vendorId) manualTask.OR = [{ vendorId }, { vendorId: null }];

    const manualSub: Prisma.ManualTaskSubmissionWhereInput = {};
    if (clientId !== undefined) manualSub.clientId = clientId;
    if (vendorId) manualSub.vendorId = vendorId;

    return { clientId, vendorId, isAsm, asmUserId, site, recce, install, manualTask, manualSub };
  }

  // ── Summary (waterfall + KPIs + manual) ─────────────────────────────────────────

  /**
   * The dashboard headline: stage funnel + rate/queue KPIs + manual-lane counts, all scoped.
   *
   * FUNNEL GRAIN = recce EVENTS, not outlets. Since an outlet can carry 1 app + N manual recces
   * (manual recces skip ASM → HO), every stage below counts recce/installation ROWS, and manual
   * recces are INCLUDED throughout under the default ALL: `recced` = all recces, `approved`
   * = ASM-signed-off recces (status APPROVED && approvedById set — never a manual one), `hoApproved`
   * = those also HO-signed-off, `installed`/`audited` = installation rows. One consequence: `recced`
   * can EXCEED `totalSites` (which stays an outlet count) at outlets with multiple recces — that is
   * the intended "recce events" reading, not a bug. `byRecceMode` splits the recce total app vs
   * manual so the two paths are visible without changing the funnel. vendorScorecards counts the
   * same way (per-site groupBy summed over all recces → events), so the two views stay consistent.
   *
   * `recceMode` (the funnel All / App / Manual toggle, default ALL) narrows ONLY the funnel stage
   * counts in `waterfall` (recced / approved / hoApproved / installed / audited) — never totalSites
   * (D2) and never the KPIs / byRecceMode / elementFunnels (D7), which are always computed exactly as
   * under ALL. ALL issues byte-identical queries to before; APP/MANUAL add five extra narrowed counts
   * on top of the caller's resolved scope (they AND, never widen). Under MANUAL the ASM-approved stage
   * is `null` (manual recces skip ASM — the FE renders N/A). The mode is echoed as `recceMode`.
   */
  async summary(user: JwtPayload, recceMode?: RecceModeFilter) {
    const s = this.resolveScope(user);

    const [
      totalSites,
      recced,
      approved,
      hoApproved,
      rejectedRecce,
      pendingRecceReview,
      geoTrue,
      geoDecided,
      installed,
      audited,
      rejectedInstall,
      pendingInstallAudit,
      openTasks,
      manualPendingReview,
      recceManual,
      pendingHoReview,
    ] = await Promise.all([
      this.prisma.site.count({ where: s.site }),
      this.prisma.recce.count({ where: s.recce }),
      // ASM-approved = recces an ASM actually signed off: status APPROVED AND `approvedById` set
      // (stamped only by the ASM approve/bulkApprove paths). A MANUAL recce (HO-approved, never ASM)
      // never carries it, so it is never counted. An HO-rejected APP recce KEEPS its ASM approval
      // through re-capture (D5: resubmit no longer nulls approvedById/reviewedAt), so once HO
      // re-approves it it counts here again — under App, HO-approved ⊆ ASM-approved. An
      // ASM-rejected recce is terminal (D6) and never reaches HO. Under ALL, `hoApproved` can still
      // exceed this (manual recces enter at HO); the FE compares HO vs Recce in that mode (D4).
      this.prisma.recce.count({ where: { ...s.recce, status: 'APPROVED', approvedById: { not: null } } }),
      // HO-approved / installable: status APPROVED AND hoReviewStatus APPROVED.
      this.prisma.recce.count({ where: { ...s.recce, status: 'APPROVED', hoReviewStatus: 'APPROVED' } }),
      this.prisma.recce.count({ where: { ...s.recce, status: 'REJECTED' } }),
      // Pending ASM review = SUBMITTED *app* recces STILL in the ASM stage (hoReviewStatus NONE).
      // A manual recce is also SUBMITTED but skips ASM (hoReviewStatus PENDING → the HO queue), and
      // a RESUBMITTED app recce is likewise SUBMITTED + APP but HO-bound (hoReviewStatus PENDING) —
      // both are excluded here so neither is mislabeled as an ASM backlog or double-counted against
      // the HO-pending line (adversarial audit F4; matches the digest + the ASM queue).
      this.prisma.recce.count({ where: { ...s.recce, status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' } }),
      this.prisma.recce.count({ where: { ...s.recce, geoFenceOk: true } }),
      this.prisma.recce.count({ where: { ...s.recce, geoFenceOk: { not: null } } }),
      this.prisma.installation.count({ where: s.install }),
      // Audited / rejected via the SHARED outcome rule (common/install-outcome): an HO-overruled
      // audit reject counts as audited and NOT rejected; HO-pending / upheld stays rejected.
      this.prisma.installation.count({ where: { ...s.install, ...installAuditedWhere() } }),
      this.prisma.installation.count({ where: { ...s.install, ...installRejectedWhere() } }),
      this.prisma.installation.count({ where: { ...s.install, status: 'SUBMITTED' } }),
      this.prisma.manualTask.count({ where: { ...s.manualTask, status: 'OPEN' } }),
      this.prisma.manualTaskSubmission.count({ where: { ...s.manualSub, status: 'SUBMITTED' } }),
      // Manual recce events (cheap app-vs-manual split; app = recced − manual). Kept LAST so the
      // funnel's recce-count ordering above is unchanged. recceMode is NOT filtered anywhere else,
      // so the funnel stages already include manual recces — this only splits the recce total.
      this.prisma.recce.count({ where: { ...s.recce, recceMode: 'MANUAL' } }),
      // Recces awaiting Head-Office sign-off (the HO queue) = ANY recce at hoReviewStatus PENDING,
      // status-agnostic. Covers APP ASM-approved (status APPROVED), MANUAL (status SUBMITTED), AND
      // resubmitted APP (status SUBMITTED). Mirrors the recce-ho-review queue + the digest; disjoint
      // from pendingRecceReview, which is now pinned to hoReviewStatus NONE.
      this.prisma.recce.count({
        where: { ...s.recce, hoReviewStatus: 'PENDING' },
      }),
    ]);

    const [avgTurnaroundDays, elementFunnels] = await Promise.all([
      this.avgTurnaround(s.install),
      this.elementFunnels(s),
    ]);

    const kpis: Record<string, number | null> = {
      // ASM-approval rate = ASM-approved among DECIDED recces (approved + rejected); null when
      // none. This is the ASM stage rate — NOT the HO/installable rate (see hoApproved below).
      recceApprovalRatePct: this.pct(approved, approved + rejectedRecce),
      installAuditApprovalRatePct: this.pct(audited, audited + rejectedInstall),
      // Geo pass rate = among recces with a verifiable fix (geoFenceOk not null).
      geoFencePassRatePct: this.pct(geoTrue, geoDecided),
      pendingRecceReview,
      pendingHoReview,
      pendingInstallAudit,
      rejectedRecce,
      rejectedInstall,
    };
    // null → omit (no AUDIT_APPROVED install with both timestamps in scope).
    if (avgTurnaroundDays !== null) kpis.avgTurnaroundDays = avgTurnaroundDays;

    // `approved` = ASM-approved; `hoApproved` = HO-approved / installable. Under ALL the funnel reuses
    // the counts above (no extra query → byte-identical to before the toggle existed).
    let waterfall: {
      totalSites: number; recced: number; approved: number | null; hoApproved: number; installed: number; audited: number;
    } = { totalSites, recced, approved, hoApproved, installed, audited };
    const mode = recceModeOf(recceMode);
    if (mode) {
      // Funnel-only narrowing (D7): recce stages AND {recceMode}, install stages AND {recce:{recceMode}},
      // each on top of the SAME resolved scope (so a vendor / ASM can never see beyond their own).
      const r = withRecceMode(s.recce, recceMode);
      const i = withInstallRecceMode(s.install, recceMode);
      const isManual = mode === 'MANUAL';
      const [mRecced, mApproved, mHoApproved, mInstalled, mAudited] = await Promise.all([
        this.prisma.recce.count({ where: r }),
        // Manual recces skip ASM → the stage is N/A (null), not 0 (D3). No query issued.
        isManual
          ? Promise.resolve(null)
          : this.prisma.recce.count({ where: { ...r, status: 'APPROVED', approvedById: { not: null } } }),
        this.prisma.recce.count({ where: { ...r, status: 'APPROVED', hoReviewStatus: 'APPROVED' } }),
        this.prisma.installation.count({ where: i }),
        this.prisma.installation.count({ where: { ...i, ...installAuditedWhere() } }),
      ]);
      waterfall = {
        totalSites, // D2: the outlet universe is the same in every mode
        recced: mRecced,
        approved: mApproved,
        hoApproved: mHoApproved,
        installed: mInstalled,
        audited: mAudited,
      };
    }

    return {
      // Echo of the applied funnel filter (ALL when omitted).
      recceMode: recceMode ?? RecceModeFilter.ALL,
      waterfall,
      // Recce-event split by entry path (app = total − manual). `manualTasks` below is the unrelated
      // generic manual-task lane; this is the APP-vs-MANUAL recce classification.
      byRecceMode: { app: recced - recceManual, manual: recceManual },
      // The SAME funnel broken down per element type (PosmType), at element grain. Consumed only by
      // the ASM console + the Vendor-HO dashboard (NOT admin analytics) — the FE decides where to show it.
      elementFunnels,
      kpis,
      manual: { openTasks, pendingReview: manualPendingReview },
    };
  }

  /**
   * Per-PosmType execution funnel at ELEMENT grain — the summary funnel broken down by element type.
   * Counts ReccePosm / InstallPosm ROWS (not recces), each stage mirroring the summary stage's
   * where-clause but reached through the parent `recce` / `installPosm → installation` relation, so
   * the passed {@link Scope} confines it IDENTICALLY to the rest of summary (vendor → own fleet,
   * ASM → territory, admin → tenant, un-assumed OWNER → platform). Bounded: four groupBy-by-posmType
   * queries + one PosmType lookup, assembled in JS — never an N+1 per type. A type appears in the
   * result iff it has ≥1 element line in ANY stage within scope; ordered by `recced` desc then name.
   */
  private async elementFunnels(s: Scope): Promise<ElementFunnel[]> {
    // Each stage's recce predicate mirrors summary EXACTLY, reached through the ReccePosm→recce relation.
    const asmRecce: Prisma.RecceWhereInput = { ...s.recce, status: 'APPROVED', approvedById: { not: null } };
    const hoRecce: Prisma.RecceWhereInput = { ...s.recce, status: 'APPROVED', hoReviewStatus: 'APPROVED' };

    const [reccedG, asmG, hoG, installedG, pendingG] = await Promise.all([
      // recced: element lines in ANY-status scoped recces.
      this.prisma.reccePosm.groupBy({ by: ['posmTypeId'], where: { recce: s.recce }, _count: { _all: true } }),
      // asmApproved: element lines whose recce is ASM-signed-off (status APPROVED && approvedById set).
      this.prisma.reccePosm.groupBy({ by: ['posmTypeId'], where: { recce: asmRecce }, _count: { _all: true } }),
      // hoApproved: element lines whose recce is HO-approved / installable.
      this.prisma.reccePosm.groupBy({ by: ['posmTypeId'], where: { recce: hoRecce }, _count: { _all: true } }),
      // installed: element lines with a linked InstallPosm whose installation is in scope — counted via
      // the reccePosm back-relation (installPosm ↔ reccePosm is 1:1, so this equals the InstallPosm count).
      this.prisma.reccePosm.groupBy({ by: ['posmTypeId'], where: { installPosm: { installation: s.install } }, _count: { _all: true } }),
      // pendingInstall: HO-approved element lines with NO install yet — counted DIRECTLY (not
      // hoApproved−installed). The direct count can't go negative if a future direct-install path or a
      // resubmit-after-install ever makes `installed` exceed `hoApproved` (which a subtraction+clamp
      // would silently hide as 0). "Not installed" = no InstallPosm at all; an audit-rejected install
      // still has an InstallPosm, so it reads as installed, not pending (matches the `installed` count).
      this.prisma.reccePosm.groupBy({ by: ['posmTypeId'], where: { recce: hoRecce, installPosm: { is: null } }, _count: { _all: true } }),
    ]);

    const ids = new Set<string>();
    const toMap = (groups: { posmTypeId: string; _count: { _all: number } }[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const g of groups) {
        m.set(g.posmTypeId, g._count._all);
        ids.add(g.posmTypeId);
      }
      return m;
    };
    const recced = toMap(reccedG);
    const asm = toMap(asmG);
    const ho = toMap(hoG);
    const installed = toMap(installedG);
    const pending = toMap(pendingG);
    if (ids.size === 0) return [];

    // Names/codes for only the types that appeared in scope. These ids come from scoped ReccePosm
    // rows, so they already belong to the caller's tenant — the same (unscoped) lookup pattern as
    // the drill-down `elementBreakdown`.
    const types = await this.prisma.posmType.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, code: true, name: true },
    });

    const rows = types.map((t) => ({
      code: t.code,
      name: t.name,
      recced: recced.get(t.id) ?? 0,
      asmApproved: asm.get(t.id) ?? 0,
      hoApproved: ho.get(t.id) ?? 0,
      // Directly counted (HO-approved element lines with no InstallPosm) — see the groupBy comment.
      pendingInstall: pending.get(t.id) ?? 0,
      installed: installed.get(t.id) ?? 0,
    }));
    rows.sort((a, b) => b.recced - a.recced || a.name.localeCompare(b.name));
    return rows;
  }

  /**
   * Mean(approvedAt − recce.receivedAt) in days over AUDITED installs in scope (shared outcome rule:
   * AUDIT_APPROVED or HO-overruled), computed in JS over a BOUNDED, scoped fetch (see the ROW_CAP /
   * Wave-4 note). `approvedAt` = `installApprovedAt`: the audit time, or for an HO overrule the HO
   * decision time (`hoReviewedAt`) — when it actually became approved. Null when no row has both stamps.
   */
  private async avgTurnaround(installWhere: Prisma.InstallationWhereInput): Promise<number | null> {
    const rows = await this.prisma.installation.findMany({
      where: { ...installWhere, ...installAuditedWhere() },
      select: AnalyticsService.TURNAROUND_SELECT,
      take: AnalyticsService.ROW_CAP,
    });
    let sum = 0;
    let n = 0;
    for (const r of rows) {
      const audited = installApprovedAt(r);
      const received = r.recce?.receivedAt;
      if (!audited || !received) continue;
      sum += (audited.getTime() - received.getTime()) / 86_400_000;
      n += 1;
    }
    if (n === 0) return null;
    return Math.round((sum / n) * 10) / 10;
  }

  // ── Vendor scorecards ───────────────────────────────────────────────────────────

  /**
   * Per-vendor scorecard rows. Admin → one row per vendor in the tenant (platform-wide for an
   * un-assumed OWNER); VENDOR_HO → ONLY their own row; ASM → vendors with a site in their
   * territory. Counts (recced/approved/rejected/installed/audited + geo pass) are EXACT — Prisma
   * groupBy over the whole scope with NO row cap — then attributed to each vendor via a
   * siteId→vendorId map. This makes the scorecards equal the funnel's exact count() at any tenant
   * size (the old bounded findMany silently undercounted past ROW_CAP). Only avgTurnaround (an
   * average, not a count) keeps a bounded fetch of the far-smaller AUDIT_APPROVED set.
   */
  async vendorScorecards(user: JwtPayload) {
    const s = this.resolveScope(user);

    // Sites per vendor — exact, via groupBy. Doubles as the ASM territory vendor set.
    const siteGroups = await this.prisma.site.groupBy({
      by: ['vendorId'],
      where: s.site,
      _count: { _all: true },
    });
    const sitesByVendor = new Map<string, number>();
    for (const g of siteGroups) {
      if (g.vendorId) sitesByVendor.set(g.vendorId, g._count._all);
    }
    const territoryVendorIds = [...sitesByVendor.keys()];

    // siteId → vendorId map (scoped, bounded by #sites) — the join key for the exact aggregates
    // below, since Recce/Installation carry no vendorId column to GROUP BY directly.
    const siteRows = await this.prisma.site.findMany({
      where: s.site,
      select: { id: true, vendorId: true },
    });
    const siteToVendor = new Map<string, string | null>();
    for (const sr of siteRows) siteToVendor.set(sr.id, sr.vendorId);

    // The vendor universe for the caller.
    const vendorWhere: Prisma.VendorWhereInput = {};
    if (s.clientId !== undefined) vendorWhere.clientId = s.clientId;
    if (s.vendorId) vendorWhere.id = s.vendorId; // VENDOR_HO → only their own row
    if (s.isAsm) vendorWhere.id = { in: territoryVendorIds }; // ASM → their territory's vendors
    const vendors = await this.prisma.vendor.findMany({
      where: vendorWhere,
      select: { id: true, code: true, name: true },
      orderBy: { code: 'asc' },
    });

    // EXACT per-site aggregates via groupBy (NO row cap) — attributed to vendors via siteToVendor.
    const [recceByStatus, recceAsmApproved, recceByGeo, recceHoApproved, installByStatus, turnaroundRows] = await Promise.all([
      // recced (all statuses) + rejected per site. ASM-approved is NO LONGER derived from this
      // (recceMode is not a sound ASM signal — see recceAsmApproved), so the groupBy no longer
      // carries recceMode.
      this.prisma.recce.groupBy({
        by: ['siteId', 'status'],
        where: s.recce,
        _count: { _all: true },
      }),
      // ASM-approved per site = status APPROVED AND `approvedById` set (stamped only by the ASM
      // approve/bulkApprove paths). Separate exact aggregate — EXACT (no row cap), attributed via
      // siteToVendor — because approvedById is not a group key and a MANUAL recce reaches APPROVED
      // without it (an HO-rejected-then-recaptured APP recce KEEPS it — D5). Mirrors the summary
      // `approved` + the recceHoApproved pattern.
      this.prisma.recce.groupBy({
        by: ['siteId'],
        where: { ...s.recce, status: 'APPROVED', approvedById: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.recce.groupBy({
        by: ['siteId', 'geoFenceOk'],
        where: s.recce,
        _count: { _all: true },
      }),
      // HO-approved / installable per site: ASM-approved AND HO-signed-off. Separate from
      // recceByStatus because that groups by status alone and can't see hoReviewStatus.
      this.prisma.recce.groupBy({
        by: ['siteId'],
        where: { ...s.recce, status: 'APPROVED', hoReviewStatus: 'APPROVED' },
        _count: { _all: true },
      }),
      // Grouped by status AND hoReviewStatus so the shared outcome rule (HO overrule → audited, not
      // rejected) can be applied per group.
      this.prisma.installation.groupBy({
        by: ['siteId', 'status', 'hoReviewStatus'],
        where: s.install,
        _count: { _all: true },
      }),
      // avgTurnaround only: bounded, DETERMINISTIC (orderBy) fetch of the far-smaller AUDITED set
      // (shared outcome rule; Wave-4 note: an average, not a count — no funnel contradiction).
      this.prisma.installation.findMany({
        where: { ...s.install, ...installAuditedWhere() },
        select: { ...AnalyticsService.TURNAROUND_SELECT, site: { select: { vendorId: true } } },
        orderBy: { id: 'asc' },
        take: AnalyticsService.ROW_CAP,
      }),
    ]);

    interface Bucket {
      recced: number; approved: number; hoApproved: number; rejectedRecce: number;
      geoTrue: number; geoDecided: number;
      installed: number; audited: number; rejectedInstall: number;
      turnaroundSum: number; turnaroundN: number;
    }
    const empty = (): Bucket => ({
      recced: 0, approved: 0, hoApproved: 0, rejectedRecce: 0, geoTrue: 0, geoDecided: 0,
      installed: 0, audited: 0, rejectedInstall: 0, turnaroundSum: 0, turnaroundN: 0,
    });
    const buckets = new Map<string, Bucket>();
    const bucket = (vid: string | null | undefined): Bucket | null => {
      if (!vid) return null;
      let b = buckets.get(vid);
      if (!b) buckets.set(vid, (b = empty()));
      return b;
    };

    // Recce counts by status (recced = all statuses; rejected among them). ASM-approved is NOT
    // derived here anymore — it comes from recceAsmApproved below (approvedById, not recceMode).
    for (const g of recceByStatus) {
      const b = bucket(siteToVendor.get(g.siteId));
      if (!b) continue;
      const n = g._count._all;
      b.recced += n;
      if (g.status === 'REJECTED') b.rejectedRecce += n;
    }
    // ASM-approved per site = status APPROVED AND `approvedById` stamped by an ASM. A MANUAL recce
    // (HO-approved) never carries it, so it is not counted; an HO-rejected APP recce keeps its ASM
    // approval through re-capture (D5) and counts again once HO re-approves — consistent with summary
    // `approved`.
    for (const g of recceAsmApproved) {
      const b = bucket(siteToVendor.get(g.siteId));
      if (!b) continue;
      b.approved += g._count._all;
    }
    // HO-approved / installable per site (status APPROVED && hoReviewStatus APPROVED).
    for (const g of recceHoApproved) {
      const b = bucket(siteToVendor.get(g.siteId));
      if (!b) continue;
      b.hoApproved += g._count._all;
    }
    // Geo-fence pass among recces with a verifiable fix (geoFenceOk not null).
    for (const g of recceByGeo) {
      if (g.geoFenceOk === null) continue;
      const b = bucket(siteToVendor.get(g.siteId));
      if (!b) continue;
      const n = g._count._all;
      b.geoDecided += n;
      if (g.geoFenceOk === true) b.geoTrue += n;
    }
    // Install counts by outcome (shared rule: an HO-overruled audit reject is audited, not rejected).
    for (const g of installByStatus) {
      const b = bucket(siteToVendor.get(g.siteId));
      if (!b) continue;
      const n = g._count._all;
      b.installed += n;
      if (isInstallAudited(g)) b.audited += n;
      else if (isInstallRejected(g)) b.rejectedInstall += n;
    }
    // Turnaround average (bounded set, bucketed by the install's site vendorId); the clock stops at
    // installApprovedAt (audit time, or the HO decision time for an overrule) — same as summary.
    for (const i of turnaroundRows) {
      const b = bucket(i.site?.vendorId);
      if (!b) continue;
      const received = i.recce?.receivedAt;
      const approvedAt = installApprovedAt(i);
      if (approvedAt && received) {
        b.turnaroundSum += (approvedAt.getTime() - received.getTime()) / 86_400_000;
        b.turnaroundN += 1;
      }
    }

    const items = vendors.map((v) => {
      const b = buckets.get(v.id) ?? empty();
      return {
        vendorId: v.id,
        vendorCode: v.code,
        vendorName: v.name,
        sites: sitesByVendor.get(v.id) ?? 0,
        recced: b.recced,
        // `approved` = ASM-approved; `hoApproved` = HO-approved / installable (subset).
        approved: b.approved,
        hoApproved: b.hoApproved,
        installed: b.installed,
        audited: b.audited,
        // ASM-approval rate (ASM-approved among decided) — NOT the HO/installable rate.
        recceApprovalRatePct: this.pct(b.approved, b.approved + b.rejectedRecce),
        geoFencePassPct: this.pct(b.geoTrue, b.geoDecided),
        avgTurnaroundDays:
          b.turnaroundN > 0 ? Math.round((b.turnaroundSum / b.turnaroundN) * 10) / 10 : null,
        // Total rejected submissions across both review stages for this fleet.
        rejectedCount: b.rejectedRecce + b.rejectedInstall,
      };
    });

    return { items };
  }

  // ── Geo / heatmap ───────────────────────────────────────────────────────────────

  /**
   * Map points for scoped sites with coordinates, as `{ stages, points: [siteId, lat, lng, stageIndex][],
   * total, truncated }` (`stages[stageIndex]` = the 6-value furthest stage). `stage=recce` (default) →
   * all scoped sites with coords (coverage incl. un-recced gaps → NONE); `stage=install` → only scoped
   * sites carrying an installation. `total` = all matches; capped at GEO_CAP (`truncated` past it).
   */
  async geo(user: JwtPayload, q: GeoQueryDto) {
    const s = this.resolveScope(user); // throws (fail-closed) for a vendor with no vendorId
    const stage = q.stage ?? 'recce';
    // ONE aggregate: each scoped site's furthest map stage is computed IN Postgres (see geo-stage.ts —
    // the same rule table as the JS ladder, parity-tested). Scope = resolveScope().site exactly.
    const rows = await this.prisma.$queryRaw<GeoRow[]>(geoSql(s, stage, AnalyticsService.GEO_CAP + 1));
    return geoPayload(rows, AnalyticsService.GEO_CAP);
  }

  /**
   * One map pin's tooltip/drill-in detail, fetched on click (names/codes are NOT shipped per point).
   * Same scope as {@link geo} (`resolveScope().site`); an out-of-scope / unknown id → 404 (never a
   * leak of existence). `furthestStage` + `latestStatus` use the exact pre-SQL JS derivation on this
   * one site, so the tooltip agrees with the pin colour (SQL ≡ JS by the parity tests).
   */
  async geoSite(user: JwtPayload, siteId: string) {
    const s = this.resolveScope(user);
    const site = await this.prisma.site.findFirst({
      where: { ...s.site, id: siteId },
      select: {
        id: true, code: true, name: true, town: true,
        vendor: { select: { name: true } },
        // A site carries MANY recces (1 app + N manual) and MANY installs; the fold covers all of them.
        recces: { select: { status: true, hoReviewStatus: true } },
        installs: { select: { status: true, hoReviewStatus: true }, orderBy: { receivedAt: 'desc' } },
      },
    });
    if (!site) throw new NotFoundException('Outlet not found');

    // Furthest execution-funnel stage (coverage view) collapsed to the 6-value map vocabulary — the
    // install's hoReviewStatus is read (as the map's SQL rank does), so an HO-overruled audit reject
    // reads AUDITED, matching the install drill-down badge. `latestStatus` stays the RAW install
    // status. (The "Total outlets" drill-down BADGE instead shows the LATEST recce's stage.)
    const recceStatusForStage: Partial<Record<ReturnType<typeof siteFunnelStage>, string>> = {
      HO_APPROVED: 'APPROVED',
      ASM_APPROVED: 'APPROVED',
      RECCE_SUBMITTED: 'SUBMITTED',
      HO_REVIEW_PENDING: 'SUBMITTED',
      RECCE_REJECTED: 'REJECTED',
    };
    const stage = siteFunnelStage(site.recces, site.installs);
    // The representative install for the tooltip: an AUDIT_APPROVED one if any, else an HO-overruled
    // (audited by the shared rule) one, else the latest install. `latestStatus` stays its RAW status
    // (back-compat); `latestStatusLabel` is the readable form — "Audit rejected → HO approved" for an
    // overrule. No install → the furthest recce rung as a raw recce status (NONE when nothing captured).
    const inst =
      site.installs.find((i) => i.status === 'AUDIT_APPROVED') ??
      site.installs.find((i) => isInstallAudited(i)) ??
      site.installs[0];
    const latestStatus = inst?.status ?? recceStatusForStage[stage] ?? 'NONE';
    // Recce-only outlets reuse the drill-down badge wording (Recce pending / ASM approval pending / …).
    const latestStatusLabel = inst ? installLifecycleLabel(inst.status, inst.hoReviewStatus) : funnelBadge(stage).funnelStage;
    return {
      siteId: site.id,
      code: site.code,
      name: site.name,
      town: site.town,
      vendorName: site.vendor?.name ?? null,
      furthestStage: funnelStageToGeo(stage),
      latestStatus,
      latestStatusLabel,
    };
  }

  // ── Records (drill-down to evidence) ─────────────────────────────────────────────

  /**
   * The broad, ANY-status drill-down list behind the evidence viewer (the approval/audit queues
   * are SUBMITTED-only — this is not that). Media values resolve to auth-gated view paths.
   */
  async records(user: JwtPayload, q: RecordsQueryDto) {
    const s = this.resolveScope(user);
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;
    const status = q.status?.trim() || undefined;
    // Admin-only vendor drill-down (vendor-scorecard-row click). IGNORED for a VENDOR_HO/ASM —
    // that caller stays confined by resolveScope, so a VENDOR_HO can NEVER surface a foreign
    // fleet by passing its vendorId (fail-closed to their own).
    const isAdmin = user.role === 'CLIENT_ADMIN' || user.role === 'GIFSY_ADMIN';
    const drillVendorId = isAdmin ? q.vendorId?.trim() || undefined : undefined;

    if (q.stage === 'install') {
      const where: Prisma.InstallationWhereInput = { ...s.install };
      if (status) where.status = status as Prisma.InstallationWhereInput['status'];
      if (drillVendorId) {
        where.site = { ...(where.site as Prisma.SiteWhereInput | undefined), vendorId: drillVendorId };
      }
      const [rows, total] = await Promise.all([
        this.prisma.installation.findMany({
          where,
          orderBy: { receivedAt: 'desc' },
          skip,
          take: limit,
          select: {
            id: true,
            status: true,
            capturedAt: true,
            site: { select: { code: true, name: true, vendor: { select: { name: true } } } },
            posms: { select: { photo: true, geoFenceOk: true } },
          },
        }),
        this.prisma.installation.count({ where }),
      ]);
      const items = rows.map((r) => ({
        id: r.id,
        siteCode: r.site.code,
        siteName: r.site.name,
        vendorName: r.site.vendor?.name ?? null,
        status: r.status,
        capturedAt: r.capturedAt,
        geoFenceOk: this.foldGeo(r.posms.map((p) => p.geoFenceOk)),
        photos: this.viewPaths(r.posms.map((p) => p.photo)),
      }));
      return { items, total, page, limit };
    }

    // stage === 'recce'
    const where: Prisma.RecceWhereInput = { ...s.recce };
    if (status) where.status = status as Prisma.RecceWhereInput['status'];
    if (drillVendorId) {
      where.site = { ...(where.site as Prisma.SiteWhereInput | undefined), vendorId: drillVendorId };
    }
    const [rows, total] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        orderBy: { receivedAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          status: true,
          capturedAt: true,
          geoFenceOk: true,
          site: { select: { code: true, name: true, vendor: { select: { name: true } } } },
          posms: { select: { photo: true } },
        },
      }),
      this.prisma.recce.count({ where }),
    ]);
    const items = rows.map((r) => ({
      id: r.id,
      siteCode: r.site.code,
      siteName: r.site.name,
      vendorName: r.site.vendor?.name ?? null,
      status: r.status,
      capturedAt: r.capturedAt,
      geoFenceOk: r.geoFenceOk,
      photos: this.viewPaths(r.posms.map((p) => p.photo)),
    }));
    return { items, total, page, limit };
  }

  // ── Drill-down (sheet-shaped per-tile record list) ───────────────────────────────

  /**
   * The sheet-shaped drill-down behind every drillable Analytics tile: list the underlying
   * records for one `metric`, plus the element-type line breakdown. Each metric's `where` is
   * built to reproduce the EXACT count its summary tile shows (same resolveScope fragment AND,
   * same status/mode predicates — see {@link summary}). Mirrors the approval-service sheet shape
   * but is built entirely from the analytics scope (never calls the approval service).
   *
   * Scope + fail-closed are IDENTICAL to the rest of analytics (resolveScope): an out-of-scope
   * caller, or a vendor with no vendorId, gets nothing (a 403 from resolveScope) — never a leak.
   * The admin-only `vendorId` narrows further (ignored for VENDOR_HO/ASM, exactly like records()).
   */
  async drilldown(user: JwtPayload, q: DrilldownQueryDto) {
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const afterId = q.afterId?.trim() || undefined;
    // KEYSET (cursor) paging, NOT offset: when the client passes the last row's id we seek PAST it
    // (`cursor` + `skip:1`); the first page passes none. Combined with each branch's compound
    // date-DESC + id-DESC order (a TOTAL order), a live insert/delete between page fetches can
    // never duplicate or skip a row — offset paging would, since it shifts every later row when
    // the set mutates. If the cursor row was itself deleted between fetches Prisma returns an empty
    // page and the sheet simply stops (acceptable: no dup, no skip).
    const paging = { take: limit, ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}) };
    // `byElementType` is a WHOLE-METRIC rollup the sheet reads from the FIRST page only; skip the
    // extra group-by on cursor pages (the FE never re-sums it).
    const wantBreakdown = !afterId;
    const plan = this.drilldownPlan(user, q); // throws (fail-closed) for a vendor with no vendorId

    // ── Site-based metric ──────────────────────────────────────────────────────────
    if (plan.kind === 'site') {
      const { where } = plan;
      const [rows, total] = await Promise.all([
        this.prisma.site.findMany({
          where,
          // STABLE TOTAL order for the keyset cursor: createdAt is non-unique, so an `id`
          // tiebreaker makes the (createdAt DESC, id DESC) order total — the cursor seeks WITHIN
          // this order, so no row is duplicated or skipped as the FE walks pages. (The xlsx export
          // pages by id ASC — a different, independently-stable order — so the two need not match.)
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...paging,
          select: AnalyticsService.SITE_DRILL_SELECT,
        }),
        this.prisma.site.count({ where }),
      ]);
      const items = rows.map((r) => this.siteItem(r));
      return { items, byElementType: [] as ElementTypeCount[], total, limit };
    }

    // ── Installation-based metrics ───────────────────────────────────────────────────
    if (plan.kind === 'install') {
      const { where } = plan;
      const [rows, total, byElementType] = await Promise.all([
        this.prisma.installation.findMany({
          where,
          // STABLE TOTAL order for the keyset cursor: receivedAt is NON-null
          // (schema `@default(now())`) but non-unique, so the `id` tiebreaker makes the
          // (receivedAt DESC, id DESC) order total — the cursor seeks within it, so no row is
          // duplicated or skipped across pages.
          orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
          ...paging,
          select: AnalyticsService.INSTALL_DRILL_SELECT,
        }),
        this.prisma.installation.count({ where }),
        // Installed element lines: ReccePosm rows with a linked InstallPosm whose installation is
        // in scope — reuses `where` verbatim through the back-relation (same scope, no new surface).
        // First page only (whole-metric rollup).
        wantBreakdown
          ? this.elementBreakdown({ installPosm: { installation: where } })
          : Promise.resolve([] as ElementTypeCount[]),
      ]);
      const items = rows.map((i) => this.installItem(i));
      return { items, byElementType, total, limit };
    }

    // ── Recce-based metrics ──────────────────────────────────────────────────────────
    const { where } = plan;
    const [rows, total, byElementType] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        // STABLE TOTAL order for the keyset cursor: receivedAt is NON-null
        // (schema `@default(now())`) but non-unique, so the `id` tiebreaker makes the
        // (receivedAt DESC, id DESC) order total — the cursor seeks within it, so no row is
        // duplicated or skipped across pages.
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        ...paging,
        select: AnalyticsService.RECCE_DRILL_SELECT,
      }),
      this.prisma.recce.count({ where }),
      // ReccePosm lines of the matched recces grouped by element type — the stage's scoped recce
      // `where` reached through the parent relation (same scope, no new surface). First page only.
      wantBreakdown ? this.elementBreakdown({ recce: where }) : Promise.resolve([] as ElementTypeCount[]),
    ]);
    const items = rows.map((r) => this.recceItem(r));
    return { items, byElementType, total, limit };
  }

  // ── Enriched drill-down selects + row→item mappers (shared by drilldown + xlsx) ────

  /**
   * Site fields for the outlet-universe metric (+ vendor name for the enriched shape). The lean
   * `recces` relation (with each recce's own `installation`) rides the SAME paginated site query
   * (nested select, NOT an N+1) so {@link siteItem} can show the LATEST recce's execution-funnel
   * stage via `latestRecceFunnelStage` — the "current state of work" badge (distinct from the geo
   * heatmap's furthest-stage `siteFunnelStage`).
   */
  private static readonly SITE_DRILL_SELECT = {
    id: true,
    code: true,
    name: true,
    town: true,
    status: true,
    vendor: { select: { name: true } },
    // A site carries MANY recces (1 app + N manual); the badge shows the most-recent one's stage,
    // folding in THAT recce's own installation. Lean select (dates + status + the to-one install),
    // bounded by the site page (limit ≤ 200) — no media/joins, no N+1.
    recces: {
      select: {
        capturedAt: true,
        receivedAt: true,
        status: true,
        hoReviewStatus: true,
        installation: { select: { status: true, hoReviewStatus: true } },
      },
    },
  } as const;

  /** Installation fields + its site/vendor + the fulfilled recce's capture date + element lines. */
  private static readonly INSTALL_DRILL_SELECT = {
    id: true,
    status: true,
    // The HO-override outcome — orthogonal to `status`; the funnel fold reads it so an HO-upheld
    // audit rejection reads the terminal "Install rejected" (vs an in-flight "Installed").
    hoReviewStatus: true,
    capturedAt: true,
    // The "Recce Date" column must carry the RECCE's capture date even on install-stage rows, so pull
    // it from the installation→recce relation (Installation.recceId is unique → exactly one recce).
    recce: { select: { capturedAt: true } },
    site: { select: { code: true, name: true, town: true, vendor: { select: { name: true } } } },
    posms: {
      select: { reccePosm: { select: { dimensions: true, posmType: { select: { name: true } } } } },
    },
  } as const;

  /** Recce fields + its site/vendor + its element lines (posmType name + dimensions). */
  private static readonly RECCE_DRILL_SELECT = {
    id: true,
    status: true,
    recceMode: true,
    hoReviewStatus: true,
    capturedAt: true,
    site: { select: { code: true, name: true, town: true, vendor: { select: { name: true } } } },
    posms: { select: { dimensions: true, posmType: { select: { name: true } } } },
  } as const;

  private siteItem(
    r: Prisma.SiteGetPayload<{ select: typeof AnalyticsService.SITE_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    // The badge shows the LATEST recce's own activity stage (its installation folded in) — a
    // "current state of work" view, so a newer recce is never masked by an older one. Distinct from
    // the geo heatmap's furthest-stage fold. Defensive `?? []` so a lean/legacy mock row without the
    // relation reads "Not started" rather than throwing.
    const { funnelStage, funnelTone } = funnelBadge(latestRecceFunnelStage(r.recces ?? []));
    return {
      id: r.id,
      outletCode: r.code,
      outletName: r.name,
      town: r.town,
      recceId: null,
      status: r.status,
      recceDate: null, // the outlet universe has no capture event
      vendorName: r.vendor?.name ?? null,
      elementSummary: null,
      dimensions: null,
      statusLabel: siteStatusLabel(r.status),
      statusTone: SITE_STATUS_TONE,
      funnelStage,
      funnelTone,
    };
  }

  private installItem(
    i: Prisma.InstallationGetPayload<{ select: typeof AnalyticsService.INSTALL_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    const lines: ElementLineInput[] = (i.posms ?? []).map((p) => ({
      name: p.reccePosm?.posmType?.name,
      dimensions: p.reccePosm?.dimensions,
    }));
    const { elementSummary, dimensions } = summarizeElements(lines);
    // Install-stage funnel rung: Installed vs Audited vs the terminal Install rejected (HO-upheld).
    const { funnelStage, funnelTone } = funnelBadge(installFunnelStage(i.status, i.hoReviewStatus));
    return {
      id: i.id,
      outletCode: i.site.code,
      outletName: i.site.name,
      town: i.site.town,
      recceId: null,
      status: i.status,
      // "Recce Date" = the RECCE's capture date (not the install's), matching recceItem's derivation.
      recceDate: i.recce?.capturedAt ?? null,
      vendorName: i.site.vendor?.name ?? null,
      elementSummary,
      dimensions,
      statusLabel: installLifecycleLabel(i.status, i.hoReviewStatus),
      statusTone: installStatusTone(i.status, i.hoReviewStatus),
      funnelStage,
      funnelTone,
    };
  }

  private recceItem(
    r: Prisma.RecceGetPayload<{ select: typeof AnalyticsService.RECCE_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    const lines: ElementLineInput[] = (r.posms ?? []).map((p) => ({
      name: p.posmType?.name,
      dimensions: p.dimensions,
    }));
    const { elementSummary, dimensions } = summarizeElements(lines);
    // Recce-stage funnel rung from this recce's OWN status/hoReviewStatus (no install context).
    const { funnelStage, funnelTone } = funnelBadge(recceFunnelStage(r.status, r.hoReviewStatus));
    return {
      id: r.id,
      outletCode: r.site.code,
      outletName: r.site.name,
      town: r.site.town,
      // Only an APP recce has an ASM detail page; a MANUAL recce is listed (so the count matches
      // its tile) but rendered un-linked — mirrors approval.records.
      recceId: r.recceMode === 'APP' ? r.id : null,
      status: r.status,
      recceDate: r.capturedAt ?? null,
      vendorName: r.site.vendor?.name ?? null,
      elementSummary,
      dimensions,
      statusLabel: recceLifecycleLabel(r.status, r.hoReviewStatus),
      statusTone: recceStatusTone(r.status, r.hoReviewStatus),
      funnelStage,
      funnelTone,
    };
  }

  /**
   * Resolve a drill-down query to a discriminated `{ kind, where }` plan, applying resolveScope
   * (fail-closed) AND the admin-only vendor narrowing. Shared by the paged {@link drilldown} and
   * the uncapped {@link drilldownXlsx} stream so the two can NEVER diverge on scope or predicate.
   */
  private drilldownPlan(
    user: JwtPayload,
    q: DrilldownQueryDto,
  ):
    | { kind: 'site'; where: Prisma.SiteWhereInput }
    | { kind: 'install'; where: Prisma.InstallationWhereInput }
    | { kind: 'recce'; where: Prisma.RecceWhereInput } {
    const s = this.resolveScope(user); // throws (fail-closed) for a vendor with no vendorId
    // Admin-only vendor narrowing (vendor-scorecard-row click). IGNORED for VENDOR_HO/ASM — that
    // caller stays confined by resolveScope, so it can NEVER surface a foreign fleet.
    const isAdmin = user.role === 'CLIENT_ADMIN' || user.role === 'GIFSY_ADMIN';
    const drillVendorId = isAdmin ? q.vendorId?.trim() || undefined : undefined;

    if (q.metric === DrilldownMetric.TOTAL_OUTLETS) {
      const where: Prisma.SiteWhereInput = { ...s.site };
      if (drillVendorId) where.vendorId = drillVendorId;
      return { kind: 'site', where };
    }

    // The funnel All / App / Manual toggle (`recceMode`, default ALL) narrows every record metric
    // below — installs by their recce's mode, recces by their own — AFTER the scope + vendor narrowing
    // (AND only, never widens). TOTAL_OUTLETS above ignores it (D2). ALL → the where is unchanged.
    const installOutcome = this.installMetricWhere(q.metric);
    if (installOutcome !== undefined) {
      const where: Prisma.InstallationWhereInput = { ...s.install, ...installOutcome };
      if (drillVendorId) {
        where.site = { ...(where.site as Prisma.SiteWhereInput | undefined), vendorId: drillVendorId };
      }
      return { kind: 'install', where: withInstallRecceMode(where, q.recceMode) };
    }

    const where: Prisma.RecceWhereInput = { ...s.recce, ...this.recceMetricWhere(q.metric) };
    if (drillVendorId) {
      where.site = { ...(where.site as Prisma.SiteWhereInput | undefined), vendorId: drillVendorId };
    }
    return { kind: 'recce', where: withRecceMode(where, q.recceMode) };
  }

  /**
   * The drill-down export as the FULL outlet-execution report (every column), confined to the
   * outlets the drilled metric matches under THIS caller's scope. The scoped outlet-code set is
   * computed via the same {@link drilldownPlan} as the on-screen drill-down (so scope + predicate
   * can never diverge), then handed to the reports' full-column xlsx stream — which ANDs its OWN
   * tenant/vendor scope on top, so the export can NEVER exceed the drill-down's scope. An install-
   * lane metric uses the installed-mode report (install + audit columns; those outlets are all
   * installed, so none are dropped); every other lane uses the `all`-mode report (all matched
   * outlets, incl. "Not started" rows for the outlet lane). Replaces the former thin 8-column drill-down export.
   */
  async drilldownXlsx(user: JwtPayload, q: DrilldownQueryDto): Promise<StreamableFile> {
    const plan = this.drilldownPlan(user, q); // throws (fail-closed) before any row is read
    // `all` (NOT `recce`) for the non-install lanes: the "Total outlets" lane must keep its
    // "Not started" row per no-recce outlet (the recce lanes are record-strict via onlyRecceIds anyway).
    const mode = plan.kind === 'install' ? 'installed' : 'all';
    const { siteIds, recceIds } = await this.drilldownScope(plan);
    // Forward the FE-supplied origin so the report's photo hyperlinks are absolute (server-validated).
    const reportQ = { mode, origin: q.origin } as ListOutletReportDto;
    // Scope the report to EXACTLY the matched outlets by their cuid SITE IDS (exact — immune to a
    // blank/whitespace/comma outlet code that a code filter would silently drop or, worse, drop the
    // whole filter on). The ids come from the plan's OWN scoped where, so they can't exceed the
    // drill-down's scope, and the report ANDs its own tenant/vendor scope on top; an empty match →
    // `id in []` → zero rows (never "export everything"). RECORD-STRICT for the status tiles: the
    // matched recce ids keep EXACTLY the drilled records (matching the tile count); the site lane
    // ("Total outlets") passes no recce filter → one row per recce + a Not-started row per no-recce
    // outlet (so its row count is ≥ the outlet tile by design).
    return new StreamableFile(
      this.reports.outletExecutionXlsxStream(user, reportQ, { siteIds, onlyRecceIds: recceIds ?? undefined }),
      {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        disposition: `attachment; filename="posm-drilldown-${q.metric}.xlsx"`,
      },
    );
  }

  /**
   * The scope-confined export target for a drilled metric: the DISTINCT outlet SITE IDS (to restrict
   * which sites the report loads, by exact cuid) and, for the record-strict STATUS tiles, the matched
   * RECCE ids (to keep only those rows). Both are computed from the plan's OWN (already-scoped) where,
   * so neither can exceed the on-screen drill-down's scope; the report ANDs its own scope on top.
   *   - site lane ("Total outlets")  → site ids only, recceIds = null (no record filter: full report).
   *   - recce lane (status tiles)    → the matched recce ids + their site ids.
   *   - install lane (status tiles)  → the matched installs' recce ids + their site ids.
   */
  private async drilldownScope(
    plan: ReturnType<AnalyticsService['drilldownPlan']>,
  ): Promise<{ siteIds: Set<string>; recceIds: Set<string> | null }> {
    if (plan.kind === 'site') {
      const rows = await this.prisma.site.findMany({ where: plan.where, select: { id: true } });
      return { siteIds: new Set(rows.map((r) => r.id)), recceIds: null };
    }
    if (plan.kind === 'install') {
      const rows = await this.prisma.installation.findMany({
        where: plan.where,
        select: { recceId: true, site: { select: { id: true } } },
      });
      return {
        siteIds: new Set(rows.map((r) => r.site.id)),
        recceIds: new Set(rows.map((r) => r.recceId).filter((id): id is string => !!id)),
      };
    }
    const rows = await this.prisma.recce.findMany({
      where: plan.where,
      select: { id: true, site: { select: { id: true } } },
    });
    return { siteIds: new Set(rows.map((r) => r.site.id)), recceIds: new Set(rows.map((r) => r.id)) };
  }

  /**
   * For an installation-based metric, the outcome predicate to AND onto the scoped where (`{}` for
   * no filter). Returns `undefined` when the metric is NOT installation-based, so the caller can
   * fall through to the recce lane. Mirrors the summary's install counts EXACTLY (same shared
   * outcome rule — an HO-overruled audit reject is AUDITED, not REJECTED).
   */
  private installMetricWhere(metric: DrilldownMetric): Prisma.InstallationWhereInput | undefined {
    switch (metric) {
      case DrilldownMetric.INSTALLED:
        return {}; // all scoped installations (summary `installed`)
      case DrilldownMetric.AUDITED:
        return installAuditedWhere(); // summary `audited`
      case DrilldownMetric.PENDING_INSTALL_AUDIT:
        return { status: 'SUBMITTED' }; // summary `pendingInstallAudit`
      case DrilldownMetric.REJECTED_INSTALL:
        return installRejectedWhere(); // summary `rejectedInstall`
      default:
        return undefined;
    }
  }

  /**
   * The recce-metric predicate ANDed onto the scoped recce `where`. Each case reproduces the
   * matching summary tile's recce count EXACTLY (see {@link summary}).
   */
  private recceMetricWhere(metric: DrilldownMetric): Prisma.RecceWhereInput {
    switch (metric) {
      case DrilldownMetric.RECCE:
        return {}; // all scoped recces (summary `recced`)
      case DrilldownMetric.ASM_APPROVED:
        // Actually ASM-signed-off: status APPROVED AND `approvedById` stamped (written only by the
        // ASM approve/bulkApprove paths). A MANUAL recce never carries it, so it is never listed; an
        // HO-rejected-then-recaptured APP recce keeps it (D5) and is listed once HO re-approves —
        // keeps this drill-down EXACTLY equal to the summary `approved` tile (same predicate).
        return { status: 'APPROVED', approvedById: { not: null } };
      case DrilldownMetric.HO_APPROVED:
        return { status: 'APPROVED', hoReviewStatus: 'APPROVED' }; // summary `hoApproved`
      case DrilldownMetric.PENDING_ASM_REVIEW:
        // APP-only ASM queue, still in the ASM stage (hoReviewStatus NONE — a resubmitted app recce
        // is SUBMITTED + APP but HO-bound, so it is excluded) — mirrors summary `pendingRecceReview`.
        return { status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' };
      case DrilldownMetric.PENDING_HO_REVIEW:
        // The HO queue, mirroring summary `pendingHoReview`: ANY recce at hoReviewStatus PENDING
        // (APP ASM-approved, MANUAL, AND resubmitted-APP), status-agnostic.
        return { hoReviewStatus: 'PENDING' };
      case DrilldownMetric.REJECTED_RECCE:
        return { status: 'REJECTED' }; // summary `rejectedRecce`
      case DrilldownMetric.RECCES_APP:
        return { recceMode: 'APP' }; // byRecceMode.app
      case DrilldownMetric.RECCES_MANUAL:
        return { recceMode: 'MANUAL' }; // byRecceMode.manual
      default:
        // Unreachable: `metric` is enum-validated by the DTO, and every non-recce metric is
        // handled above. Fail closed rather than returning an unscoped list.
        throw new ForbiddenException('Unknown drill-down metric');
    }
  }

  /**
   * Group ReccePosm element lines matching `where` by their PosmType → `{ code, name, count }`
   * per type, busiest-first. Scope rides the `where` (the parent recce / installPosm→installation
   * relation), so confinement is inherited — never a new query surface.
   */
  private async elementBreakdown(
    where: Prisma.ReccePosmWhereInput,
  ): Promise<ElementTypeCount[]> {
    const groups = await this.prisma.reccePosm.groupBy({
      by: ['posmTypeId'],
      where,
      _count: { _all: true },
    });
    if (groups.length === 0) return [];
    const types = await this.prisma.posmType.findMany({
      where: { id: { in: groups.map((g) => g.posmTypeId) } },
      select: { id: true, code: true, name: true },
    });
    const byId = new Map(types.map((t) => [t.id, t]));
    return groups
      .map((g) => {
        const t = byId.get(g.posmTypeId);
        return { code: t?.code ?? '', name: t?.name ?? '', count: g._count._all };
      })
      .sort((a, b) => b.count - a.count);
  }

  // ── Export (xlsx) ────────────────────────────────────────────────────────────────

  /**
   * Summary + Vendor-Scorecards workbook, SAME scoping as the JSON endpoints. Built via
   * buildXlsx (every cell cellSafe-escaped against formula injection) and streamed as an
   * attachment. Roles: CLIENT_ADMIN, GIFSY_ADMIN, VENDOR_HO (a VENDOR_HO export contains ONLY
   * their own fleet — the scoping holds here exactly as on summary/scorecards).
   */
  async export(user: JwtPayload): Promise<StreamableFile> {
    const [summary, scorecards] = await Promise.all([
      this.summary(user),
      this.vendorScorecards(user),
    ]);

    const summaryRows: Record<string, unknown>[] = [
      { Metric: 'Total outlets', Value: summary.waterfall.totalSites },
      { Metric: 'Recce', Value: summary.waterfall.recced },
      { Metric: 'ASM approved', Value: summary.waterfall.approved },
      { Metric: 'HO approved (installable)', Value: summary.waterfall.hoApproved },
      { Metric: 'Installed', Value: summary.waterfall.installed },
      { Metric: 'Audited', Value: summary.waterfall.audited },
      { Metric: 'ASM approval rate (%)', Value: summary.kpis.recceApprovalRatePct },
      { Metric: 'Install audit approval rate (%)', Value: summary.kpis.installAuditApprovalRatePct },
      { Metric: 'Geo-fence pass rate (%)', Value: summary.kpis.geoFencePassRatePct },
      {
        Metric: 'Avg turnaround (days)',
        Value: summary.kpis.avgTurnaroundDays ?? 'n/a',
      },
      { Metric: 'Pending recce review', Value: summary.kpis.pendingRecceReview },
      { Metric: 'Pending install audit', Value: summary.kpis.pendingInstallAudit },
      { Metric: 'Rejected recce', Value: summary.kpis.rejectedRecce },
      { Metric: 'Rejected install', Value: summary.kpis.rejectedInstall },
      { Metric: 'Open manual tasks', Value: summary.manual.openTasks },
      { Metric: 'Manual pending review', Value: summary.manual.pendingReview },
    ];

    const scorecardRows: Record<string, unknown>[] = scorecards.items.map((v) => ({
      'Vendor code': v.vendorCode,
      'Vendor name': v.vendorName,
      Outlets: v.sites,
      Recce: v.recced,
      'ASM approved': v.approved,
      'HO approved': v.hoApproved,
      Installed: v.installed,
      Audited: v.audited,
      'ASM approval %': v.recceApprovalRatePct,
      'Geo-fence pass %': v.geoFencePassPct,
      'Avg turnaround (days)': v.avgTurnaroundDays ?? 'n/a',
      Rejected: v.rejectedCount,
    }));

    const buffer = buildXlsx([
      { name: 'Summary', rows: summaryRows },
      { name: 'Vendor Scorecards', rows: scorecardRows },
    ]);

    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="posm-analytics.xlsx"',
    });
  }

  // ── Internals ────────────────────────────────────────────────────────────────────

  /**
   * 0–100 rate to one decimal. Returns null (→ "—" in the UI) when there is NO data to rate
   * (den ≤ 0) rather than a misleading 0 — mirrors avgTurnaround's null-on-no-data contract.
   */
  private pct(num: number, den: number): number | null {
    if (den <= 0) return null;
    return Math.round((num / den) * 1000) / 10;
  }

  /**
   * Fold a set of per-photo geo-fence results into one: all true → true; any false → false;
   * otherwise (no photos / all unverifiable) → null. (Installation has no top-level geoFenceOk;
   * it lives per InstallPosm.)
   */
  private foldGeo(vals: (boolean | null)[]): boolean | null {
    if (vals.length > 0 && vals.every((v) => v === true)) return true;
    if (vals.some((v) => v === false)) return false;
    return null;
  }

  /** Stored MediaValue[] → auth-gated view paths, dropping empties. */
  private viewPaths(photos: unknown[]): string[] {
    const out: string[] = [];
    for (const p of photos) {
      const { key } = readMediaValue(p);
      if (key) out.push(`/v1/media/view?key=${encodeURIComponent(key)}`);
    }
    return out;
  }
}
