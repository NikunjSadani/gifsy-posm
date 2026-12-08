import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as XLSX from 'xlsx';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { stateKey, stateLabel } from '../common/state-key';
import { formatRupees, MAX_RATE_RUPEES, paiseToNumber, parseRupeesToPaise } from '../common/money';
import { aoaToSheetSafe } from '../common/xlsx';
import { isUniqueViolation } from '../common/outlet-code';
import { cuid } from '../common/cuid';
import { unitForMeasurement, type RateUnit } from '../payments/element-cost';
import { attributedVendorIdOf, attributedVendorWhere } from '../payments/element-cost.loader';
import { ApproveItemDto, ListElementRatesDto, UpsertElementRateDto } from './dto/element-rate.dto';
import {
  MAX_RATE_SHEET_EXTENT_ROWS,
  MAX_RATE_UPLOAD_ROWS,
  RATE_UPLOAD_ERROR_HEADERS,
  RATE_UPLOAD_HEADERS,
  RATE_UPLOAD_REQUIRED_HEADERS,
  RATE_UPLOAD_SUCCESS_HEADERS,
} from './element-rates.constants';

/** Relations every rate response carries (names for the table + history drawer). */
const RATE_INCLUDE = {
  vendor: { select: { code: true, name: true } },
  posmType: { select: { code: true, name: true, measurement: true } },
  submittedBy: { select: { name: true } },
  approvedBy: { select: { name: true } },
  updatedBy: { select: { name: true } },
} satisfies Prisma.ElementRateInclude;

type RateWithRelations = Prisma.ElementRateGetPayload<{ include: typeof RATE_INCLUDE }>;

/**
 * One rate as the API returns it. Money is integer PAISE (JSON numbers); `state` is the label as first
 * entered, `stateKey` the normalised match key. `draftPaise` = the auditor's working amount;
 * `approvedPaise` = the amount IN FORCE (null = never approved) — costs/payments use only that.
 * `hasPendingChange` = the draft differs from the amount in force (e.g. after an unlock + edit).
 */
export interface ElementRateDto {
  id: string;
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  state: string;
  stateKey: string;
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  /** The element type's CURRENT measurement (DIMENSION | UNIT). */
  measurement: string;
  /** The DRAFT's unit: SQFT (₹ per sq ft) | PIECE (₹ per piece). */
  unit: RateUnit;
  /** The unit the amount IN FORCE was approved in (null = never approved). Costs use this, never `unit`. */
  approvedUnit: RateUnit | null;
  draftPaise: number | null;
  approvedPaise: number | null;
  approvedVersion: number;
  status: 'DRAFT' | 'SUBMITTED' | 'APPROVED';
  hasPendingChange: boolean;
  submittedAt: Date | null;
  submittedByName: string | null;
  approvedAt: Date | null;
  approvedByName: string | null;
  updatedAt: Date;
  updatedByName: string | null;
  createdAt: Date;
}

/** One rate-history row (`GET /element-rates/:id/history`). */
export interface ElementRateEventDto {
  id: string;
  action: 'CREATED' | 'EDITED' | 'SUBMITTED' | 'APPROVED' | 'SENT_BACK' | 'UNLOCKED' | 'UPLOADED';
  fromPaise: number | null;
  toPaise: number | null;
  reason: string | null;
  actorId: string;
  actorName: string;
  actorRole: string;
  createdAt: Date;
}

/** Bulk submit / approve result: what moved, and every id that didn't with the reason (never silent). */
export interface ElementRateBulkResult {
  succeeded: ElementRateDto[];
  failed: { id: string; error: string }[];
}

/** Excel upload result (same shape family as the user bulk upload). */
export interface ElementRateUploadResult {
  batchId: string;
  rowCount: number;
  successCount: number;
  errorCount: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Rows saved but whose state matches no outlet of that vendor (likely a typo) — listed in the success file. */
  warningCount: number;
  errorFileBase64: string | null;
  successFileBase64: string | null;
}

const toNum = (p: bigint | null): number | null => (p == null ? null : paiseToNumber(p));

/** Unit aliases accepted in the upload's `unit` column (compared lower-case with spaces/dots removed). */
const SQFT_ALIASES = new Set(['sqft', 'sqfeet', 'squarefeet', 'squarefoot', 'persqft', 'sft', 'sq']);
const PIECE_ALIASES = new Set(['piece', 'pieces', 'perpiece', 'pc', 'pcs', 'unit', 'units', 'each', 'nos']);
function parseUnit(raw: string): RateUnit | 'BLANK' | null {
  const k = raw.toLowerCase().replace(/[\s.]/g, '').replace(/^₹?\/?/, '');
  if (!k) return 'BLANK';
  if (SQFT_ALIASES.has(k)) return 'SQFT';
  if (PIECE_ALIASES.has(k)) return 'PIECE';
  return null;
}
const unitWords = (u: RateUnit) => (u === 'SQFT' ? 'sqft' : 'piece');

/**
 * Element rates (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §3–5) — per VENDOR × STATE × ELEMENT TYPE.
 *
 * State machine (every transition is a status-GUARDED write — a lost race is a 409 — plus an
 * ElementRateEvent row, in one transaction):
 *   (none) ──PUT (AUDITOR)──▶ DRAFT ──submit (AUDITOR)──▶ SUBMITTED ──approve (HO)──▶ APPROVED (locked)
 *                               ▲   ◀──send-back (HO, reason)──┘                         │
 *                               └──────────────unlock (HO, reason)──────────────────────┘
 * The last APPROVED amount stays in force through unlock / edit / re-submit until the next approval.
 *
 * Roles (strict, on top of the controller @Roles): entering / editing / submitting / uploading is
 * AUDITOR + AUDITOR_ADMIN only (owner rule 10, multi-auditor plan); approving / sending back / unlocking is HO-only (CLIENT_ADMIN / GIFSY_ADMIN). The
 * service re-checks the role itself because GIFSY_ADMIN passes every @Roles check — without this a
 * platform operator could both enter AND approve the same rate (maker = checker on a money path).
 *
 * Tenancy: every read/write is pinned to the caller's clientId; an un-assumed GIFSY_ADMIN (no tenant
 * context) is refused with a 400; a cross-tenant id is a 404.
 */
@Injectable()
export class ElementRatesService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Guards ─────────────────────────────────────────────────────────────────────

  private tenant(user: JwtPayload): string {
    if (platformWide(user)) {
      throw new BadRequestException('Assume a tenant before working with element rates.');
    }
    return user.clientId;
  }

  /** Rate MAKERS: an AUDITOR or the AUDITOR_ADMIN (multi-auditor plan, owner rule 10). Never HO / GIFSY. */
  private assertAuditor(user: JwtPayload): void {
    if (user.role !== 'AUDITOR' && user.role !== 'AUDITOR_ADMIN') {
      throw new ForbiddenException('Only an auditor or Auditor Admin can enter, edit, submit or upload element rates.');
    }
  }

  private assertHo(user: JwtPayload): void {
    if (user.role !== 'CLIENT_ADMIN' && user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException('Only an HO admin can approve, send back or unlock element rates.');
    }
  }

  private lockedMessage(status: string): string {
    return status === 'SUBMITTED'
      ? 'This rate is waiting for HO approval and can’t be edited. Ask HO to send it back.'
      : 'This rate is approved and locked. Ask HO to unlock it before editing.';
  }

  private reasonOrThrow(reason: string | undefined): string {
    const r = (reason ?? '').trim();
    if (!r) throw new BadRequestException('A reason is required.');
    if (r.length > 500) throw new BadRequestException('The reason must be at most 500 characters.');
    return r;
  }

  // ── Reads ──────────────────────────────────────────────────────────────────────

  toDto(r: RateWithRelations): ElementRateDto {
    return {
      id: r.id,
      vendorId: r.vendorId,
      vendorCode: r.vendor.code,
      vendorName: r.vendor.name,
      state: r.stateLabel,
      stateKey: r.stateKey,
      posmTypeId: r.posmTypeId,
      elementCode: r.posmType.code,
      elementName: r.posmType.name,
      measurement: r.posmType.measurement,
      unit: r.unit as RateUnit,
      approvedUnit: (r.approvedUnit as RateUnit | null) ?? null,
      draftPaise: toNum(r.draftPaise),
      approvedPaise: toNum(r.approvedPaise),
      approvedVersion: r.approvedVersion,
      status: r.status,
      hasPendingChange: r.draftPaise !== r.approvedPaise || r.unit !== r.approvedUnit,
      submittedAt: r.submittedAt,
      submittedByName: r.submittedBy?.name ?? null,
      approvedAt: r.approvedAt,
      approvedByName: r.approvedBy?.name ?? null,
      updatedAt: r.updatedAt,
      updatedByName: r.updatedBy?.name ?? null,
      createdAt: r.createdAt,
    };
  }

  /** GET /element-rates — the tenant's rates (vendor code → state → element code). */
  async list(user: JwtPayload, q: ListElementRatesDto): Promise<{ rates: ElementRateDto[] }> {
    const clientId = this.tenant(user);
    const where: Prisma.ElementRateWhereInput = { clientId };
    if (q.vendorId) where.vendorId = q.vendorId;
    if (q.posmTypeId) where.posmTypeId = q.posmTypeId;
    if (q.status) where.status = q.status;
    if (q.state !== undefined && stateKey(q.state)) where.stateKey = stateKey(q.state);
    const rates = await this.prisma.elementRate.findMany({
      where,
      include: RATE_INCLUDE,
      orderBy: [{ vendor: { code: 'asc' } }, { stateKey: 'asc' }, { posmType: { code: 'asc' } }],
    });
    return { rates: rates.map((r) => this.toDto(r)) };
  }

  /**
   * GET /element-rates/vendors — the vendor picker for the Rates screens (the auditor can't call the
   * admin-only GET /vendors). ACTIVE vendors, plus any INACTIVE vendor that already has a rate (so its
   * rates stay readable/editable), flagged `isActive: false`. Sorted by name. Tenant-pinned.
   */
  async vendors(user: JwtPayload): Promise<{ vendors: { id: string; code: string; name: string; isActive: boolean }[] }> {
    const clientId = this.tenant(user);
    const vendors = await this.prisma.vendor.findMany({
      where: { clientId, OR: [{ isActive: true }, { elementRates: { some: {} } }] },
      select: { id: true, code: true, name: true, isActive: true },
      orderBy: [{ name: 'asc' }, { code: 'asc' }],
    });
    return { vendors };
  }

  private async findScoped(clientId: string, id: string): Promise<RateWithRelations> {
    const rate = await this.prisma.elementRate.findFirst({ where: { id, clientId }, include: RATE_INCLUDE });
    if (!rate) throw new NotFoundException('Rate not found');
    return rate;
  }

  /** GET /element-rates/:id/history — every transition, oldest first. */
  async history(user: JwtPayload, id: string): Promise<{ rate: ElementRateDto; events: ElementRateEventDto[] }> {
    const clientId = this.tenant(user);
    const rate = await this.findScoped(clientId, id);
    const events = await this.prisma.elementRateEvent.findMany({
      where: { rateId: id, clientId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { actor: { select: { name: true, role: true } } },
    });
    return {
      rate: this.toDto(rate),
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        fromPaise: toNum(e.fromPaise),
        toPaise: toNum(e.toPaise),
        reason: e.reason,
        actorId: e.actorId,
        actorName: e.actor.name,
        actorRole: e.actor.role,
        createdAt: e.createdAt,
      })),
    };
  }

  /**
   * A soft warning (never a block) for a rate whose state matches NO outlet the vendor could be paid
   * for — almost always a typo. "Known" states for a vendor = the states of outlets whose
   * installations are ATTRIBUTED to it (the same rule as costing: installation's frozen vendor →
   * submitter's vendor → outlet vendor) PLUS the outlets it currently services (so a vendor with no
   * installation yet isn't warned on every rate). Returns the `vendorId|stateKey` pairs to warn on.
   */
  private async stateWarnings(clientId: string, pairs: { vendorId: string; stateKey: string }[]): Promise<Set<string>> {
    const vendorIds = [...new Set(pairs.map((p) => p.vendorId))];
    if (vendorIds.length === 0) return new Set();
    const [serviced, installed] = await Promise.all([
      this.prisma.site.findMany({
        where: { clientId, vendorId: { in: vendorIds }, state: { not: null } },
        select: { vendorId: true, state: true },
        distinct: ['vendorId', 'state'],
      }),
      this.prisma.installation.findMany({
        where: { clientId, site: { state: { not: null } }, ...attributedVendorWhere(vendorIds) },
        select: { vendorId: true, submittedBy: { select: { vendorId: true } }, site: { select: { vendorId: true, state: true } } },
      }),
    ]);
    const known = new Set(serviced.map((s) => `${s.vendorId}|${stateKey(s.state)}`));
    for (const i of installed) known.add(`${attributedVendorIdOf(i)}|${stateKey(i.site?.state)}`);
    return new Set(pairs.map((p) => `${p.vendorId}|${p.stateKey}`).filter((k) => !known.has(k)));
  }

  /** Central AuditLog row for a rate transition (written inside the transition's transaction). */
  private auditRate(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    action: 'CREATE' | 'UPDATE' | 'APPROVE' | 'REJECT',
    event: string,
    rateId: string,
    values: Record<string, unknown>,
  ) {
    return tx.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType: 'ELEMENT_RATE',
        entityId: rateId,
        newValues: JSON.parse(JSON.stringify(values, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Prisma.InputJsonValue,
        metadata: { clientId: user.clientId, event } as Prisma.InputJsonValue,
      },
    });
  }

  private stateWarningText(vendorCode: string, state: string): string {
    return `No outlet of vendor ${vendorCode} has the state "${state}" — check the spelling (a rate only applies where the outlet's state matches).`;
  }

  // ── Auditor: enter / edit / submit ─────────────────────────────────────────────

  /**
   * PUT /element-rates — create the DRAFT for vendor × state × element, or edit an existing DRAFT.
   * 409 when the rate is SUBMITTED (waiting for HO) or APPROVED (locked). Re-sending the same amount is
   * a no-op (no event). Returns the rate + an optional state-typo `warning`.
   */
  async upsertDraft(user: JwtPayload, dto: UpsertElementRateDto): Promise<{ rate: ElementRateDto; warning: string | null }> {
    this.assertAuditor(user);
    const clientId = this.tenant(user);
    const key = stateKey(dto.state);
    if (!key) throw new BadRequestException('State is required.');
    if (stateLabel(dto.state).length > 100) throw new BadRequestException('State must be at most 100 characters.');
    const paise = parseRupeesToPaise(dto.amount);
    if (paise == null) {
      throw new BadRequestException(
        `amount must be greater than 0, with at most 2 decimals, and not more than ${MAX_RATE_RUPEES}.`,
      );
    }
    const [vendor, posmType] = await Promise.all([
      this.prisma.vendor.findFirst({ where: { id: dto.vendorId, clientId }, select: { id: true, code: true, isActive: true } }),
      this.prisma.posmType.findFirst({ where: { id: dto.posmTypeId, clientId }, select: { id: true, code: true, measurement: true, isActive: true } }),
    ]);
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (!posmType) throw new NotFoundException('Element type not found');
    if (vendor.isActive === false) throw new BadRequestException(`Vendor ${vendor.code} is inactive — rates can't be entered for it.`);
    if (posmType.isActive === false) throw new BadRequestException(`Element ${posmType.code} is inactive — rates can't be entered for it.`);
    const unit = unitForMeasurement(posmType.measurement);

    const existing = await this.prisma.elementRate.findUnique({
      where: { clientId_vendorId_stateKey_posmTypeId: { clientId, vendorId: vendor.id, stateKey: key, posmTypeId: posmType.id } },
    });

    let id: string;
    if (!existing) {
      try {
        id = await this.prisma.$transaction(async (tx) => {
          const r = await tx.elementRate.create({
            data: {
              clientId,
              vendorId: vendor.id,
              stateKey: key,
              stateLabel: stateLabel(dto.state),
              posmTypeId: posmType.id,
              unit,
              draftPaise: paise,
              status: 'DRAFT',
              updatedById: user.sub,
            },
          });
          await tx.elementRateEvent.create({
            data: { rateId: r.id, clientId, action: 'CREATED', toPaise: paise, actorId: user.sub },
          });
          await this.auditRate(tx, user, 'CREATE', 'ELEMENT_RATE_DRAFT_CREATED', r.id, {
            vendorId: vendor.id, stateKey: key, posmTypeId: posmType.id, draftPaise: paise, unit,
          });
          return r.id;
        });
      } catch (e) {
        if (isUniqueViolation(e)) {
          throw new ConflictException('This rate was just created by someone else — refresh and edit it.');
        }
        throw e;
      }
    } else {
      if (existing.status !== 'DRAFT') throw new ConflictException(this.lockedMessage(existing.status));
      id = existing.id;
      if (existing.draftPaise !== paise || existing.unit !== unit) {
        await this.prisma.$transaction(async (tx) => {
          const res = await tx.elementRate.updateMany({
            where: { id: existing.id, clientId, status: 'DRAFT' },
            data: { draftPaise: paise, unit, updatedById: user.sub },
          });
          if (res.count === 0) throw new ConflictException('This rate changed meanwhile (submitted or locked) — refresh.');
          await tx.elementRateEvent.create({
            data: { rateId: existing.id, clientId, action: 'EDITED', fromPaise: existing.draftPaise, toPaise: paise, actorId: user.sub },
          });
          await this.auditRate(tx, user, 'UPDATE', 'ELEMENT_RATE_DRAFT_EDITED', existing.id, {
            fromPaise: existing.draftPaise, draftPaise: paise, fromUnit: existing.unit, unit,
          });
        });
      }
    }
    const warn = await this.stateWarnings(clientId, [{ vendorId: vendor.id, stateKey: key }]);
    return {
      rate: this.toDto(await this.findScoped(clientId, id)),
      warning: warn.size > 0 ? this.stateWarningText(vendor.code, stateLabel(dto.state)) : null,
    };
  }

  /** POST /element-rates/:id/submit — DRAFT → SUBMITTED (waiting for HO). */
  async submit(user: JwtPayload, id: string): Promise<{ rate: ElementRateDto }> {
    this.assertAuditor(user);
    const clientId = this.tenant(user);
    return { rate: await this.submitOne(user, clientId, id) };
  }

  private async submitOne(user: JwtPayload, clientId: string, id: string): Promise<ElementRateDto> {
    const rate = await this.findScoped(clientId, id);
    if (rate.status !== 'DRAFT') {
      throw new ConflictException(
        rate.status === 'SUBMITTED' ? 'This rate is already waiting for HO approval.' : 'This rate is approved and locked.',
      );
    }
    if (rate.draftPaise == null) throw new BadRequestException('Enter an amount before submitting.');
    if (rate.unit !== unitForMeasurement(rate.posmType.measurement)) {
      throw new ConflictException(
        `This element is now measured per ${rate.posmType.measurement === 'UNIT' ? 'piece' : 'sq ft'} — re-enter the rate before submitting.`,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.elementRate.updateMany({
        where: { id, clientId, status: 'DRAFT' },
        data: { status: 'SUBMITTED', submittedById: user.sub, submittedAt: new Date() },
      });
      if (res.count === 0) throw new ConflictException('This rate changed meanwhile — refresh.');
      await tx.elementRateEvent.create({
        data: { rateId: id, clientId, action: 'SUBMITTED', fromPaise: rate.approvedPaise, toPaise: rate.draftPaise, actorId: user.sub },
      });
      await this.auditRate(tx, user, 'UPDATE', 'ELEMENT_RATE_SUBMITTED', id, { status: 'SUBMITTED', draftPaise: rate.draftPaise, unit: rate.unit });
    });
    return this.toDto(await this.findScoped(clientId, id));
  }

  /** POST /element-rates/submit {ids} — bulk submit; per-rate outcome. */
  async bulkSubmit(user: JwtPayload, ids: string[]): Promise<ElementRateBulkResult> {
    this.assertAuditor(user);
    const clientId = this.tenant(user);
    return this.bulk(ids, (id) => this.submitOne(user, clientId, id));
  }

  // ── HO: approve / send back / unlock ───────────────────────────────────────────

  /**
   * POST /element-rates/:id/approve {expectedDraftPaise} — SUBMITTED → APPROVED: approvedPaise := draft,
   * approvedUnit := draft unit, version + 1. "Approve what you saw": `expectedDraftPaise` must equal the
   * draft amount now, else 409 (nothing changes).
   */
  async approve(user: JwtPayload, id: string, expectedDraftPaise: number): Promise<{ rate: ElementRateDto }> {
    this.assertHo(user);
    const clientId = this.tenant(user);
    return { rate: await this.approveOne(user, clientId, id, expectedDraftPaise) };
  }

  private async approveOne(user: JwtPayload, clientId: string, id: string, expectedDraftPaise: number): Promise<ElementRateDto> {
    const rate = await this.findScoped(clientId, id);
    // Status FIRST so the error states the real reason (e.g. "already approved"), then the amount.
    if (rate.status !== 'SUBMITTED') {
      throw new ConflictException(
        rate.status === 'APPROVED' ? 'This rate is already approved.' : 'Only a rate waiting for HO approval can be approved.',
      );
    }
    if (!Number.isSafeInteger(expectedDraftPaise) || rate.draftPaise !== BigInt(expectedDraftPaise)) {
      throw new ConflictException(
        `The amount changed since you viewed it (it is now ${rate.draftPaise == null ? 'blank' : formatRupees(rate.draftPaise)}) — refresh and review before approving.`,
      );
    }
    if (rate.draftPaise == null) throw new ConflictException('This rate has no amount — send it back.');
    if (rate.unit !== unitForMeasurement(rate.posmType.measurement)) {
      throw new ConflictException(
        'The element type’s measurement changed after this rate was entered — send it back so the auditor re-enters it.',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.elementRate.updateMany({
        where: { id, clientId, status: 'SUBMITTED', draftPaise: rate.draftPaise },
        data: {
          status: 'APPROVED',
          approvedPaise: rate.draftPaise,
          approvedUnit: rate.unit,
          approvedVersion: { increment: 1 },
          approvedById: user.sub,
          approvedAt: new Date(),
        },
      });
      if (res.count === 0) throw new ConflictException('This rate changed meanwhile — refresh.');
      await tx.elementRateEvent.create({
        data: { rateId: id, clientId, action: 'APPROVED', fromPaise: rate.approvedPaise, toPaise: rate.draftPaise, actorId: user.sub },
      });
      await this.auditRate(tx, user, 'APPROVE', 'ELEMENT_RATE_APPROVED', id, {
        approvedPaise: rate.draftPaise, approvedUnit: rate.unit, approvedVersion: rate.approvedVersion + 1, previousApprovedPaise: rate.approvedPaise,
      });
    });
    return this.toDto(await this.findScoped(clientId, id));
  }

  /** POST /element-rates/approve {items: [{id, expectedDraftPaise}]} — bulk approve; per-rate outcome. */
  async bulkApprove(user: JwtPayload, items: ApproveItemDto[]): Promise<ElementRateBulkResult> {
    this.assertHo(user);
    const clientId = this.tenant(user);
    const expected = new Map<string, number>();
    const dupes = new Set<string>();
    for (const it of items) {
      if (expected.has(it.id) && expected.get(it.id) !== it.expectedDraftPaise) dupes.add(it.id);
      expected.set(it.id, it.expectedDraftPaise);
    }
    const out = await this.bulk([...expected.keys()].filter((id) => !dupes.has(id)), (id) =>
      this.approveOne(user, clientId, id, expected.get(id)!),
    );
    for (const id of dupes) out.failed.push({ id, error: 'Listed twice with different amounts — nothing approved for it.' });
    return out;
  }

  /** POST /element-rates/:id/send-back {reason} — SUBMITTED → DRAFT (the auditor can edit again). */
  async sendBack(user: JwtPayload, id: string, reason: string): Promise<{ rate: ElementRateDto }> {
    this.assertHo(user);
    const clientId = this.tenant(user);
    const why = this.reasonOrThrow(reason);
    const rate = await this.findScoped(clientId, id);
    if (rate.status !== 'SUBMITTED') throw new ConflictException('Only a rate waiting for HO approval can be sent back.');
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.elementRate.updateMany({
        where: { id, clientId, status: 'SUBMITTED' },
        data: { status: 'DRAFT', submittedById: null, submittedAt: null },
      });
      if (res.count === 0) throw new ConflictException('This rate changed meanwhile — refresh.');
      await tx.elementRateEvent.create({
        data: { rateId: id, clientId, action: 'SENT_BACK', fromPaise: rate.draftPaise, toPaise: rate.draftPaise, reason: why, actorId: user.sub },
      });
      await this.auditRate(tx, user, 'REJECT', 'ELEMENT_RATE_SENT_BACK', id, { status: 'DRAFT', draftPaise: rate.draftPaise, reason: why });
    });
    return { rate: this.toDto(await this.findScoped(clientId, id)) };
  }

  /**
   * POST /element-rates/:id/unlock {reason} — APPROVED → DRAFT. The approved amount (+ version) is
   * KEPT and stays in force for costs and payments until a new amount is approved.
   */
  async unlock(user: JwtPayload, id: string, reason: string): Promise<{ rate: ElementRateDto }> {
    this.assertHo(user);
    const clientId = this.tenant(user);
    const why = this.reasonOrThrow(reason);
    const rate = await this.findScoped(clientId, id);
    if (rate.status !== 'APPROVED') throw new ConflictException('Only an approved (locked) rate can be unlocked.');
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.elementRate.updateMany({
        where: { id, clientId, status: 'APPROVED' },
        data: { status: 'DRAFT', submittedById: null, submittedAt: null },
      });
      if (res.count === 0) throw new ConflictException('This rate changed meanwhile — refresh.');
      await tx.elementRateEvent.create({
        data: { rateId: id, clientId, action: 'UNLOCKED', fromPaise: rate.approvedPaise, toPaise: rate.draftPaise, reason: why, actorId: user.sub },
      });
      await this.auditRate(tx, user, 'UPDATE', 'ELEMENT_RATE_UNLOCKED', id, { status: 'DRAFT', approvedPaise: rate.approvedPaise, reason: why });
    });
    return { rate: this.toDto(await this.findScoped(clientId, id)) };
  }

  private async bulk(ids: string[], one: (id: string) => Promise<ElementRateDto>): Promise<ElementRateBulkResult> {
    const out: ElementRateBulkResult = { succeeded: [], failed: [] };
    for (const id of [...new Set(ids)]) {
      try {
        out.succeeded.push(await one(id));
      } catch (e) {
        if (e instanceof NotFoundException || e instanceof ConflictException || e instanceof BadRequestException) {
          out.failed.push({ id, error: e.message });
        } else {
          throw e;
        }
      }
    }
    return out;
  }

  // ── Excel template + upload (AUDITOR) ──────────────────────────────────────────

  /** GET /element-rates/template.xlsx — header row + a "How to fill" sheet. */
  buildTemplate(): Buffer {
    const headers = [...RATE_UPLOAD_HEADERS];
    const ws = aoaToSheetSafe([headers]);
    ws['!cols'] = headers.map((h) => ({ wch: h.length + 10 }));
    const help = aoaToSheetSafe([
      ['column', 'what to enter'],
      ['vendor_code', 'The vendor code (as in the Vendors master).'],
      ['state', 'The outlet state the rate applies to. Case and extra spaces are ignored.'],
      ['element_code', 'The element code (as in the Elements master).'],
      ['unit', 'Optional. "sqft" for an element measured by size, "piece" for a unit element. Blank = taken from the element.'],
      ['rate', `Rupees per sq ft (or per piece). Greater than 0, at most 2 decimals, max ${MAX_RATE_RUPEES}.`],
      ['', 'Each row creates or updates a DRAFT rate. Rates waiting for HO approval or approved (locked) are not changed — they are listed in the error file.'],
    ]);
    help['!cols'] = [{ wch: 14 }, { wch: 110 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rates');
    XLSX.utils.book_append_sheet(wb, help, 'How to fill');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /**
   * POST /element-rates/upload — every valid row creates / overwrites a DRAFT (event UPLOADED). Row
   * errors (unknown vendor / element, blank state, bad rate or unit, duplicates in the file, LOCKED
   * rates) never abort the file: they are returned in `errorFileBase64` with a reason per row. The
   * valid rows + an IMPORT audit row are saved in ONE all-or-nothing transaction.
   */
  async upload(user: JwtPayload, file: Express.Multer.File | undefined): Promise<ElementRateUploadResult> {
    this.assertAuditor(user);
    const clientId = this.tenant(user);
    if (!file) throw new BadRequestException('No file provided. Attach an .xlsx file with the field name "file".');
    const ext = (file.originalname.split('.').pop() ?? '').toLowerCase();
    if (ext !== 'xlsx') {
      throw new BadRequestException('Invalid file type. Please upload an .xlsx file using the downloaded template.');
    }
    let wb: XLSX.WorkBook;
    try {
      // The file itself is capped at 5 MB (multer), which bounds parsing; the row cap is applied to the
      // ACTUAL data rows below (formatted-but-empty rows in the sheet's extent never count).
      wb = XLSX.read(file.buffer, { type: 'buffer', cellDates: false });
    } catch {
      throw new BadRequestException('Could not read the Excel file. Please use the template.');
    }
    const sheetName = wb.SheetNames[0];
    if (!sheetName) throw new BadRequestException('The Excel file appears to be empty.');
    const ref = wb.Sheets[sheetName]['!ref'] as string | undefined;
    if (ref) {
      // HARD safety cap on the sheet's recorded extent (a sheet "formatted" down to row 1,048,576 is
      // refused rather than walked) — far above any real file, so formatting alone never trips it.
      const range = XLSX.utils.decode_range(ref);
      if (range.e.r - range.s.r > MAX_RATE_SHEET_EXTENT_ROWS) {
        throw new BadRequestException(
          `The sheet spans more than ${MAX_RATE_SHEET_EXTENT_ROWS.toLocaleString('en-IN')} rows — delete the empty formatted rows below your data (or copy the data into a fresh template) and upload again.`,
        );
      }
    }
    // Only rows that hold at least one value are data rows; each keeps its real sheet row (`__rowNum__`).
    const raw = (XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { raw: true, defval: '', blankrows: false }) as Record<string, unknown>[])
      .filter((r) => Object.values(r).some((v) => String(v ?? '').trim() !== ''));
    if (raw.length === 0) throw new BadRequestException('The Excel file has no data rows (only a header row found).');
    const fileKeys = Object.keys(raw[0]).map((k) => k.trim().toLowerCase());
    const missing = RATE_UPLOAD_REQUIRED_HEADERS.filter((h) => !fileKeys.includes(h));
    if (missing.length > 0) {
      throw new BadRequestException(`Missing required columns: ${missing.join(', ')}. Please use the downloaded template.`);
    }
    if (raw.length > MAX_RATE_UPLOAD_ROWS) {
      throw new BadRequestException(
        `Too many rows (${raw.length}). The maximum per upload is ${MAX_RATE_UPLOAD_ROWS}. Please split the file.`,
      );
    }

    const [vendors, posmTypes, existingRates] = await Promise.all([
      this.prisma.vendor.findMany({ where: { clientId }, select: { id: true, code: true, isActive: true } }),
      this.prisma.posmType.findMany({ where: { clientId }, select: { id: true, code: true, name: true, measurement: true, isActive: true } }),
      this.prisma.elementRate.findMany({
        where: { clientId },
        select: { id: true, vendorId: true, stateKey: true, posmTypeId: true, status: true, draftPaise: true, unit: true },
      }),
    ]);
    // Codes are matched case-insensitively; two masters whose codes collide that way are AMBIGUOUS
    // (a row can't say which one it means) → a row error, never a guess.
    const byLowerCode = <T extends { code: string }>(rows: T[]) => {
      const m = new Map<string, T | 'AMBIGUOUS'>();
      for (const r of rows) {
        const k = r.code.trim().toLowerCase();
        m.set(k, m.has(k) ? 'AMBIGUOUS' : r);
      }
      return m;
    };
    const vendorByCode = byLowerCode(vendors);
    const typeByCode = byLowerCode(posmTypes);
    const rateByKey = new Map(existingRates.map((r) => [`${r.vendorId}|${r.stateKey}|${r.posmTypeId}`, r]));

    interface OkRow {
      rowNumber: number;
      cells: string[]; // vendor_code, state, element_code, unit, rate (as given)
      vendorId: string;
      vendorCode: string;
      key: string;
      label: string;
      posmTypeId: string;
      unit: RateUnit;
      paise: bigint;
      existing?: (typeof existingRates)[number];
      action: 'Created' | 'Updated' | 'Unchanged';
    }
    const ok: OkRow[] = [];
    const errors: unknown[][] = [];
    const seen = new Map<string, number>();

    for (let i = 0; i < raw.length; i++) {
      // The real sheet row (SheetJS `__rowNum__` is 0-based); blank rows were dropped above.
      const rowNumber = ((raw[i] as { __rowNum__?: number }).__rowNum__ ?? i + 1) + 1;
      const lower: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw[i])) lower[k.trim().toLowerCase()] = v;
      const str = (k: string) => (lower[k] == null ? '' : String(lower[k]).trim());
      const cells = [str('vendor_code'), str('state'), str('element_code'), str('unit'), str('rate')];
      const err = (msg: string) => errors.push([rowNumber, ...cells, msg]);

      if (cells.every((c) => c === '')) continue; // a fully blank row is ignored, not an error
      const vendor = vendorByCode.get(cells[0].toLowerCase());
      if (!cells[0]) { err('vendor_code is required'); continue; }
      if (!vendor) { err(`Unknown vendor code "${cells[0]}"`); continue; }
      if (vendor === 'AMBIGUOUS') { err(`Ambiguous code: more than one vendor has the code "${cells[0]}" (ignoring case)`); continue; }
      if (vendor.isActive === false) { err(`Vendor ${vendor.code} is inactive`); continue; }
      const key = stateKey(cells[1]);
      if (!key) { err('state is required'); continue; }
      if (stateLabel(cells[1]).length > 100) { err('state must be at most 100 characters'); continue; }
      if (!cells[2]) { err('element_code is required'); continue; }
      const type = typeByCode.get(cells[2].toLowerCase());
      if (!type) { err(`Unknown element code "${cells[2]}"`); continue; }
      if (type === 'AMBIGUOUS') { err(`Ambiguous code: more than one element has the code "${cells[2]}" (ignoring case)`); continue; }
      if (type.isActive === false) { err(`Element ${type.code} is inactive`); continue; }
      const expected = unitForMeasurement(type.measurement);
      const given = parseUnit(cells[3]);
      if (given === null) { err('unit must be "sqft" or "piece" (or blank)'); continue; }
      if (given !== 'BLANK' && given !== expected) {
        err(`unit must be "${unitWords(expected)}" for element ${type.code} (it is measured ${expected === 'SQFT' ? 'by size' : 'per piece'})`);
        continue;
      }
      const paise = parseRupeesToPaise(lower['rate']);
      if (paise == null) {
        err(`rate must be a number greater than 0 with at most 2 decimals (max ${MAX_RATE_RUPEES})`);
        continue;
      }
      const rk = `${vendor.id}|${key}|${type.id}`;
      const dupOf = seen.get(rk);
      if (dupOf !== undefined) {
        err(`Duplicate: the same vendor + state + element is already on row ${dupOf} of this file`);
        continue;
      }
      seen.set(rk, rowNumber);
      const existing = rateByKey.get(rk);
      if (existing && existing.status !== 'DRAFT') {
        err(
          existing.status === 'SUBMITTED'
            ? 'Locked — this rate is waiting for HO approval; ask HO to send it back first'
            : 'Locked — this rate is approved; ask HO to unlock it first',
        );
        continue;
      }
      const action: OkRow['action'] = !existing
        ? 'Created'
        : existing.draftPaise === paise && existing.unit === expected
          ? 'Unchanged'
          : 'Updated';
      ok.push({
        rowNumber, cells, vendorId: vendor.id, vendorCode: vendor.code, key, label: stateLabel(cells[1]),
        posmTypeId: type.id, unit: expected, paise, existing, action,
      });
    }

    const warnKeys = await this.stateWarnings(clientId, ok.map((r) => ({ vendorId: r.vendorId, stateKey: r.key })));
    const batchId = randomUUID();
    const creates = ok.filter((r) => r.action === 'Created');
    const updates = ok.filter((r) => r.action === 'Updated');

    try {
      await this.prisma.$transaction(
        async (tx) => {
          if (creates.length > 0) {
            const withIds = creates.map((r) => ({ r, id: cuid() }));
            await tx.elementRate.createMany({
              data: withIds.map(({ r, id }) => ({
                id, clientId, vendorId: r.vendorId, stateKey: r.key, stateLabel: r.label, posmTypeId: r.posmTypeId,
                unit: r.unit, draftPaise: r.paise, status: 'DRAFT' as const, updatedById: user.sub,
              })),
            });
            await tx.elementRateEvent.createMany({
              data: withIds.map(({ r, id }) => ({
                rateId: id, clientId, action: 'UPLOADED' as const, toPaise: r.paise, reason: `Excel upload row ${r.rowNumber}`, actorId: user.sub,
              })),
            });
          }
          for (const r of updates) {
            const res = await tx.elementRate.updateMany({
              where: { id: r.existing!.id, clientId, status: 'DRAFT' },
              data: { draftPaise: r.paise, unit: r.unit, updatedById: user.sub },
            });
            if (res.count === 0) {
              throw new ConflictException(
                `Row ${r.rowNumber}: that rate was submitted or locked while the file was uploading — nothing was saved; upload again.`,
              );
            }
            await tx.elementRateEvent.create({
              data: {
                rateId: r.existing!.id, clientId, action: 'UPLOADED', fromPaise: r.existing!.draftPaise, toPaise: r.paise,
                reason: `Excel upload row ${r.rowNumber}`, actorId: user.sub,
              },
            });
          }
          await tx.auditLog.create({
            data: {
              actorId: user.sub,
              action: 'IMPORT',
              entityType: 'ELEMENT_RATE',
              entityId: batchId,
              metadata: {
                event: 'ELEMENT_RATE_UPLOAD', clientId, fileName: file.originalname, rowCount: raw.length,
                created: creates.length, updated: updates.length, errorCount: errors.length,
              } as Prisma.InputJsonValue,
            },
          });
        },
        { maxWait: 10_000, timeout: 120_000 },
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ConflictException('Some of these rates were created by someone else while the file was uploading — nothing was saved; upload again.');
      }
      throw e;
    }

    const successRows = ok.map((r) => {
      const warn = warnKeys.has(`${r.vendorId}|${r.key}`) ? this.stateWarningText(r.vendorCode, r.label) : '';
      return [r.rowNumber, ...r.cells.slice(0, 3), unitWords(r.unit), formatRupees(r.paise), r.action, warn];
    });
    return {
      batchId,
      rowCount: raw.length,
      successCount: ok.length,
      errorCount: errors.length,
      created: creates.length,
      updated: updates.length,
      unchanged: ok.length - creates.length - updates.length,
      warningCount: successRows.filter((r) => r[r.length - 1] !== '').length,
      errorFileBase64: errors.length > 0 ? this.base64Sheet([...RATE_UPLOAD_ERROR_HEADERS], errors, 'Errors') : null,
      successFileBase64: ok.length > 0 ? this.base64Sheet([...RATE_UPLOAD_SUCCESS_HEADERS], successRows, 'Saved') : null,
    };
  }

  /** A single-sheet base64 .xlsx — formula-injection-safe via aoaToSheetSafe. */
  private base64Sheet(headers: string[], rows: unknown[][], name: string): string {
    const ws = aoaToSheetSafe([headers, ...rows]);
    ws['!cols'] = headers.map((h) => ({ wch: h === 'error_remarks' || h === 'warning' ? 70 : h.length + 8 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, name);
    return (XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer).toString('base64');
  }
}
