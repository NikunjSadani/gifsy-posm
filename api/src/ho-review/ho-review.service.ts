import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope } from '../common/tenant-scope';
import { readMediaValue } from '../capture/visibility-types';
import { isReclassifyRejectedFinal } from '../common/reclassify-rejected';
import { readPosmCaptureConfig } from '../capture-integrity/posm-config.helper';
import { ListHoQueueDto } from './dto/list-ho-queue.dto';
import { HoRejectDto } from './dto/ho-reject.dto';
import { HoReclassifyRejectDto } from './dto/ho-reclassify-reject.dto';
import {
  AuditAssignmentService, REQUEST_TX_OPTIONS, busyOr,
} from '../audit-assignment/audit-assignment.service';

/** JSON-safe snapshot for AuditLog. */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

/**
 * The HO review shape — the auditor's before/after compare PLUS the auditor's rejection reason
 * (so HO understands WHY it was rejected) and the current HO decision state.
 */
const HO_INCLUDE = {
  site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
  submittedBy: { select: { id: true, name: true } },
  auditedBy: { select: { id: true, name: true } },
  hoReviewedBy: { select: { id: true, name: true } },
  reclassifyProposedBy: { select: { id: true, name: true } },
  recce: {
    select: { id: true, captureLat: true, captureLng: true, captureAccuracy: true, geoFenceOk: true },
  },
  posms: {
    include: {
      reccePosm: { include: { posmType: { select: { id: true, code: true, name: true } } } },
      // The auditor-proposed NEW type (reclassify), staged on InstallPosm until HO commits it.
      proposedPosmType: { select: { id: true, code: true, name: true } },
    },
  },
} satisfies Prisma.InstallationInclude;

type HoRow = Prisma.InstallationGetPayload<{ include: typeof HO_INCLUDE }>;

export interface MediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/**
 * HoReviewService — the HO/Admin escalation stage (owner decision 2026-09-30).
 *
 * When the Auditor REJECTS an installation it does not close: the row is stamped
 * `hoReviewStatus = PENDING` and lands in this queue. HO/Admin then makes a TERMINAL call:
 *   - approve → hoReviewStatus = APPROVED (overrides the audit reject; the installation is
 *     effectively accepted). The auditor's `AUDIT_REJECTED` status is left intact so the audit
 *     trail — and the report's "Audit Status" column — stays truthful; "HO Approval Status"
 *     carries the override.
 *   - reject  → hoReviewStatus = REJECTED (HO upholds the auditor; terminal rejection).
 *
 * It ALSO decides auditor element-change (reclassify) proposals: apply → commit + return to the
 * auditor; reject → FINAL (owner decision 2026-11-07): remarks required, the installation is
 * rejected with the same terminal end state as an upheld audit rejection (see rejectReclassify).
 *
 * SCOPING mirrors the auditor console: CLIENT_ADMIN is tenant-wide; an un-assumed GIFSY_ADMIN is
 * platform-wide, an assumed operator is pinned to the assumed tenant. Enforced on every read AND
 * every transition (a cross-tenant id → 404). A row no longer PENDING → 409 (idempotent guard).
 */
@Injectable()
export class HoReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignment: AuditAssignmentService,
  ) {}

  /** Tenant confinement for the caller (undefined only for an un-assumed GIFSY_ADMIN). */
  private installWhere(user: JwtPayload): Prisma.InstallationWhereInput {
    const where: Prisma.InstallationWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    return where;
  }

  // ── Queue ──────────────────────────────────────────────────────────────────────

  /**
   * The HO queue carries TWO distinct review kinds that both land on the install-side HO but never
   * collide, because they sit on SEPARATE fields and mutually-exclusive statuses:
   *   - AUDIT_REJECT escalation — the auditor rejected (status=AUDIT_REJECTED & hoReviewStatus=PENDING).
   *   - RECLASSIFY proposal — the auditor proposed a new element type (reclassifyStatus=PENDING; the
   *     installation stays SUBMITTED). Workstream C.
   * A row can never match both at once (the first needs AUDIT_REJECTED, the second needs the
   * reclassify flag while still SUBMITTED), so each item carries an unambiguous `kind` discriminator.
   * Tenant-scoped, FIFO (reclassify by receivedAt, escalation by auditedAt — unified via receivedAt
   * ordering here so the two interleave by arrival).
   */
  async listQueue(user: JwtPayload, q: ListHoQueueDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const where: Prisma.InstallationWhereInput = {
      ...this.installWhere(user),
      OR: [
        { status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' },
        { reclassifyStatus: 'PENDING' },
      ],
    };
    const siteFilter: Prisma.SiteWhereInput = {};
    if (q.siteCode) siteFilter.code = { contains: q.siteCode, mode: 'insensitive' };
    if (q.town) siteFilter.town = { contains: q.town, mode: 'insensitive' };
    if (Object.keys(siteFilter).length > 0) where.site = siteFilter;

    const [installs, total] = await Promise.all([
      this.prisma.installation.findMany({
        where,
        orderBy: [{ receivedAt: 'asc' }],
        skip,
        take: limit,
        include: HO_INCLUDE,
      }),
      this.prisma.installation.count({ where }),
    ]);

    return { items: installs.map((i) => this.mapItem(i)), total, page, limit };
  }

  /**
   * One installation the caller may review, by id (any hoReviewStatus so the console can open an
   * already-decided record and one past the queue's page cap). Cross-tenant id → 404.
   */
  async getInstallation(user: JwtPayload, id: string) {
    const inst = await this.prisma.installation.findFirst({
      where: { ...this.installWhere(user), id },
      // The tenant's settings ride along (detail read only) for the geofence radius below.
      include: { ...HO_INCLUDE, client: { select: { settings: true } } },
    });
    if (!inst) throw new NotFoundException('Installation not found');
    return {
      ...this.mapItem(inst),
      // The tenant's geofence radius R (metres) — same source as the install capture fence (default
      // 100). The console colours each element's recce↔install distance by it.
      fenceRadiusMeters: readPosmCaptureConfig(inst.client?.settings).geoFence.radiusMeters,
    };
  }

  private mapItem(inst: HoRow) {
    // A reclassify proposal (still SUBMITTED, reclassifyStatus=PENDING) and an audit-reject
    // escalation (AUDIT_REJECTED, hoReviewStatus=PENDING) are mutually exclusive on status, so the
    // discriminator is unambiguous: a pending reclassify wins the `kind`.
    const kind: 'RECLASSIFY' | 'AUDIT_REJECT' =
      inst.reclassifyStatus === 'PENDING' ? 'RECLASSIFY' : 'AUDIT_REJECT';
    return {
      id: inst.id,
      kind,
      status: inst.status,
      hoReviewStatus: inst.hoReviewStatus,
      reclassifyStatus: inst.reclassifyStatus,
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
      auditedBy: inst.auditedBy,
      hoReviewedBy: inst.hoReviewedBy,
      reclassifyProposedBy: inst.reclassifyProposedBy,
      capturedAt: inst.capturedAt,
      receivedAt: inst.receivedAt,
      auditedAt: inst.auditedAt,
      hoReviewedAt: inst.hoReviewedAt,
      // The auditor's controlled reason + note — WHY this escalated (null on a reclassify item).
      auditRejection: {
        reasonCode: inst.rejectionReasonCode,
        reason: inst.rejectionReason,
      },
      hoRejectionReason: inst.hoRejectionReason,
      // Owner decision 2026-11-07: HO rejected the auditor's element change → the installation was
      // rejected (terminal) with HO's remarks in `hoRejectionReason`. Distinguished from an HO-upheld
      // AUDIT rejection by the absent auditor reason code (an audit reject always carries one).
      reclassifyRejectedFinal: isReclassifyRejectedFinal(inst),
      recceGeo: {
        lat: this.dec(inst.recce.captureLat),
        lng: this.dec(inst.recce.captureLng),
        accuracy: inst.recce.captureAccuracy,
        geoFenceOk: inst.recce.geoFenceOk,
      },
      compare: inst.posms.map((p) => ({
        installPosmId: p.id,
        reccePosmId: p.reccePosmId,
        slotNo: p.reccePosm.slotNo,
        posmType: p.reccePosm.posmType,
        // The proposed NEW type on a reclassify item (null when this element is not being changed).
        proposedPosmType: p.proposedPosmType ?? null,
        dimensions: p.reccePosm.dimensions,
        reccePhoto: this.mediaRef(p.reccePosm.photo),
        installPhoto: this.mediaRef(p.photo),
        recceMarkup: p.reccePosm.markup ?? null,
        installGeo: { lat: this.dec(p.captureLat), lng: this.dec(p.captureLng) },
        geoFenceOk: p.geoFenceOk,
        distanceFromRecce: this.dec(p.distanceFromRecce),
        beforeAfterDiffOk: p.beforeAfterDiffOk,
        qualityFlags: p.qualityFlags ?? null,
      })),
    };
  }

  // ── Transitions ──────────────────────────────────────────────────────────────

  /** HO approve: hoReviewStatus PENDING → APPROVED (overrides the audit reject). */
  async approve(user: JwtPayload, id: string) {
    const inst = await this.loadForMutation(user, id);
    this.assertPending(inst.hoReviewStatus);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          // The `hoReviewStatus: 'PENDING'` predicate closes the load→write window: two concurrent
          // HO decisions both pass the pre-read, but only the row STILL PENDING transitions; the
          // loser matches 0 rows (P2025) → 409, so no second audit row is appended.
          where: { id, hoReviewStatus: 'PENDING' },
          data: { hoReviewStatus: 'APPROVED', hoReviewedById: user.sub, hoReviewedAt: new Date(), hoRejectionReason: null },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(tx, user, 'APPROVE', id, { hoReviewStatus: inst.hoReviewStatus }, { hoReviewStatus: 'APPROVED' });
      return updated;
    });
  }

  /** HO reject: hoReviewStatus PENDING → REJECTED (upholds the auditor; terminal). */
  async reject(user: JwtPayload, id: string, dto: HoRejectDto) {
    const inst = await this.loadForMutation(user, id);
    this.assertPending(inst.hoReviewStatus);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          where: { id, hoReviewStatus: 'PENDING' },
          data: { hoReviewStatus: 'REJECTED', hoReviewedById: user.sub, hoReviewedAt: new Date(), hoRejectionReason: dto.reason ?? null },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'REJECT',
        id,
        { hoReviewStatus: inst.hoReviewStatus },
        { hoReviewStatus: 'REJECTED', reason: dto.reason ?? null },
      );
      return updated;
    });
  }

  // ── Reclassify decisions (Workstream C) ───────────────────────────────────────

  /**
   * HO APPROVES a reclassification: commit each proposed element type to its ReccePosm, auto-clear
   * that element's dimensions (type-only decision — a UNIT type has none, a DIMENSION type is set
   * later), clear the staged proposal, flip `reclassifyStatus = APPROVED`, and RETURN TO THE
   * AUDITOR by leaving `Installation.status = SUBMITTED` (it re-enters the audit queue with the
   * corrected element). The auditor's audit decision is untouched — this uses only the separate
   * reclassify fields, so it can never collide with the audit-reject HO escalation.
   */
  async approveReclassify(user: JwtPayload, id: string) {
    const inst = await this.loadReclassifyForMutation(user, id);
    this.assertReclassifyPending(inst.reclassifyStatus);

    const staged = inst.posms.filter((p) => p.proposedPosmTypeId != null);

    // FIX 2 (TOCTOU): re-validate every proposed type as it stands NOW — the propose-time checks are
    // stale, an admin may have deactivated the type or revoked the outlet's GSB allow-flag during the
    // pending window. A now-invalid proposal must NOT be committed (→ 409, rolls back the whole tx).
    for (const p of staged) {
      const pt = p.proposedPosmType;
      if (!pt || pt.isActive === false) {
        throw new ConflictException(
          'A proposed element type is no longer active; the reclassification can no longer be applied.',
        );
      }
      if (pt.isGsb && inst.site?.gsbAllowed !== true) {
        throw new ConflictException(
          'A proposed GSB element type is no longer allowed at this outlet; the reclassification can no longer be applied.',
        );
      }
    }

    // Short request path (multi-auditor finding 1): explicit tx timeout; a busy assignment lock or a
    // tx timeout becomes a clean retry 503 (the whole approval rolls back), never a 500.
    return this.prisma.$transaction(async (tx) => {
      // FIX 1: status-guarded flip FIRST (lost race → 409), now also pinning status=SUBMITTED so a
      // reclassify can never commit onto an installation that was audited in the meantime.
      const updated = await tx.installation
        .update({
          where: { id, reclassifyStatus: 'PENDING', status: 'SUBMITTED' },
          data: { reclassifyStatus: 'APPROVED' },
        })
        .catch((e) => this.conflictOnLostRace(e));

      for (const p of staged) {
        const current = p.reccePosm;
        const data: Prisma.ReccePosmUncheckedUpdateInput = {
          posmTypeId: p.proposedPosmTypeId as string,
        };
        // FIX 3: clear dimensions ONLY when the proposed type is a UNIT element (it has no W×H). For a
        // sized → sized reclassify KEEP the existing dimensions — nulling a DIMENSION element's dims
        // would leave it permanently invalid with no way to recover them.
        if (p.proposedPosmType?.measurement === 'UNIT') data.dimensions = Prisma.JsonNull;
        // FIX 4: snapshot the element's AS-RECCED name the FIRST time it is reclassified (so the report
        // keeps showing what the rep originally recced). First reclassify wins — never overwrite on a
        // second one (originalElementName already set).
        if (current?.originalElementName == null) {
          data.originalElementName = current?.posmType?.name ?? null;
        }
        await tx.reccePosm.update({ where: { id: p.reccePosmId }, data });
        await tx.installPosm.update({ where: { id: p.id }, data: { proposedPosmTypeId: null } });
      }

      await this.audit(
        tx,
        user,
        'APPROVE',
        id,
        {
          reclassifyStatus: inst.reclassifyStatus,
          // FIX 4: record each element's OLD type + OLD dimensions so the change is reconstructable.
          elements: staged.map((p) => ({
            reccePosmId: p.reccePosmId,
            posmTypeId: p.reccePosm?.posmTypeId ?? null,
            dimensions: p.reccePosm?.dimensions ?? null,
          })),
        },
        {
          reclassifyStatus: 'APPROVED',
          committed: staged.map((p) => ({ reccePosmId: p.reccePosmId, posmTypeId: p.proposedPosmTypeId })),
        },
        'INSTALLATION_RECLASSIFY',
      );
      // Multi-auditor rule 7 (MULTI-AUDITOR-PLAN §4.4): the re-check goes back to the auditor who
      // proposed the change if still an active AUDITOR, else it is assigned like new work — in THIS tx.
      await this.assignment.assignRecheck(tx, inst.clientId, id, user.sub);
      return updated;
    }, REQUEST_TX_OPTIONS).catch((e: unknown) => {
      throw busyOr(e);
    });
  }

  /**
   * HO REJECTS a reclassification — FINAL (owner decision 2026-11-07). HO's remarks are REQUIRED.
   *
   * The staged proposal is discarded (each `proposedPosmTypeId` cleared, NO element-type change) and
   * the WHOLE installation becomes rejected + terminal — the SAME end state as HO upholding an audit
   * rejection: `status = AUDIT_REJECTED`, `hoReviewStatus = REJECTED`, `hoReviewedById/At` stamped,
   * `hoRejectionReason = remarks`, plus `reclassifyStatus = REJECTED`. It therefore leaves every
   * queue (audit = SUBMITTED; HO = AUDIT_REJECTED+PENDING or reclassify PENDING) and every further
   * transition 409s (audit approve/reject/propose need SUBMITTED; HO approve/reject need PENDING).
   *
   * Deliberately NOT written: `auditedById`/`auditedAt`/`rejectionReasonCode`/`rejectionReason` —
   * those are the AUDITOR's sign-off + controlled reason, and the auditor never settled this audit
   * (they proposed a change). Leaving them null keeps the report's "Audit Approval Date/By" honest
   * (blank), and the Remarks column reads HO's remarks ("Install HO: …") — exactly as an HO-upheld
   * rejection's HO note does. Funnel/drill-down read status+hoReviewStatus → "Install rejected".
   */
  async rejectReclassify(user: JwtPayload, id: string, dto: HoReclassifyRejectDto) {
    // Defence in depth behind the DTO pipe: remarks are required (trimmed, non-blank) BEFORE any read
    // or write, so a direct service call can never close an installation without HO's reason.
    const remarks = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
    if (!remarks) {
      throw new BadRequestException('Remarks are required to reject an element change.');
    }
    if (remarks.length > 500) {
      throw new BadRequestException('Remarks must be at most 500 characters.');
    }

    const inst = await this.loadReclassifyForMutation(user, id);
    this.assertReclassifyPending(inst.reclassifyStatus);

    const staged = inst.posms.filter((p) => p.proposedPosmTypeId != null);
    const proposals = staged.map((p) => ({
      reccePosmId: p.reccePosmId,
      posmTypeId: p.reccePosm?.posmTypeId ?? null,
      proposedPosmTypeId: p.proposedPosmTypeId,
    }));

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.installation
        .update({
          // FIX 1: pin status=SUBMITTED here too, so a reject can never land on an installation that
          // was audited during the pending window (symmetry with approveReclassify). Lost race → 409.
          where: { id, reclassifyStatus: 'PENDING', status: 'SUBMITTED' },
          data: {
            reclassifyStatus: 'REJECTED',
            status: 'AUDIT_REJECTED',
            hoReviewStatus: 'REJECTED',
            hoReviewedById: user.sub,
            hoReviewedAt: new Date(),
            hoRejectionReason: remarks,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      for (const p of staged) {
        await tx.installPosm.update({ where: { id: p.id }, data: { proposedPosmTypeId: null } });
      }

      await this.audit(
        tx,
        user,
        'REJECT',
        id,
        {
          status: inst.status,
          reclassifyStatus: inst.reclassifyStatus,
          hoReviewStatus: inst.hoReviewStatus,
          elements: proposals,
        },
        {
          status: 'AUDIT_REJECTED',
          reclassifyStatus: 'REJECTED',
          hoReviewStatus: 'REJECTED',
          reason: remarks,
          // The discarded proposal per element (current type kept, proposed type rejected).
          rejectedProposals: proposals,
        },
        'INSTALLATION_RECLASSIFY',
      );
      return updated;
    });
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  /** Load an installation for a transition, tenant-scoped (cross-tenant / missing → 404). */
  private async loadForMutation(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const inst = await this.prisma.installation.findFirst({
      where: { id, ...(scope !== undefined ? { clientId: scope } : {}) },
      select: { id: true, status: true, hoReviewStatus: true },
    });
    if (!inst) throw new NotFoundException('Installation not found');
    return inst;
  }

  /**
   * Load an installation + its staged reclassify proposals for an HO reclassify decision,
   * tenant-scoped (cross-tenant / missing → 404).
   */
  private async loadReclassifyForMutation(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const inst = await this.prisma.installation.findFirst({
      // FIX 1: pin status=SUBMITTED in the load too — a reclassify can only ever sit on a still-live
      // audit, so an installation that was settled (AUDIT_APPROVED/REJECTED) in the meantime is not
      // found here (→ 404) and can never be committed onto.
      where: { id, status: 'SUBMITTED', ...(scope !== undefined ? { clientId: scope } : {}) },
      select: {
        id: true,
        clientId: true, // the tenant the re-check is assigned within (multi-auditor rule 7)
        status: true,
        reclassifyStatus: true,
        hoReviewStatus: true, // audit-row oldValues on a (terminal) reclassify reject
        // FIX 2: the outlet's live GSB allow-flag, re-checked at COMMIT (an admin may have flipped it
        // during the pending window).
        site: { select: { gsbAllowed: true } },
        posms: {
          select: {
            id: true,
            reccePosmId: true,
            proposedPosmTypeId: true,
            // FIX 3/4: the element's CURRENT state — its live type name (for the originalElementName
            // snapshot), its posmTypeId + dimensions (for the audit oldValues), and whether it was
            // already reclassified once (originalElementName set → don't overwrite).
            reccePosm: {
              select: {
                posmTypeId: true,
                dimensions: true,
                originalElementName: true,
                posmType: { select: { name: true } },
              },
            },
            // FIX 2: the proposed type as it stands NOW, re-validated at commit.
            proposedPosmType: {
              select: { id: true, name: true, measurement: true, isActive: true, isGsb: true },
            },
          },
        },
      },
    });
    if (!inst) throw new NotFoundException('Installation not found');
    return inst;
  }

  /** Only an installation with a reclassification awaiting HO (PENDING) may be decided here. */
  private assertReclassifyPending(reclassifyStatus: string) {
    if (reclassifyStatus !== 'PENDING') {
      throw new ConflictException(
        `This installation has no reclassification awaiting HO review (reclassify status: ${reclassifyStatus}).`,
      );
    }
  }

  /** Only an installation currently escalated to HO (PENDING) may be decided here. */
  private assertPending(hoReviewStatus: string) {
    if (hoReviewStatus !== 'PENDING') {
      throw new ConflictException(
        `This installation is not awaiting HO review (HO status: ${hoReviewStatus}).`,
      );
    }
  }

  private conflictOnLostRace(e: unknown): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      throw new ConflictException(
        'This installation was already decided by a concurrent HO review.',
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

  private audit(
    client: Prisma.TransactionClient,
    user: JwtPayload,
    action: 'APPROVE' | 'REJECT',
    entityId: string,
    oldValues: unknown,
    newValues: unknown,
    entityType: 'INSTALLATION_HO_REVIEW' | 'INSTALLATION_RECLASSIFY' = 'INSTALLATION_HO_REVIEW',
  ) {
    return client.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType,
        entityId,
        oldValues: toJson(oldValues),
        newValues: toJson(newValues),
        metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
      },
    });
  }
}
