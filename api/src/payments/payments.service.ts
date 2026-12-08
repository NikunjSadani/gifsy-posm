import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { stateLabel } from '../common/state-key';
import { centiToDecimalString, centiToNumber, paiseToNumber } from '../common/money';
import { isUniqueViolation } from '../common/outlet-code';
import { reportOutletCode } from '../common/provisional-code';
import { HOLD_REASON_LABELS, unitForMeasurement, type CostIssue, type RateUnit } from './element-cost';
import {
  COST_ELEMENT_SELECT,
  VENDOR_FALLBACK_NOTE,
  attributedVendor,
  attributedVendorWhere,
  costRow,
  decimalToCenti,
  loadRatesInForce,
  type CostDb,
  type CostElementRow,
} from './element-cost.loader';
import { buildPaymentReportXlsx, type HeldItem } from './payment-report.xlsx';

/** InstallPosm rows per DB round-trip while scanning. */
const SCAN_BATCH = 5_000;
/** Payment lines per createMany. */
const LINE_INSERT_BATCH = 1_000;

/** One line a report WOULD pay (preview) / DID pay (generate) — computed, before persistence. */
export interface PaymentRunLine {
  installPosmId: string;
  installationId: string;
  recceId: string;
  siteId: string;
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  stateLabel: string;
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  unit: RateUnit;
  qtyCenti: number;
  ratePaise: bigint;
  amountPaise: bigint;
  rateId: string;
  rateVersion: number;
  slotNo: number;
  outletCode: string;
  outletName: string;
  /** Set when the outlet's vendor is paid because the installer has no vendor (VENDOR_FALLBACK_NOTE). */
  vendorNote: string | null;
}

/** The live state of the payable work for a vendor scope. */
export interface PaymentRun {
  lines: PaymentRunLine[];
  held: HeldItem[];
  /** Installed, unpaid elements NOT yet audit-approved (not payable; not "held"). */
  notPayableCount: number;
  totalPaise: bigint;
}

/** Preview element group (per vendor). Money in paise; qty = 2-dp number. */
export interface PreviewElementDto {
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  unit: RateUnit;
  lineCount: number;
  qty: number;
  totalPaise: number;
}
export interface PreviewVendorDto {
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  lineCount: number;
  totalPaise: number;
  /** Lines paid to this (outlet's) vendor only because the installer has no vendor — flagged, never silent. */
  fallbackLineCount: number;
  elements: PreviewElementDto[];
}
/** POST /payments/preview response. */
export interface PaymentPreviewDto {
  vendorIds: string[];
  /** Send back unchanged as `fingerprint` to POST /payments/reports (see runFingerprint). */
  fingerprint: string;
  /** The previewed elements — send back unchanged as `installPosmIds` (generate pays exactly these). */
  installPosmIds: string[];
  /** Signed proof of this preview (tenant + auditor + vendor scope + fingerprint + time); send back as `previewToken`. */
  previewToken: string;
  /** When the preview stops being accepted by generate (30 min). */
  previewExpiresAt: string;
  lineCount: number;
  totalPaise: number;
  vendors: PreviewVendorDto[];
  heldCount: number;
  held: HeldItem[];
  notPayableCount: number;
}

/** A previewed element that can no longer be paid as previewed (generate 409 `data.problems`). */
export interface PreviewProblem {
  installPosmId: string;
  outletCode: string | null;
  elementCode: string | null;
  reason: string;
}

/** A preview is valid for this long; generate refuses an older one (preview again). */
export const PREVIEW_TTL_MS = 30 * 60_000;

function previewSecret(): Buffer {
  const s = process.env.PAYMENT_PREVIEW_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!s) throw new InternalServerErrorException('Payment preview signing is not configured.');
  // Domain-separated key: never sign preview tokens with the raw JWT secret itself.
  return createHmac('sha256', s).update('gifsy-posm/payment-preview-token/v1').digest();
}

/**
 * The SIGNED preview token: base64url(JSON {c: clientId, u: userId, v: vendor scope, t: issued ms,
 * f: fingerprint}) + "." + HMAC-SHA256. Stateless (works across API instances), tamper-proof (only the
 * server can mint one), and bound to the tenant, the auditor, the vendor scope, the exact previewed set
 * (via the fingerprint) and a 30-minute window.
 */
export function signPreviewToken(p: { c: string; u: string; v: string[]; t: number; f: string }): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  const mac = createHmac('sha256', previewSecret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifyPreviewToken(token: string): { c: string; u: string; v: string[]; t: number; f: string } | null {
  const [body, mac] = (token ?? '').split('.');
  if (!body || !mac) return null;
  const want = createHmac('sha256', previewSecret()).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** One generated report (history / generate response). */
export interface PaymentReportDto {
  id: string;
  number: number;
  code: string;
  vendorIds: string[];
  vendors: { id: string; code: string; name: string }[];
  lineCount: number;
  totalPaise: number;
  heldCount: number;
  generatedById: string;
  generatedByName: string;
  generatedAt: Date;
}

/** One summary row: vendor × element type. `vendorId` null = outlets without a vendor. */
export interface PaymentSummaryRowDto {
  vendorId: string | null;
  vendorCode: string | null;
  vendorName: string;
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  unit: RateUnit;
  unpaidCount: number;
  unpaidQty: number;
  unpaidAmountPaise: number;
  paidCount: number;
  paidQty: number;
  paidAmountPaise: number;
  held: Record<CostIssue, number>;
  heldCount: number;
  notPayableCount: number;
}
export interface PaymentSummaryDto {
  rows: PaymentSummaryRowDto[];
  totals: {
    unpaidCount: number;
    unpaidAmountPaise: number;
    paidCount: number;
    paidAmountPaise: number;
    heldCount: number;
    held: Record<CostIssue, number>;
    notPayableCount: number;
  };
}

const emptyHeld = (): Record<CostIssue, number> => ({ NO_STATE: 0, SIZE_MISSING: 0, RATE_MISSING: 0, AMOUNT_ZERO: 0 });

/**
 * The run's FINGERPRINT — sha256 (hex) over the sorted `installPosmId|vendorId|amountPaise|rateId|
 * rateVersion` lines joined by a newline (LF). Preview returns it; generate REQUIRES it and recomputes it inside
 * the locked transaction, so the report pays exactly the lines the auditor saw (a swap of elements /
 * vendors / rate versions with an equal total is still caught).
 */
export function runFingerprint(lines: readonly PaymentRunLine[]): string {
  const parts = lines
    .map((l) => `${l.installPosmId}|${l.vendorId}|${l.amountPaise.toString()}|${l.rateId}|${l.rateVersion}`)
    .sort();
  return createHash('sha256').update(parts.join(String.fromCharCode(10))).digest('hex');
}

/**
 * Payments (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §3, §5).
 *
 * "What a report pays" = every PAYABLE (audit-approved, D2) installed element with NO payment line and
 * a computable cost (approved rate + state + size) in the vendor scope. Everything else unpaid + payable
 * is HELD with a reason. Preview and generate run the SAME {@link scan}; generate re-runs it INSIDE one
 * transaction under a per-tenant advisory lock, refuses (409) if the live total ≠ the confirmed preview
 * total, assigns the next per-tenant number (PR-0001…), and writes the report + one line per element.
 * `installPosmId` is UNIQUE on the lines, so an element can never be paid twice — a concurrent generate
 * either waits for the lock and then finds those elements already paid (→ 409 total mismatch), or hits
 * the unique index (→ clean 409); nothing partial is ever saved.
 *
 * Roles (multi-auditor plan, owner rule 11): generate / preview are AUDITOR_ADMIN-ONLY — re-checked here
 * because GIFSY_ADMIN passes every @Roles check. Summary / history / download: AUDITOR_ADMIN + HO (the
 * controller's @Roles). A plain AUDITOR has no payments access. All tenant-pinned; un-assumed GIFSY → 400.
 */
@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  private tenant(user: JwtPayload): string {
    if (platformWide(user)) throw new BadRequestException('Assume a tenant before working with payments.');
    return user.clientId;
  }

  private assertAuditorAdmin(user: JwtPayload): void {
    if (user.role !== 'AUDITOR_ADMIN') {
      throw new ForbiddenException('Only an Auditor Admin can preview or generate payment reports.');
    }
  }

  /** Dedupe + verify every requested vendor belongs to the tenant (unknown → 400, never ignored). */
  private async resolveVendorScope(clientId: string, ids: string[] | undefined): Promise<string[]> {
    const want = [...new Set((ids ?? []).map((s) => s.trim()).filter(Boolean))];
    if (want.length === 0) return [];
    const found = await this.prisma.vendor.findMany({ where: { clientId, id: { in: want } }, select: { id: true } });
    const ok = new Set(found.map((v) => v.id));
    const unknown = want.filter((id) => !ok.has(id));
    if (unknown.length > 0) throw new BadRequestException(`Unknown vendor(s): ${unknown.join(', ')}`);
    return want.sort();
  }

  /** Cursor-scan installed elements (unpaid only when `unpaidOnly`) in scope, batch by batch. */
  private async forEachElement(
    db: CostDb,
    where: Prisma.InstallPosmWhereInput,
    fn: (rows: CostElementRow[]) => void,
  ): Promise<void> {
    let cursor: string | undefined;
    for (;;) {
      const rows = await db.installPosm.findMany({
        where,
        select: COST_ELEMENT_SELECT,
        orderBy: { id: 'asc' },
        take: SCAN_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      fn(rows);
      if (rows.length < SCAN_BATCH) return;
      cursor = rows[rows.length - 1].id;
    }
  }

  private unpaidWhere(clientId: string, vendorIds: string[]): Prisma.InstallPosmWhereInput {
    return {
      paymentLine: { is: null },
      // Vendor scope = the ATTRIBUTED (installing) vendor, same rule as attributedVendor().
      installation: { clientId, ...(vendorIds.length > 0 ? attributedVendorWhere(vendorIds) : {}) },
    };
  }

  private heldItem(r: CostElementRow, issue: CostIssue, detail: string | null): HeldItem {
    const site = r.installation.site;
    const v = attributedVendor(r);
    return {
      installPosmId: r.id,
      installationId: r.installationId,
      recceId: r.installation.recceId,
      siteId: r.installation.siteId,
      outletCode: reportOutletCode(site?.code, site?.status),
      outletName: site?.name ?? '',
      vendorId: v.vendorId,
      vendorCode: v.vendorCode,
      vendorName: v.vendorName,
      state: stateLabel(site?.state) || null,
      slotNo: r.reccePosm.slotNo,
      posmTypeId: r.reccePosm.posmTypeId,
      elementCode: r.reccePosm.posmType.code,
      elementName: r.reccePosm.posmType.name,
      reason: issue,
      reasonLabel: HOLD_REASON_LABELS[issue],
      detail: [detail ?? '', v.fallback ? `Note: ${VENDOR_FALLBACK_NOTE}.` : ''].filter(Boolean).join(' '),
    };
  }

  /**
   * THE payable-work scan (preview == generate). Works on the Prisma client OR a transaction client.
   */
  async scan(db: CostDb, clientId: string, vendorIds: string[]): Promise<PaymentRun> {
    const rates = await loadRatesInForce(db, [clientId]);
    const run: PaymentRun = { lines: [], held: [], notPayableCount: 0, totalPaise: 0n };
    await this.forEachElement(db, this.unpaidWhere(clientId, vendorIds), (rows) => {
      for (const r of rows) {
        const c = costRow(r, rates);
        if (c.status === 'PAID') continue; // defensive — the where already excludes paid rows
        if (!c.payable) {
          run.notPayableCount += 1;
          continue;
        }
        if (c.issue || c.amountPaise == null || c.qtyCenti == null || c.ratePaise == null || !c.rateId) {
          run.held.push(this.heldItem(r, c.issue ?? 'RATE_MISSING', c.issueDetail));
          continue;
        }
        run.lines.push(this.lineFrom(r, c));
        run.totalPaise += c.amountPaise;
      }
    });
    const byVendorOutlet = (a: { vendorCode: string | null; outletCode: string; slotNo: number }, b: typeof a) =>
      (a.vendorCode ?? '').localeCompare(b.vendorCode ?? '') || a.outletCode.localeCompare(b.outletCode) || a.slotNo - b.slotNo;
    run.lines.sort(byVendorOutlet);
    run.held.sort(byVendorOutlet);
    return run;
  }

  /** A costed, payable element → its payment line (the caller has checked it is costable). */
  private lineFrom(r: CostElementRow, c: ReturnType<typeof costRow>): PaymentRunLine {
        const site = r.installation.site;
        const v = attributedVendor(r);
        return {
          installPosmId: r.id,
          installationId: r.installationId,
          recceId: r.installation.recceId,
          siteId: r.installation.siteId,
          vendorId: v.vendorId as string,
          vendorCode: v.vendorCode ?? '',
          vendorName: v.vendorName ?? '',
          stateLabel: stateLabel(site.state),
          posmTypeId: r.reccePosm.posmTypeId,
          elementCode: r.reccePosm.posmType.code,
          elementName: r.reccePosm.posmType.name,
          unit: c.unit,
          // Non-null: lineFrom is only called for a costable element (checked by the caller).
          qtyCenti: c.qtyCenti as number,
          ratePaise: c.ratePaise as bigint,
          amountPaise: c.amountPaise as bigint,
          rateId: c.rateId as string,
          rateVersion: c.rateVersion ?? 0,
          slotNo: r.reccePosm.slotNo,
          outletCode: reportOutletCode(site.code, site.status),
          outletName: site.name,
          vendorNote: v.fallback ? VENDOR_FALLBACK_NOTE : null,
        };
  }

  /**
   * D-A "pay exactly what was previewed": re-cost ONLY the previewed elements (by id), and report
   * every one that can no longer be paid as previewed — not found / moved out of the vendor scope /
   * already paid / no longer audit-approved / no longer costable. Elements that became payable since
   * the preview are NOT looked at (they wait for the next report).
   */
  async rescanPreviewed(
    db: CostDb,
    clientId: string,
    scope: string[],
    ids: string[],
  ): Promise<{ lines: PaymentRunLine[]; totalPaise: bigint; problems: PreviewProblem[] }> {
    const rates = await loadRatesInForce(db, [clientId]);
    const rows: CostElementRow[] = [];
    for (let i = 0; i < ids.length; i += SCAN_BATCH) {
      rows.push(
        ...(await db.installPosm.findMany({
          where: { id: { in: ids.slice(i, i + SCAN_BATCH) }, installation: { clientId } },
          select: COST_ELEMENT_SELECT,
        })),
      );
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    const lines: PaymentRunLine[] = [];
    const problems: PreviewProblem[] = [];
    let totalPaise = 0n;
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) {
        problems.push({ installPosmId: id, outletCode: null, elementCode: null, reason: 'The element no longer exists.' });
        continue;
      }
      const ref = { installPosmId: id, outletCode: reportOutletCode(r.installation.site?.code, r.installation.site?.status), elementCode: r.reccePosm.posmType.code };
      const c = costRow(r, rates);
      const v = attributedVendor(r);
      if (c.status === 'PAID') {
        problems.push({ ...ref, reason: `Already paid in ${c.reportCode}.` });
      } else if (scope.length > 0 && !scope.includes(v.vendorId ?? '')) {
        problems.push({ ...ref, reason: 'Its vendor changed — it is no longer in the selected vendors.' });
      } else if (!c.payable) {
        problems.push({ ...ref, reason: 'It is no longer audit-approved.' });
      } else if (c.issue || c.amountPaise == null || c.qtyCenti == null || c.ratePaise == null || !c.rateId) {
        problems.push({ ...ref, reason: `It can no longer be costed (${c.issueDetail ?? c.issue ?? 'rate missing'}).` });
      } else {
        lines.push(this.lineFrom(r, c));
        totalPaise += c.amountPaise;
      }
    }
    return { lines, totalPaise, problems };
  }

  // ── Preview / generate (AUDITOR_ADMIN) ───────────────────────────────────────

  /** POST /payments/preview — what a report would contain RIGHT NOW. No writes. */
  async preview(user: JwtPayload, vendorIds: string[] | undefined): Promise<PaymentPreviewDto> {
    this.assertAuditorAdmin(user);
    const clientId = this.tenant(user);
    const scope = await this.resolveVendorScope(clientId, vendorIds);
    const run = await this.scan(this.prisma, clientId, scope);
    const issuedAt = Date.now();
    const base = this.toPreview(scope, run);
    return {
      ...base,
      previewToken: signPreviewToken({ c: clientId, u: user.sub, v: scope, t: issuedAt, f: base.fingerprint }),
      previewExpiresAt: new Date(issuedAt + PREVIEW_TTL_MS).toISOString(),
    };
  }

  toPreview(scope: string[], run: PaymentRun): Omit<PaymentPreviewDto, 'previewToken' | 'previewExpiresAt'> {
    const vendors = new Map<string, PreviewVendorDto & { _el: Map<string, PreviewElementDto & { _q: number; _t: bigint }>; _t: bigint }>();
    for (const l of run.lines) {
      const v = vendors.get(l.vendorId) ?? {
        vendorId: l.vendorId, vendorCode: l.vendorCode, vendorName: l.vendorName, lineCount: 0, totalPaise: 0, fallbackLineCount: 0, elements: [], _el: new Map(), _t: 0n,
      };
      v.lineCount += 1;
      if (l.vendorNote) v.fallbackLineCount += 1;
      v._t += l.amountPaise;
      const ek = `${l.posmTypeId}|${l.unit}`;
      const e = v._el.get(ek) ?? {
        posmTypeId: l.posmTypeId, elementCode: l.elementCode, elementName: l.elementName, unit: l.unit, lineCount: 0, qty: 0, totalPaise: 0, _q: 0, _t: 0n,
      };
      e.lineCount += 1;
      e._q += l.qtyCenti;
      e._t += l.amountPaise;
      v._el.set(ek, e);
      vendors.set(l.vendorId, v);
    }
    return {
      vendorIds: scope,
      fingerprint: runFingerprint(run.lines),
      installPosmIds: run.lines.map((l) => l.installPosmId),
      lineCount: run.lines.length,
      totalPaise: paiseToNumber(run.totalPaise),
      vendors: [...vendors.values()]
        .sort((a, b) => a.vendorCode.localeCompare(b.vendorCode))
        .map((v) => ({
          vendorId: v.vendorId,
          vendorCode: v.vendorCode,
          vendorName: v.vendorName,
          lineCount: v.lineCount,
          totalPaise: paiseToNumber(v._t),
          fallbackLineCount: v.fallbackLineCount,
          elements: [...v._el.values()]
            .sort((a, b) => a.elementCode.localeCompare(b.elementCode))
            .map((e) => ({
              posmTypeId: e.posmTypeId, elementCode: e.elementCode, elementName: e.elementName, unit: e.unit,
              lineCount: e.lineCount, qty: centiToNumber(e._q), totalPaise: paiseToNumber(e._t),
            })),
        })),
      heldCount: run.held.length,
      held: run.held,
      notPayableCount: run.notPayableCount,
    };
  }

  /**
   * POST /payments/reports — generate (FINAL, no undo — D3). Owner D-A: PAY EXACTLY WHAT WAS PREVIEWED.
   * The request carries the previewed element ids + the signed `previewToken` (tenant, auditor, vendor
   * scope, fingerprint, ≤ 30 min old). One transaction: advisory lock (per tenant) → re-cost ONLY those
   * elements → 409 (with `data.problems`) if any previewed element is gone / moved vendor / already paid
   * / no longer payable or costable, or its amount / vendor / rate changed (fingerprint) → next number →
   * report + lines (+ held snapshot) + AuditLog. Work that became payable after the preview is NOT
   * included (next report). P2002 (concurrent run) → clean 409.
   */
  async generate(
    user: JwtPayload,
    dto: {
      vendorIds?: string[];
      installPosmIds: string[];
      confirmTotalPaise: number;
      confirmLineCount: number;
      fingerprint: string;
      previewToken: string;
    },
  ): Promise<{ report: PaymentReportDto }> {
    this.assertAuditorAdmin(user);
    const clientId = this.tenant(user);
    const scope = await this.resolveVendorScope(clientId, dto.vendorIds);
    if (!Number.isSafeInteger(dto.confirmTotalPaise) || dto.confirmTotalPaise < 0) {
      throw new BadRequestException('confirmTotalPaise must be a whole number of paise.');
    }
    const ids = [...new Set(dto.installPosmIds ?? [])];
    if (ids.length !== (dto.installPosmIds ?? []).length) {
      throw new BadRequestException('installPosmIds contains duplicates.');
    }
    if (ids.length === 0) {
      throw new BadRequestException('Nothing to pay — the preview had no elements to pay.');
    }
    const token = verifyPreviewToken(dto.previewToken);
    if (
      !token ||
      token.c !== clientId ||
      token.u !== user.sub ||
      token.f !== dto.fingerprint ||
      JSON.stringify([...(token.v ?? [])].sort()) !== JSON.stringify(scope)
    ) {
      throw new ConflictException('This preview is not valid for this selection — preview again.');
    }
    if (!Number.isFinite(token.t) || Date.now() - token.t > PREVIEW_TTL_MS) {
      throw new ConflictException('This preview is older than 30 minutes — preview again.');
    }
    let reportId: string;
    try {
      reportId = await this.prisma.$transaction(
        async (tx) => {
          // Serialise generations per tenant: a second concurrent run waits here, then finds the first
          // run's elements already paid (→ 409 "Already paid in PR-…"). The UNIQUE installPosmId on the
          // lines is the backstop if the lock is ever bypassed.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`posm-payments:${clientId}`}))`;
          const checked = await this.rescanPreviewed(tx, clientId, scope, ids);
          const printMismatch = dto.fingerprint !== runFingerprint(checked.lines);
          const totalMismatch = checked.totalPaise !== BigInt(dto.confirmTotalPaise);
          const countMismatch = dto.confirmLineCount !== ids.length;
          if (checked.problems.length > 0 || printMismatch || totalMismatch || countMismatch) {
            throw new ConflictException({
              message:
                checked.problems.length > 0
                  ? `${checked.problems.length} previewed element(s) can no longer be paid as previewed. Nothing was saved — preview again.`
                  : 'The amount, vendor or rate of previewed elements changed since your preview. Nothing was saved — preview again.',
              data: {
                lineCount: checked.lines.length,
                totalPaise: paiseToNumber(checked.totalPaise),
                problems: checked.problems.slice(0, 200),
                problemCount: checked.problems.length,
              },
            });
          }
          // The Held sheet: what is held in this vendor scope right now (snapshot, informational).
          const heldNow = (await this.scan(tx, clientId, scope)).held;
          const run = { lines: checked.lines, totalPaise: checked.totalPaise, held: heldNow };
          const max = await tx.paymentReport.aggregate({ where: { clientId }, _max: { number: true } });
          const number = (max._max.number ?? 0) + 1;
          const code = `PR-${String(number).padStart(4, '0')}`;
          const report = await tx.paymentReport.create({
            data: {
              clientId,
              number,
              code,
              vendorIds: scope,
              lineCount: run.lines.length,
              totalPaise: run.totalPaise,
              heldCount: run.held.length,
              heldItems: run.held as unknown as Prisma.InputJsonValue,
              generatedById: user.sub,
            },
          });
          for (let i = 0; i < run.lines.length; i += LINE_INSERT_BATCH) {
            await tx.paymentReportLine.createMany({
              data: run.lines.slice(i, i + LINE_INSERT_BATCH).map((l) => ({
                reportId: report.id,
                clientId,
                installPosmId: l.installPosmId,
                installationId: l.installationId,
                recceId: l.recceId,
                siteId: l.siteId,
                vendorId: l.vendorId,
                stateLabel: l.stateLabel,
                posmTypeId: l.posmTypeId,
                elementName: l.elementName,
                unit: l.unit,
                qty: centiToDecimalString(l.qtyCenti),
                ratePaise: l.ratePaise,
                amountPaise: l.amountPaise,
                rateId: l.rateId,
                rateVersion: l.rateVersion,
                slotNo: l.slotNo,
                outletCode: l.outletCode,
                outletName: l.outletName,
                vendorCode: l.vendorCode,
                vendorName: l.vendorName,
                elementCode: l.elementCode,
                vendorNote: l.vendorNote,
              })),
            });
          }
          await tx.auditLog.create({
            data: {
              actorId: user.sub,
              action: 'CREATE',
              entityType: 'PAYMENT_REPORT',
              entityId: report.id,
              newValues: {
                code, number, vendorIds: scope, lineCount: run.lines.length,
                totalPaise: run.totalPaise.toString(), heldCount: run.held.length,
              } as Prisma.InputJsonValue,
              metadata: { clientId } as Prisma.InputJsonValue,
            },
          });
          return report.id;
        },
        { maxWait: 15_000, timeout: 120_000 },
      );
    } catch (e) {
      if (e instanceof HttpException) throw e;
      if (isUniqueViolation(e)) {
        throw new ConflictException(
          'Another payment report was generated at the same time — nothing was saved. Preview again.',
        );
      }
      throw e;
    }
    const [report] = await this.reportDtos(clientId, { id: reportId });
    return { report };
  }

  // ── History / download / summary (AUDITOR_ADMIN + HO) ────────────────────────────

  private async reportDtos(clientId: string, extra: Prisma.PaymentReportWhereInput = {}): Promise<PaymentReportDto[]> {
    const reports = await this.prisma.paymentReport.findMany({
      where: { clientId, ...extra },
      orderBy: { number: 'desc' },
      include: { generatedBy: { select: { name: true } } },
    });
    const vendorIds = [...new Set(reports.flatMap((r) => r.vendorIds))];
    const vendors = vendorIds.length
      ? await this.prisma.vendor.findMany({ where: { clientId, id: { in: vendorIds } }, select: { id: true, code: true, name: true } })
      : [];
    const vById = new Map(vendors.map((v) => [v.id, v]));
    return reports.map((r) => ({
      id: r.id,
      number: r.number,
      code: r.code,
      vendorIds: r.vendorIds,
      vendors: r.vendorIds.map((id) => vById.get(id) ?? { id, code: '', name: '(unknown vendor)' }),
      lineCount: r.lineCount,
      totalPaise: paiseToNumber(r.totalPaise),
      heldCount: r.heldCount,
      generatedById: r.generatedById,
      generatedByName: r.generatedBy.name,
      generatedAt: r.generatedAt,
    }));
  }

  /** GET /payments/reports — newest first. */
  async history(user: JwtPayload): Promise<{ reports: PaymentReportDto[] }> {
    return { reports: await this.reportDtos(this.tenant(user)) };
  }

  /** GET /payments/reports/:id.xlsx — rebuilt from the stored snapshot (lines + heldItems) only. */
  async reportXlsx(user: JwtPayload, id: string): Promise<{ code: string; buffer: Buffer }> {
    const out = await this.buildReportXlsx(user, id);
    // Central audit trail of every download (who, when, which report).
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'PAYMENT_REPORT',
        entityId: id,
        metadata: { clientId: user.clientId, event: 'PAYMENT_REPORT_DOWNLOAD', code: out.code } as Prisma.InputJsonValue,
      },
    });
    return out;
  }

  private async buildReportXlsx(user: JwtPayload, id: string): Promise<{ code: string; buffer: Buffer }> {
    const clientId = this.tenant(user);
    const report = await this.prisma.paymentReport.findFirst({
      where: { id, clientId },
      include: { generatedBy: { select: { name: true } } },
    });
    if (!report) throw new NotFoundException('Payment report not found');
    const lines = await this.prisma.paymentReportLine.findMany({
      where: { reportId: report.id, clientId },
      orderBy: [{ vendorCode: 'asc' }, { outletCode: 'asc' }, { slotNo: 'asc' }, { id: 'asc' }],
    });
    const [dto] = await this.reportDtos(clientId, { id: report.id });
    const scopeLabel = dto.vendors.length === 0 ? 'All vendors' : dto.vendors.map((v) => `${v.code} ${v.name}`.trim()).join(', ');
    const buffer = buildPaymentReportXlsx(
      {
        code: report.code,
        generatedAt: report.generatedAt,
        generatedByName: report.generatedBy.name,
        vendorScopeLabel: scopeLabel,
        lineCount: report.lineCount,
        totalPaise: report.totalPaise,
        heldCount: report.heldCount,
      },
      lines.map((l) => ({
        vendorCode: l.vendorCode,
        vendorName: l.vendorName,
        stateLabel: l.stateLabel,
        outletCode: l.outletCode,
        outletName: l.outletName,
        slotNo: l.slotNo,
        elementCode: l.elementCode,
        elementName: l.elementName,
        unit: l.unit,
        qty: l.qty.toFixed(2),
        ratePaise: l.ratePaise,
        amountPaise: l.amountPaise,
        rateVersion: l.rateVersion,
        installationId: l.installationId,
        installPosmId: l.installPosmId,
        vendorNote: l.vendorNote,
      })),
      (Array.isArray(report.heldItems) ? report.heldItems : []) as unknown as HeldItem[],
    );
    return { code: report.code, buffer };
  }

  /**
   * GET /payments/summary?vendorId — per vendor × element type: approved-unpaid (count / qty / ₹),
   * paid (from the stored lines), held counts by reason, and not-yet-payable count.
   */
  async summary(user: JwtPayload, vendorId?: string): Promise<PaymentSummaryDto> {
    const clientId = this.tenant(user);
    const scope = vendorId ? [vendorId] : [];
    const rates = await loadRatesInForce(this.prisma, [clientId]);
    type Acc = PaymentSummaryRowDto & { _uq: number; _ua: bigint; _pq: number; _pa: bigint };
    const rows = new Map<string, Acc>();
    const posmTypes = await this.prisma.posmType.findMany({ where: { clientId }, select: { id: true, code: true, name: true, measurement: true } });
    const vendors = await this.prisma.vendor.findMany({ where: { clientId }, select: { id: true, code: true, name: true } });
    const tById = new Map(posmTypes.map((t) => [t.id, t]));
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const acc = (vId: string | null, tId: string, unit?: RateUnit): Acc => {
      const t = tById.get(tId);
      const u = unit ?? unitForMeasurement(t?.measurement);
      const k = `${vId ?? ''}|${tId}|${u}`;
      let a = rows.get(k);
      if (!a) {
        const v = vId ? vById.get(vId) : undefined;
        a = {
          vendorId: vId, vendorCode: v?.code ?? null, vendorName: vId ? (v?.name ?? '(unknown vendor)') : 'No vendor (installer or outlet)',
          posmTypeId: tId, elementCode: t?.code ?? '', elementName: t?.name ?? '', unit: u,
          unpaidCount: 0, unpaidQty: 0, unpaidAmountPaise: 0, paidCount: 0, paidQty: 0, paidAmountPaise: 0,
          held: emptyHeld(), heldCount: 0, notPayableCount: 0, _uq: 0, _ua: 0n, _pq: 0, _pa: 0n,
        };
        rows.set(k, a);
      }
      return a;
    };

    await this.forEachElement(this.prisma, this.unpaidWhere(clientId, scope), (batch) => {
      for (const r of batch) {
        const c = costRow(r, rates);
        if (c.status === 'PAID') continue;
        const a = acc(attributedVendor(r).vendorId, r.reccePosm.posmTypeId);
        if (!c.payable) a.notPayableCount += 1;
        else if (c.issue || c.amountPaise == null) {
          const reason = c.issue ?? 'RATE_MISSING';
          a.held[reason] += 1;
          a.heldCount += 1;
        } else {
          a.unpaidCount += 1;
          a._uq += c.qtyCenti ?? 0;
          a._ua += c.amountPaise;
        }
      }
    });

    const paid = await this.prisma.paymentReportLine.groupBy({
      by: ['vendorId', 'posmTypeId', 'unit'],
      where: { clientId, ...(vendorId ? { vendorId } : {}) },
      _count: { _all: true },
      _sum: { amountPaise: true, qty: true },
    });
    for (const p of paid) {
      const a = acc(p.vendorId, p.posmTypeId, p.unit as RateUnit);
      a.paidCount += p._count._all;
      a._pq += p._sum.qty != null ? decimalToCenti(p._sum.qty) : 0;
      a._pa += p._sum.amountPaise ?? 0n;
    }

    const out: PaymentSummaryRowDto[] = [...rows.values()]
      .map(({ _uq, _ua, _pq, _pa, ...r }) => ({
        ...r,
        unpaidQty: centiToNumber(_uq),
        unpaidAmountPaise: paiseToNumber(_ua),
        paidQty: centiToNumber(_pq),
        paidAmountPaise: paiseToNumber(_pa),
      }))
      .sort((a, b) => (a.vendorCode ?? '~').localeCompare(b.vendorCode ?? '~') || a.elementCode.localeCompare(b.elementCode));
    const totals = { unpaidCount: 0, unpaidAmountPaise: 0, paidCount: 0, paidAmountPaise: 0, heldCount: 0, held: emptyHeld(), notPayableCount: 0 };
    let ua = 0n;
    let pa = 0n;
    for (const [, r] of rows) {
      totals.unpaidCount += r.unpaidCount;
      totals.paidCount += r.paidCount;
      totals.heldCount += r.heldCount;
      totals.notPayableCount += r.notPayableCount;
      for (const k of Object.keys(totals.held) as CostIssue[]) totals.held[k] += r.held[k];
      ua += r._ua;
      pa += r._pa;
    }
    totals.unpaidAmountPaise = paiseToNumber(ua);
    totals.paidAmountPaise = paiseToNumber(pa);
    return { rows: out, totals };
  }
}
