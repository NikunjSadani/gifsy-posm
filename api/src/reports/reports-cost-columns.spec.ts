// Recce Report cost columns (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5): present for CLIENT_ADMIN /
// GIFSY_ADMIN / AUDITOR_ADMIN (owner O2) callers (screen JSON + xlsx), ABSENT for VENDOR_HO and AUDITOR
// (columns AND cells), absent for every
// consumer that doesn't opt in (analytics drill-down / ASM approval-records xlsx), not sortable.
import * as XLSX from 'xlsx';
import type { Readable } from 'node:stream';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '../common/guards/roles.guard';
import { ReportsService } from './reports.service';
import { ReportsController } from './reports.controller';
import {
  COST_COLUMNS,
  CURATED_COLUMNS,
  REPORT_SORT_KEYS,
  canSeeElementCosts,
  reportColumns,
} from './outlet-execution.helper';
import { ElementCostService } from '../payments/element-cost.loader';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

const site = () => ({
  id: 's1', clientId: 'c1', code: 'K1', name: 'Shop', state: 'Maharashtra', status: 'ACTIVE', vendorId: 'vend1',
  rsCode: null, rsName: null, vendor: { name: 'Vendor 1' }, _count: { recces: 1 },
  recces: [
    {
      id: 'recA', recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED', capturedAt: null,
      receivedAt: new Date('2026-11-01T00:00:00Z'), reviewedAt: null, hoReviewedAt: null,
      submittedBy: null, approvedBy: null, hoReviewedBy: null, posms: [],
      installation: { status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE' },
    },
  ],
});

const COST_CELLS = {
  el1Cost: { t: 'text', v: '₹75.00' },
  el2Cost: { t: 'empty' },
  installCost: { t: 'text', v: '₹75.00' },
  paymentStatus: { t: 'status', v: 'Unpaid', tone: 'pending' },
} as const;

function make() {
  const prisma = { site: { findMany: jest.fn().mockResolvedValue([site()]) } };
  const costCellsForRecces = jest.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, { ...COST_CELLS }])));
  const costs = { costCellsForRecces } as unknown as ElementCostService;
  const service = new ReportsService(prisma as unknown as PrismaService, {} as never, {} as never, costs);
  return { service, prisma, costCellsForRecces };
}

const admin: JwtPayload = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'A' };
const vendorHo: JwtPayload = { sub: 'v1', role: 'VENDOR_HO', clientId: 'c1', vendorId: 'vend1', name: 'V' };
const auditorAdmin: JwtPayload = { sub: 'aa1', role: 'AUDITOR_ADMIN', clientId: 'c1', name: 'Lead' };
const auditor: JwtPayload = { sub: 'au1', role: 'AUDITOR', clientId: 'c1', name: 'Aud' };

async function streamToBuffer(s: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
const xlsxHeader = async (s: Readable) => {
  const wb = XLSX.read(await streamToBuffer(s), { type: 'buffer' });
  return XLSX.utils.sheet_to_json<string[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
};

describe('Recce Report cost columns', () => {
  it('role gate: CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN (owner O2); AUDITOR / VENDOR_HO / VENDOR_FIELD / ASM no', () => {
    expect(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN'].map(canSeeElementCosts)).toEqual([true, true, true]);
    expect(['AUDITOR', 'VENDOR_HO', 'VENDOR_FIELD', 'ASM', '', undefined].map(canSeeElementCosts)).toEqual([false, false, false, false, false, false]);
  });

  it('AUDITOR_ADMIN (owner O2): screen JSON + xlsx carry the cost columns and values, tenant-pinned like HO', async () => {
    const { service, prisma, costCellsForRecces } = make();
    const res = await service.outletExecution(auditorAdmin, {}, { includeCosts: true });
    expect(res.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['el1Cost', 'el2Cost', 'installCost', 'paymentStatus']));
    expect(res.rows[0].cells.el1Cost).toEqual(COST_CELLS.el1Cost);
    expect(costCellsForRecces).toHaveBeenCalledWith(['recA'], 'c1');
    // Tenant-wide like CLIENT_ADMIN: pinned to its clientId, never vendor-confined.
    const where = prisma.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where).not.toHaveProperty('vendorId');
    const x = make();
    x.prisma.site.findMany.mockResolvedValueOnce([site()]).mockResolvedValue([]);
    const [h, r] = await xlsxHeader(x.service.outletExecutionXlsxStream(auditorAdmin, {}, { includeCosts: true }));
    expect(r[h.indexOf('Installation Cost')]).toBe('₹75.00');
  });

  it('a plain AUDITOR never receives cost columns or cells, even if asked', async () => {
    const { service, costCellsForRecces } = make();
    const res = await service.outletExecution(auditor, {}, { includeCosts: true });
    expect(res.columns).toBe(CURATED_COLUMNS);
    expect(costCellsForRecces).not.toHaveBeenCalled();
  });

  it('layout: 4 cost columns right after Remarks; without costs the SAME 57-column array; never sortable', () => {
    const cols = reportColumns('all', true);
    const at = cols.findIndex((c) => c.key === 'remarks');
    expect(cols.slice(at + 1, at + 5).map((c) => c.label)).toEqual(['Element 1 Cost', 'Element 2 Cost', 'Installation Cost', 'Payment Status']);
    expect(cols).toHaveLength(61);
    expect(reportColumns('all', false)).toBe(CURATED_COLUMNS);
    for (const c of COST_COLUMNS) expect(REPORT_SORT_KEYS).not.toContain(c.key);
  });

  it('screen JSON: admin gets the columns + cells (one batched lookup, tenant-pinned)', async () => {
    const { service, costCellsForRecces } = make();
    const res = await service.outletExecution(admin, {}, { includeCosts: true });
    expect(res.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['el1Cost', 'el2Cost', 'installCost', 'paymentStatus']));
    expect(res.rows[0].cells.paymentStatus).toEqual(COST_CELLS.paymentStatus);
    expect(costCellsForRecces).toHaveBeenCalledTimes(1);
    expect(costCellsForRecces).toHaveBeenCalledWith(['recA'], 'c1');
  });

  it('screen JSON: VENDOR_HO never receives cost columns or cells, even if asked', async () => {
    const { service, costCellsForRecces } = make();
    const res = await service.outletExecution(vendorHo, {}, { includeCosts: true });
    expect(res.columns).toBe(CURATED_COLUMNS);
    for (const k of ['el1Cost', 'el2Cost', 'installCost', 'paymentStatus']) expect(res.rows[0].cells).not.toHaveProperty(k);
    expect(costCellsForRecces).not.toHaveBeenCalled();
  });

  it('no opt-in (analytics drill-down / ASM records exports) → unchanged layout even for an admin', async () => {
    const { service, costCellsForRecces } = make();
    const res = await service.outletExecution(admin, {});
    expect(res.columns).toBe(CURATED_COLUMNS);
    const h = (await xlsxHeader(service.outletExecutionXlsxStream(admin, {}, { siteIds: new Set(['s1']) })))[0];
    expect(h).toEqual(CURATED_COLUMNS.map((c) => c.label));
    expect(costCellsForRecces).not.toHaveBeenCalled();
  });

  it('xlsx: admin file has the cost columns + values; VENDOR_HO file does not', async () => {
    const a = make();
    a.prisma.site.findMany.mockResolvedValueOnce([site()]).mockResolvedValue([]);
    const [h, r] = await xlsxHeader(a.service.outletExecutionXlsxStream(admin, {}, { includeCosts: true }));
    expect(r[h.indexOf('Element 1 Cost')]).toBe('₹75.00');
    expect(r[h.indexOf('Payment Status')]).toBe('Unpaid');
    const v = make();
    v.prisma.site.findMany.mockResolvedValueOnce([site()]).mockResolvedValue([]);
    const [hv] = await xlsxHeader(v.service.outletExecutionXlsxStream(vendorHo, {}, { includeCosts: true }));
    expect(hv).toEqual(CURATED_COLUMNS.map((c) => c.label));
    expect(hv.some((x) => /Cost|Payment Status/.test(x))).toBe(false);
    expect(v.costCellsForRecces).not.toHaveBeenCalled();
  });

  it('controller passes includeCosts by role', async () => {
    const outletExecution = jest.fn().mockResolvedValue({});
    const outletExecutionXlsxStream = jest.fn().mockReturnValue(require('node:stream').Readable.from([]));
    const ctl = new ReportsController({ outletExecution, outletExecutionXlsxStream } as never);
    await ctl.outletExecution(admin, {});
    await ctl.outletExecution(vendorHo, {});
    await ctl.outletExecution(auditorAdmin, {});
    expect(outletExecution.mock.calls.map((c) => c[2])).toEqual([{ includeCosts: true }, { includeCosts: false }, { includeCosts: true }]);
    ctl.outletExecutionXlsx(admin, {});
    ctl.outletExecutionXlsx(vendorHo, {});
    ctl.outletExecutionXlsx(auditorAdmin, {});
    expect(outletExecutionXlsxStream.mock.calls.map((c) => c[2])).toEqual([{ includeCosts: true }, { includeCosts: false }, { includeCosts: true }]);
  });

  it('controller @Roles: AUDITOR_ADMIN opens the report (JSON / xlsx / pptx); AUDITOR / ASM / VENDOR_FIELD → 403; the whole email digest (config read/write, preview, send-now) stays HO-only', () => {
    const guard = new RolesGuard(new Reflector());
    const proto = ReportsController.prototype as unknown as Record<string, unknown>;
    const ctx = (role: string, h: string) =>
      ({ getHandler: () => proto[h], getClass: () => ReportsController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;
    const reads = ['outletExecution', 'outletExecutionXlsx', 'outletExecutionPptx'];
    for (const h of reads) {
      expect(guard.canActivate(ctx('AUDITOR_ADMIN', h))).toBe(true);
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
      for (const role of ['AUDITOR', 'ASM', 'VENDOR_FIELD']) expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
    }
    // Owner 2026-12-08: "auditor admin cannot see the email; the recipients will be decided by Kwality HO".
    for (const h of ['getConfig', 'preview', 'putConfig', 'sendNow']) {
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
      for (const role of ['AUDITOR_ADMIN', 'AUDITOR', 'VENDOR_HO']) expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
    }
  });

  it('ElementCostService builds cells from installed elements + approved rates (skips "site-" rows)', async () => {
    const row = {
      id: 'ip1', installationId: 'i1',
      reccePosm: { slotNo: 1, dimensions: { width: 3, height: 2, unit: 'ft' }, posmTypeId: 'pt1', posmType: { code: 'GSB', name: 'GSB', measurement: 'DIMENSION' } },
      installation: { clientId: 'c1', recceId: 'recA', siteId: 's1', status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE', vendorId: 'vend1', vendor: { code: 'V1', name: 'V' }, submittedBy: { vendorId: 'vend1', vendor: { code: 'V1', name: 'V' } }, site: { code: 'K1', name: 'Shop', state: 'maharashtra ', status: 'ACTIVE', vendorId: 'vend1', vendor: { code: 'V1', name: 'V' } } },
      paymentLine: null,
    };
    const prisma = {
      installPosm: { findMany: jest.fn().mockResolvedValue([row]) },
      elementRate: { findMany: jest.fn().mockResolvedValue([{ id: 'r1', vendorId: 'vend1', stateKey: 'maharashtra', posmTypeId: 'pt1', approvedPaise: 1250n, approvedVersion: 1, approvedUnit: 'SQFT' }]) },
    };
    const svc = new ElementCostService(prisma as unknown as PrismaService);
    const out = await svc.costCellsForRecces(['recA', 'site-s9'], 'c1');
    expect(prisma.installPosm.findMany.mock.calls[0][0].where).toEqual({ installation: { recceId: { in: ['recA'] }, clientId: 'c1' } });
    expect(prisma.elementRate.findMany.mock.calls[0][0].where).toEqual({ clientId: { in: ['c1'] }, approvedPaise: { not: null } });
    expect(out.get('recA')).toEqual({ ...COST_CELLS });
  });
});
