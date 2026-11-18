import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import { Prisma, RejectReasonCode, RecceMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { ListOutletReportDto } from '../reports/dto/list-outlet-report.dto';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope } from '../common/tenant-scope';
import { readMediaValue } from '../capture/visibility-types';
import {
  type DrilldownRecordItem,
  type ElementTypeCount,
  type DrilldownResult,
  type ElementLineInput,
  summarizeElements,
  recceLifecycleLabel,
  installLifecycleLabel,
  siteStatusLabel,
  recceStatusTone,
  installStatusTone,
  SITE_STATUS_TONE,
} from '../common/drilldown-record';
import { ListRecceQueueDto } from './dto/list-recce-queue.dto';
import { RejectRecceDto } from './dto/reject-recce.dto';
import { BulkApproveDto } from './dto/bulk-approve.dto';
import { RecordsQueryDto, RecordsStage } from './dto/records-query.dto';
import { RecceModeFilter, withRecceMode, withInstallRecceMode } from '../common/recce-mode-filter';
import { installAuditedWhere } from '../common/install-outcome';

/**
 * The per-tile drill-down row is the ONE shared enriched shape ({@link DrilldownRecordItem}) so
 * the ASM funnel (here) and the Analytics tiles (AnalyticsService) can never drift. Re-exported
 * under the historical names for existing importers.
 */
export type RecordItem = DrilldownRecordItem;
export type { ElementTypeCount } from '../common/drilldown-record';
export type RecordsResult = DrilldownResult;

/** JSON-safe snapshot for AuditLog (Dates → ISO; strips undefined). */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

/**
 * The single source of truth for the recce review shape — shared by the queue (findMany) and
 * the scoped single-record GET (findFirst) so the two can never drift.
 */
const RECCE_INCLUDE = {
  site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
  submittedBy: { select: { id: true, name: true } },
  posms: {
    orderBy: { slotNo: 'asc' },
    // `include` (for the posmType relation) auto-selects every ReccePosm SCALAR — so the nullable
    // `qualityFlags Json?` column rides along here without an explicit select (a scalar `true`
    // cannot be added inside a Prisma relation `include`). It is surfaced per-POSM in mapRecceItem.
    include: { posmType: { select: { id: true, code: true, name: true } } },
  },
} satisfies Prisma.RecceInclude;

type RecceRow = Prisma.RecceGetPayload<{ include: typeof RECCE_INCLUDE }>;

/** A media reference the ASM UI can render: the raw object key + a relative view-path. */
export interface MediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/**
 * Advisory per-POSM photo-quality signals computed at recce submit (mirrors the auditor's
 * InstallPosm flags). Purely informational for the ASM — they never block approve/reject.
 * Older recces predate the column, so the mapped value is `null` when nothing was stored.
 */
export interface ReccePosmQualityFlags {
  blur: boolean;
  blank: boolean;
  lowLight: boolean;
  overexposed: boolean;
  lowAccuracy: boolean;
}

/**
 * ApprovalService — the ASM approval stage of the pipeline (Wave 2 REVIEW lane).
 *
 * Owns the Recce SUBMITTED → APPROVED / REJECTED transition. ASM approval no longer unlocks
 * installation directly — it stamps `hoReviewStatus = PENDING`, handing the recce to the HO
 * review stage (RecceHoReviewService); only HO approval unlocks installation for a site.
 *
 * SCOPING (the security concern) is centralised so it holds on EVERY read AND every
 * state-transition:
 *   - ASM          → only recces whose SITE is theirs (`site.asmUserId = user.sub`).
 *   - CLIENT_ADMIN → tenant-wide (`tenantScope`).
 *   - GIFSY_ADMIN  → platform-wide when un-assumed, else the assumed tenant.
 * A vendor role never reaches here (the controller's @Roles floor excludes it).
 *
 * The list simply omits out-of-scope rows. A MUTATION distinguishes the two failure modes:
 * a recce that does not exist (or lives in another tenant) → 404; a recce that exists in the
 * tenant but whose site is NOT the ASM's → 403 (never a silent approve of a foreign site).
 * An illegal transition (already APPROVED / REJECTED) → 409.
 */
@Injectable()
export class ApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    // The approval-queue records export now reuses the shared full-column Outlet Execution Report
    // builder (one 59-column contract across admin / vendor-HO / drill-down / records exports).
    private readonly reports: ReportsService,
  ) {}

  // ── Scoping helpers ──────────────────────────────────────────────────────────

  /** The base `where` on Recce the caller is confined to. */
  private recceWhere(user: JwtPayload): Prisma.RecceWhereInput {
    const where: Prisma.RecceWhereInput = {};
    const scope = tenantScope(user); // undefined only for an un-assumed GIFSY_ADMIN
    if (scope !== undefined) where.clientId = scope;
    if (user.role === 'ASM') where.site = { asmUserId: user.sub };
    return where;
  }

  /** The base `where` on Site the caller is confined to (for the waterfall universe count). */
  private siteWhere(user: JwtPayload): Prisma.SiteWhereInput {
    const where: Prisma.SiteWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    if (user.role === 'ASM') where.asmUserId = user.sub;
    return where;
  }

  /** The base `where` on Installation the caller is confined to (waterfall). */
  private installWhere(user: JwtPayload): Prisma.InstallationWhereInput {
    const where: Prisma.InstallationWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    if (user.role === 'ASM') where.site = { asmUserId: user.sub };
    return where;
  }

  // ── Review queue ─────────────────────────────────────────────────────────────

  /**
   * The ASM review queue: SUBMITTED recces the caller may act on, each carrying the POSM
   * lines, media view-paths, geo/quality/duplicate signals so the ASM can decide.
   */
  async listQueue(user: JwtPayload, q: ListRecceQueueDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    // R3 — the ASM queue is APP-only: a MANUAL recce skips the ASM stage (field → HO directly), so
    // an ASM must never see one here. hoReviewStatus NONE also EXCLUDES a resubmitted APP recce:
    // a re-captured recce is SUBMITTED + APP but goes straight to HO (hoReviewStatus PENDING), so
    // it belongs to the HO queue, not back in the ASM queue.
    const where: Prisma.RecceWhereInput = {
      ...this.recceWhere(user), status: 'SUBMITTED', recceMode: RecceMode.APP, hoReviewStatus: 'NONE',
    };
    // Site filters ride the site relation so an ASM's `site` scope is never overwritten
    // (we merge into it rather than replacing it).
    const siteFilter: Prisma.SiteWhereInput = {};
    if (q.siteCode) siteFilter.code = { contains: q.siteCode, mode: 'insensitive' };
    if (q.town) siteFilter.town = { contains: q.town, mode: 'insensitive' };
    if (Object.keys(siteFilter).length > 0) {
      where.site = { ...(where.site as Prisma.SiteWhereInput | undefined), ...siteFilter };
    }

    const [recces, total] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        orderBy: [{ receivedAt: 'asc' }], // oldest-first: FIFO review queue
        skip,
        take: limit,
        include: RECCE_INCLUDE,
      }),
      this.prisma.recce.count({ where }),
    ]);

    const dupRecceIds = await this.computeDuplicateRecceIds(recces);
    const items = recces.map((r) => this.mapRecceItem(r, dupRecceIds));

    return { items, total, page, limit };
  }

  /**
   * A single recce the caller is authorised to review, by id — the detail-view read behind the
   * ASM/admin console. Scoped identically to the queue (`recceWhere`): a recce out of the
   * caller's tenant, or (for an ASM) not in their territory, is not found → 404. Unlike the
   * queue this returns a recce in ANY status, so the console can open an already-reviewed recce
   * and one past the queue's page cap (WoW #2: the alternate/scale path the list-scan missed).
   */
  async getRecce(user: JwtPayload, id: string) {
    const recce = await this.prisma.recce.findFirst({
      // R3 — a MANUAL recce is never part of the ASM lane: excluded so an ASM/admin opening one by
      // id through the approval console gets a 404 (it belongs to the HO console).
      where: { ...this.recceWhere(user), id, recceMode: RecceMode.APP },
      include: RECCE_INCLUDE,
    });
    if (!recce) throw new NotFoundException('Recce not found');
    const dupRecceIds = await this.computeDuplicateRecceIds([recce]);
    return this.mapRecceItem(recce, dupRecceIds);
  }

  /** Map a recce row (RECCE_INCLUDE) + the batch's duplicate set → the review item shape. */
  private mapRecceItem(r: RecceRow, dupRecceIds: Set<string>) {
    return {
      id: r.id,
      status: r.status,
      version: r.version,
      site: {
        id: r.site.id,
        code: r.site.code,
        name: r.site.name,
        town: r.site.town,
        lat: this.dec(r.site.lat),
        lng: this.dec(r.site.lng),
      },
      // The rep's as-observed outlet name captured with this recce (null → reviewer uses site.name).
      observedOutletName: r.observedOutletName ?? null,
      submittedBy: r.submittedBy,
      capturedAt: r.capturedAt,
      receivedAt: r.receivedAt,
      // Integrity signals available at the recce stage.
      integrity: {
        geoFenceOk: r.geoFenceOk,
        distanceMeters: this.dec(r.distanceMeters),
        captureAccuracy: r.captureAccuracy,
        captureLat: this.dec(r.captureLat),
        captureLng: this.dec(r.captureLng),
        // Cross-submission duplicate-photo flag (reuses the shared ImageHash infra).
        duplicatePhoto: dupRecceIds.has(r.id),
      },
      posms: r.posms.map((p) => ({
        id: p.id,
        slotNo: p.slotNo,
        posmType: p.posmType,
        dimensions: p.dimensions,
        photo: this.mediaRef(p.photo),
        markup: p.markup ?? null,
        // Advisory per-POSM photo-quality flags (blur/dark/too-bright/weak-GPS); `null` for
        // older recces submitted before the column existed.
        qualityFlags: this.qualityFlags(p.qualityFlags),
      })),
    };
  }

  // ── State transitions ────────────────────────────────────────────────────────

  /** Recce SUBMITTED → APPROVED. Stamps approvedById + reviewedAt + hoReviewStatus PENDING (→ HO review). */
  async approve(user: JwtPayload, id: string) {
    const recce = await this.loadForMutation(user, id);
    this.assertSubmitted(recce.status);

    // The state transition AND its append-only audit row must commit together: a settled record
    // must never exist with no audit row (nor an audit row for a write that rolled back). One
    // $transaction wraps both (mirrors bulkApprove).
    // A2 (double-pay TOCTOU): the `status: 'SUBMITTED'` predicate in the WRITE closes the window
    // between the load above and this update. Two concurrent approves both pass the pre-read guard,
    // but only the row STILL SUBMITTED transitions; the loser matches 0 rows (Prisma P2025) → 409
    // (thrown inside the tx, rolling it back), so the audit-log APPROVE row is appended only on the
    // winning path.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.recce
        .update({
          where: { id, status: 'SUBMITTED' },
          data: {
            status: 'APPROVED',
            approvedById: user.sub,
            reviewedAt: new Date(),
            // ASM approve no longer unlocks installation — it hands the recce to the HO review
            // stage (RecceHoReviewService). The recce enters HO review as PENDING.
            hoReviewStatus: 'PENDING',
            // A prior rejection's reason is cleared on a subsequent approval.
            rejectionReasonCode: null,
            rejectionReason: null,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'APPROVE',
        id,
        { status: recce.status },
        { status: 'APPROVED', hoReviewStatus: 'PENDING' },
      );
      return updated;
    });
  }

  /**
   * Recce SUBMITTED → REJECTED with a required reason code (+ optional note). hoReviewStatus is left
   * at NONE (loadForMutation pins NONE) — that `APP + REJECTED + NONE` marker is what identifies an
   * ASM rejection, which is TERMINAL for the APP flow (D6): RecceService refuses any resubmit of it and
   * any new APP recce at that outlet; MANUAL recces there are unaffected. (An HO rejection sets
   * hoReviewStatus REJECTED and stays re-capturable.)
   */
  async reject(user: JwtPayload, id: string, dto: RejectRecceDto) {
    const recce = await this.loadForMutation(user, id);
    this.assertSubmitted(recce.status);

    // A2: same status-guarded write as approve, wrapped with its audit row in one $transaction so
    // the state change and the append-only audit row commit atomically. Because only a row STILL
    // SUBMITTED transitions, a concurrent approve (which would have set approvedById) can never
    // co-exist with this rejection — the loser gets a 409 and writes no second audit row.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.recce
        .update({
          where: { id, status: 'SUBMITTED' },
          data: {
            status: 'REJECTED',
            reviewedAt: new Date(),
            rejectionReasonCode: dto.reasonCode as RejectReasonCode,
            rejectionReason: dto.reason ?? null,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'REJECT',
        id,
        { status: recce.status },
        { status: 'REJECTED', reasonCode: dto.reasonCode, reason: dto.reason ?? null },
      );
      return updated;
    });
  }

  /**
   * Approve many recces by id. Scoped like every other path: a recce that is not found /
   * out of tenant, not the ASM's site, or not SUBMITTED is SKIPPED (never approved) with a
   * reason — the batch never approves a recce outside the ASM's territory. Bulk is
   * approve-only (rejection is individual — it needs a per-recce reason code).
   */
  async bulkApprove(user: JwtPayload, dto: BulkApproveDto) {
    const ids = [...new Set(dto.ids)];
    const scope = tenantScope(user);
    const recces = await this.prisma.recce.findMany({
      // R3 — APP-only: a MANUAL recce id is simply absent from the candidate set (→ skipped
      // NOT_FOUND), never bulk-approved through the ASM lane. hoReviewStatus NONE also excludes a
      // resubmitted APP recce (SUBMITTED + APP but HO-bound) so the bulk approve can't pull one
      // back into the ASM lane.
      where: { id: { in: ids }, recceMode: RecceMode.APP, hoReviewStatus: 'NONE', ...(scope !== undefined ? { clientId: scope } : {}) },
      include: { site: { select: { asmUserId: true } } },
    });
    const found = new Map(recces.map((r) => [r.id, r]));

    // Candidates = ids that passed scope + were SUBMITTED at read time. The guarded write below
    // decides which of these ACTUALLY transition (a race may have flipped some in between).
    const candidateIds: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      const r = found.get(id);
      if (!r) {
        skipped.push({ id, reason: 'NOT_FOUND' });
        continue;
      }
      if (user.role === 'ASM' && r.site.asmUserId !== user.sub) {
        skipped.push({ id, reason: 'FORBIDDEN' });
        continue;
      }
      if (r.status !== 'SUBMITTED') {
        skipped.push({ id, reason: `INVALID_STATUS_${r.status}` });
        continue;
      }
      candidateIds.push(id);
    }

    let approvedIds: string[] = [];
    if (candidateIds.length > 0) {
      const now = new Date();
      // A3: the count AND the audit rows must reflect only the ids THIS call actually
      // transitioned, not the pre-read candidate list. The guarded `updateMany` may skip ids a
      // concurrent request already flipped; we re-select by this call's unique approver+timestamp
      // stamp to learn the real transitioned set, then audit exactly those — never claim-approve
      // (or audit) an id the write skipped.
      approvedIds = await this.prisma.$transaction(async (tx) => {
        await tx.recce.updateMany({
          where: { id: { in: candidateIds }, status: 'SUBMITTED' },
          // Bulk approve mirrors the single-item approve: APPROVED + stamp AND hand to the HO
          // review stage (hoReviewStatus PENDING). ASM approve no longer unlocks installation.
          data: { status: 'APPROVED', approvedById: user.sub, reviewedAt: now, hoReviewStatus: 'PENDING' },
        });
        const transitioned = await tx.recce.findMany({
          where: {
            id: { in: candidateIds },
            status: 'APPROVED',
            approvedById: user.sub,
            reviewedAt: now,
          },
          select: { id: true },
        });
        const transitionedIds = transitioned.map((r) => r.id);
        if (transitionedIds.length > 0) {
          await tx.auditLog.createMany({
            data: transitionedIds.map((id) => ({
              actorId: user.sub,
              action: 'APPROVE' as const,
              entityType: 'RECCE',
              entityId: id,
              metadata: {
                clientId: user.clientId,
                event: 'BULK_APPROVE',
              } as Prisma.InputJsonValue,
            })),
          });
        }
        return transitionedIds;
      });

      // A candidate the guarded write skipped (a concurrent request beat us to it) is reported as
      // skipped — it is never counted or audited as approved by this call.
      const approvedSet = new Set(approvedIds);
      for (const id of candidateIds) {
        if (!approvedSet.has(id)) skipped.push({ id, reason: 'INVALID_STATUS_RACE' });
      }
    }

    return { approvedCount: approvedIds.length, approvedIds, skipped };
  }

  // ── Waterfall (dashboard funnel) ───────────────────────────────────────────────

  /**
   * The stage-funnel counts, scoped to the caller: total sites (universe) / recced /
   * ASM-approved / HO-approved / pending-install / installed / audited, plus element-level
   * totals (elementsRecced / elementsInstalled). An ASM sees only their territory;
   * CLIENT_ADMIN their tenant; an un-assumed GIFSY_ADMIN the whole platform.
   *
   * `approved` = ASM-approved (status APPROVED, regardless of HO). `hoApproved` = the subset
   * that HO has ALSO signed off (status APPROVED && hoReviewStatus APPROVED) — i.e. the
   * installable recces. The two are reported side-by-side so a stakeholder never mistakes an
   * ASM-approved recce for an installable one.
   *
   * `pendingInstall` = installable recces (HO-approved) whose SITE has no installation yet —
   * work that is cleared to install but still outstanding. All counts reuse the SAME scope
   * helpers, so the ASM-territory / tenant / platform confinement holds identically.
   */
  async waterfall(user: JwtPayload, recceMode?: RecceModeFilter) {
    // The outlet universe is the same in every mode (D2) — never narrowed by recceMode.
    const siteWhere = this.siteWhere(user);
    // The funnel All / App / Manual toggle narrows every recce / install stage ON TOP of the scope
    // (AND only — never widens the tenant / ASM-territory pin). ALL → the scoped where unchanged.
    const recceWhere = withRecceMode(this.recceWhere(user), recceMode);
    const installWhere = withInstallRecceMode(this.installWhere(user), recceMode);

    const [totalSites, recced, approved, hoApproved, installed, audited, pendingInstall] =
      await Promise.all([
        this.prisma.site.count({ where: siteWhere }),
        this.prisma.recce.count({ where: recceWhere }),
        // ASM-approved = recces an ASM actually signed off: status APPROVED AND `approvedById` set.
        // The approvedById stamp is written ONLY by the ASM approve / bulkApprove paths — a MANUAL
        // recce (HO-approved, never ASM) never carries it. An HO-rejected APP recce KEEPS it through
        // re-capture (D5), so after HO re-approves it counts here again (HO ⊆ ASM under App); an
        // ASM-rejected recce is terminal (D6) and can never reach HO. Under MANUAL the stage is N/A
        // → null (manual recces skip ASM), matching analytics summary; no query is issued.
        recceMode === RecceModeFilter.MANUAL
          ? Promise.resolve(null)
          : this.prisma.recce.count({ where: { ...recceWhere, status: 'APPROVED', approvedById: { not: null } } }),
        // HO-approved / installable: ASM-approved AND signed off by HO.
        this.prisma.recce.count({ where: { ...recceWhere, status: 'APPROVED', hoReviewStatus: 'APPROVED' } }),
        this.prisma.installation.count({ where: installWhere }),
        // Audited via the SHARED outcome rule (AUDIT_APPROVED or an HO-overruled audit reject).
        this.prisma.installation.count({ where: { ...installWhere, ...installAuditedWhere() } }),
        // Pending-install: HO-approved recces whose site has no installation yet (installable but
        // still outstanding). The ASM site-territory pin is MERGED into the site filter, never
        // overwritten, so an ASM still sees only their own outlets.
        this.prisma.recce.count({ where: withRecceMode(this.pendingInstallWhere(user), recceMode) }),
      ]);

    // DISTINCT-OUTLET coverage for the dashboard % — recced/installed count rows (a site can have
    // several recces / an install per recce), so a raw recced/totalSites could exceed 100%. The %
    // tiles want "what share of outlets have a recce / an install", which is distinct siteIds.
    const [recceSites, installSites] = await Promise.all([
      this.prisma.recce.findMany({ where: recceWhere, distinct: ['siteId'], select: { siteId: true } }),
      this.prisma.installation.findMany({ where: installWhere, distinct: ['siteId'], select: { siteId: true } }),
    ]);

    return {
      totalSites, recced, approved, hoApproved, installed, audited, pendingInstall,
      sitesRecced: recceSites.length,
      sitesInstalled: installSites.length,
      // Echo of the applied funnel filter (ALL when omitted).
      recceMode: recceMode ?? RecceModeFilter.ALL,
    };
  }

  /**
   * The scoped `where` for "pending install" recces — HO-approved (installable) but whose SITE
   * still has NO installation. Shared by the waterfall count and the `pending-install` records
   * drill-down so the tile and its list can never diverge. "Pending" is a per-RECCE question:
   * an installation is recce-keyed (`Installation.recceId @unique`, `Recce.installation?`), so we
   * test `installation: null` on the RECCE — NOT `site.installs: none`, which would wrongly drop a
   * second pending recce at a site that already has one other recce installed (manual recces are
   * unlimited per outlet). The ASM site-territory pin from `recceWhere` is preserved untouched.
   */
  private pendingInstallWhere(user: JwtPayload): Prisma.RecceWhereInput {
    return {
      ...this.recceWhere(user),
      status: 'APPROVED',
      hoReviewStatus: 'APPROVED',
      installation: null,
    };
  }

  // ── Records drill-down (per-tile item lists) ───────────────────────────────────

  /**
   * A scoped, paginated drill-down behind each dashboard tile. Every stage reuses the SAME
   * scope helpers as the waterfall (`siteWhere` / `recceWhere` / `installWhere` / the shared
   * `pendingInstallWhere`), so an out-of-scope caller sees nothing (fail-closed) — identical
   * confinement to the counts. Newest-first; lightweight (no media/photo payloads).
   *
   * `recceId` is set for the recce-based stages (so the FE can link to /review/recces/:id) and
   * null for `outlets` / `installed`, where a row maps to no single recce. (Like the waterfall
   * counts, the stages honour the SAME optional `recceMode` funnel toggle — default ALL, ignored for
   * `outlets` — so the list total matches its tile in every mode.)
   *
   * `byElementType` is the element-LINE breakdown grouped by PosmType (code + name, line count,
   * busiest-first) across ALL matched records for the stage — NOT just the current page — so the
   * FE can show an element mix alongside the paginated list. It is `[]` for `outlets` (no
   * elements at the outlet stage) and reuses the same scope helpers (via the parent relation),
   * so it carries the identical ASM-territory / tenant / platform confinement.
   */
  async records(user: JwtPayload, q: RecordsQueryDto): Promise<RecordsResult> {
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const afterId = q.afterId?.trim() || undefined;
    // KEYSET (cursor) paging, NOT offset: when the client passes the last row's id we seek PAST it
    // (`cursor` + `skip:1`); the first page passes none. Combined with the compound
    // (createdAt DESC, id DESC) order (a TOTAL order), a live insert/delete between page fetches can
    // never duplicate or skip a row — offset paging would, since it shifts every later row when the
    // set mutates. If the cursor row was itself deleted between fetches Prisma returns an empty page
    // and the sheet simply stops (acceptable: no dup, no skip).
    const paging = { take: limit, ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}) };
    // `byElementType` is a WHOLE-STAGE rollup the sheet reads from the FIRST page only; skip the
    // extra group-by on cursor pages (the FE never re-sums it).
    const wantBreakdown = !afterId;
    const plan = this.recordsPlan(user, q.stage, q.recceMode);

    if (plan.kind === 'site') {
      const { where } = plan;
      const [rows, total] = await Promise.all([
        this.prisma.site.findMany({
          where,
          // STABLE TOTAL order for the keyset cursor: createdAt is non-unique, so the `id`
          // tiebreaker makes the (createdAt DESC, id DESC) order total — the cursor seeks WITHIN
          // this order, so no row is duplicated or skipped as the FE walks pages. (The xlsx export
          // pages by id ASC — a different, independently-stable order — so the two need not match.)
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...paging,
          select: ApprovalService.SITE_DRILL_SELECT,
        }),
        this.prisma.site.count({ where }),
      ]);
      const items = rows.map((s) => this.siteItem(s));
      // The outlet stage has no element lines.
      return { items, byElementType: [], total, limit };
    }

    if (plan.kind === 'install') {
      const { where } = plan;
      const [rows, total, byElementType] = await Promise.all([
        this.prisma.installation.findMany({
          where,
          // STABLE TOTAL order for the keyset cursor: createdAt is non-unique, so the `id`
          // tiebreaker makes the (createdAt DESC, id DESC) order total — the cursor seeks within
          // it, so no row is duplicated or skipped across pages.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...paging,
          select: ApprovalService.INSTALL_DRILL_SELECT,
        }),
        this.prisma.installation.count({ where }),
        // Installed element lines grouped by element type: ReccePosm rows that HAVE a linked
        // InstallPosm whose installation is in scope — reuses `installWhere` verbatim. First page only.
        wantBreakdown
          ? this.elementBreakdown({ installPosm: { installation: where } })
          : Promise.resolve([] as ElementTypeCount[]),
      ]);
      const items = rows.map((i) => this.installItem(i));
      return { items, byElementType, total, limit };
    }

    // Recce-based stages (recce / asm-approved / ho-approved / pending-install).
    const { where } = plan;
    const [rows, total, byElementType] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        // STABLE TOTAL order for the keyset cursor: createdAt is non-unique, so the `id` tiebreaker
        // makes the (createdAt DESC, id DESC) order total — the cursor seeks within it, so no row
        // is duplicated or skipped across pages.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...paging,
        select: ApprovalService.RECCE_DRILL_SELECT,
      }),
      this.prisma.recce.count({ where }),
      // ReccePosm lines of the matched recces, grouped by element type — the stage's scoped
      // recce `where` reached through the parent relation (same scope, no new surface). First page only.
      wantBreakdown ? this.elementBreakdown({ recce: where }) : Promise.resolve([] as ElementTypeCount[]),
    ]);
    const items = rows.map((r) => this.recceItem(r));
    return { items, byElementType, total, limit };
  }

  // ── Enriched drill-down selects + row→item mappers (shared by records + xlsx) ──────

  private static readonly SITE_DRILL_SELECT = {
    id: true,
    code: true,
    name: true,
    town: true,
    status: true,
    vendor: { select: { name: true } },
  } as const;

  private static readonly INSTALL_DRILL_SELECT = {
    id: true,
    status: true,
    // Read for the label only: an HO-overruled audit reject reads "Audit rejected → HO approved".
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
    s: Prisma.SiteGetPayload<{ select: typeof ApprovalService.SITE_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    return {
      id: s.id,
      outletCode: s.code,
      outletName: s.name,
      town: s.town,
      recceId: null,
      status: s.status,
      recceDate: null,
      vendorName: s.vendor?.name ?? null,
      elementSummary: null,
      dimensions: null,
      statusLabel: siteStatusLabel(s.status),
      statusTone: SITE_STATUS_TONE,
    };
  }

  private installItem(
    i: Prisma.InstallationGetPayload<{ select: typeof ApprovalService.INSTALL_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    const lines: ElementLineInput[] = (i.posms ?? []).map((p) => ({
      name: p.reccePosm?.posmType?.name,
      dimensions: p.reccePosm?.dimensions,
    }));
    const { elementSummary, dimensions } = summarizeElements(lines);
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
    };
  }

  private recceItem(
    r: Prisma.RecceGetPayload<{ select: typeof ApprovalService.RECCE_DRILL_SELECT }>,
  ): DrilldownRecordItem {
    const lines: ElementLineInput[] = (r.posms ?? []).map((p) => ({
      name: p.posmType?.name,
      dimensions: p.dimensions,
    }));
    const { elementSummary, dimensions } = summarizeElements(lines);
    return {
      id: r.id,
      outletCode: r.site.code,
      outletName: r.site.name,
      town: r.site.town,
      // Only APP recces have an ASM detail page (GET /recces/:id 404s a MANUAL recce); a manual
      // recce still appears in the list (so the count matches its tile) but renders un-linked.
      recceId: r.recceMode === RecceMode.APP ? r.id : null,
      status: r.status,
      recceDate: r.capturedAt ?? null,
      vendorName: r.site.vendor?.name ?? null,
      elementSummary,
      dimensions,
      statusLabel: recceLifecycleLabel(r.status, r.hoReviewStatus),
      statusTone: recceStatusTone(r.status, r.hoReviewStatus),
    };
  }

  /**
   * Resolve a records stage to a discriminated `{ kind, where }` plan, reusing the SAME scope
   * helpers (`siteWhere`/`installWhere`/`recceRecordsWhere`). Shared by the paged {@link records}
   * and the uncapped {@link recordsXlsx} stream so the two can never diverge.
   */
  private recordsPlan(
    user: JwtPayload,
    stage: RecordsStage,
    recceMode?: RecceModeFilter,
  ):
    | { kind: 'site'; where: Prisma.SiteWhereInput }
    | { kind: 'install'; where: Prisma.InstallationWhereInput }
    | { kind: 'recce'; where: Prisma.RecceWhereInput } {
    // The outlet universe ignores the funnel toggle (D2); every other stage is narrowed by it on top
    // of the scope (AND only). ALL / omitted → the scoped where unchanged (byte-identical).
    if (stage === RecordsStage.OUTLETS) return { kind: 'site', where: this.siteWhere(user) };
    if (stage === RecordsStage.INSTALLED) {
      return { kind: 'install', where: withInstallRecceMode(this.installWhere(user), recceMode) };
    }
    return { kind: 'recce', where: withRecceMode(this.recceRecordsWhere(user, stage), recceMode) };
  }

  /**
   * The records drill-down for one stage as a streamed .xlsx (NO row cap) — now the FULL 59-column
   * Outlet Execution Report, confined to the OUTLETS the stage matches under THIS caller's scope.
   * The stage's matched outlet ids are resolved via the SAME scoped {@link recordsPlan} as
   * {@link records} (so scope + predicate can never diverge), then handed to the shared report
   * builder, which ANDs its OWN tenant/vendor scope on top — the export can never exceed the stage's
   * scope, and an empty match → `id in []` → a header-only sheet (never "export everything"). The
   * install stage uses the installed-mode report (filters rows to installed recces); every other
   * stage uses the `all`-mode report (keeps the outlet stage's "Not started" rows). Filename + roles unchanged.
   *
   * (The thin {@link drilldownXlsxRow}/{@link DRILLDOWN_XLSX_HEADERS} path stays in
   * common/drilldown-record for any non-outlet surface, but is no longer used for THIS export.)
   */
  async recordsXlsx(user: JwtPayload, q: RecordsQueryDto): Promise<StreamableFile> {
    const plan = this.recordsPlan(user, q.stage, q.recceMode);
    const { siteIds, recceIds } = await this.resolveStageScope(plan);
    // `all` (NOT `recce`) for the non-install stages: the OUTLETS stage must keep its "Not started" row
    // per no-recce outlet (the recce stages are record-strict via onlyRecceIds anyway).
    const mode = q.stage === RecordsStage.INSTALLED ? 'installed' : 'all';
    const reportQ = { mode } as ListOutletReportDto;
    // RECORD-STRICT (mirrors analytics drilldownXlsx): for a recce / install stage keep ONLY the matched
    // recces' rows, so the Excel row count equals the on-screen list total. Without it, every recce at a
    // matched outlet became a row (dev: ho-approved MANUAL list 12 vs Excel 17). The outlet stage passes
    // no record filter (one row per recce + a Not-started row per outlet, by design).
    return new StreamableFile(
      this.reports.outletExecutionXlsxStream(user, reportQ, { siteIds, onlyRecceIds: recceIds ?? undefined }),
      {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        disposition: `attachment; filename="posm-records-${q.stage}.xlsx"`,
      },
    );
  }

  /**
   * The export target for a stage under the caller's scope: the DISTINCT outlet (Site) ids handed to
   * the report builder's `siteIds` narrowing AND — for the record stages — the matched RECCE ids
   * (`onlyRecceIds`, record-strict). Outlet stage → site ids only (recceIds null); recce stages → each
   * matched recce's id + siteId; installed stage → each matched installation's recceId + siteId.
   * Scope rides the plan's own `where`, so neither set can exceed the drill-down's confinement.
   */
  private async resolveStageScope(
    plan: ReturnType<ApprovalService['recordsPlan']>,
  ): Promise<{ siteIds: Set<string>; recceIds: Set<string> | null }> {
    if (plan.kind === 'site') {
      const rows = await this.prisma.site.findMany({ where: plan.where, select: { id: true } });
      return { siteIds: new Set(rows.map((r) => r.id)), recceIds: null };
    }
    if (plan.kind === 'install') {
      const rows = await this.prisma.installation.findMany({
        where: plan.where,
        select: { siteId: true, recceId: true },
      });
      return {
        siteIds: new Set(rows.map((r) => r.siteId)),
        recceIds: new Set(rows.map((r) => r.recceId).filter((id): id is string => !!id)),
      };
    }
    const rows = await this.prisma.recce.findMany({
      where: plan.where,
      select: { id: true, siteId: true },
    });
    return { siteIds: new Set(rows.map((r) => r.siteId)), recceIds: new Set(rows.map((r) => r.id)) };
  }

  /**
   * Group ReccePosm element lines matching `where` by their PosmType, returning
   * `{ code, name, count }` per type, busiest-first. Scope rides the `where` (the parent recce
   * / installPosm→installation relation), so confinement is inherited — never a new query
   * surface. A `groupBy` on posmTypeId + one id→name lookup, bounded to the types present.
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

  /** The scoped Recce `where` for a recce-based records stage (all reuse `recceWhere`). */
  private recceRecordsWhere(user: JwtPayload, stage: RecordsStage): Prisma.RecceWhereInput {
    switch (stage) {
      case RecordsStage.RECCE:
        return this.recceWhere(user);
      case RecordsStage.ASM_APPROVED:
        // Actually ASM-signed-off: status APPROVED AND `approvedById` stamped (written only by the
        // ASM approve/bulkApprove paths). A MANUAL recce (HO-approved) never carries it, so it is
        // never listed; an HO-rejected-then-recaptured APP recce keeps it (D5) and is listed once HO
        // re-approves — the list total matches the waterfall `approved` count exactly.
        return { ...this.recceWhere(user), status: 'APPROVED', approvedById: { not: null } };
      case RecordsStage.HO_APPROVED:
        return { ...this.recceWhere(user), status: 'APPROVED', hoReviewStatus: 'APPROVED' };
      case RecordsStage.PENDING_INSTALL:
        return this.pendingInstallWhere(user);
      default:
        // Unreachable: `stage` is enum-validated by RecordsQueryDto. Fail closed on any
        // unexpected value rather than returning an unscoped list.
        throw new BadRequestException('Unknown records stage');
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────────

  /**
   * Load a recce for a state transition, enforcing scope with the correct failure mode:
   * out-of-tenant / missing → 404; in-tenant but not the ASM's site → 403. This re-checks
   * scope on the MUTATION (not just the list), so an ASM can never approve a foreign site.
   */
  private async loadForMutation(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const recce = await this.prisma.recce.findFirst({
      // hoReviewStatus NONE guards the MUTATION: an ASM can only approve/reject a recce still in
      // the ASM stage. A resubmitted APP recce (SUBMITTED + APP but hoReviewStatus PENDING) and any
      // recce already handed to HO are excluded here → 404, so an ASM can never approve/reject a
      // recce that now belongs to the HO queue.
      where: { id, hoReviewStatus: 'NONE', ...(scope !== undefined ? { clientId: scope } : {}) },
      include: { site: { select: { asmUserId: true } } },
    });
    if (!recce) throw new NotFoundException('Recce not found');
    // R3 — a MANUAL recce has no ASM stage: it must never be approved/rejected through the ASM
    // console (it would wrongly stamp hoReviewStatus=PENDING / bypass the HO Outlet-ID gate). Hide
    // it from this lane entirely (404), regardless of role.
    if (recce.recceMode === RecceMode.MANUAL) throw new NotFoundException('Recce not found');
    if (user.role === 'ASM' && recce.site.asmUserId !== user.sub) {
      throw new ForbiddenException('This recce is not in your territory');
    }
    return recce;
  }

  /** Guard illegal transitions: only a SUBMITTED recce may be approved/rejected. */
  private assertSubmitted(status: string) {
    if (status !== 'SUBMITTED') {
      throw new ConflictException(`Recce is already ${status} and can no longer be reviewed`);
    }
  }

  /**
   * A2: the status-guarded single-item write matched 0 rows — the recce was transitioned by a
   * concurrent request between the load and the write. Prisma surfaces this as P2025; re-map it
   * to a 409 so the loser of the race never appends a duplicate audit row. Any other error
   * propagates unchanged. Returns `never` so callers' definite-assignment analysis holds.
   */
  private conflictOnLostRace(e: unknown): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      throw new ConflictException(
        'Recce was already reviewed by a concurrent request and can no longer be reviewed',
      );
    }
    throw e;
  }

  /**
   * Cross-submission duplicate-photo detection for the recces on this page (reuses the shared
   * ImageHash store written by the capture lane, ownerKind "RECCE"). A recce is flagged when
   * any of its photo hashes also appears under a DIFFERENT owner in the same tenant. Bounded
   * to the page (never a tenant-wide scan).
   */
  private async computeDuplicateRecceIds(
    recces: { id: string; clientId: string }[],
  ): Promise<Set<string>> {
    const dup = new Set<string>();
    if (recces.length === 0) return dup;
    const recceIds = recces.map((r) => r.id);
    const clientIds = [...new Set(recces.map((r) => r.clientId))];

    const mine = await this.prisma.imageHash.findMany({
      where: { clientId: { in: clientIds }, ownerKind: 'RECCE', ownerId: { in: recceIds } },
      select: { ownerId: true, hash: true },
    });
    if (mine.length === 0) return dup;

    const hashes = [...new Set(mine.map((m) => m.hash))];
    const occ = await this.prisma.imageHash.findMany({
      where: { clientId: { in: clientIds }, hash: { in: hashes } },
      select: { ownerKind: true, ownerId: true, hash: true },
    });
    const byHash = new Map<string, { ownerKind: string; ownerId: string }[]>();
    for (const o of occ) {
      const arr = byHash.get(o.hash) ?? [];
      arr.push({ ownerKind: o.ownerKind, ownerId: o.ownerId });
      byHash.set(o.hash, arr);
    }
    for (const m of mine) {
      const owners = byHash.get(m.hash) ?? [];
      if (owners.some((ow) => !(ow.ownerKind === 'RECCE' && ow.ownerId === m.ownerId))) {
        dup.add(m.ownerId);
      }
    }
    return dup;
  }

  /** A stored MediaValue → a render-ready {key, viewPath, geo} the ASM UI can consume. */
  private mediaRef(photo: unknown): MediaRef | null {
    const { key, geo } = readMediaValue(photo);
    if (!key) return null;
    return {
      key,
      // Relative path resolved by the auth-gated media-view endpoint (PosmMediaService.viewMedia).
      viewPath: `/v1/media/view?key=${encodeURIComponent(key)}`,
      geo: geo ? { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy } : null,
    };
  }

  /**
   * Normalise the stored `qualityFlags` JSON → the four advisory booleans the ASM UI reads, or
   * `null` when absent/malformed (older recces, or a non-object value). Coerces each flag to a
   * strict boolean so a missing/odd field never leaks a non-boolean into the response.
   */
  private qualityFlags(v: Prisma.JsonValue | null): ReccePosmQualityFlags | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const f = v as Record<string, unknown>;
    return {
      blur: f.blur === true,
      blank: f.blank === true,
      lowLight: f.lowLight === true,
      overexposed: f.overexposed === true,
      lowAccuracy: f.lowAccuracy === true,
    };
  }

  /** Prisma.Decimal | null → number | null for the JSON response. */
  private dec(v: Prisma.Decimal | null): number | null {
    return v != null ? Number(v) : null;
  }

  /**
   * Append-only audit write (chassis AuditLog pattern). Takes the transaction client so the audit
   * row commits atomically with the state transition that precedes it.
   */
  private audit(
    client: Prisma.TransactionClient,
    user: JwtPayload,
    action: 'APPROVE' | 'REJECT',
    entityId: string,
    oldValues: unknown,
    newValues: unknown,
  ) {
    return client.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType: 'RECCE',
        entityId,
        oldValues: toJson(oldValues),
        newValues: toJson(newValues),
        metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
      },
    });
  }
}
