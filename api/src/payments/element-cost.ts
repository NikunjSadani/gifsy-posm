/**
 * element-cost.ts — the PURE element-cost rules (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §2–3). No
 * Nest/Prisma runtime imports: the loader hands each installed element here; the payments service,
 * the payment summary and the Recce Report cost columns all decide cost + payment status through THIS
 * file, so they can never disagree.
 *
 *   quantity  DIMENSION → area in sq ft from the element's FINAL dimensions (ReccePosm.dimensions after
 *             any auditor reclassify — the same W×H the report's "Total Dimm" shows), 2 dp;
 *             UNIT → 1 piece.
 *   rate      the APPROVED amount (`approvedPaise`, paired with `approvedUnit`) of the rate for (the
 *             ATTRIBUTED / installing vendor — element-cost.loader attributedVendor — outlet state key,
 *             element type); a draft amount is never used.
 *   amount    round-half-up(qty × rate) in paise.
 *   payable   audit-approved only (D2): status AUDIT_APPROVED, or AUDIT_REJECTED overruled by HO.
 *   status    PAID (a payment line exists — its SNAPSHOT is the truth) → NOT_PAYABLE → the first cost
 *             problem (NO_STATE → SIZE_MISSING → RATE_MISSING) → UNPAID.
 */
import { isInstallAudited } from '../common/install-outcome';
import { stateKey } from '../common/state-key';
import { amountPaiseFor, formatRupees } from '../common/money';
import { elementArea, type Cell, type StatusTone } from '../reports/outlet-execution.helper';

export type RateUnit = 'SQFT' | 'PIECE';

/** Why an element can't be costed (held out of payment reports — D5/D6 + size rule). */
export type CostIssue = 'NO_STATE' | 'SIZE_MISSING' | 'RATE_MISSING' | 'AMOUNT_ZERO';

/** Every cost issue, in evaluation order (for zero-filled count records). */
export const COST_ISSUES: readonly CostIssue[] = ['NO_STATE', 'SIZE_MISSING', 'RATE_MISSING', 'AMOUNT_ZERO'];

/** The element's payment status — the Recce Report "Payment Status" vocabulary. */
export type PaymentStatus = 'PAID' | 'UNPAID' | 'NOT_PAYABLE' | CostIssue;

/** Short labels (report cells, summary). */
export const PAYMENT_STATUS_LABELS: Record<Exclude<PaymentStatus, 'PAID'>, string> = {
  UNPAID: 'Unpaid',
  NOT_PAYABLE: 'Not payable',
  NO_STATE: 'No state',
  SIZE_MISSING: 'Size missing',
  RATE_MISSING: 'Rate missing',
  AMOUNT_ZERO: 'Amount ₹0',
};

/** Longer, plain-words reasons for the "Held" list / sheet. */
export const HOLD_REASON_LABELS: Record<CostIssue, string> = {
  NO_STATE: 'No state on outlet',
  SIZE_MISSING: 'Size missing',
  RATE_MISSING: 'Rate missing',
  AMOUNT_ZERO: 'Amount rounds to ₹0',
};

/** The unit a rate must be quoted in for an element measured this way. */
export function unitForMeasurement(measurement: string | null | undefined): RateUnit {
  return measurement === 'UNIT' ? 'PIECE' : 'SQFT';
}

/** The approved rate IN FORCE for one vendor × state × element type. */
export interface RateInForce {
  id: string;
  approvedPaise: bigint;
  approvedVersion: number;
  /** The unit the amount was APPROVED in (ElementRate.approvedUnit) — never the draft's unit. */
  unit: RateUnit;
}

/** The key rates are looked up by. vendorId / posmTypeId are cuids (globally unique), stateKey normalised. */
export function rateKey(vendorId: string, stateKeyValue: string, posmTypeId: string): string {
  return `${vendorId}|${stateKeyValue}|${posmTypeId}`;
}

/** A frozen payment-line snapshot (the element is PAID). */
export interface PaidSnapshot {
  reportCode: string;
  amountPaise: bigint;
  ratePaise: bigint;
  qtyCenti: number;
  unit: RateUnit;
  rateId: string;
  rateVersion: number;
}

/** One installed element, as the loader reads it. */
export interface CostElementInput {
  posmTypeId: string;
  measurement: string | null | undefined;
  dimensions: unknown;
  /** The ATTRIBUTED vendor: the installer's vendor, else the outlet's (element-cost.loader attributedVendor). */
  vendorId: string | null;
  /** The outlet's state (Site.state). */
  siteState: string | null | undefined;
  installation: { status: string; hoReviewStatus: string };
  paid?: PaidSnapshot | null;
}

export interface ElementCost {
  status: PaymentStatus;
  /** Audit-approved (D2). */
  payable: boolean;
  /** The first cost problem (independent of payability), null when costable / paid. */
  issue: CostIssue | null;
  /** Plain-words detail for a problem (e.g. which state / vendor / unit mismatch). */
  issueDetail: string | null;
  qtyCenti: number | null;
  unit: RateUnit;
  ratePaise: bigint | null;
  amountPaise: bigint | null;
  rateId: string | null;
  rateVersion: number | null;
  /** PR-000N when PAID. */
  reportCode: string | null;
}

/**
 * Quantity in hundredths for COSTING: DIMENSION → exact area (sq ft, 2 dp, half-up — the same
 * {@link elementArea} the report's Total Dimm uses); UNIT → 1.00. Unlike the report display, an
 * unknown or blank size unit is NOT assumed to be feet here — it is a size problem (held), and so is
 * a zero / negative / missing area.
 */
export function elementQty(
  measurement: string | null | undefined,
  dimensions: unknown,
): { qtyCenti: number } | { problem: string } {
  if (measurement === 'UNIT') return { qtyCenti: 100 };
  const a = elementArea(dimensions);
  if (!a) return { problem: 'The element has no usable width × height.' };
  if (a.unit === 'unknown') return { problem: `Unknown size unit '${a.rawUnit}' — the size can't be converted to sq ft.` };
  if (a.unit === 'blank') return { problem: "The size has no unit — it can't be converted to sq ft." };
  if (!Number.isSafeInteger(a.centi) || a.centi <= 0) return { problem: 'The element has no usable width × height.' };
  return { qtyCenti: a.centi };
}

/** {@link elementQty}'s hundredths, or null when the size can't be used. */
export function elementQtyCenti(measurement: string | null | undefined, dimensions: unknown): number | null {
  const q = elementQty(measurement, dimensions);
  return 'qtyCenti' in q ? q.qtyCenti : null;
}

/** Cost one installed element. `lookup` returns the APPROVED rate in force for a key, if any. */
export function computeElementCost(
  el: CostElementInput,
  lookup: (key: string) => RateInForce | undefined,
): ElementCost {
  const payable = isInstallAudited(el.installation);
  const unit = unitForMeasurement(el.measurement);

  if (el.paid) {
    // The payment line is the truth for a paid element — later rate / size / type changes never move it.
    return {
      status: 'PAID',
      payable,
      issue: null,
      issueDetail: null,
      qtyCenti: el.paid.qtyCenti,
      unit: el.paid.unit,
      ratePaise: el.paid.ratePaise,
      amountPaise: el.paid.amountPaise,
      rateId: el.paid.rateId,
      rateVersion: el.paid.rateVersion,
      reportCode: el.paid.reportCode,
    };
  }

  let issue: CostIssue | null = null;
  let issueDetail: string | null = null;
  let qtyCenti: number | null = null;
  let rate: RateInForce | undefined;

  const sk = stateKey(el.siteState);
  if (!sk) {
    issue = 'NO_STATE';
    issueDetail = 'The outlet has no state, so no rate can apply.';
  } else {
    const q = elementQty(el.measurement, el.dimensions);
    qtyCenti = 'qtyCenti' in q ? q.qtyCenti : null;
    if (!('qtyCenti' in q)) {
      issue = 'SIZE_MISSING';
      issueDetail = q.problem;
    } else if (!el.vendorId) {
      issue = 'RATE_MISSING';
      issueDetail = 'Neither the installer nor the outlet has a vendor, so no rate can apply.';
    } else {
      rate = lookup(rateKey(el.vendorId, sk, el.posmTypeId));
      if (!rate) {
        issue = 'RATE_MISSING';
        issueDetail = 'No approved rate for this vendor, state and element.';
      } else if (rate.unit !== unit) {
        // The element type's measurement changed after the rate was approved — the rate's unit no
        // longer fits; it must be re-entered (unlock → edit → approve). Held loudly, never mis-priced.
        issue = 'RATE_MISSING';
        issueDetail = `The approved rate is per ${rate.unit === 'SQFT' ? 'sq ft' : 'piece'} but this element is now measured per ${unit === 'SQFT' ? 'sq ft' : 'piece'} — re-enter the rate.`;
        rate = undefined;
      }
    }
  }

  const amountPaise = rate && qtyCenti != null ? amountPaiseFor(qtyCenti, rate.approvedPaise) : null;
  if (amountPaise === 0n && !issue) {
    // A tiny element × a tiny rate can round to ₹0 — never a ₹0 payment line; held loudly instead.
    issue = 'AMOUNT_ZERO';
    issueDetail = 'Amount rounds to ₹0.';
  }
  const status: PaymentStatus = !payable ? 'NOT_PAYABLE' : issue ?? 'UNPAID';
  return {
    status,
    payable,
    issue,
    issueDetail,
    qtyCenti: issue === 'NO_STATE' ? null : qtyCenti,
    unit,
    ratePaise: rate ? rate.approvedPaise : null,
    amountPaise,
    rateId: rate ? rate.id : null,
    rateVersion: rate ? rate.approvedVersion : null,
    reportCode: null,
  };
}

/** The "Payment Status" label for one element. */
export function paymentStatusLabel(c: Pick<ElementCost, 'status' | 'reportCode'>): string {
  return c.status === 'PAID' ? `Paid ${c.reportCode ?? ''}`.trim() : PAYMENT_STATUS_LABELS[c.status];
}

// ── Recce Report cost cells ──────────────────────────────────────────────────────────────────

const emptyCell = (): Cell => ({ t: 'empty' });

/** One element's cost cell: the amount, a problem chip, or empty when not installed. */
export function elementCostCell(c: ElementCost | null | undefined): Cell {
  if (!c) return emptyCell();
  if (c.status !== 'PAID' && c.issue) return { t: 'status', v: PAYMENT_STATUS_LABELS[c.issue], tone: 'rejected' };
  if (c.amountPaise != null) return { t: 'text', v: formatRupees(c.amountPaise) };
  return emptyCell();
}

/**
 * The 4 cost cells for ONE report row (one recce), from its installed elements by slot. `installed`
 * = the recce has an installation. Not installed → all empty.
 */
export function costCellsForRow(
  installed: boolean,
  bySlot: ReadonlyMap<number, ElementCost>,
): Record<'el1Cost' | 'el2Cost' | 'installCost' | 'paymentStatus', Cell> {
  const el1 = bySlot.get(1);
  const el2 = bySlot.get(2);
  const costs = [...bySlot.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  if (!installed || costs.length === 0) {
    return { el1Cost: elementCostCell(el1), el2Cost: elementCostCell(el2), installCost: emptyCell(), paymentStatus: emptyCell() };
  }

  // Installation Cost: the full sum only when EVERY installed element has an amount; otherwise the
  // first problem as a chip (never a misleading partial sum).
  const firstIssue = costs.find((c) => c.status !== 'PAID' && c.issue)?.issue ?? null;
  const installCost: Cell = firstIssue
    ? { t: 'status', v: PAYMENT_STATUS_LABELS[firstIssue], tone: 'rejected' }
    : costs.every((c) => c.amountPaise != null)
      ? { t: 'text', v: formatRupees(costs.reduce((s, c) => s + (c.amountPaise as bigint), 0n)) }
      : emptyCell();

  // Payment Status: the distinct element statuses in slot order.
  const labels = [...new Set(costs.map(paymentStatusLabel))];
  const statuses = new Set(costs.map((c) => c.status));
  const tone: StatusTone = [...statuses].every((s) => s === 'PAID')
    ? 'approved'
    : [...statuses].some((s) => (COST_ISSUES as readonly string[]).includes(s))
      ? 'rejected'
      : statuses.has('UNPAID')
        ? 'pending'
        : 'neutral';
  return {
    el1Cost: elementCostCell(el1),
    el2Cost: elementCostCell(el2),
    installCost,
    paymentStatus: { t: 'status', v: labels.join(' · '), tone },
  };
}
