import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, RejectReasonCode, RecceMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope } from '../common/tenant-scope';
import {
  isProvisionalCode, isReservedOutletCode, RESERVED_PREFIX_MESSAGE,
} from '../common/provisional-code';
import {
  findSitesByOutletCodes, isUniqueViolation, normalizeOutletCode, sameOutletCode,
} from '../common/outlet-code';
import { readMediaValue } from '../capture/visibility-types';
import { aggregatePhotoFence } from '../capture-integrity/photo-geo.helper';
import { readPosmCaptureConfig, readGpsAccuracyCapMeters } from '../capture-integrity/posm-config.helper';
import { ListRecceHoQueueDto } from './dto/list-recce-ho-queue.dto';
import { RecceHoRejectDto } from './dto/recce-ho-reject.dto';
import { RecceHoApproveDto } from './dto/recce-ho-approve.dto';

/** JSON-safe snapshot for AuditLog. */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

/**
 * The outlet DETAILS a manual walk-in captures onto its provisional Site (RecceService manual create:
 * address / phone / pincode / beatName) that HO attach carries onto the existing target outlet — ONLY
 * where the target's value is blank (owner decision 2026-12-21). Identity / geo / fleet / lifecycle
 * fields (code, name, lat, lng, vendorId, status, asmIdCode, …) are NEVER copied.
 */
export const WALK_IN_FILL_FIELDS = ['address', 'phone', 'pincode', 'beatName'] as const;
export type WalkInFillField = (typeof WALK_IN_FILL_FIELDS)[number];
type WalkInDetails = Partial<Record<WalkInFillField, string | null>>;

const isBlank = (v: string | null | undefined): boolean => v == null || v.trim() === '';

/**
 * Plan the blank-only fill: for each {@link WALK_IN_FILL_FIELDS} field where the TARGET is null / empty
 * / whitespace AND the walk-in SOURCE has a non-blank value → `{ field, seen: <target's current value>,
 * value: <trimmed source> }`. A set target value is never in the plan; a blank source is ignored.
 */
export function planWalkInFill(
  source: WalkInDetails,
  target: WalkInDetails,
): { field: WalkInFillField; seen: string | null; value: string }[] {
  const plan: { field: WalkInFillField; seen: string | null; value: string }[] = [];
  for (const field of WALK_IN_FILL_FIELDS) {
    const src = source[field];
    if (isBlank(src) || !isBlank(target[field])) continue;
    plan.push({ field, seen: target[field] ?? null, value: (src as string).trim() });
  }
  return plan;
}

/** The AuditLog reason stamped on the target SITE row for the attach-time blank fill. */
const WALK_IN_FILL_REASON = 'blank details filled from manual-recce walk-in on attach';

/**
 * The recce-HO review shape — the recce's site, submitter, the POSM lines + photo view-paths (so
 * the HO console can render what the ASM approved) PLUS the current HO decision state. Mirrors the
 * ASM review include (ApprovalService.RECCE_INCLUDE) with the HO reviewer relation added.
 */
const RECCE_HO_INCLUDE = {
  site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
  submittedBy: { select: { id: true, name: true } },
  hoReviewedBy: { select: { id: true, name: true } },
  posms: {
    orderBy: { slotNo: 'asc' },
    include: { posmType: { select: { id: true, code: true, name: true } } },
  },
} satisfies Prisma.RecceInclude;

type RecceHoRow = Prisma.RecceGetPayload<{ include: typeof RECCE_HO_INCLUDE }>;

export interface MediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/**
 * RecceHoReviewService — the HO/Admin approval stage of the RECCE, inserted between ASM approval
 * and installation.
 *
 * When the ASM APPROVES a recce it no longer unlocks install: the row is stamped
 * `hoReviewStatus = PENDING` (status stays APPROVED) and lands in this queue. HO/Admin then makes
 * a TERMINAL call:
 *   - approve → hoReviewStatus = APPROVED (status stays APPROVED). THIS is what now unlocks
 *     installation for the site (InstallationService requires both APPROVED + HO-APPROVED).
 *   - reject  → hoReviewStatus = REJECTED AND status = REJECTED (the recce returns to the field
 *     for re-capture via resubmit, which sends it STRAIGHT back to this queue — status SUBMITTED,
 *     hoReviewStatus PENDING — keeping any ASM approval (`approvedById`/`reviewedAt`, D5)). Setting
 *     hoReviewStatus REJECTED is also what distinguishes an HO rejection from an ASM one (ASM reject
 *     leaves it NONE and is terminal for the APP flow only — D6; manual recces are unaffected).
 *
 * SCOPING mirrors the install-side HO console (HoReviewService): CLIENT_ADMIN is tenant-wide; an
 * un-assumed GIFSY_ADMIN is platform-wide, an assumed operator is pinned to the assumed tenant.
 * Enforced on every read AND every transition (a cross-tenant id → 404). A row no longer PENDING →
 * 409 (idempotent guard, race-safe via the status-guarded write).
 */
@Injectable()
export class RecceHoReviewService {
  constructor(private readonly prisma: PrismaService) {}

  /** Tenant confinement for the caller (undefined only for an un-assumed GIFSY_ADMIN). */
  private recceWhere(user: JwtPayload): Prisma.RecceWhereInput {
    const where: Prisma.RecceWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;
    return where;
  }

  // ── Queue ──────────────────────────────────────────────────────────────────────

  /**
   * The recce-HO queue. Any recce awaiting HO sign-off is simply `hoReviewStatus = PENDING`
   * (status-agnostic), which covers every entry path:
   *   - APP (ASM-approved)   — the ASM approved it (status APPROVED) and it awaits HO.
   *   - MANUAL               — field-typed, skips ASM, so it arrives status SUBMITTED.
   *   - APP (resubmitted)    — a re-captured recce now skips ASM too (status SUBMITTED), landing
   *                            straight here instead of silently vanishing between the old clauses.
   * `?mode=all|app|manual` (default `all`) narrows by recceMode. Tenant-scoped; ordered oldest-first
   * (manual recces have no ASM `reviewedAt`, so a null-last secondary sort on `receivedAt` keeps the
   * FIFO sane across both kinds).
   */
  async listQueue(user: JwtPayload, q: ListRecceHoQueueDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const where: Prisma.RecceWhereInput = {
      ...this.recceWhere(user),
      hoReviewStatus: 'PENDING',
    };
    const mode = q.mode ?? 'all';
    if (mode === 'app') where.recceMode = RecceMode.APP;
    else if (mode === 'manual') where.recceMode = RecceMode.MANUAL;
    const siteFilter: Prisma.SiteWhereInput = {};
    if (q.siteCode) siteFilter.code = { contains: q.siteCode, mode: 'insensitive' };
    if (q.town) siteFilter.town = { contains: q.town, mode: 'insensitive' };
    if (Object.keys(siteFilter).length > 0) where.site = siteFilter;

    const [recces, total] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        orderBy: [{ reviewedAt: { sort: 'asc', nulls: 'last' } }, { receivedAt: 'asc' }],
        skip,
        take: limit,
        include: RECCE_HO_INCLUDE,
      }),
      this.prisma.recce.count({ where }),
    ]);

    const dupRecceIds = await this.computeDuplicateRecceIds(recces);
    return { items: recces.map((r) => this.mapItem(r, dupRecceIds)), total, page, limit };
  }

  /**
   * One recce the caller may review, by id (ANY hoReviewStatus so the console can open an
   * already-decided recce and one past the queue's page cap). Cross-tenant id → 404.
   */
  async getRecce(user: JwtPayload, id: string) {
    const recce = await this.prisma.recce.findFirst({
      where: { ...this.recceWhere(user), id },
      include: RECCE_HO_INCLUDE,
    });
    if (!recce) throw new NotFoundException('Recce not found');
    const dupRecceIds = await this.computeDuplicateRecceIds([recce]);
    return this.mapItem(recce, dupRecceIds);
  }

  private mapItem(r: RecceHoRow, dupRecceIds: Set<string>) {
    return {
      id: r.id,
      status: r.status,
      // APP vs MANUAL — drives the queue's Manual badge + classification.
      recceMode: r.recceMode,
      // The real Outlet ID (= site.code), or null while the outlet still carries a provisional
      // `MAN-…` code (HO must assign a real Outlet ID to approve a manual recce).
      outletId: isProvisionalCode(r.site.code) ? null : r.site.code,
      hoReviewStatus: r.hoReviewStatus,
      version: r.version,
      site: {
        id: r.site.id,
        code: r.site.code,
        name: r.site.name,
        town: r.site.town,
        lat: this.dec(r.site.lat),
        lng: this.dec(r.site.lng),
      },
      submittedBy: r.submittedBy,
      hoReviewedBy: r.hoReviewedBy,
      capturedAt: r.capturedAt,
      receivedAt: r.receivedAt,
      reviewedAt: r.reviewedAt,
      hoReviewedAt: r.hoReviewedAt,
      hoRejectionReasonCode: r.hoRejectionReasonCode,
      hoRejectionReason: r.hoRejectionReason,
      // Integrity signals available at the recce stage (mirrors the ASM review item) — the HO
      // approver is a fraud gate, so the reused-photo signal MUST surface here exactly as it does
      // on the ASM console (otherwise a duplicate photo slips past the final reviewer).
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
        qualityFlags: p.qualityFlags ?? null,
      })),
    };
  }

  // ── Transitions ──────────────────────────────────────────────────────────────

  /**
   * HO approve. For an APP recce: hoReviewStatus PENDING → APPROVED (status stays APPROVED;
   * unlocks install) — behaviour UNCHANGED, `outletId` ignored. For a MANUAL recce: the Outlet ID
   * is mandatory (unless the attached outlet already has a real code) + editable, runs the D6
   * exists-check, writes site.code, and sets BOTH status=APPROVED AND hoReviewStatus=APPROVED
   * (there was no ASM step, so HO sets both — making the install gate pass unchanged).
   */
  async approve(user: JwtPayload, id: string, dto: RecceHoApproveDto = {}) {
    const recce = await this.loadForMutation(user, id);
    this.assertPending(recce.hoReviewStatus);
    if (recce.recceMode === RecceMode.MANUAL) return this.approveManual(user, recce, dto);
    return this.approveApp(user, recce);
  }

  /**
   * APP recce approve — PENDING → APPROVED on the HO stage, AND status → APPROVED unconditionally.
   * For an ASM-approved recce status is already APPROVED (the set is a no-op); for a RESUBMITTED
   * recce status is SUBMITTED, so HO sign-off promotes it to APPROVED here — exactly like a MANUAL
   * recce — so the install gate (status === APPROVED && hoReviewStatus === APPROVED) passes.
   */
  private approveApp(
    user: JwtPayload,
    recce: { id: string; status: string; hoReviewStatus: string },
  ) {
    const id = recce.id;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.recce
        .update({
          // The `hoReviewStatus: 'PENDING'` predicate closes the load→write window: two concurrent
          // HO decisions both pass the pre-read, but only the row STILL PENDING transitions; the
          // loser matches 0 rows (P2025) → 409, so no second audit row is appended.
          where: { id, hoReviewStatus: 'PENDING' },
          data: {
            status: 'APPROVED',
            hoReviewStatus: 'APPROVED',
            hoReviewedById: user.sub,
            hoReviewedAt: new Date(),
            hoRejectionReasonCode: null,
            hoRejectionReason: null,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'APPROVE',
        id,
        { status: recce.status, hoReviewStatus: recce.hoReviewStatus },
        { status: 'APPROVED', hoReviewStatus: 'APPROVED' },
      );
      return updated;
    });
  }

  /**
   * MANUAL recce approve — assigns the final Outlet ID and promotes the recce in one step.
   *
   *  - Outlet ID is MANDATORY unless the attached outlet already carries a real (non-provisional)
   *    code → 400 if neither the body nor the existing code supplies one.
   *  - D6 exists-check: if the supplied Outlet ID matches (case-insensitively, trimmed) a DIFFERENT
   *    existing outlet in the tenant → 409 with that outlet's NAME (the FE warns/confirms). Matching the SAME attached outlet is
   *    fine (the self-row is excluded).
   *  - On approve: writes site.code (when a new Outlet ID is supplied) AND sets status=APPROVED +
   *    hoReviewStatus=APPROVED (no ASM stage, so HO sets both → the install gate passes unchanged).
   */
  private async approveManual(
    user: JwtPayload,
    recce: {
      id: string; clientId: string; status: string; hoReviewStatus: string;
      site: { id: string; code: string; name: string; vendorId: string | null } & WalkInDetails;
    },
    dto: RecceHoApproveDto,
  ) {
    const id = recce.id;
    const provided = normalizeOutletCode(dto.outletId);
    const currentCodeReal = !isProvisionalCode(recce.site.code);

    if (!provided && !currentCodeReal) {
      throw new BadRequestException('An Outlet ID is required to approve a manual recce.');
    }

    // A supplied Outlet ID may not use the reserved provisional prefix — otherwise it would be
    // stored as a "real" code yet read back as provisional (adversarial audit F2).
    // Case- and space-insensitive (`man-x`, ` Man-x `), matching the Outlet-ID rule.
    if (provided && isReservedOutletCode(provided)) {
      throw new BadRequestException(RESERVED_PREFIX_MESSAGE);
    }

    // Collision (D6): the supplied Outlet ID already belongs to a DIFFERENT outlet. Either ATTACH
    // this recce to that outlet (dto.attachToExisting — re-parent, no duplicate, no rename) or 409 so
    // HO picks another ID. Self-row excluded so re-confirming the recce's own code is allowed.
    // Scoped to the recce's tenant. Matched CASE-INSENSITIVELY + trimmed (common/outlet-code): `k1`
    // collides with / attaches to an existing `K1` exactly as an exact match would.
    if (provided) {
      // Exact functional match on lower("code") in the recce's tenant (index-backed); self excluded.
      const ids = (await findSitesByOutletCodes(this.prisma, [provided], recce.clientId))
        .map((r) => r.id)
        .filter((sid) => sid !== recce.site.id);
      const other = ids.length === 0 ? null : await this.prisma.site.findFirst({
        where: { clientId: recce.clientId, id: { in: ids } },
        select: {
          id: true, code: true, name: true, vendorId: true, status: true, lat: true, lng: true,
          // The target's current details — attach fills ONLY the blank ones from the walk-in.
          address: true, phone: true, pincode: true, beatName: true,
        },
      });
      if (other) {
        if (!dto.attachToExisting) {
          throw new ConflictException(
            `Outlet ID "${provided}" already belongs to another outlet: ${other.name}.`,
          );
        }
        // Attach only re-parents a provisional WALK-IN recce. A recce already recorded against a real
        // outlet must NOT be moved to a different outlet here (adversarial audit F3) — that is a Sites-
        // master edit, not a recce approval.
        if (currentCodeReal) {
          throw new ConflictException(
            `This recce is already recorded against outlet "${recce.site.code}" and can't be moved to another outlet here. Edit it in the Sites master.`,
          );
        }
        // The target must be ACTIVE — never attach onto a deactivated outlet, which would strand the
        // recce (install requires an active site) and resurrect a dead outlet in reports (audit F2).
        if (other.status !== 'ACTIVE') {
          throw new ConflictException(
            `"${other.name}" is deactivated — reactivate it in the Sites master or use a different Outlet ID.`,
          );
        }
        // Block only a DIFFERENT fleet — a field exec's capture must not be moved onto another
        // vendor's outlet. A fleet-LESS target (vendorId null) is NOT "another fleet": it is adopted
        // into the recce's fleet on attach (attachAndApprove), which also keeps it installable (install
        // is vendor-scoped) and the master consistent. (Resolves audit F5.)
        if (other.vendorId != null && other.vendorId !== recce.site.vendorId) {
          throw new ConflictException(
            `"${other.name}" is serviced by a different fleet — this recce can't be attached to it.`,
          );
        }
        // (D6 note: an ASM rejection closes only the APP flow; attaching a MANUAL walk-in onto that
        // outlet is allowed — manual is outside the app flow.)
        // Re-validate the capture geo against the target's authoritative coordinates — a manual recce is
        // only fenced once we learn the real outlet (adversarial audit F1). A photo demonstrably OUTSIDE
        // the fence blocks the attach; an unverifiable fix is flagged (stored), matching the field path.
        const geoUpdate = await this.refenceAgainstTarget(recce.clientId, recce.id, other);
        return this.attachAndApprove(user, recce, other, geoUpdate);
      }
    }

    // No collision → finalize this recce's OWN outlet. An ESTABLISHED outlet's code is a shared master
    // identity — approving a recce must NOT rename it and orphan its history (adversarial audit F1);
    // such edits belong in the Sites master. (To MOVE the recce onto another existing outlet, HO uses
    // attach above.)
    // (Re-confirming the outlet's own code in a different case — `out1` for `OUT1` — is the SAME
    // Outlet ID, not a rename: no 409 and no code write.)
    if (provided && currentCodeReal && !sameOutletCode(provided, recce.site.code)) {
      throw new ConflictException(
        `This outlet already has Outlet ID "${recce.site.code}"; approving a manual recce can't rename an existing outlet. Edit it from the Sites master instead.`,
      );
    }
    const writeCode = !currentCodeReal && provided ? provided : null;

    return this.prisma.$transaction(async (tx) => {
      if (writeCode) {
        await tx.site
          .update({ where: { id: recce.site.id }, data: { code: writeCode } })
          .catch((e) => {
            // A concurrent create/approve grabbed the Outlet ID (any casing — the (clientId,
            // lower(code)) unique) between the exists-check and here.
            if (isUniqueViolation(e)) {
              throw new ConflictException(`Outlet ID "${writeCode}" is already in use.`);
            }
            throw e;
          });
      }
      const updated = await tx.recce
        .update({
          // Status-guarded on hoReviewStatus PENDING — same race protection as the app path.
          where: { id, hoReviewStatus: 'PENDING' },
          data: {
            status: 'APPROVED',
            hoReviewStatus: 'APPROVED',
            hoReviewedById: user.sub,
            hoReviewedAt: new Date(),
            hoRejectionReasonCode: null,
            hoRejectionReason: null,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'APPROVE',
        id,
        { status: recce.status, hoReviewStatus: recce.hoReviewStatus, outletId: recce.site.code },
        { status: 'APPROVED', hoReviewStatus: 'APPROVED', outletId: writeCode ?? recce.site.code },
      );
      return updated;
    });
  }

  /**
   * Attach a manual recce to an EXISTING outlet (HO confirmed the walk-in is an outlet already in the
   * master): re-point the recce onto `other`, approve it (status + hoReviewStatus APPROVED), and — if
   * the recce's OWN outlet was a provisional `MAN-` walk-in now left empty — deactivate that orphan.
   * No duplicate outlet, no rename. The caller has already enforced same-tenant + same-fleet.
   * The walk-in's captured details (address / phone / pincode / beat — {@link WALK_IN_FILL_FIELDS})
   * fill the target's BLANK fields only, never overwriting a set value, audited on the target SITE.
   */
  private attachAndApprove(
    user: JwtPayload,
    recce: {
      id: string; clientId: string; status: string; hoReviewStatus: string;
      site: { id: string; code: string; name: string; vendorId: string | null } & WalkInDetails;
    },
    other: { id: string; code: string; name: string; vendorId: string | null } & WalkInDetails,
    geoUpdate: {
      captureLat?: number | null; captureLng?: number | null; captureAccuracy?: number | null;
      distanceMeters?: number | null; geoFenceOk?: boolean | null;
    } = {},
  ) {
    const id = recce.id;
    const sourceSiteId = recce.site.id;
    const sourceProvisional = isProvisionalCode(recce.site.code);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.recce
        .update({
          // Same load→write race guard as approve: only the row STILL PENDING transitions.
          where: { id, hoReviewStatus: 'PENDING' },
          data: {
            siteId: other.id, // re-parent onto the existing outlet
            status: 'APPROVED',
            hoReviewStatus: 'APPROVED',
            hoReviewedById: user.sub,
            hoReviewedAt: new Date(),
            hoRejectionReasonCode: null,
            hoRejectionReason: null,
            // Geo re-validated against the target outlet (audit F1) — null-safe: an empty geoUpdate
            // (target has no coordinates) leaves the recce's existing geo fields untouched.
            ...geoUpdate,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      // Adopt a fleet-LESS target into the recce's fleet (audit F5) — a different fleet was already
      // rejected upstream. Keeps the attached recce installable (install is vendor-scoped) + the master
      // consistent; audited as a Site change.
      if (other.vendorId == null && recce.site.vendorId != null) {
        await tx.site.update({ where: { id: other.id }, data: { vendorId: recce.site.vendorId } });
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'UPDATE',
            entityType: 'SITE',
            entityId: other.id,
            oldValues: toJson({ vendorId: null }),
            newValues: toJson({ vendorId: recce.site.vendorId, reason: 'fleet adopted on manual-recce attach', recceId: id }),
            metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
          },
        });
      }

      // Carry the walk-in's captured details onto the target — BLANK fields only (owner decision
      // 2026-12-21: never overwrite an existing value). Each write is guarded on the value we saw
      // (null / the exact blank string), so a value set concurrently matches 0 rows and is left
      // alone; only fields actually written are audited (one SITE row, old → new). Nothing to fill
      // → no write, no audit row.
      const filledOld: Record<string, string | null> = {};
      const filledNew: Record<string, string> = {};
      for (const { field, seen, value } of planWalkInFill(recce.site, other)) {
        const { count } = await tx.site.updateMany({
          where: { id: other.id, [field]: seen },
          data: { [field]: value },
        });
        if (count === 1) {
          filledOld[field] = seen;
          filledNew[field] = value;
        }
      }
      if (Object.keys(filledNew).length > 0) {
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'UPDATE',
            entityType: 'SITE',
            entityId: other.id,
            oldValues: toJson(filledOld),
            newValues: toJson({ ...filledNew, reason: WALK_IN_FILL_REASON, recceId: id, fromSiteId: sourceSiteId }),
            metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
          },
        });
      }

      // Clean up the orphaned provisional walk-in outlet — ONLY when it was provisional AND nothing
      // else now references it (never deactivate an established outlet the recce merely came from).
      if (sourceProvisional) {
        const [recces, installs] = await Promise.all([
          tx.recce.count({ where: { siteId: sourceSiteId } }),
          tx.installation.count({ where: { siteId: sourceSiteId } }),
        ]);
        if (recces === 0 && installs === 0) {
          await tx.site.update({ where: { id: sourceSiteId }, data: { status: 'INACTIVE' } });
          // Audit the Site side-effect on the SITE entity (audit F4) — the recce audit below records
          // the re-parent, but the master-outlet deactivation is a distinct, traceable state change.
          await tx.auditLog.create({
            data: {
              actorId: user.sub,
              action: 'UPDATE',
              entityType: 'SITE',
              entityId: sourceSiteId,
              oldValues: toJson({ status: 'ACTIVE' }),
              newValues: toJson({ status: 'INACTIVE', reason: 'orphaned by manual-recce attach', recceId: id, attachedTo: other.id }),
              metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
            },
          });
        }
      }

      await this.audit(
        tx,
        user,
        'APPROVE',
        id,
        { status: recce.status, hoReviewStatus: recce.hoReviewStatus, siteId: sourceSiteId, outletId: recce.site.code },
        { status: 'APPROVED', hoReviewStatus: 'APPROVED', siteId: other.id, outletId: other.code, attachedToExisting: true },
      );
      return updated;
    });
  }

  /**
   * Re-evaluate a manual recce's capture photos against a TARGET outlet's authoritative coordinates
   * (used at attach, when we finally learn the real outlet). Returns the geo fields to persist. A photo
   * demonstrably OUTSIDE the fence (when the tenant fence is enabled) throws — the attach is refused; an
   * unverifiable fix stays a soft flag (stored, same posture as the field path). A target with no
   * coordinates returns {} (the recce's existing geo is left untouched).
   */
  private async refenceAgainstTarget(
    clientId: string,
    recceId: string,
    target: { name: string; lat: Prisma.Decimal | null; lng: Prisma.Decimal | null },
  ) {
    if (target.lat == null || target.lng == null) return {};
    const [posms, client] = await Promise.all([
      this.prisma.reccePosm.findMany({ where: { recceId }, select: { photo: true } }),
      this.prisma.client.findUnique({ where: { id: clientId }, select: { settings: true } }),
    ]);
    const photos = posms.map((p) => ({ geo: readMediaValue(p.photo).geo }));
    const config = readPosmCaptureConfig(client?.settings);
    const accuracyCapMeters = readGpsAccuracyCapMeters(client?.settings);
    const reference = { lat: Number(target.lat), lng: Number(target.lng) };
    const agg = aggregatePhotoFence(photos, reference, config.geoFence.radiusMeters, { accuracyCapMeters });
    if (config.geoFence.enabled && agg.anyOutside) {
      throw new ConflictException(
        `This recce's photo was captured outside "${target.name}"'s geo-fence — it can't be attached to that outlet.`,
      );
    }
    return {
      captureLat: agg.worst?.lat ?? null,
      captureLng: agg.worst?.lng ?? null,
      captureAccuracy: agg.worst?.accuracy ?? null,
      distanceMeters: agg.worst?.distanceMeters ?? null,
      geoFenceOk: agg.geoFenceOk,
    };
  }

  /** HO reject: hoReviewStatus PENDING → REJECTED AND status → REJECTED (back to the field). */
  async reject(user: JwtPayload, id: string, dto: RecceHoRejectDto) {
    const recce = await this.loadForMutation(user, id);
    this.assertPending(recce.hoReviewStatus);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.recce
        .update({
          where: { id, hoReviewStatus: 'PENDING' },
          data: {
            hoReviewStatus: 'REJECTED',
            status: 'REJECTED',
            hoReviewedById: user.sub,
            hoReviewedAt: new Date(),
            hoRejectionReasonCode: dto.reasonCode as RejectReasonCode,
            hoRejectionReason: dto.reason ?? null,
          },
        })
        .catch((e) => this.conflictOnLostRace(e));

      await this.audit(
        tx,
        user,
        'REJECT',
        id,
        { hoReviewStatus: recce.hoReviewStatus, status: recce.status },
        { hoReviewStatus: 'REJECTED', status: 'REJECTED', reasonCode: dto.reasonCode, reason: dto.reason ?? null },
      );
      return updated;
    });
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  /** Load a recce for a transition, tenant-scoped (cross-tenant / missing → 404). */
  private async loadForMutation(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const recce = await this.prisma.recce.findFirst({
      where: { id, ...(scope !== undefined ? { clientId: scope } : {}) },
      // recceMode + the attached site (id/code/name) are needed for the manual-recce Outlet-ID
      // write + exists-check at approve; clientId scopes that exists-check to the recce's tenant.
      select: {
        id: true, clientId: true, status: true, hoReviewStatus: true, recceMode: true,
        // vendorId: the re-parent attach (approveManual) may only move a recce onto an outlet of the
        // SAME fleet, so we compare the source outlet's vendor to the attach target's.
        // address/phone/pincode/beatName: the walk-in's captured details, carried onto an attach
        // target's BLANK fields (planWalkInFill).
        site: {
          select: {
            id: true, code: true, name: true, vendorId: true,
            address: true, phone: true, pincode: true, beatName: true,
          },
        },
      },
    });
    if (!recce) throw new NotFoundException('Recce not found');
    return recce;
  }

  /** Only a recce currently escalated to HO (PENDING) may be decided here. */
  private assertPending(hoReviewStatus: string) {
    if (hoReviewStatus !== 'PENDING') {
      throw new ConflictException(
        `This recce is not awaiting HO review (HO status: ${hoReviewStatus}).`,
      );
    }
  }

  private conflictOnLostRace(e: unknown): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      throw new ConflictException(
        'This recce was already decided by a concurrent HO review.',
      );
    }
    throw e;
  }

  /**
   * Cross-submission duplicate-photo detection for the recces on this page (mirrors
   * ApprovalService.computeDuplicateRecceIds so the ASM and HO consoles raise the SAME signal).
   * Reuses the shared ImageHash store written by the capture lane (ownerKind "RECCE"): a recce is
   * flagged when any of its photo hashes also appears under a DIFFERENT owner in the same tenant.
   * Bounded to this page (never a tenant-wide scan).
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
  ) {
    return client.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType: 'RECCE_HO_REVIEW',
        entityId,
        oldValues: toJson(oldValues),
        newValues: toJson(newValues),
        metadata: { clientId: user.clientId } as Prisma.InputJsonValue,
      },
    });
  }
}
