import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { Prisma, RecceStatus, HoReviewStatus, RecceMode } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope, vendorScope } from '../common/tenant-scope';
import {
  PROVISIONAL_CODE_PREFIX, RESERVED_PREFIX_MESSAGE, isReservedOutletCode,
} from '../common/provisional-code';
import {
  findSitesByOutletCodes, isUniqueViolation, normalizeOutletCode,
} from '../common/outlet-code';
import { PosmMediaService, assertNoClaimedPhotos } from '../capture/posm-media.service';
import { readMediaValue } from '../capture/visibility-types';
import { CaptureIntegrityService } from '../capture-integrity/capture-integrity.service';
import { readPosmCaptureConfig, readGpsAccuracyCapMeters } from '../capture-integrity/posm-config.helper';
import { aggregatePhotoFence } from '../capture-integrity/photo-geo.helper';
import { CreateRecceDto, ReccePosmLineDto } from './dto/create-recce.dto';
import { CreateManualRecceDto } from './dto/create-manual-recce.dto';
import { ResubmitRecceDto } from './dto/resubmit-recce.dto';
import { ListRecceDto } from './dto/list-recce.dto';
import {
  ASM_REJECTED_FINAL_MESSAGE,
  ASM_REJECTED_WHERE,
  assertSiteNotClosedByAsm,
  isAsmRejected,
} from '../common/asm-rejected';

/**
 * Linear conversion factors → feet, for every dimension unit the recce capture UI can record.
 * The max-area cap is expressed in sq ft, so W×H must be normalised to feet before comparing —
 * otherwise a value entered in cm/mm/in would compare against a ft cap and silently bypass it.
 */
const AREA_UNIT_TO_FT: Record<string, number> = {
  ft: 1,
  feet: 1,
  foot: 1,
  in: 1 / 12,
  inch: 1 / 12,
  inches: 1 / 12,
  cm: 0.0328084,
  mm: 0.00328084,
  m: 3.28084,
  meter: 3.28084,
  metre: 3.28084,
};

/** JSON-safe conversion (Dates → ISO, strips undefined) for the AuditLog Json columns. */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v ?? null)) as Prisma.InputJsonValue;

// D6 — the app-flow-closed rule (an outlet's APP flow is closed ⇔ it carries an ASM-rejected recce)
// lives in common/asm-rejected (shared with the sites to-do list); re-exported for existing importers.
export { ASM_REJECTED_FINAL_MESSAGE, ASM_REJECTED_WHERE, isAsmRejected } from '../common/asm-rejected';

/** A media reference the field UI can render: object key + auth-gated relative view-path. */
export interface MediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/** The prepared, integrity-checked payload for one recce submission (create or resubmit). */
interface PreparedRecce {
  geo: {
    captureLat: number | null;
    captureLng: number | null;
    captureAccuracy: number | null;
    distanceMeters: number | null;
    geoFenceOk: boolean | null;
    capturedAt: Date | null;
  };
  posmCreate: {
    slotNo: number;
    posmTypeId: string;
    // A UNIT element stores JSON null (no W×H); a DIMENSION element stores {width,height,unit}.
    dimensions: Prisma.InputJsonValue | typeof Prisma.JsonNull;
    photo: Prisma.InputJsonValue;
    markup: Prisma.InputJsonValue | typeof Prisma.JsonNull;
    qualityFlags: Prisma.InputJsonValue;
  }[];
  hashes: string[];
}

/**
 * RecceService — the Recce field-capture stage (Wave 2 CAPTURE lane). Owns the state
 * transition **∅ → SUBMITTED** (and HO-REJECTED → SUBMITTED + hoReviewStatus PENDING on resubmit,
 * bumping `version` and KEEPING any ASM approval — D5). An ASM rejection is TERMINAL for the APP flow
 * only (D6): no resubmit of that recce and no new APP recce at that outlet (409
 * {@link ASM_REJECTED_FINAL_MESSAGE}); MANUAL create / resubmit are unaffected.
 * Approval/rejection is a DIFFERENT lane (ApprovalService).
 *
 * SECURITY (the anti-fraud + isolation concern), enforced on every path:
 *   - Only a VENDOR_FIELD caller (controller @Roles floor) whose OWN vendor services the site
 *     may submit — resolved fail-closed via `vendorScope`. A foreign / other-vendor / other-
 *     tenant site is INVISIBLE (404), never a leak.
 *   - The site must be ACTIVE.
 *   - At most 2 POSM lines (DTO + defensive service check).
 *   - The recce is IMMUTABLE once submitted: one live recce per site
 *     (`@@unique([clientId, siteId])`); only an HO-REJECTED one can be re-captured (resubmit).
 *   - Per-photo geo is server-verified against the SITE reference: any fix OUTSIDE the fence
 *     is a HARD 403 when the tenant fence is enabled (a flag, not a block, when disabled or
 *     unverifiable). Content hashes are recorded for the cross-submission duplicate flag.
 */
@Injectable()
export class RecceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: PosmMediaService,
    private readonly integrity: CaptureIntegrityService,
  ) {}

  // ── Submit (∅ → SUBMITTED) ─────────────────────────────────────────────────────
  async create(user: JwtPayload, dto: CreateRecceDto) {
    const clientId = user.clientId;
    const site = await this.loadOwnedActiveSite(user, dto.siteId);
    this.assertMaxTwo(dto.posms);

    // One live APP recce per site — a submitted/approved recce is immutable; a rejected one must
    // go through resubmit (not a fresh POST). The old (clientId, siteId) hard unique was relaxed to
    // an APP-only partial unique (`recces_app_one_per_site`) so MANUAL recces can be unlimited, so
    // this guard now filters to recceMode=APP (findFirst, not findUnique on the dropped compound).
    // D6: an outlet whose APP recce the ASM rejected takes no further APP recce (manual is unaffected).
    await assertSiteNotClosedByAsm(this.prisma, clientId, site.id);
    const existing = await this.prisma.recce.findFirst({
      where: { clientId, siteId: site.id, recceMode: RecceMode.APP },
      select: { id: true, status: true },
    });
    if (existing) {
      if (existing.status === RecceStatus.REJECTED) {
        throw new ConflictException(
          'This outlet already has a rejected recce — re-capture it via POST /v1/recce/:id/resubmit.',
        );
      }
      throw new ConflictException(
        `This outlet already has a ${existing.status} recce (a submitted recce is immutable).`,
      );
    }

    const prepared = await this.prepare(clientId, site, dto.posms);

    // B8: surface a cross-submission duplicate flag — recordImageHashes reports which of this
    // recce's photo hashes already appear on a DIFFERENT owner (a recce photo reused across
    // sites). Captured out of the transaction closure and surfaced on the response.
    let duplicate = false;
    let recce;
    try {
      recce = await this.prisma.$transaction(async (tx) => {
        const created = await tx.recce.create({
          data: {
            clientId,
            siteId: site.id,
            submittedById: user.sub,
            status: RecceStatus.SUBMITTED,
            version: 1,
            // As-observed outlet name (pre-filled from the master, editable by the rep); null falls
            // back to the master name at read time. Never writes back to the outlet master.
            observedOutletName: dto.outletName?.trim() || null,
            ...prepared.geo,
            posms: { create: prepared.posmCreate },
          },
          include: this.detailInclude(),
        });
        if (prepared.hashes.length > 0) {
          const rec = await this.media.recordImageHashes(
            tx, clientId, { ownerKind: 'RECCE', ownerId: created.id }, prepared.hashes,
          );
          duplicate = rec.dupHashes.length > 0;
        }
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'CREATE',
            entityType: 'RECCE',
            entityId: created.id,
            newValues: toJson({ status: created.status, siteId: site.id, version: created.version }),
            metadata: { clientId, event: 'RECCE_SUBMIT' } as Prisma.InputJsonValue,
          },
        });
        return created;
      });
    } catch (e) {
      // A4: a concurrent create racing the one-live-recce-per-site unique constraint surfaces a
      // clean 409, not a raw 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This outlet already has a recce (concurrent submit).');
      }
      throw e;
    }

    return this.present(recce, { duplicate });
  }

  // ── Manual submit (field-typed outlet → straight to HO, no ASM) ──────────────────
  /**
   * Submit a MANUAL recce: the field exec types the outlet (only Outlet Name required) and does
   * the identical element capture. The Site is RESOLVED-OR-CREATED (vendor derived from the token,
   * same confinement as the app recce) and the recce is created `recceMode=MANUAL,
   * status=SUBMITTED, hoReviewStatus=PENDING` so it lands directly in the HO queue (no ASM stage).
   *
   * Outlet resolution (D6 / D8):
   *   - `outletId` matches (case-insensitively, trimmed) an existing Site the caller's vendor
   *     services → ATTACH (reuse it).
   *   - `outletId` new → create a Site with `code = outletId`.
   *   - `outletId` blank → create a Site with a provisional `MAN-<uuid>` code (HO finalises it).
   * An `outletId` that collides with an outlet NOT serviced by this vendor surfaces a clean 409
   * (the (clientId, code) unique) — never a cross-vendor attach or a silent duplicate. A manual
   * recce is allowed even when the outlet already has an APP recce (manual is unlimited per outlet)
   * — INCLUDING when that APP recce was rejected by the ASM: D6 closes the APP flow only, and manual
   * is outside the app flow, so this lane never consults the ASM-rejection rule.
   */
  async createManual(user: JwtPayload, dto: CreateManualRecceDto) {
    const clientId = user.clientId;
    // Vendor derived from the caller's token — identical confinement to the app recce lane. A
    // vendor role with no resolvable vendor FAILS CLOSED (404), never an unscoped create.
    const v = vendorScope(user);
    if ((user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO') && !v) {
      throw new NotFoundException('Outlet not found');
    }

    // Outlet Name is REQUIRED (also guarded in the DTO) — reject a blank / whitespace-only name.
    const outletName = (dto.outletName ?? '').trim();
    if (!outletName) throw new BadRequestException('Outlet Name is required.');
    this.assertMaxTwo(dto.posms);

    const outletId = normalizeOutletCode(dto.outletId);
    // Reserved provisional prefix (any case / padding) — the DTO guards it too; defence in depth.
    if (outletId && isReservedOutletCode(outletId)) throw new BadRequestException(RESERVED_PREFIX_MESSAGE);

    // Resolve an existing outlet to ATTACH to — scoped to the caller's vendor so a foreign /
    // other-vendor outlet is never attached (it is invisible here). A collision with such an outlet
    // falls through to the create branch and surfaces as a P2002 → 409 below (no existence leak).
    // Outlet IDs match CASE-INSENSITIVELY + trimmed (`k1` attaches to `K1`; the DB's
    // (clientId, lower(code)) unique backs it) — see common/outlet-code.
    let existingSite: { id: string; lat: Prisma.Decimal | null; lng: Prisma.Decimal | null; status: string; gsbAllowed: boolean } | null = null;
    if (outletId) {
      // Exact functional match on lower("code") (index-backed), then the SAME vendor-scoped read.
      const ids = (await findSitesByOutletCodes(this.prisma, [outletId], clientId)).map((r) => r.id);
      existingSite = ids.length === 0 ? null : await this.prisma.site.findFirst({
        where: { clientId, id: { in: ids }, ...(v ? { vendorId: v } : {}) },
        select: { id: true, lat: true, lng: true, status: true, gsbAllowed: true },
      });
      if (existingSite && existingSite.status !== 'ACTIVE') {
        throw new BadRequestException('That outlet is not active.');
      }
    }

    // Prepare (media + integrity + per-photo fence) against the resolved geo reference. A
    // brand-new manual outlet has no lat/lng → geoFenceOk stays null (flag, not block — R5).
    // A brand-new manual outlet has no master row yet → gsbAllowed is false (GSB is blocked for a
    // walk-in; it becomes available only once HO finalises the outlet and approves it for GSB).
    const siteForPrepare = existingSite ?? { id: '', lat: null, lng: null, gsbAllowed: false };
    const prepared = await this.prepare(clientId, siteForPrepare, dto.posms);

    let duplicate = false;
    let recce;
    try {
      recce = await this.prisma.$transaction(async (tx) => {
        // Create the outlet row at submit (D8) when not attaching to an existing one.
        let siteId: string;
        if (existingSite) {
          siteId = existingSite.id;
        } else {
          const code = outletId || `${PROVISIONAL_CODE_PREFIX}${randomUUID()}`;
          const created = await tx.site.create({
            data: {
              clientId,
              code,
              name: outletName,
              address: dto.outletAddress?.trim() || null,
              phone: dto.outletPhone?.trim() || null,
              pincode: dto.outletPincode?.trim() || null,
              beatName: dto.outletBeatName?.trim() || null,
              vendorId: v ?? null,
              status: 'ACTIVE',
            },
            select: { id: true },
          });
          siteId = created.id;
        }

        const createdRecce = await tx.recce.create({
          data: {
            clientId,
            siteId,
            submittedById: user.sub,
            status: RecceStatus.SUBMITTED,
            recceMode: RecceMode.MANUAL,
            // No ASM stage: the manual recce enters HO review directly (R4).
            hoReviewStatus: HoReviewStatus.PENDING,
            version: 1,
            // The manual rep names the outlet; keep that as the recce's as-observed name too.
            observedOutletName: outletName || null,
            ...prepared.geo,
            posms: { create: prepared.posmCreate },
          },
          include: this.detailInclude(),
        });
        if (prepared.hashes.length > 0) {
          const rec = await this.media.recordImageHashes(
            tx, clientId, { ownerKind: 'RECCE', ownerId: createdRecce.id }, prepared.hashes,
          );
          duplicate = rec.dupHashes.length > 0;
        }
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'CREATE',
            entityType: 'RECCE',
            entityId: createdRecce.id,
            newValues: toJson({
              status: createdRecce.status, recceMode: RecceMode.MANUAL, siteId, version: createdRecce.version,
            }),
            metadata: { clientId, event: 'RECCE_MANUAL_SUBMIT' } as Prisma.InputJsonValue,
          },
        });
        return createdRecce;
      });
    } catch (e) {
      // An outletId that collides with an existing outlet (clientId, code) the caller's vendor does
      // NOT service — or a concurrent create racing the same code — surfaces a 409. The message is
      // intentionally generic: confirming the id belongs to a sibling vendor's outlet would leak its
      // existence across the vendor boundary that `/sites/lookup` enforces (adversarial audit F3).
      // (Includes the case-insensitive (clientId, lower(code)) unique: `k1` vs a sibling's `K1`.)
      if (isUniqueViolation(e)) {
        throw new ConflictException(
          outletId
            ? "This Outlet ID can't be used. Enter a different Outlet ID, or leave it blank for Head-Office to assign."
            : 'This outlet could not be created (concurrent submit).',
        );
      }
      throw e;
    }

    return this.present(recce, { duplicate });
  }

  // ── Resubmit (REJECTED → SUBMITTED, version++) ──────────────────────────────────
  async resubmit(user: JwtPayload, id: string, dto: ResubmitRecceDto) {
    const clientId = user.clientId;
    this.assertMaxTwo(dto.posms);

    // A1 fail-CLOSED: a null vendor scope must DENY (404), never collapse the `where` to `{ id }`
    // (which would let a vendor resubmit ANY tenant's recce). Matches get()/list().
    const scope = this.scopeWhere(user);
    if (scope === null) throw new NotFoundException('Recce not found');

    const recce = await this.prisma.recce.findFirst({
      where: { id, ...scope },
      // The original POSM lines pin the resubmit to the same element COUNT (the type + dimensions are
      // editable — re-validated by prepare()). Their type + dims are also snapshotted into the audit
      // log below, since the re-capture DESTROYS the old child rows and the element is now editable.
      include: {
        site: true,
        posms: { select: { id: true, posmTypeId: true, dimensions: true, posmType: { select: { code: true } } } },
      },
    });
    if (!recce) throw new NotFoundException('Recce not found');
    if (recce.status !== RecceStatus.REJECTED) {
      throw new ConflictException(
        `Only a REJECTED recce can be resubmitted (this one is ${recce.status}).`,
      );
    }
    // D6: the ASM-rejected APP recce itself is terminal (no re-capture). This is the ONLY recce the
    // rule touches here — an HO-rejected recce (APP or MANUAL) re-captures normally, even at an outlet
    // whose APP flow is closed (manual is outside the app flow). The status-guarded write below also
    // excludes the marker, so a stale pre-read can never re-open it.
    if (isAsmRejected(recce)) throw new ConflictException(ASM_REJECTED_FINAL_MESSAGE);
    if (recce.site.status !== 'ACTIVE') throw new BadRequestException('Outlet is not active');

    // Resubmit pins the element COUNT only: the same number of lines as the original (no silent
    // drop/add). The element type + dimensions are editable on re-capture — prepare() re-validates
    // the submitted values exactly like a fresh entry (tenant membership + GSB gate + measurement +
    // max-area cap), so a changed element still can't bypass those rules.
    this.assertResubmitSameCount(recce.posms, dto.posms);

    // Snapshot the element set BEFORE it is replaced — a durable record of what the rejected version
    // contained, now that the element type + dimensions are editable on re-capture.
    const originalElements = recce.posms.map((p) => ({
      posmTypeId: p.posmTypeId,
      code: p.posmType?.code ?? null,
      dimensions: p.dimensions,
    }));

    const prepared = await this.prepare(clientId, recce.site, dto.posms, id);

    let duplicate = false;
    let updated;
    try {
      updated = await this.prisma.$transaction(async (tx) => {
        // A rejected recce never has an installation (install requires APPROVED), so replacing
        // its POSM child rows is safe.
        await tx.reccePosm.deleteMany({ where: { recceId: id } });
        const next = await tx.recce.update({
          // Status-guarded transition (matches the codebase's race-safe pattern): if a concurrent
          // resubmit already moved it off REJECTED, this matches 0 rows → P2025 → clean 409 below.
          // The guard ALSO excludes the ASM-rejected marker (D6), so even a stale pre-read can never
          // re-open an ASM-rejected recce: NOT(APP ∧ hoReviewStatus NONE) ∧ REJECTED = HO-rejected.
          where: {
            id,
            status: RecceStatus.REJECTED,
            NOT: { recceMode: ASM_REJECTED_WHERE.recceMode, hoReviewStatus: ASM_REJECTED_WHERE.hoReviewStatus },
          },
          data: {
            status: RecceStatus.SUBMITTED,
            version: { increment: 1 },
            receivedAt: new Date(),
            // D5: the ASM approval SURVIVES an HO rejection + re-capture. `approvedById` +
            // `reviewedAt` (the ASM sign-off and its time) are deliberately NOT cleared, so the
            // funnel's ASM-approved count (status APPROVED ∧ approvedById set) and the report's ASM
            // approval columns keep the real ASM decision once HO re-approves. Safe for every ASM
            // consumer: the ASM queue / bulk approve / reminders / mutation guard all pin
            // hoReviewStatus NONE, and this recce goes to PENDING below, so it can never re-enter the
            // ASM lane. (A MANUAL recce never has an ASM approval, so this is a no-op there.)
            rejectionReasonCode: null,
            rejectionReason: null,
            // A re-captured (HO-rejected) recce re-enters the pipeline straight at HO review — for
            // BOTH modes (status SUBMITTED, hoReviewStatus PENDING), never back in the ASM queue.
            hoReviewStatus: HoReviewStatus.PENDING,
            hoReviewedById: null,
            hoReviewedAt: null,
            hoRejectionReasonCode: null,
            hoRejectionReason: null,
            // Re-capture may correct the as-observed outlet name (pre-filled, editable).
            observedOutletName: dto.outletName?.trim() || null,
            ...prepared.geo,
            posms: { create: prepared.posmCreate },
          },
          include: this.detailInclude(),
        });
        if (prepared.hashes.length > 0) {
          const rec = await this.media.recordImageHashes(
            tx, clientId, { ownerKind: 'RECCE', ownerId: id }, prepared.hashes,
          );
          duplicate = rec.dupHashes.length > 0;
        }
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'UPDATE',
            entityType: 'RECCE',
            entityId: id,
            // Snapshot the pre-resubmit element set (type + dims) so a reject→edit→resubmit cycle
            // leaves a durable record of what changed, not just the status/version delta.
            oldValues: toJson({ status: RecceStatus.REJECTED, version: recce.version, elements: originalElements }),
            newValues: toJson({ status: RecceStatus.SUBMITTED, version: next.version }),
            metadata: { clientId, event: 'RECCE_RESUBMIT' } as Prisma.InputJsonValue,
          },
        });
        return next;
      });
    } catch (e) {
      // A4: clean 409 on a unique-constraint race (P2002) OR a lost status-guard race (P2025 — a
      // concurrent resubmit already moved this recce off REJECTED).
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        (e.code === 'P2002' || e.code === 'P2025')
      ) {
        throw new ConflictException('This recce could not be resubmitted (concurrent write).');
      }
      throw e;
    }

    return this.present(updated, { duplicate });
  }

  // ── List (the field user's OWN recces, vendor-scoped) ───────────────────────────
  async list(user: JwtPayload, q: ListRecceDto) {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const scope = this.scopeWhere(user);
    if (scope === null) return { recces: [], total: 0, page, limit }; // fail-closed

    const where: Prisma.RecceWhereInput = { ...scope, submittedById: user.sub };
    if (q.status) where.status = q.status;
    // Mode filter lets the field app pull the exec's MANUAL recces independent of the RS/Beat gate
    // (a provisional manual outlet has no RS/Beat) so they stay visible + re-capturable in My Work.
    if (q.recceMode) where.recceMode = q.recceMode;
    if (q.siteCode) {
      where.site = {
        ...(where.site as Prisma.SiteWhereInput | undefined),
        code: { contains: q.siteCode, mode: 'insensitive' },
      };
    }
    // RS code + Beat are EXACT case-insensitive matches (the field picks one value per
    // drop-down). Spread-merged into `where.site` so the vendor pin (set by scopeWhere) holds.
    if (q.rsCode) {
      where.site = {
        ...(where.site as Prisma.SiteWhereInput | undefined),
        rsCode: { equals: q.rsCode, mode: 'insensitive' },
      };
    }
    // Beat: a non-empty `beatNames` multi-select wins — matched CASE-INSENSITIVELY (an OR of
    // insensitive equals inside the `site` relation filter, AND-ed with the vendor pin + any
    // rsCode/siteCode clause). Mixed-case bulk-upload beat data must not hide a rep's own recces,
    // so this mirrors the legacy single-beat insensitive match. Else: the legacy single `beatName`.
    if (Array.isArray(q.beatNames) && q.beatNames.length > 0) {
      where.site = {
        ...(where.site as Prisma.SiteWhereInput | undefined),
        OR: q.beatNames.map((b) => ({ beatName: { equals: b, mode: 'insensitive' } })),
      };
    } else if (q.beatName) {
      where.site = {
        ...(where.site as Prisma.SiteWhereInput | undefined),
        beatName: { equals: q.beatName, mode: 'insensitive' },
      };
    }

    const [rows, total] = await Promise.all([
      this.prisma.recce.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
        include: {
          // lat/lng: the outlet geotag, so the field My Work distance sort needs NO second sites
          // request (it used to drain the RS's whole outlet list just for coordinates).
          site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
          posms: { orderBy: { slotNo: 'asc' }, select: { id: true, slotNo: true } },
          // The recce's installation (to-one), if any — so the field My Work screen can DROP a recce
          // that's already been submitted for installation instead of still offering "Start
          // installation" (a second submit 409s; the rep only learns that after opening it).
          installation: { select: { status: true } },
        },
      }),
      this.prisma.recce.count({ where }),
    ]);

    const recces = rows.map((r) => ({
      id: r.id,
      status: r.status,
      // APP vs MANUAL — the field My Work list needs this to classify a SUBMITTED recce as
      // "awaiting HO" (manual, no ASM) vs "awaiting ASM" (app), and to label the card honestly.
      recceMode: r.recceMode,
      // The HO review verdict the field app needs to gate installation + render the re-recce banner.
      hoReviewStatus: r.hoReviewStatus,
      // The recce's installation status (SUBMITTED / AUDIT_APPROVED / AUDIT_REJECTED), or null when
      // it has never been installed. A non-null value means the rep's install job is done — the My
      // Work screen uses it to drop the recce from "Ready to install".
      installStatus: r.installation?.status ?? null,
      version: r.version,
      // Decimal geotag → plain numbers (null when the outlet has none, e.g. a manual outlet).
      site: { ...r.site, lat: this.dec(r.site.lat), lng: this.dec(r.site.lng) },
      posmCount: r.posms.length,
      geoFenceOk: r.geoFenceOk,
      distanceMeters: this.dec(r.distanceMeters),
      capturedAt: r.capturedAt,
      receivedAt: r.receivedAt,
      rejectionReasonCode: r.rejectionReasonCode,
      // The ASM's free-text note (null when none) — the My Work "App recce rejected by ASM (final)"
      // card shows it beside the code. Parity with the detail endpoint (present()).
      rejectionReason: r.rejectionReason ?? null,
      // The HO rejection reason (null unless HO sent it back) — the My Work re-capture card reads
      // this when hoReviewStatus === 'REJECTED', since the ASM `rejectionReasonCode` is null then.
      hoRejectionReasonCode: r.hoRejectionReasonCode,
      // The HO's free-text note (null when none) — parity with the detail endpoint.
      hoRejectionReason: r.hoRejectionReason ?? null,
      // D6 (RECCE semantics): true ONLY for the ASM-rejected APP recce itself — terminal, no
      // re-capture; the My Work card labels it "Rejected by ASM (final)". A manual recce at the same
      // outlet is unaffected (false).
      asmRejectedFinal: isAsmRejected(r),
    }));
    return { recces, total, page, limit };
  }

  // ── Get one (with POSM lines + media view-paths) ────────────────────────────────
  async get(user: JwtPayload, id: string) {
    const scope = this.scopeWhere(user);
    if (scope === null) throw new NotFoundException('Recce not found');
    const recce = await this.prisma.recce.findFirst({
      where: { id, ...scope },
      include: this.detailInclude(),
    });
    if (!recce) throw new NotFoundException('Recce not found');
    const duplicate = await this.recceDuplicate(recce.clientId, recce.id);
    return this.present(recce, { duplicate });
  }

  // ── Resolve the resubmit target for a site (field app re-capture) ───────────────
  /**
   * Resolve the HO-REJECTED recce (APP or MANUAL) the CURRENT caller may re-capture at a given site —
   * the authoritative target for the field app's re-capture flow. Returns `{ recce: <RecceDetail> |
   * null, asmRejectedFinal }` (the recce has the SAME shape as get(), so the FE can PRE-FILL from
   * `recce.posms`). The ASM-rejected APP recce is NEVER offered (D6). `asmRejectedFinal` is the SITE
   * flag: true when the outlet's APP flow is closed by an ASM rejection (no app re-capture / new app
   * recce) — an HO-rejected MANUAL recce there is still returned (manual is outside the app flow).
   * `asmRejection` = `{ reasonCode, reason, rejectedAt }` of that ASM rejection when the flag is true,
   * else null. When several recces are re-capturable the APP one wins, then the newest.
   *
   * Scoped EXACTLY like resubmit() (via `scopeWhere`: tenant + vendor pin, fail-closed for a vendor
   * with no vendorId) — never widened. This replaces the FE's fragile "scan my-recces + take the
   * newest for the site" heuristic, which resolved the wrong recce at a site carrying a rejected
   * APP recce alongside a newer (manual/approved) one, and missed it entirely past the page cap.
   * When several rejected recces match, the newest is returned (deterministic); a caller targeting a
   * specific one uses the GET /v1/recce/:id deep link.
   */
  async forSite(user: JwtPayload, siteId: string) {
    const scope = this.scopeWhere(user);
    // fail-closed (a vendor with no vendorId)
    if (scope === null) return { recce: null, asmRejectedFinal: false, asmRejection: null };

    // D6 SITE flag: is the APP flow at this outlet closed by an ASM rejection? Scoped exactly like the
    // lookup below (vendor pin), so the flag can never leak about a foreign outlet. Same marker as the
    // shared common/asm-rejected rule.
    const asmRejected = await this.prisma.recce.findFirst({
      where: { ...scope, siteId, ...ASM_REJECTED_WHERE },
      // The ASM's reason + decision time ride along so the field can show WHY the app flow is closed.
      select: { id: true, rejectionReasonCode: true, rejectionReason: true, reviewedAt: true },
    });
    const asmRejectedFinal = !!asmRejected;
    const asmRejection = asmRejected
      ? {
          reasonCode: asmRejected.rejectionReasonCode ?? null,
          reason: asmRejected.rejectionReason ?? null,
          rejectedAt: asmRejected.reviewedAt ?? null,
        }
      : null;

    // Only a NON-ASM-rejected (i.e. HO-rejected, APP or MANUAL) recce is re-capturable — the same
    // predicate resubmit()'s guarded write uses. The ASM-rejected APP recce is never offered.
    const recce = await this.prisma.recce.findFirst({
      where: {
        ...scope,
        siteId,
        status: RecceStatus.REJECTED,
        NOT: { recceMode: ASM_REJECTED_WHERE.recceMode, hoReviewStatus: ASM_REJECTED_WHERE.hoReviewStatus },
      },
      // Deterministic pick when several are re-capturable: the APP recce FIRST (Postgres orders an
      // enum by declaration order, and RecceMode is declared APP, MANUAL), then the newest.
      orderBy: [{ recceMode: 'asc' }, { createdAt: 'desc' }],
      include: this.detailInclude(),
    });
    if (!recce) return { recce: null, asmRejectedFinal, asmRejection };
    const duplicate = await this.recceDuplicate(recce.clientId, recce.id);
    return { recce: this.present(recce, { duplicate }), asmRejectedFinal, asmRejection };
  }

  /**
   * B8: does any of this recce's recorded photo hashes also appear on a DIFFERENT owner (a
   * recce photo reused across sites / an install)? Two cheap indexed lookups against the shared
   * ImageHash store — no byte re-fetch. Returns false when the recce recorded no hashes.
   */
  private async recceDuplicate(clientId: string, recceId: string): Promise<boolean> {
    const own = await this.prisma.imageHash.findMany({
      where: { ownerKind: 'RECCE', ownerId: recceId },
      select: { hash: true },
    });
    if (own.length === 0) return false;
    const hashes = [...new Set(own.map((h) => h.hash))];
    const other = await this.prisma.imageHash.findFirst({
      where: {
        clientId,
        hash: { in: hashes },
        NOT: { ownerKind: 'RECCE', ownerId: recceId },
      },
      select: { id: true },
    });
    return !!other;
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  /**
   * Prepare + integrity-check a submission's POSM lines: validate posm-types + media keys,
   * roll up the per-photo geo-fence (HARD 403 on an outside fix when the fence is enabled),
   * and record content hashes for the duplicate flag. Shared by create + resubmit.
   */
  private async prepare(
    clientId: string,
    site: { id: string; lat: Prisma.Decimal | null; lng: Prisma.Decimal | null; gsbAllowed?: boolean; settings?: unknown },
    lines: ReccePosmLineDto[],
    /** The recce being RESUBMITTED (its own rows may keep their keys); undefined for a new recce. */
    ownRecceId?: string,
  ): Promise<PreparedRecce> {
    const posmTypes = await this.assertPosmTypesInTenant(clientId, lines.map((l) => l.posmTypeId));
    const typeById = new Map(posmTypes.map((p) => [p.id, p]));

    // GSB GATE: an element flagged `isGsb=true` may be recced ONLY at an outlet whose master record is
    // approved for GSB (Site.gsbAllowed === true). Keyed on the explicit PosmType.isGsb flag (replaces
    // the former hardcoded code==='GSB' rule). Enforced here, the shared choke-point for EVERY submit
    // lane — APP create, MANUAL create, AND resubmit (a resubmit may now change the element, so its
    // chosen element must pass the gate against the outlet's current gsbAllowed exactly like a fresh
    // entry) — and BEFORE any media/fence/hash/DB write. A provisional manual walk-in outlet has
    // gsbAllowed=false by default, so GSB is correctly blocked there until HO finalises + approves it.
    const hasGsb = posmTypes.some((p) => p.isGsb === true);
    if (hasGsb && site.gsbAllowed !== true) {
      throw new BadRequestException('You can only recce the GSB element at outlets approved for GSB.');
    }

    // MEASUREMENT + MAX-AREA cap (per element type), enforced before any media/fence/hash/DB write:
    //   - DIMENSION element: a numeric width + height (and unit) are REQUIRED (today's behaviour); if the
    //     type has a maxAreaSqFt cap, width*height (sq ft) must be ≤ it, else reject.
    //   - UNIT element: NO dimensions — any supplied W×H is IGNORED and the line is stored with null
    //     dimensions (handled in the posmCreate mapping below).
    for (const l of lines) {
      const pt = typeById.get(l.posmTypeId);
      if (!pt || pt.measurement === 'UNIT') continue; // UNIT → no dimension rule / cap
      const d = l.dimensions;
      if (
        !d ||
        typeof d.width !== 'number' ||
        typeof d.height !== 'number' ||
        !Number.isFinite(d.width) ||
        !Number.isFinite(d.height) ||
        d.width <= 0 ||
        d.height <= 0 ||
        !d.unit
      ) {
        throw new BadRequestException('Width and height are required for this element.');
      }
      // Max-area cap: applies to every lane (a resubmit may now edit the dimensions, so they are
      // re-validated like a fresh entry). Compared in sq ft after normalising the recorded unit so a
      // cm/mm entry can't bypass the cap.
      if (pt.maxAreaSqFt != null) {
        const factor = AREA_UNIT_TO_FT[d.unit.trim().toLowerCase()];
        if (factor == null) {
          throw new BadRequestException(`Unsupported dimension unit "${d.unit}" for this element.`);
        }
        const areaSqFt = d.width * factor * (d.height * factor);
        if (areaSqFt > pt.maxAreaSqFt) {
          throw new BadRequestException(
            `Element exceeds the maximum size (${pt.maxAreaSqFt} sq ft) for this element type.`,
          );
        }
      }
    }

    // Media keys must belong to THIS tenant's media folder (key-ownership guard), AND no two POSM
    // lines in this ONE submission may reuse the same photo (parity with the installation lane's
    // in-submission dedup): a single storefront photo cannot legitimately stand in for two distinct
    // POSM slots. Caught here, before any write/fence/hash work, so the reuse never touches the DB.
    const seenKeys = new Set<string>();
    for (const l of lines) {
      const { key } = readMediaValue(l.photo);
      if (!key || !key.startsWith(`posm-media/${clientId}/`)) {
        throw new BadRequestException('A photo key does not belong to this tenant.');
      }
      if (seenKeys.has(key)) {
        throw new BadRequestException(
          'The same photo is used on more than one Element line — capture a distinct photo per Element.',
        );
      }
      seenKeys.add(key);
    }

    // PHOTO-CLAIM guard: a key already attached to ANOTHER recce (any vendor/outlet, incl. this
    // vendor's other outlets) or to any installation is refused (400 naming the line). A resubmit
    // passes its own recce id, so re-using its OWN photos stays allowed. Before any fence/hash/write.
    const lineKeys = lines.map((l) => readMediaValue(l.photo).key as string);
    assertNoClaimedPhotos(lineKeys, await this.media.findClaimedPhotoKeys(clientId, lineKeys, { ownRecceId }));

    // Per-tenant fence policy (settings-backed).
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { settings: true },
    });
    const config = readPosmCaptureConfig(client?.settings);
    const accuracyCapMeters = readGpsAccuracyCapMeters(client?.settings);
    const reference =
      site.lat != null && site.lng != null ? { lat: Number(site.lat), lng: Number(site.lng) } : null;

    const photos = lines.map((l) => ({ geo: readMediaValue(l.photo).geo }));
    const agg = aggregatePhotoFence(photos, reference, config.geoFence.radiusMeters, {
      accuracyCapMeters,
    });
    // B1 fail-CLOSED: when the fence is enabled AND the site has a reference, ANY fence-required
    // photo that is OUTSIDE **or** unverifiable (missing / invalid / over-accuracy-cap fix) is a
    // HARD 403 — an unverifiable fix no longer falls through as a soft null. `anyOutside` /
    // `anyUnverifiable` are only ever set when a reference exists, so the fence-disabled and
    // no-site-reference cases stay soft flags (geoFenceOk on the row).
    if (config.geoFence.enabled && (agg.anyOutside || agg.anyUnverifiable)) {
      throw new ForbiddenException(
        agg.anyOutside
          ? 'A photo was captured outside the outlet geo-fence. Re-capture at the outlet.'
          : 'A photo has no verifiable in-fence GPS fix (missing, invalid, or low-accuracy). Re-capture at the outlet with location enabled.',
      );
    }

    // Content hashes for the cross-submission duplicate flag (best-effort: a missing object
    // simply contributes no hash rather than failing the submission). The SAME fetched bytes
    // drive each POSM line's stored per-photo capture-quality flags (blur/lowLight/overexposed
    // from the decoded pixels + lowAccuracy from that photo's own geo fix) — no double-fetch.
    // `duplicate` is dropped here: the recce keeps its submission-level duplicate flag (recorded
    // via recordImageHashes / recceDuplicate), so per-POSM stays byte-quality + geo-accuracy only.
    // Order is preserved so `qualityFlags[i]` maps to `lines[i]` (and thus `posmCreate[i]`).
    const hashes: string[] = [];
    const qualityFlags: Prisma.InputJsonValue[] = [];
    for (const l of lines) {
      const { key, geo } = readMediaValue(l.photo);
      const bytes = await this.integrity.fetchImageBytes(key);
      if (bytes) hashes.push(this.integrity.hash(bytes));
      const qf = await this.integrity.qualityFlags(bytes, {
        duplicate: false,
        accuracy: geo?.accuracy,
      });
      qualityFlags.push({
        blur: qf.blur,
        blank: qf.blank,
        lowLight: qf.lowLight,
        overexposed: qf.overexposed,
        lowAccuracy: qf.lowAccuracy,
      });
    }

    const capturedAt =
      agg.worst?.capturedAt && !Number.isNaN(Date.parse(agg.worst.capturedAt))
        ? new Date(agg.worst.capturedAt)
        : null;

    return {
      geo: {
        captureLat: agg.worst?.lat ?? null,
        captureLng: agg.worst?.lng ?? null,
        captureAccuracy: agg.worst?.accuracy ?? null,
        distanceMeters: agg.worst?.distanceMeters ?? null,
        geoFenceOk: agg.geoFenceOk,
        capturedAt,
      },
      posmCreate: lines.map((l, i) => {
        // UNIT element → store JSON null (no dimensions); DIMENSION → store the entered {width,height,unit}.
        const isUnit = typeById.get(l.posmTypeId)?.measurement === 'UNIT';
        return {
          slotNo: i + 1,
          posmTypeId: l.posmTypeId,
          dimensions: isUnit ? Prisma.JsonNull : this.dimensionsJson(l.dimensions!),
          photo: this.photoJson(l.photo),
          markup: l.markup ? (toJson(l.markup) as Prisma.InputJsonValue) : Prisma.JsonNull,
          qualityFlags: qualityFlags[i],
        };
      }),
      hashes,
    };
  }

  /** The base `where` a vendor caller is confined to, or null = FAIL-CLOSED (match nothing). */
  private scopeWhere(user: JwtPayload): Prisma.RecceWhereInput | null {
    const where: Prisma.RecceWhereInput = {};
    const scope = tenantScope(user);
    if (scope !== undefined) where.clientId = scope;

    if (user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO') {
      const v = vendorScope(user);
      if (!v) return null; // a vendor role must NEVER read unscoped
      where.site = { vendorId: v };
    }
    return where;
  }

  /** Load a site the caller's vendor services AND that is ACTIVE (fail-closed → 404 / 400). */
  private async loadOwnedActiveSite(user: JwtPayload, siteId: string) {
    const v = vendorScope(user);
    if ((user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO') && !v) {
      throw new NotFoundException('Outlet not found');
    }
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, clientId: user.clientId, ...(v ? { vendorId: v } : {}) },
    });
    if (!site) throw new NotFoundException('Outlet not found');
    if (site.status !== 'ACTIVE') throw new BadRequestException('Outlet is not active');
    return site;
  }

  private assertMaxTwo(lines: unknown[]) {
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 2) {
      throw new BadRequestException('A recce must have 1 or 2 Element lines.');
    }
  }

  /**
   * Resubmit element-COUNT lock: a re-captured recce must carry the SAME NUMBER of element lines as
   * the original (one card per flagged element) — so an element can never be silently dropped or an
   * extra one added on re-capture. The element TYPE and DIMENSIONS are now EDITABLE on resubmit (the
   * rep fixes what the reviewer flagged), re-validated like a fresh entry by prepare() (tenant
   * membership, GSB gate, measurement + max-area cap); only the count is pinned here.
   */
  private assertResubmitSameCount(
    original: { id: string }[],
    incoming: ReccePosmLineDto[],
  ) {
    if (original.length !== incoming.length) {
      throw new BadRequestException(
        `Resubmission must re-capture the same number of elements as the original recce (${original.length}).`,
      );
    }
  }

  private async assertPosmTypesInTenant(clientId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const found = await this.prisma.posmType.findMany({
      where: { clientId, id: { in: unique } },
      // isGsb / measurement / maxAreaSqFt drive the element-type config enforced in prepare():
      // the GSB gate, the DIMENSION-vs-UNIT dimension rule, and the max-area cap.
      select: { id: true, code: true, isActive: true, isGsb: true, measurement: true, maxAreaSqFt: true },
    });
    const byId = new Map(found.map((p) => [p.id, p]));
    for (const id of unique) {
      const p = byId.get(id);
      if (!p) throw new BadRequestException('A posmTypeId is not an Element type in this tenant.');
      if (!p.isActive) throw new BadRequestException('A referenced Element type is inactive.');
    }
    return found;
  }

  private detailInclude() {
    return {
      site: { select: { id: true, code: true, name: true, town: true, lat: true, lng: true } },
      submittedBy: { select: { id: true, name: true } },
      posms: {
        orderBy: { slotNo: 'asc' as const },
        include: { posmType: { select: { id: true, code: true, name: true } } },
      },
    };
  }

  /** Shape a recce (with includes) into the API response, resolving media view-paths. */
  private present(
    r: {
      id: string; status: RecceStatus; recceMode: RecceMode; version: number;
      observedOutletName: string | null;
      captureLat: Prisma.Decimal | null; captureLng: Prisma.Decimal | null; captureAccuracy: number | null;
      distanceMeters: Prisma.Decimal | null; geoFenceOk: boolean | null;
      capturedAt: Date | null; receivedAt: Date;
      rejectionReasonCode: unknown; rejectionReason: string | null;
      hoReviewStatus: HoReviewStatus; hoRejectionReasonCode: unknown; hoRejectionReason: string | null;
      site: { id: string; code: string; name: string; town: string | null; lat: Prisma.Decimal | null; lng: Prisma.Decimal | null };
      submittedBy: { id: string; name: string };
      posms: { id: string; slotNo: number; posmTypeId: string; dimensions: unknown; photo: unknown; markup: unknown; qualityFlags: unknown; posmType: { id: string; code: string; name: string } }[];
    },
    flags: { duplicate?: boolean } = {},
  ) {
    // Recce reviewer flags (B5/B6/B8). The Recce row has no qualityFlags column, so these are
    // COMPUTED from stored signals and surfaced on the response `integrity` block:
    //   - lowAccuracy: the stored representative fix's accuracy is worse than the cap (B8);
    //   - clockSkew:   client shutter time vs. server receive time differ by > 10 min (B6);
    //   - duplicate:   a recorded photo hash reused across submissions (B8), resolved by the
    //                  caller (submit → recordImageHashes dupHashes; get → recceDuplicate()).
    const qualityFlags = {
      lowAccuracy: this.integrity.isLowAccuracy(r.captureAccuracy),
      clockSkew: this.integrity.isClockSkewed(r.capturedAt, r.receivedAt),
      duplicate: flags.duplicate ?? false,
    };
    return {
      id: r.id,
      status: r.status,
      // APP vs MANUAL — the FE renders the Manual badge / entry-path classification off this.
      recceMode: r.recceMode,
      version: r.version,
      site: {
        id: r.site.id, code: r.site.code, name: r.site.name, town: r.site.town,
        lat: this.dec(r.site.lat), lng: this.dec(r.site.lng),
      },
      // The rep's as-observed outlet name (null when not captured → reviewers fall back to site.name).
      observedOutletName: r.observedOutletName ?? null,
      submittedBy: r.submittedBy,
      integrity: {
        geoFenceOk: r.geoFenceOk,
        distanceMeters: this.dec(r.distanceMeters),
        captureAccuracy: r.captureAccuracy,
        captureLat: this.dec(r.captureLat),
        captureLng: this.dec(r.captureLng),
        qualityFlags,
      },
      capturedAt: r.capturedAt,
      receivedAt: r.receivedAt,
      rejectionReasonCode: r.rejectionReasonCode ?? null,
      rejectionReason: r.rejectionReason ?? null,
      // HO review stage surfaced for the field app's re-recce banner + install gating.
      hoReviewStatus: r.hoReviewStatus,
      hoRejectionReasonCode: r.hoRejectionReasonCode ?? null,
      hoRejectionReason: r.hoRejectionReason ?? null,
      // D6 (RECCE semantics): true ONLY when THIS is the ASM-rejected APP recce — terminal, no
      // re-capture ("Rejected by ASM (final)"). A manual recce at the same outlet → false.
      asmRejectedFinal: isAsmRejected(r),
      posms: r.posms.map((p) => ({
        id: p.id,
        slotNo: p.slotNo,
        posmType: p.posmType,
        dimensions: p.dimensions,
        photo: this.mediaRef(p.photo),
        markup: p.markup ?? null,
        // Per-POSM stored capture-quality flags (blur/lowLight/overexposed/lowAccuracy), or null
        // for a legacy row captured before this column existed. This is ADDITIVE — the recce-level
        // `integrity.qualityFlags` block (lowAccuracy/clockSkew/duplicate) above is unchanged.
        qualityFlags: p.qualityFlags ?? null,
      })),
    };
  }

  /** A stored MediaValue → a render-ready {key, viewPath, geo}. */
  private mediaRef(photo: unknown): MediaRef | null {
    const { key, geo } = readMediaValue(photo);
    if (!key) return null;
    return {
      key,
      viewPath: `/v1/media/view?key=${encodeURIComponent(key)}`,
      geo: geo ? { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy } : null,
    };
  }

  private dimensionsJson(d: { width: number; height: number; unit: string }): Prisma.InputJsonValue {
    return { width: d.width, height: d.height, unit: d.unit };
  }

  private photoJson(photo: { key: string; geo?: unknown }): Prisma.InputJsonValue {
    const { key, geo } = readMediaValue(photo);
    return geo ? { key, geo: toJson(geo) } : { key };
  }

  private dec(v: Prisma.Decimal | null): number | null {
    return v != null ? Number(v) : null;
  }
}
