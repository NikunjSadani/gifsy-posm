import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RejectReasonCode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope } from '../common/tenant-scope';
import { readMediaValue } from '../capture/visibility-types';
import { readPosmCaptureConfig } from '../capture-integrity/posm-config.helper';
import { isReclassifyRejectedFinal } from '../common/reclassify-rejected';
import { ListInstallQueueDto } from './dto/list-install-queue.dto';
import { RejectInstallationDto } from './dto/reject-installation.dto';
import { ReclassifyInstallationDto } from './dto/reclassify-installation.dto';
import { MOVED_TO_ANOTHER_AUDITOR } from '../audit-assignment/audit-assignment.service';

/** Roles that may approve / reject / reclassify (AUDITOR_ADMIN is read-only on the queue). */
const AUDIT_WRITE_ROLES: ReadonlySet<string> = new Set(['AUDITOR', 'CLIENT_ADMIN', 'GIFSY_ADMIN']);

/** JSON-safe snapshot for AuditLog. */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

/**
 * Single source of truth for the installation audit shape — shared by the queue (findMany) and
 * the scoped single-record GET (findFirst) so the compare payload can never drift.
 */
const INSTALL_INCLUDE = {
  site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
  submittedBy: { select: { id: true, name: true } },
  // Multi-auditor: who owns this item in the queue (null = waiting with no auditor).
  assignedAuditor: { select: { id: true, name: true } },
  recce: {
    select: {
      id: true,
      captureLat: true,
      captureLng: true,
      captureAccuracy: true,
      geoFenceOk: true,
    },
  },
  posms: {
    include: {
      reccePosm: {
        include: { posmType: { select: { id: true, code: true, name: true } } },
      },
      // The auditor-proposed NEW type (reclassify), staged here until install-HO commits it.
      proposedPosmType: { select: { id: true, code: true, name: true } },
    },
  },
} satisfies Prisma.InstallationInclude;

type InstallRow = Prisma.InstallationGetPayload<{ include: typeof INSTALL_INCLUDE }>;

export interface MediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/**
 * AuditReviewService — the Auditor stage of the pipeline (Wave 2 REVIEW lane).
 *
 * Owns the Installation SUBMITTED → AUDIT_APPROVED / AUDIT_REJECTED transition. Review is
 * PER-IMAGE (the queue carries the recce-vs-install compare payload for each POSM) with NO
 * bulk action — an auditor confirms each install against its recce individually.
 *
 * SCOPING: the Auditor is tenant-wide (pinned to their token's clientId); CLIENT_ADMIN is
 * tenant-wide; an un-assumed GIFSY_ADMIN is platform-wide, an assumed operator is pinned to
 * the assumed tenant. Enforced on every read AND every state transition (a cross-tenant id
 * → 404). An illegal transition (already audited) → 409.
 */
@Injectable()
export class AuditReviewService {
  constructor(private readonly prisma: PrismaService) {}

  /** The base `where` on Installation the caller is confined to (tenant scope). */
  private installWhere(user: JwtPayload): Prisma.InstallationWhereInput {
    const where: Prisma.InstallationWhereInput = {};
    const scope = tenantScope(user); // undefined only for an un-assumed GIFSY_ADMIN
    if (scope !== undefined) where.clientId = scope;
    return where;
  }

  // ── Review queue ─────────────────────────────────────────────────────────────

  /**
   * The Auditor queue: SUBMITTED installations, each carrying the per-image compare payload
   * (recce photo + install photo view-paths, POSM type, both geo-locations + distanceFromRecce,
   * beforeAfterDiffOk, qualityFlags). Tenant-scoped.
   */
  async listQueue(user: JwtPayload, q: ListInstallQueueDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const where: Prisma.InstallationWhereInput = {
      ...this.installWhere(user),
      status: 'SUBMITTED',
    };
    // Multi-auditor (§4.5): an AUDITOR sees ONLY the items assigned to them (any query filter is
    // ignored). HO / operator / Auditor Admin see all, optionally narrowed to one auditor or to the
    // items waiting with no auditor (`unassigned`).
    if (user.role === 'AUDITOR') {
      where.assignedAuditorId = user.sub;
    } else if (q.assignedAuditorId) {
      where.assignedAuditorId = q.assignedAuditorId === 'unassigned' ? null : q.assignedAuditorId;
    }
    const siteFilter: Prisma.SiteWhereInput = {};
    if (q.siteCode) siteFilter.code = { contains: q.siteCode, mode: 'insensitive' };
    if (q.town) siteFilter.town = { contains: q.town, mode: 'insensitive' };
    if (Object.keys(siteFilter).length > 0) where.site = siteFilter;

    const [installs, total] = await Promise.all([
      this.prisma.installation.findMany({
        where,
        orderBy: [{ receivedAt: 'asc' }], // FIFO
        skip,
        take: limit,
        include: INSTALL_INCLUDE,
      }),
      this.prisma.installation.count({ where }),
    ]);

    const items = installs.map((inst) => this.mapInstallItem(inst));

    return { items, total, page, limit };
  }

  /**
   * A single installation the caller is authorised to audit, by id — the detail-view read
   * behind the auditor/admin console. Scoped identically to the queue (`installWhere`): a
   * cross-tenant id is not found → 404. Returns an installation in ANY status, so the console
   * can open an already-audited record and one past the queue's page cap (WoW #2: the
   * alternate/scale path the list-scan missed).
   */
  async getInstallation(user: JwtPayload, id: string) {
    const inst = await this.prisma.installation.findFirst({
      where: { ...this.installWhere(user), id },
      // The tenant's settings ride along (detail read only) for the geofence radius below.
      include: { ...INSTALL_INCLUDE, client: { select: { settings: true } } },
    });
    if (!inst) throw new NotFoundException('Installation not found');
    return {
      ...this.mapInstallItem(inst),
      // The installation tenant's geofence radius R (metres) — the SAME source the install capture
      // fence uses (`readPosmCaptureConfig(...).geoFence.radiusMeters`, default 100). The console
      // colours each element's recce↔install distance by it (≤R / ≤2R / >2R).
      fenceRadiusMeters: readPosmCaptureConfig(inst.client?.settings).geoFence.radiusMeters,
    };
  }

  /** Map an installation row (INSTALL_INCLUDE) → the per-image compare item shape. */
  private mapInstallItem(inst: InstallRow) {
    return {
      id: inst.id,
      status: inst.status,
      // Workstream C: a live reclassify proposal awaiting install-HO review (NONE until proposed).
      // The console shows the detail read-only while this is PENDING.
      reclassifyStatus: inst.reclassifyStatus,
      // The HO outcome + HO remarks, and whether this installation was CLOSED because HO rejected the
      // auditor's element change (owner decision 2026-11-07: final — the installation is rejected).
      hoReviewStatus: inst.hoReviewStatus,
      hoRejectionReason: inst.hoRejectionReason,
      reclassifyRejectedFinal: isReclassifyRejectedFinal(inst),
      version: inst.version,
      site: {
        id: inst.site.id,
        code: inst.site.code,
        name: inst.site.name,
        town: inst.site.town,
        lat: this.dec(inst.site.lat),
        lng: this.dec(inst.site.lng),
      },
      submittedBy: inst.submittedBy,
      // Multi-auditor: the auditor who owns this item now ({id, name}) or null (no auditor), and when
      // it was (last) given to them.
      assignedAuditor: inst.assignedAuditor ?? null,
      assignedAt: inst.assignedAt ?? null,
      capturedAt: inst.capturedAt,
      receivedAt: inst.receivedAt,
      recceGeo: {
        lat: this.dec(inst.recce.captureLat),
        lng: this.dec(inst.recce.captureLng),
        accuracy: inst.recce.captureAccuracy,
        geoFenceOk: inst.recce.geoFenceOk,
      },
      // One compare row per installed POSM (the per-image review unit).
      compare: inst.posms.map((p) => ({
        installPosmId: p.id,
        reccePosmId: p.reccePosmId,
        slotNo: p.reccePosm.slotNo,
        posmType: p.reccePosm.posmType,
        // The proposed NEW type when a reclassify is pending for this element (else null).
        proposedPosmType: p.proposedPosmType ?? null,
        dimensions: p.reccePosm.dimensions,
        reccePhoto: this.mediaRef(p.reccePosm.photo),
        installPhoto: this.mediaRef(p.photo),
        recceMarkup: p.reccePosm.markup ?? null,
        installGeo: {
          lat: this.dec(p.captureLat),
          lng: this.dec(p.captureLng),
        },
        geoFenceOk: p.geoFenceOk,
        distanceFromRecce: this.dec(p.distanceFromRecce),
        beforeAfterDiffOk: p.beforeAfterDiffOk,
        qualityFlags: p.qualityFlags ?? null,
      })),
    };
  }

  // ── State transitions ────────────────────────────────────────────────────────

  /** Installation SUBMITTED → AUDIT_APPROVED. Stamps auditedById + auditedAt. */
  async approve(user: JwtPayload, id: string) {
    this.assertCanAudit(user);
    const inst = await this.loadForMutation(user, id);
    this.assertSubmitted(inst.status);
    this.assertAssignedToCaller(user, inst.assignedAuditorId);
    this.assertNoPendingReclassify(inst.reclassifyStatus);

    // The state transition AND its append-only audit row must commit together — a settled
    // installation must never exist with no audit row (nor an audit row for a rolled-back write).
    // One $transaction wraps both.
    // A2 (double-pay TOCTOU): the `status: 'SUBMITTED'` predicate in the WRITE closes the window
    // between the load above and this update. Two concurrent audits both pass the pre-read guard,
    // but only the row STILL SUBMITTED transitions; the loser matches 0 rows (Prisma P2025) → 409
    // (thrown inside the tx, rolling it back), so the audit-log APPROVE row is appended only on the
    // winning path.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          // FIX 1: also guard on reclassifyStatus — a pending reclassification must be resolved by
          // install-HO before the audit can settle, so a row with one awaiting review matches 0 rows
          // here (P2025 → 409) even if a reclassify was proposed between the load and this write.
          // Multi-auditor: an AUDITOR's write also pins assignedAuditorId = me (moved → 0 rows → 409).
          where: this.auditGuard(user, id),
          data: {
            status: 'AUDIT_APPROVED',
            auditedById: user.sub,
            auditedAt: new Date(),
            rejectionReasonCode: null,
            rejectionReason: null,
          },
        })
        .catch((e) => this.lostRace(tx, user, id, e, () => this.conflictOnLostRace(e)));

      await this.audit(tx, user, 'APPROVE', id, { status: inst.status }, { status: 'AUDIT_APPROVED' });
      return updated;
    });
  }

  /** Installation SUBMITTED → AUDIT_REJECTED with a required reason code (+ optional note). */
  async reject(user: JwtPayload, id: string, dto: RejectInstallationDto) {
    this.assertCanAudit(user);
    const inst = await this.loadForMutation(user, id);
    this.assertSubmitted(inst.status);
    this.assertAssignedToCaller(user, inst.assignedAuditorId);
    this.assertNoPendingReclassify(inst.reclassifyStatus);

    // A2: same status-guarded write as approve, wrapped with its audit row in one $transaction so
    // the state change and the append-only audit row commit atomically. Because only a row STILL
    // SUBMITTED transitions, a concurrent approve (which would have set auditedById +
    // AUDIT_APPROVED) can never co-exist with this rejection — the loser gets a 409 and writes no
    // second audit row.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          // FIX 1: guard on reclassifyStatus too (see approve) — a pending reclassification blocks the
          // audit from settling (P2025 → 409) even under a load→write race. AUDITOR: + own item only.
          where: this.auditGuard(user, id),
          data: {
            status: 'AUDIT_REJECTED',
            auditedById: user.sub,
            auditedAt: new Date(),
            rejectionReasonCode: dto.reasonCode as RejectReasonCode,
            rejectionReason: dto.reason ?? null,
            // Escalate to HO/Admin: an audit rejection is not terminal — it awaits HO review
            // (owner decision 2026-09-30). HO approve overrides this reject; HO reject upholds it.
            hoReviewStatus: 'PENDING',
          },
        })
        .catch((e) => this.lostRace(tx, user, id, e, () => this.conflictOnLostRace(e)));

      await this.audit(
        tx,
        user,
        'REJECT',
        id,
        { status: inst.status },
        {
          status: 'AUDIT_REJECTED',
          reasonCode: dto.reasonCode,
          reason: dto.reason ?? null,
          hoReviewStatus: 'PENDING',
        },
      );
      return updated;
    });
  }

  // ── Reclassify (auditor element-change) ──────────────────────────────────────

  /**
   * Auditor proposes a new element TYPE for one or both slots during audit (Workstream C).
   *
   * This DOES NOT approve or reject the audit. It stages the proposal on
   * `InstallPosm.proposedPosmTypeId` (the original `ReccePosm.posmTypeId` is untouched until the
   * install-HO commits it) and flips `Installation.reclassifyStatus = PENDING`, routing the
   * installation to the install-side HO queue under the reclassify filter — a SEPARATE field from
   * the audit-reject HO escalation (which keys on status=AUDIT_REJECTED & hoReviewStatus=PENDING),
   * so the two never collide.
   *
   * Guards (all before any write):
   *   - `status === 'SUBMITTED'` (only a live audit may reclassify) → 409 otherwise.
   *   - `reclassifyStatus !== 'PENDING'` (no double-propose) → 409 otherwise.
   *   - every `slotNo` resolves to an element on this installation, no duplicates → 400.
   *   - every `posmTypeId` is an ACTIVE element type IN THIS TENANT → 400.
   *   - the GSB gate: a proposed `isGsb=true` type is allowed only where `site.gsbAllowed=true` → 400.
   *
   * The staged write + the `reclassifyStatus=PENDING` flip + the AuditLog row all commit together
   * in one `$transaction`, with the same status-guarded write + P2025→409 lost-race pattern as
   * approve/reject.
   */
  async proposeReclassify(user: JwtPayload, id: string, dto: ReclassifyInstallationDto) {
    this.assertCanAudit(user);
    const scope = tenantScope(user);
    const inst = await this.prisma.installation.findFirst({
      where: { id, ...(scope !== undefined ? { clientId: scope } : {}) },
      select: {
        id: true,
        clientId: true,
        status: true,
        reclassifyStatus: true,
        assignedAuditorId: true,
        site: { select: { gsbAllowed: true } },
        posms: { select: { id: true, reccePosm: { select: { slotNo: true, posmTypeId: true } } } },
      },
    });
    if (!inst) throw new NotFoundException('Installation not found');

    // Only a live audit (SUBMITTED) may be reclassified, and only once at a time.
    this.assertSubmitted(inst.status);
    this.assertAssignedToCaller(user, inst.assignedAuditorId);
    if (inst.reclassifyStatus === 'PENDING') {
      throw new ConflictException(
        'A reclassification is already awaiting HO review for this installation.',
      );
    }

    // Resolve each requested slotNo → the InstallPosm it targets (InstallPosm has no slotNo of its
    // own; the slot lives on the linked ReccePosm). A slot with no element → 400; a duplicate slot
    // in the request → 400 (ambiguous).
    const bySlot = new Map<number, { installPosmId: string; currentTypeId: string }>();
    for (const p of inst.posms) {
      bySlot.set(p.reccePosm.slotNo, { installPosmId: p.id, currentTypeId: p.reccePosm.posmTypeId });
    }
    const seenSlots = new Set<number>();
    const targets: { installPosmId: string; slotNo: number; newTypeId: string }[] = [];
    for (const c of dto.changes) {
      if (seenSlots.has(c.slotNo)) {
        throw new BadRequestException(`Duplicate reclassification for slot ${c.slotNo}.`);
      }
      seenSlots.add(c.slotNo);
      const hit = bySlot.get(c.slotNo);
      if (!hit) {
        throw new BadRequestException(`No element at slot ${c.slotNo} on this installation.`);
      }
      targets.push({ installPosmId: hit.installPosmId, slotNo: c.slotNo, newTypeId: c.posmTypeId });
    }

    // Validate every proposed type is an ACTIVE element type in THIS installation's tenant, and
    // re-apply the GSB gate (same choke-point rule as recce submit): a GSB element is allowed only
    // at an outlet approved for GSB. Keyed on the explicit PosmType.isGsb flag + Site.gsbAllowed.
    const proposedIds = [...new Set(targets.map((t) => t.newTypeId))];
    const types = await this.prisma.posmType.findMany({
      where: { clientId: inst.clientId, id: { in: proposedIds } },
      select: { id: true, isActive: true, isGsb: true },
    });
    const typeById = new Map(types.map((t) => [t.id, t]));
    for (const t of targets) {
      const pt = typeById.get(t.newTypeId);
      if (!pt) throw new BadRequestException('A proposed element type is not an Element type in this tenant.');
      if (!pt.isActive) throw new BadRequestException('A proposed element type is inactive.');
      if (pt.isGsb && inst.site.gsbAllowed !== true) {
        throw new BadRequestException('The GSB element can only be proposed at outlets approved for GSB.');
      }
    }

    // One transaction: flip reclassifyStatus (status-guarded, lost race → 409), stage the per-element
    // proposals, and append the audit row. The guarded Installation write runs FIRST so a concurrent
    // audit/reclassify that already moved the row aborts before any InstallPosm is touched.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          where: this.auditGuard(user, id),
          data: { reclassifyStatus: 'PENDING', reclassifyProposedById: user.sub },
        })
        .catch((e) => this.lostRace(tx, user, id, e, () => this.conflictOnReclassifyRace(e)));

      for (const t of targets) {
        await tx.installPosm.update({
          where: { id: t.installPosmId },
          data: { proposedPosmTypeId: t.newTypeId },
        });
      }

      await this.audit(
        tx,
        user,
        'UPDATE',
        id,
        { reclassifyStatus: inst.reclassifyStatus },
        {
          reclassifyStatus: 'PENDING',
          proposedBy: user.sub,
          changes: targets.map((t) => ({ slotNo: t.slotNo, posmTypeId: t.newTypeId })),
        },
      );
      return updated;
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────────

  /** Load an installation for a transition, tenant-scoped (cross-tenant / missing → 404). */
  private async loadForMutation(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const inst = await this.prisma.installation.findFirst({
      where: { id, ...(scope !== undefined ? { clientId: scope } : {}) },
      select: { id: true, status: true, reclassifyStatus: true, assignedAuditorId: true },
    });
    if (!inst) throw new NotFoundException('Installation not found');
    return inst;
  }

  /**
   * Who may settle / reclassify: AUDITOR (own items), CLIENT_ADMIN and GIFSY_ADMIN (any item). The
   * AUDITOR_ADMIN is READ-ONLY on queues (owner decision 9) — re-checked here because the controller's
   * @Roles is not the only gate (GIFSY_ADMIN passes every @Roles; a direct service call has none).
   */
  private assertCanAudit(user: JwtPayload): void {
    if (user.role === 'AUDITOR_ADMIN') {
      throw new ForbiddenException(
        'The Auditor Admin can view audit queues but cannot approve, reject or change elements.',
      );
    }
    if (!AUDIT_WRITE_ROLES.has(user.role)) {
      throw new ForbiddenException('Your role cannot audit installations.');
    }
  }

  /** An AUDITOR may only act on an item assigned to them (moved / unassigned → 409 "moved"). */
  private assertAssignedToCaller(user: JwtPayload, assignedAuditorId: string | null | undefined): void {
    if (user.role === 'AUDITOR' && assignedAuditorId !== user.sub) {
      throw new ConflictException(MOVED_TO_ANOTHER_AUDITOR);
    }
  }

  /**
   * The guarded single-row write predicate shared by approve / reject / reclassify: still SUBMITTED,
   * no reclassify awaiting HO, and — for an AUDITOR — still assigned to them. CLIENT_ADMIN and
   * GIFSY_ADMIN may act on any item (unchanged).
   */
  private auditGuard(user: JwtPayload, id: string): Prisma.InstallationWhereUniqueInput {
    return {
      id,
      status: 'SUBMITTED',
      reclassifyStatus: { not: 'PENDING' },
      ...(user.role === 'AUDITOR' ? { assignedAuditorId: user.sub } : {}),
    };
  }

  /**
   * A guarded write missed (P2025). For an AUDITOR, re-read the row: if it is now assigned to someone
   * else the honest answer is "moved to another auditor"; otherwise fall back to the existing
   * lost-race 409. Never silent; never writes.
   */
  private async lostRace(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    id: string,
    e: unknown,
    fallback: () => never,
  ): Promise<never> {
    if (
      user.role === 'AUDITOR' &&
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2025'
    ) {
      const now = await tx.installation.findFirst({ where: { id }, select: { assignedAuditorId: true } });
      if (now && now.assignedAuditorId !== user.sub) {
        throw new ConflictException(MOVED_TO_ANOTHER_AUDITOR);
      }
    }
    return fallback();
  }

  /** Only a SUBMITTED installation may be audited. */
  private assertSubmitted(status: string) {
    if (status !== 'SUBMITTED') {
      throw new ConflictException(`Installation is already ${status} and can no longer be audited`);
    }
  }

  /**
   * FIX 1: an audit must NOT settle while an element reclassification is awaiting install-HO review.
   * The auditor-proposed type change has to be decided by HO first — HO APPLY returns the
   * installation to the audit queue; HO REJECT closes it as rejected (terminal, owner decision
   * 2026-11-07). Settling the audit over it would strand the pending proposal.
   */
  private assertNoPendingReclassify(reclassifyStatus: string) {
    if (reclassifyStatus === 'PENDING') {
      throw new ConflictException(
        'An element reclassification is awaiting HO review; resolve it before settling the audit.',
      );
    }
  }

  /**
   * A2: the status-guarded single-item write matched 0 rows — the installation was transitioned
   * by a concurrent request between the load and the write. Prisma surfaces this as P2025; re-map
   * it to a 409 so the loser of the race never appends a duplicate audit row. Any other error
   * propagates unchanged. Returns `never` so callers' definite-assignment analysis holds.
   */
  private conflictOnLostRace(e: unknown): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      throw new ConflictException(
        'Installation was already audited by a concurrent request and can no longer be audited',
      );
    }
    throw e;
  }

  /**
   * The reclassify status-guarded write matched 0 rows (P2025) — a concurrent request already
   * audited the installation or proposed a reclassification. Re-map to a 409 so the loser stages
   * nothing and appends no audit row. Any other error propagates unchanged.
   */
  private conflictOnReclassifyRace(e: unknown): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      throw new ConflictException(
        'Installation was already audited or reclassified by a concurrent request.',
      );
    }
    throw e;
  }

  private mediaRef(photo: unknown): MediaRef | null {
    const { key, geo } = readMediaValue(photo);
    if (!key) return null;
    return {
      key,
      viewPath: `/v1/media/view?key=${encodeURIComponent(key)}`,
      geo: geo ? { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy } : null,
    };
  }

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
    action: 'APPROVE' | 'REJECT' | 'UPDATE',
    entityId: string,
    oldValues: unknown,
    newValues: unknown,
  ) {
    return client.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType: 'INSTALLATION',
        entityId,
        oldValues: toJson(oldValues),
        newValues: toJson(newValues),
        metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
      },
    });
  }
}
