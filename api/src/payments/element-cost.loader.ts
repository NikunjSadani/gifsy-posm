import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { stateKey } from '../common/state-key';
import type { Cell } from '../reports/outlet-execution.helper';
import {
  computeElementCost,
  costCellsForRow,
  rateKey,
  type CostElementInput,
  type ElementCost,
  type RateInForce,
  type RateUnit,
} from './element-cost';

/**
 * Everything the cost rules need about ONE installed element (InstallPosm), in one select: the final
 * element type + dimensions (ReccePosm — after any reclassify), the installation's audit outcome, the
 * outlet's state + vendor, and its payment line (if paid) with the report code.
 */
export const COST_ELEMENT_SELECT = {
  id: true,
  installationId: true,
  reccePosm: {
    select: {
      slotNo: true,
      dimensions: true,
      posmTypeId: true,
      posmType: { select: { code: true, name: true, measurement: true } },
    },
  },
  installation: {
    select: {
      clientId: true,
      recceId: true,
      siteId: true,
      status: true,
      hoReviewStatus: true,
      // VENDOR ATTRIBUTION (owner 2026-12-05): the vendor who INSTALLED — the vendor frozen on the
      // installation at submit, else the submitter's current vendor, else (flagged) the outlet's.
      vendorId: true,
      vendor: { select: { code: true, name: true } },
      submittedBy: { select: { vendorId: true, vendor: { select: { code: true, name: true } } } },
      site: {
        select: {
          code: true,
          name: true,
          state: true,
          status: true,
          vendorId: true,
          vendor: { select: { code: true, name: true } },
        },
      },
    },
  },
  paymentLine: {
    select: {
      qty: true,
      unit: true,
      ratePaise: true,
      amountPaise: true,
      rateId: true,
      rateVersion: true,
      report: { select: { code: true } },
    },
  },
} satisfies Prisma.InstallPosmSelect;

export type CostElementRow = Prisma.InstallPosmGetPayload<{ select: typeof COST_ELEMENT_SELECT }>;

/** Prisma client or an interactive-transaction client — the loaders work inside a generate transaction. */
export type CostDb = Pick<Prisma.TransactionClient, 'installPosm' | 'elementRate'>;

/** A Decimal(12,2) quantity → hundredths (exact: via its fixed-2 string, never float maths). */
export function decimalToCenti(qty: Prisma.Decimal | string | number): number {
  const s = typeof qty === 'object' ? qty.toFixed(2) : Number(qty).toFixed(2);
  return Number(s.replace('.', ''));
}

/** The APPROVED rates in force for these tenants, keyed by {@link rateKey}. Drafts never appear. */
export async function loadRatesInForce(db: CostDb, clientIds: readonly string[]): Promise<Map<string, RateInForce>> {
  const map = new Map<string, RateInForce>();
  if (clientIds.length === 0) return map;
  const rates = await db.elementRate.findMany({
    where: { clientId: { in: [...new Set(clientIds)] }, approvedPaise: { not: null } },
    // `approvedUnit`, NOT the draft `unit`: the amount is only ever paired with the unit HO approved.
    select: { id: true, vendorId: true, stateKey: true, posmTypeId: true, approvedPaise: true, approvedVersion: true, approvedUnit: true },
  });
  for (const r of rates) {
    if (r.approvedPaise == null || r.approvedUnit == null) continue;
    map.set(rateKey(r.vendorId, r.stateKey, r.posmTypeId), {
      id: r.id,
      approvedPaise: r.approvedPaise,
      approvedVersion: r.approvedVersion,
      unit: r.approvedUnit as RateUnit,
    });
  }
  return map;
}

/** Detail appended when the outlet's vendor is used because the installer has none (owner rule). */
export const VENDOR_FALLBACK_NOTE = "paid to outlet's vendor — installer has no vendor";

/**
 * WHO gets paid for an installed element (owner decision 2026-12-05 — "pay the vendor who INSTALLED"):
 *   1. `Installation.vendorId` — the submitter's vendor FROZEN at submit (so neither re-assigning the
 *      outlet nor later moving the field user to another vendor changes who is paid);
 *   2. else (legacy row whose submitter had no vendor at back-fill) the submitter's CURRENT vendor;
 *   3. else the outlet's current vendor — `fallback: true`, flagged on the line / held item.
 * None → no vendor (held "Rate missing"). Used for the rate lookup, preview, generate, summary, held
 * items, the state-typo warning and the report cost cells — one rule everywhere.
 */
export function attributedVendor(row: CostElementRow): {
  vendorId: string | null;
  vendorCode: string | null;
  vendorName: string | null;
  fallback: boolean;
} {
  if (row.installation.vendorId) {
    const v = row.installation.vendor;
    return { vendorId: row.installation.vendorId, vendorCode: v?.code ?? null, vendorName: v?.name ?? null, fallback: false };
  }
  const inst = row.installation.submittedBy;
  if (inst?.vendorId) {
    return { vendorId: inst.vendorId, vendorCode: inst.vendor?.code ?? null, vendorName: inst.vendor?.name ?? null, fallback: false };
  }
  const site = row.installation.site;
  if (site?.vendorId) {
    return { vendorId: site.vendorId, vendorCode: site.vendor?.code ?? null, vendorName: site.vendor?.name ?? null, fallback: true };
  }
  return { vendorId: null, vendorCode: null, vendorName: null, fallback: false };
}

/**
 * The Prisma filter "attributed to one of these vendors" — the SAME rule as {@link attributedVendor}:
 * installer's vendor in the set, OR (installer has no vendor AND the outlet's vendor is in the set).
 */
export function attributedVendorWhere(vendorIds: string[]): Prisma.InstallationWhereInput {
  return {
    OR: [
      { vendorId: { in: vendorIds } },
      { vendorId: null, submittedBy: { vendorId: { in: vendorIds } } },
      { vendorId: null, submittedBy: { vendorId: null }, site: { vendorId: { in: vendorIds } } },
    ],
  };
}

/** {@link attributedVendor}'s id from a minimal installation shape (used by the state-typo warning). */
export function attributedVendorIdOf(i: {
  vendorId: string | null;
  submittedBy: { vendorId: string | null } | null;
  site: { vendorId: string | null } | null;
}): string | null {
  return i.vendorId ?? i.submittedBy?.vendorId ?? i.site?.vendorId ?? null;
}

/** A loaded element row → the pure helper's input. */
export function toCostInput(row: CostElementRow): CostElementInput {
  const pl = row.paymentLine;
  return {
    posmTypeId: row.reccePosm.posmTypeId,
    measurement: row.reccePosm.posmType?.measurement,
    dimensions: row.reccePosm.dimensions,
    vendorId: attributedVendor(row).vendorId,
    siteState: row.installation.site?.state ?? null,
    installation: { status: row.installation.status, hoReviewStatus: row.installation.hoReviewStatus },
    paid: pl
      ? {
          reportCode: pl.report.code,
          amountPaise: pl.amountPaise,
          ratePaise: pl.ratePaise,
          qtyCenti: decimalToCenti(pl.qty),
          unit: pl.unit as RateUnit,
          rateId: pl.rateId,
          rateVersion: pl.rateVersion,
        }
      : null,
  };
}

/** Cost one loaded row against a rate map. */
export function costRow(row: CostElementRow, rates: ReadonlyMap<string, RateInForce>): ElementCost {
  return computeElementCost(toCostInput(row), (k) => rates.get(k));
}

/** The normalised state key of a loaded row's outlet (for grouping / held lists). */
export function rowStateKey(row: CostElementRow): string {
  return stateKey(row.installation.site?.state);
}

/**
 * The Recce Report's cost columns (plan §5). The report service calls this ONLY for a caller allowed
 * to see costs (CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN — owner O2) — AUDITOR / VENDOR_HO /
 * VENDOR_FIELD / ASM never reach it.
 */
@Injectable()
export class ElementCostService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Cost cells for the report rows of these recce ids (a page / an export batch): ONE query for their
   * installed elements + ONE for the approved rates of the tenants involved. Keys: recce id → the 4
   * cost cells (el1Cost, el2Cost, installCost, paymentStatus). A recce with no installation is absent
   * from the map (the caller renders empty cells). Scope: the ids come from rows the caller already
   * loaded under ITS scope, and the query is additionally pinned to `clientId` when one is given.
   */
  async costCellsForRecces(recceIds: readonly string[], clientId?: string): Promise<Map<string, Record<string, Cell>>> {
    const out = new Map<string, Record<string, Cell>>();
    const ids = [...new Set(recceIds)].filter((id) => !id.startsWith('site-'));
    if (ids.length === 0) return out;
    const rows = await this.prisma.installPosm.findMany({
      where: { installation: { recceId: { in: ids }, ...(clientId ? { clientId } : {}) } },
      select: COST_ELEMENT_SELECT,
    });
    if (rows.length === 0) return out;
    const rates = await loadRatesInForce(this.prisma, rows.map((r) => r.installation.clientId));
    const byRecce = new Map<string, Map<number, ElementCost>>();
    for (const r of rows) {
      const slots = byRecce.get(r.installation.recceId) ?? new Map<number, ElementCost>();
      slots.set(r.reccePosm.slotNo, costRow(r, rates));
      byRecce.set(r.installation.recceId, slots);
    }
    for (const [recceId, slots] of byRecce) out.set(recceId, costCellsForRow(true, slots));
    return out;
  }
}
