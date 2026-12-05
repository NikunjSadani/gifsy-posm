// Element-cost rules (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §2–3): quantity, rounding, rate lookup
// by (vendor, state key, element), hold reasons, payable rule incl. HO overrule, PAID snapshot, cells.
import {
  computeElementCost,
  costCellsForRow,
  elementQtyCenti,
  rateKey,
  type CostElementInput,
  type ElementCost,
  type RateInForce,
} from './element-cost';
import { amountPaiseFor, centiToDecimalString, formatRupees, parseRupeesToPaise, paiseToNumber } from '../common/money';
import { stateKey, stateLabel } from '../common/state-key';
import { totalDimmLabel } from '../reports/outlet-execution.helper';
import { decimalToCenti } from './element-cost.loader';
import { Prisma } from '@prisma/client';

const AUDITED = { status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE' };
const rate = (over: Partial<RateInForce> = {}): RateInForce => ({ id: 'r1', approvedPaise: 1250n, approvedVersion: 2, unit: 'SQFT', ...over });
const el = (over: Partial<CostElementInput> = {}): CostElementInput => ({
  posmTypeId: 'pt1',
  measurement: 'DIMENSION',
  dimensions: { width: 3, height: 2, unit: 'ft' },
  vendorId: 'v1',
  siteState: 'Maharashtra',
  installation: AUDITED,
  ...over,
});
const lookupOf = (m: Record<string, RateInForce>) => (k: string) => m[k];
const std = lookupOf({ [rateKey('v1', 'maharashtra', 'pt1')]: rate() });

describe('state key normalisation (D5)', () => {
  it('ignores case, outer and repeated inner spaces', () => {
    expect(stateKey('  Tamil   Nadu ')).toBe('tamil nadu');
    expect(stateKey('MAHARASHTRA')).toBe(stateKey(' maharashtra'));
    expect(stateKey('Tamil\tNadu')).toBe('tamil nadu');
    expect(stateLabel('  Tamil   Nadu ')).toBe('Tamil Nadu');
  });
  it('blank / null → no key', () => {
    expect(stateKey('   ')).toBe('');
    expect(stateKey(null)).toBe('');
    expect(stateKey(undefined)).toBe('');
  });
});

describe('money helpers', () => {
  it('parses rupees strictly into paise', () => {
    expect(parseRupeesToPaise(12.5)).toBe(1250n);
    expect(parseRupeesToPaise('₹ 1,234.05')).toBe(123405n);
    expect(parseRupeesToPaise('Rs. 7')).toBe(700n);
    expect(parseRupeesToPaise(0.1 + 0.2)).toBe(30n); // binary noise is not a 3rd decimal
    expect(parseRupeesToPaise(12.345)).toBeNull(); // > 2 dp
    expect(parseRupeesToPaise('12.345')).toBeNull();
    expect(parseRupeesToPaise(0)).toBeNull();
    expect(parseRupeesToPaise(-5)).toBeNull();
    expect(parseRupeesToPaise('abc')).toBeNull();
    expect(parseRupeesToPaise('=1+1')).toBeNull();
    expect(parseRupeesToPaise(1_000_000)).toBe(100_000_000n);
    expect(parseRupeesToPaise(1_000_000.01)).toBeNull(); // over the sane max
    expect(parseRupeesToPaise(Number.NaN)).toBeNull();
    expect(parseRupeesToPaise(null)).toBeNull();
  });
  it('rounds qty × rate HALF-UP to whole paise', () => {
    expect(amountPaiseFor(150, 333n)).toBe(500n); // 1.50 × 3.33 = 4.995 → ₹5.00
    expect(amountPaiseFor(149, 333n)).toBe(496n); // 4.9617 → 4.96
    expect(amountPaiseFor(100, 1n)).toBe(1n);
    expect(amountPaiseFor(50, 1n)).toBe(1n); // 0.005 → 0.01 (half-up)
    expect(amountPaiseFor(49, 1n)).toBe(0n);
  });
  it('formats Indian grouping', () => {
    expect(formatRupees(123456789n)).toBe('₹12,34,567.89');
    expect(formatRupees(100000n)).toBe('₹1,000.00');
    expect(formatRupees(5n)).toBe('₹0.05');
  });
  it('converts quantities exactly', () => {
    expect(centiToDecimalString(1234)).toBe('12.34');
    expect(centiToDecimalString(5)).toBe('0.05');
    expect(decimalToCenti(new Prisma.Decimal('12.34'))).toBe(1234);
    expect(() => paiseToNumber(2n ** 60n)).toThrow();
  });
});

describe('quantity', () => {
  it('DIMENSION = sq ft (2 dp) — exactly the report Total Dimm', () => {
    const dims = { width: 1.2, height: 0.9, unit: 'm' };
    const q = elementQtyCenti('DIMENSION', dims)!;
    expect(q).toBe(1163); // 1.2m × 0.9m = 11.6250 sq ft → 11.63
    expect(String(q / 100)).toBe(totalDimmLabel(dims, 'DIMENSION'));
    expect(elementQtyCenti('DIMENSION', { width: 36, height: 24, unit: 'in' })).toBe(600);
  });
  it('UNIT = 1 piece regardless of dims', () => {
    expect(elementQtyCenti('UNIT', null)).toBe(100);
  });
  it('missing / zero / negative size → null', () => {
    expect(elementQtyCenti('DIMENSION', null)).toBeNull();
    expect(elementQtyCenti('DIMENSION', { width: 0, height: 3 })).toBeNull();
    expect(elementQtyCenti('DIMENSION', { width: -2, height: 3 })).toBeNull();
    expect(elementQtyCenti('DIMENSION', { width: 'x', height: 3 })).toBeNull();
  });
});

describe('computeElementCost', () => {
  it('costs a DIMENSION element: 6 sq ft × ₹12.50 = ₹75.00, UNPAID', () => {
    const c = computeElementCost(el(), std);
    expect(c).toMatchObject({ status: 'UNPAID', payable: true, issue: null, qtyCenti: 600, unit: 'SQFT', ratePaise: 1250n, amountPaise: 7500n, rateId: 'r1', rateVersion: 2 });
  });

  it('matches the rate whatever the outlet state casing/spacing', () => {
    expect(computeElementCost(el({ siteState: '  MAHA rashtra' }), std).issue).toBe('RATE_MISSING');
    expect(computeElementCost(el({ siteState: '  MAHARASHTRA  ' }), std).status).toBe('UNPAID');
  });

  it('UNIT element: 1 piece × rate (PIECE rate)', () => {
    const lookup = lookupOf({ [rateKey('v1', 'maharashtra', 'pt2')]: rate({ id: 'r2', unit: 'PIECE', approvedPaise: 49999n }) });
    const c = computeElementCost(el({ posmTypeId: 'pt2', measurement: 'UNIT', dimensions: null }), lookup);
    expect(c).toMatchObject({ status: 'UNPAID', qtyCenti: 100, unit: 'PIECE', amountPaise: 49999n });
  });

  it('uses the FINAL (reclassified) element type + dimensions it is given', () => {
    // After a reclassify the ReccePosm carries the new type (pt3) and its dims — the rate for pt3 applies.
    const lookup = lookupOf({ [rateKey('v1', 'maharashtra', 'pt3')]: rate({ id: 'r3', approvedPaise: 1000n }) });
    const c = computeElementCost(el({ posmTypeId: 'pt3', dimensions: { width: 4, height: 6, unit: 'ft' } }), lookup);
    expect(c.amountPaise).toBe(24000n);
    // A reclassify UNIT → DIMENSION leaves dims null → held "Size missing", never a ₹0 line.
    expect(computeElementCost(el({ posmTypeId: 'pt3', dimensions: null }), lookup).status).toBe('SIZE_MISSING');
  });

  it('hold reasons: NO_STATE → SIZE_MISSING → RATE_MISSING (no vendor, no rate, unit mismatch)', () => {
    expect(computeElementCost(el({ siteState: '  ' }), std)).toMatchObject({ status: 'NO_STATE', issue: 'NO_STATE', amountPaise: null });
    expect(computeElementCost(el({ siteState: null, dimensions: null }), std).status).toBe('NO_STATE');
    expect(computeElementCost(el({ dimensions: {} }), std).status).toBe('SIZE_MISSING');
    expect(computeElementCost(el({ vendorId: null }), std)).toMatchObject({ status: 'RATE_MISSING', issueDetail: expect.stringMatching(/has a vendor/) });
    expect(computeElementCost(el({ vendorId: 'v2' }), std).status).toBe('RATE_MISSING');
    const pieceRate = lookupOf({ [rateKey('v1', 'maharashtra', 'pt1')]: rate({ unit: 'PIECE' }) });
    expect(computeElementCost(el(), pieceRate)).toMatchObject({ status: 'RATE_MISSING', amountPaise: null, issueDetail: expect.stringMatching(/re-enter/) });
  });

  it('payable = AUDIT_APPROVED, or AUDIT_REJECTED overruled by HO (D2); else NOT_PAYABLE (cost still shown)', () => {
    expect(computeElementCost(el({ installation: { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' } }), std).status).toBe('UNPAID');
    for (const inst of [
      { status: 'SUBMITTED', hoReviewStatus: 'NONE' },
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' },
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' },
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'NONE' },
    ]) {
      const c = computeElementCost(el({ installation: inst }), std);
      expect(c.status).toBe('NOT_PAYABLE');
      expect(c.payable).toBe(false);
      expect(c.amountPaise).toBe(7500n);
    }
    // NOT_PAYABLE takes precedence over a cost problem in the status; the issue is still reported.
    const c = computeElementCost(el({ installation: { status: 'SUBMITTED', hoReviewStatus: 'NONE' }, siteState: '' }), std);
    expect(c).toMatchObject({ status: 'NOT_PAYABLE', issue: 'NO_STATE' });
  });

  it('a PAID element returns its frozen snapshot, never the live rate', () => {
    const c = computeElementCost(
      el({ paid: { reportCode: 'PR-0003', amountPaise: 1n, ratePaise: 1n, qtyCenti: 1, unit: 'SQFT', rateId: 'old', rateVersion: 1 } }),
      std,
    );
    expect(c).toMatchObject({ status: 'PAID', amountPaise: 1n, rateId: 'old', reportCode: 'PR-0003' });
  });
});

describe('costCellsForRow (Recce Report cells)', () => {
  const c = (over: Partial<ElementCost>): ElementCost => ({
    status: 'UNPAID', payable: true, issue: null, issueDetail: null, qtyCenti: 600, unit: 'SQFT',
    ratePaise: 1250n, amountPaise: 7500n, rateId: 'r1', rateVersion: 1, reportCode: null, ...over,
  });

  it('not installed → all empty', () => {
    expect(costCellsForRow(false, new Map())).toEqual({
      el1Cost: { t: 'empty' }, el2Cost: { t: 'empty' }, installCost: { t: 'empty' }, paymentStatus: { t: 'empty' },
    });
  });

  it('two costed elements → amounts, sum, "Unpaid"', () => {
    const cells = costCellsForRow(true, new Map([[1, c({})], [2, c({ amountPaise: 2500n })]]));
    expect(cells.el1Cost).toEqual({ t: 'text', v: '₹75.00' });
    expect(cells.installCost).toEqual({ t: 'text', v: '₹100.00' });
    expect(cells.paymentStatus).toEqual({ t: 'status', v: 'Unpaid', tone: 'pending' });
  });

  it('a held element → chip on the element, the install total and the status', () => {
    const cells = costCellsForRow(true, new Map([[1, c({})], [2, c({ status: 'RATE_MISSING', issue: 'RATE_MISSING', amountPaise: null })]]));
    expect(cells.el2Cost).toEqual({ t: 'status', v: 'Rate missing', tone: 'rejected' });
    expect(cells.installCost).toEqual({ t: 'status', v: 'Rate missing', tone: 'rejected' });
    expect(cells.paymentStatus).toEqual({ t: 'status', v: 'Unpaid · Rate missing', tone: 'rejected' });
  });

  it('paid → "Paid PR-0001" approved; not payable → neutral', () => {
    const paid = costCellsForRow(true, new Map([[1, c({ status: 'PAID', reportCode: 'PR-0001' })]]));
    expect(paid.paymentStatus).toEqual({ t: 'status', v: 'Paid PR-0001', tone: 'approved' });
    const np = costCellsForRow(true, new Map([[1, c({ status: 'NOT_PAYABLE', payable: false })]]));
    expect(np.paymentStatus).toEqual({ t: 'status', v: 'Not payable', tone: 'neutral' });
    expect(np.el1Cost).toEqual({ t: 'text', v: '₹75.00' });
  });
});

describe('audit fixes — exact area, size units, ₹0', () => {
  it('area is exact integer maths, half-up, no float noise; cm uses exactly 1/30.48', () => {
    // 30.48 cm × 30.48 cm = exactly 1.00 sq ft (the old 0.0328084 float factor gave 1.0000…).
    expect(elementQtyCenti('DIMENSION', { width: 30.48, height: 30.48, unit: 'cm' })).toBe(100);
    // 0.1 × 0.3 ft = 0.03 exactly (float gives 0.030000000000000002 — irrelevant now).
    expect(elementQtyCenti('DIMENSION', { width: 0.1, height: 0.3, unit: 'ft' })).toBe(3);
    // Half-up at exactly .005: 0.5 × 0.01 ft² = 0.005 → 0.01; 1.005 sq ft → 1.01 (float Math.round gave 1.00).
    expect(elementQtyCenti('DIMENSION', { width: 0.5, height: 0.01, unit: 'ft' })).toBe(1);
    expect(elementQtyCenti('DIMENSION', { width: 1.005, height: 1, unit: 'ft' })).toBe(101);
    expect(elementQtyCenti('DIMENSION', { width: 304.8, height: 304.8, unit: 'mm' })).toBe(100);
    expect(elementQtyCenti('DIMENSION', { width: 0.3048, height: 0.3048, unit: 'M' })).toBe(100);
    expect(elementQtyCenti('DIMENSION', { width: 12, height: 12, unit: 'inches' })).toBe(100);
    // Report display and cost share the formula.
    expect(totalDimmLabel({ width: 1.005, height: 1, unit: 'ft' }, 'DIMENSION')).toBe('1.01');
  });

  it('unknown / blank size unit: held SIZE_MISSING for costing; the report display keeps its feet default', () => {
    const cms = { width: 30, height: 30, unit: 'cms' };
    expect(computeElementCost(el({ dimensions: cms }), std)).toMatchObject({
      status: 'SIZE_MISSING', issueDetail: "Unknown size unit 'cms' — the size can't be converted to sq ft.",
    });
    expect(computeElementCost(el({ dimensions: { width: 3, height: 2 } }), std)).toMatchObject({ status: 'SIZE_MISSING', issueDetail: expect.stringMatching(/no unit/) });
    expect(totalDimmLabel(cms, 'DIMENSION')).toBe('900'); // display unchanged (treated as feet, as before)
  });

  it('an amount that rounds to ₹0 is held AMOUNT_ZERO (never a ₹0 line), shown as a chip', () => {
    const tiny = lookupOf({ [rateKey('v1', 'maharashtra', 'pt1')]: rate({ approvedPaise: 1n }) });
    const c = computeElementCost(el({ dimensions: { width: 0.1, height: 0.1, unit: 'ft' } }), tiny);
    expect(c).toMatchObject({ status: 'AMOUNT_ZERO', issue: 'AMOUNT_ZERO', amountPaise: 0n, issueDetail: 'Amount rounds to ₹0.' });
    const cells = costCellsForRow(true, new Map([[1, c]]));
    expect(cells.el1Cost).toEqual({ t: 'status', v: 'Amount ₹0', tone: 'rejected' });
    expect(cells.installCost).toEqual({ t: 'status', v: 'Amount ₹0', tone: 'rejected' });
    expect(cells.paymentStatus).toEqual({ t: 'status', v: 'Amount ₹0', tone: 'rejected' });
  });

  it('state key strips zero-width characters', () => {
    expect(stateKey('​Tamil‌ ‍Nadu⁠﻿')).toBe('tamil nadu');
  });
});
