// PaymentsService — preview == generate, confirm-total 409, never paid twice (next report excludes paid
// lines; a concurrent unique violation → clean 409, nothing saved), per-tenant PR-000N sequence, held
// list + snapshot, xlsx rebuilt from the stored snapshot only, summary, roles + tenancy, @Roles 403s.
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import * as XLSX from 'xlsx';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, any>;

interface El {
  id: string;
  clientId?: string;
  vendorId: string | null;
  state: string | null;
  posmTypeId: string;
  dims?: unknown;
  status?: string;
  ho?: string;
  slot?: number;
  site?: string;
  /** The INSTALLER's vendor (Installation.submittedBy.vendorId). Omitted = same as the outlet's vendor. */
  installer?: string | null;
  /** Installation.vendorId — the vendor FROZEN at submit (null = legacy row without one). */
  frozen?: string | null;
}
const installerOf = (e: El) => ('installer' in e ? e.installer! : e.vendorId);
/** The attribution rule, mirrored for the fake's vendor filter: frozen → installer's current → outlet's. */
const attributed = (e: El) => e.frozen ?? installerOf(e) ?? e.vendorId;

const uniqueErr = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' } as never);

function makeDb() {
  const db = {
    vendors: [
      { id: 'v1', clientId: 'c1', code: 'VEN1', name: 'Vendor One' },
      { id: 'v2', clientId: 'c1', code: 'VEN2', name: 'Vendor Two' },
      { id: 'vx', clientId: 'c2', code: 'VENX', name: 'Other tenant' },
    ],
    types: {
      pt1: { code: 'GSB', name: 'Glow Sign Board', measurement: 'DIMENSION' },
      pt2: { code: 'DNG', name: 'Dangler', measurement: 'UNIT' },
    } as Record<string, Row>,
    rates: [
      { id: 'r1', clientId: 'c1', vendorId: 'v1', stateKey: 'maharashtra', posmTypeId: 'pt1', approvedPaise: 1250n, approvedVersion: 3, unit: 'SQFT' },
      { id: 'r2', clientId: 'c1', vendorId: 'v1', stateKey: 'maharashtra', posmTypeId: 'pt2', approvedPaise: 5000n, approvedVersion: 1, unit: 'PIECE' },
      { id: 'r3', clientId: 'c1', vendorId: 'v2', stateKey: 'goa', posmTypeId: 'pt1', approvedPaise: 1000n, approvedVersion: 1, unit: 'SQFT' },
      { id: 'rd', clientId: 'c1', vendorId: 'v2', stateKey: 'goa', posmTypeId: 'pt2', approvedPaise: null, approvedVersion: 0, unit: 'PIECE' }, // draft only
      { id: 'rx', clientId: 'c2', vendorId: 'vx', stateKey: 'maharashtra', posmTypeId: 'pt1', approvedPaise: 99999n, approvedVersion: 1, unit: 'SQFT' },
    ] as Row[],
    els: [] as El[],
    reports: [] as Row[],
    lines: [] as Row[],
    audit: [] as Row[],
  };
  const vendorOf = (id: string | null) => db.vendors.find((v) => v.id === id) ?? null;
  const toRow = (e: El) => {
    const line = db.lines.find((l) => l.installPosmId === e.id);
    return {
      id: e.id,
      installationId: `inst-${e.site ?? e.id}`,
      reccePosm: { slotNo: e.slot ?? 1, dimensions: 'dims' in e ? e.dims : { width: 3, height: 2, unit: 'ft' }, posmTypeId: e.posmTypeId, posmType: db.types[e.posmTypeId] },
      installation: {
        clientId: e.clientId ?? 'c1', recceId: `rec-${e.site ?? e.id}`, siteId: `site-${e.site ?? e.id}`,
        status: e.status ?? 'AUDIT_APPROVED', hoReviewStatus: e.ho ?? 'NONE',
        vendorId: e.frozen ?? null,
        vendor: e.frozen ? vendorOf(e.frozen) : null,
        submittedBy: { vendorId: installerOf(e), vendor: vendorOf(installerOf(e)) },
        site: { code: `OUT-${e.site ?? e.id}`, name: `Outlet ${e.site ?? e.id}`, state: e.state, status: 'ACTIVE', vendorId: e.vendorId, vendor: vendorOf(e.vendorId) },
      },
      paymentLine: line
        ? { qty: new Prisma.Decimal(line.qty), unit: line.unit, ratePaise: line.ratePaise, amountPaise: line.amountPaise, rateId: line.rateId, rateVersion: line.rateVersion, report: { code: db.reports.find((r) => r.id === line.reportId)!.code } }
        : null,
    };
  };
  const prisma: Row = {
    vendor: {
      findMany: jest.fn(async ({ where }) => db.vendors.filter((v) => v.clientId === where.clientId && (!where.id || where.id.in.includes(v.id)))),
    },
    posmType: { findMany: jest.fn(async () => Object.entries(db.types).map(([id, t]) => ({ id, ...t }))) },
    elementRate: {
      // approvedUnit defaults to the rate's unit in these fixtures unless a test sets it explicitly.
      findMany: jest.fn(async ({ where }) =>
        db.rates
          .filter((r) => where.clientId.in.includes(r.clientId) && r.approvedPaise != null)
          .map((r) => ({ ...r, approvedUnit: 'approvedUnit' in r ? r.approvedUnit : r.unit }))),
    },
    installPosm: {
      findMany: jest.fn(async ({ where, take, cursor }) => {
        let rows = db.els
          .filter((e) => (e.clientId ?? 'c1') === where.installation.clientId)
          .filter((e) => !where.id?.in || where.id.in.includes(e.id))
          .filter((e) => {
            const or = where.installation.OR;
            if (!or) return true;
            // Assert the service sends EXACTLY the attribution filter, then apply it.
            const ids = or[0].vendorId.in;
            expect(or).toEqual([
              { vendorId: { in: ids } },
              { vendorId: null, submittedBy: { vendorId: { in: ids } } },
              { vendorId: null, submittedBy: { vendorId: null }, site: { vendorId: { in: ids } } },
            ]);
            return ids.includes(attributed(e));
          })
          .filter((e) => !(where.paymentLine?.is === null) || !db.lines.some((l) => l.installPosmId === e.id))
          .sort((a, b) => a.id.localeCompare(b.id));
        if (cursor) rows = rows.filter((e) => e.id > cursor.id);
        return (take ? rows.slice(0, take) : rows).map(toRow);
      }),
    },
    paymentReport: {
      aggregate: jest.fn(async ({ where }) => ({ _max: { number: db.reports.filter((r) => r.clientId === where.clientId).reduce((m, r) => Math.max(m, r.number), 0) || null } })),
      create: jest.fn(async ({ data }) => {
        if (db.reports.some((r) => r.clientId === data.clientId && r.number === data.number)) throw uniqueErr();
        const r = { id: `rep${db.reports.length + 1}`, generatedAt: new Date('2026-12-05T06:30:00Z'), ...data };
        db.reports.push(r);
        return r;
      }),
      findMany: jest.fn(async ({ where }) =>
        db.reports.filter((r) => r.clientId === where.clientId && (!where.id || r.id === where.id)).sort((a, b) => b.number - a.number).map((r) => ({ ...r, generatedBy: { name: 'Audi' } }))),
      findFirst: jest.fn(async ({ where }) => {
        const r = db.reports.find((x) => x.id === where.id && x.clientId === where.clientId);
        return r ? { ...r, generatedBy: { name: 'Audi' } } : null;
      }),
    },
    paymentReportLine: {
      createMany: jest.fn(async ({ data }) => {
        for (const d of data) {
          if (db.lines.some((l) => l.installPosmId === d.installPosmId)) throw uniqueErr();
          db.lines.push({ id: `l${db.lines.length + 1}`, ...d });
        }
        return { count: data.length };
      }),
      findMany: jest.fn(async ({ where }) =>
        db.lines.filter((l) => l.reportId === where.reportId && l.clientId === where.clientId).map((l) => ({ ...l, qty: new Prisma.Decimal(l.qty) }))),
      groupBy: jest.fn(async ({ where }) => {
        const g = new Map<string, Row>();
        for (const l of db.lines.filter((x) => x.clientId === where.clientId && (!where.vendorId || x.vendorId === where.vendorId))) {
          const k = `${l.vendorId}|${l.posmTypeId}|${l.unit}`;
          const a = g.get(k) ?? { vendorId: l.vendorId, posmTypeId: l.posmTypeId, unit: l.unit, _count: { _all: 0 }, _sum: { amountPaise: 0n, qty: new Prisma.Decimal(0) } };
          a._count._all += 1;
          a._sum.amountPaise += l.amountPaise;
          a._sum.qty = a._sum.qty.plus(l.qty);
          g.set(k, a);
        }
        return [...g.values()];
      }),
    },
    auditLog: { create: jest.fn(async ({ data }) => db.audit.push(data)) },
    $executeRaw: jest.fn(async () => 1),
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const snap = { reports: [...db.reports], lines: [...db.lines], audit: [...db.audit] };
    try {
      return await fn(prisma);
    } catch (e) {
      Object.assign(db, snap);
      throw e;
    }
  });
  return { db, prisma, svc: new PaymentsService(prisma as unknown as PrismaService) };
}

/** The confirmation fields a generate needs, taken from a preview. */
const confirmOf = (p: { totalPaise: number; lineCount: number; fingerprint: string; installPosmIds: string[]; previewToken: string }) => ({
  confirmTotalPaise: p.totalPaise, confirmLineCount: p.lineCount, fingerprint: p.fingerprint,
  installPosmIds: p.installPosmIds, previewToken: p.previewToken,
});
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-preview-tokens';
/** Preview then generate exactly what was previewed. */
const genNow = async (svc: PaymentsService, user: JwtPayload, vendorIds: string[] = []) =>
  svc.generate(user, { vendorIds, ...confirmOf(await svc.preview(user, vendorIds)) });
const FP0 = '0'.repeat(64);

// Owner rule 11 (multi-auditor plan): preview + generate are AUDITOR_ADMIN-only; a plain AUDITOR lost
// payments entirely (preview, generate, summary, history, xlsx).
const lead: JwtPayload = { sub: 'a1', role: 'AUDITOR_ADMIN', clientId: 'c1', name: 'Audi' };
const auditor: JwtPayload = { sub: 'a9', role: 'AUDITOR', clientId: 'c1', name: 'Plain Auditor' };
const ho: JwtPayload = { sub: 'h1', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'Hoa' };
const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'c1', name: 'Op', assumed: true };
const leadC2: JwtPayload = { sub: 'a2', role: 'AUDITOR_ADMIN', clientId: 'c2', name: 'X' };

/** A standard tenant: 2 payable + costable, 1 HO-overruled, 4 held, 2 not payable, 1 other-tenant. */
function seed(db: ReturnType<typeof makeDb>['db']) {
  db.els.push(
    { id: 'e01', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', site: 'A', slot: 1 }, // 6 sqft × 12.50 = 75.00
    { id: 'e02', vendorId: 'v1', state: ' MAHARASHTRA ', posmTypeId: 'pt2', site: 'A', slot: 2, dims: null }, // 1 × 50 = 50.00
    { id: 'e03', vendorId: 'v2', state: 'Goa', posmTypeId: 'pt1', dims: { width: 1.2, height: 0.9, unit: 'm' }, status: 'AUDIT_REJECTED', ho: 'APPROVED' }, // 11.63 × 10 = 116.30
    { id: 'e04', vendorId: 'v2', state: 'Goa', posmTypeId: 'pt2', dims: null }, // draft-only rate → RATE_MISSING
    { id: 'e05', vendorId: 'v1', state: '  ', posmTypeId: 'pt1' }, // NO_STATE
    { id: 'e06', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', dims: null }, // SIZE_MISSING
    { id: 'e07', vendorId: null, state: 'Goa', posmTypeId: 'pt1' }, // no vendor → RATE_MISSING
    { id: 'e08', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', status: 'SUBMITTED' }, // not payable
    { id: 'e09', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', status: 'AUDIT_REJECTED', ho: 'PENDING' }, // not payable
    { id: 'e10', clientId: 'c2', vendorId: 'vx', state: 'Maharashtra', posmTypeId: 'pt1' }, // other tenant
  );
}

describe('PaymentsService — preview', () => {
  it('lists payable lines per vendor × element, held items with reasons, not-payable count; no writes', async () => {
    const { svc, db, prisma } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    expect(p).toMatchObject({ vendorIds: [], lineCount: 3, totalPaise: 7500 + 5000 + 11630, heldCount: 4, notPayableCount: 2 });
    expect(p.vendors.map((v) => [v.vendorCode, v.lineCount, v.totalPaise])).toEqual([['VEN1', 2, 12500], ['VEN2', 1, 11630]]);
    expect(p.vendors[1].elements[0]).toMatchObject({ elementCode: 'GSB', unit: 'SQFT', qty: 11.63, totalPaise: 11630 });
    expect(Object.fromEntries(p.held.map((h) => [h.installPosmId, h.reason]))).toEqual({
      e04: 'RATE_MISSING', e05: 'NO_STATE', e06: 'SIZE_MISSING', e07: 'RATE_MISSING',
    });
    expect(p.held.find((h) => h.installPosmId === 'e07')).toMatchObject({ vendorName: null, reasonLabel: 'Rate missing', detail: expect.stringMatching(/Neither the installer nor the outlet has a vendor/) });
    expect(prisma.paymentReport.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('vendor scope narrows; unknown / cross-tenant vendor → 400', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p = await svc.preview(lead, ['v2', 'v2']);
    expect(p).toMatchObject({ vendorIds: ['v2'], lineCount: 1, totalPaise: 11630, heldCount: 1 });
    await expect(svc.preview(lead, ['vx'])).rejects.toThrow(/Unknown vendor/);
  });

  it('AUDITOR_ADMIN only (AUDITOR, HO and GIFSY_ADMIN → 403); tenant-pinned', async () => {
    const { svc, db, prisma } = makeDb();
    seed(db);
    const bogus = { confirmTotalPaise: 1, confirmLineCount: 1, fingerprint: FP0, installPosmIds: ['x'], previewToken: 'x' };
    for (const u of [auditor, ho, gifsy]) {
      await expect(svc.preview(u, [])).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.generate(u, bogus)).rejects.toBeInstanceOf(ForbiddenException);
    }
    // A plain auditor can't generate even with a REAL preview token minted for the Auditor Admin.
    const real = await svc.preview(lead, []);
    await expect(svc.generate(auditor, { vendorIds: [], ...confirmOf(real) })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.paymentReport.create).not.toHaveBeenCalled();
    expect(db.lines).toHaveLength(0);
    const other = await svc.preview(leadC2, []);
    expect(other).toMatchObject({ lineCount: 1, totalPaise: 599994 }); // c2 only — never c1's rows / rates
  });
});

describe('PaymentsService — generate', () => {
  it('preview == generate: snapshot lines, PR-0001, held snapshot, audit row', async () => {
    const { svc, db, prisma } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    const { report } = await svc.generate(lead, { vendorIds: [], ...confirmOf(p) });
    expect(report).toMatchObject({ number: 1, code: 'PR-0001', lineCount: 3, totalPaise: p.totalPaise, heldCount: 4, generatedByName: 'Audi', vendors: [] });
    expect(prisma.$executeRaw).toHaveBeenCalled(); // advisory lock taken inside the transaction
    expect(db.lines.map((l) => l.installPosmId).sort()).toEqual(['e01', 'e02', 'e03']);
    expect(db.lines.find((l) => l.installPosmId === 'e03')).toMatchObject({
      qty: '11.63', unit: 'SQFT', ratePaise: 1000n, amountPaise: 11630n, rateId: 'r3', rateVersion: 1, vendorCode: 'VEN2', stateLabel: 'Goa', outletCode: 'OUT-e03',
    });
    expect(db.lines.find((l) => l.installPosmId === 'e02')).toMatchObject({ qty: '1.00', unit: 'PIECE', stateLabel: 'MAHARASHTRA' });
    expect(db.reports[0].heldItems.map((h: Row) => h.installPosmId)).toEqual(p.held.map((h) => h.installPosmId));
    expect(db.audit[0]).toMatchObject({ action: 'CREATE', entityType: 'PAYMENT_REPORT' });
  });

  it('D-A: pays EXACTLY the previewed elements — work that became payable after the preview waits for the next report', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    db.els.push({ id: 'e11', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1' }); // newly audited meanwhile
    const { report } = await svc.generate(lead, { vendorIds: [], ...confirmOf(p) });
    expect(report).toMatchObject({ lineCount: 3, totalPaise: p.totalPaise });
    expect(db.lines.map((l) => l.installPosmId).sort()).toEqual(['e01', 'e02', 'e03']);
    expect((await svc.preview(lead, [])).installPosmIds).toEqual(['e11']); // next report
  });

  it('D-A: 409 (nothing saved) when a PREVIEWED element is no longer payable / costable / in scope, naming it', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    db.els.find((e) => e.id === 'e01')!.status = 'AUDIT_REJECTED'; // no longer payable
    db.els.find((e) => e.id === 'e02')!.dims = null; // UNIT → still fine
    db.els.find((e) => e.id === 'e03')!.state = null; // no longer costable
    const err = await svc.generate(lead, { vendorIds: [], ...confirmOf(p) }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const body = err.getResponse();
    expect(body.message).toMatch(/2 previewed element\(s\) can no longer be paid/);
    expect(body.data.problems).toEqual([
      { installPosmId: 'e01', outletCode: 'OUT-A', elementCode: 'GSB', reason: 'It is no longer audit-approved.' },
      expect.objectContaining({ installPosmId: 'e03', reason: expect.stringMatching(/no longer be costed/) }),
    ]);
    expect(db.reports).toHaveLength(0);
    expect(db.lines).toHaveLength(0);
  });

  it('D-A: 409 when a previewed amount / rate changed (fingerprint), on a count mismatch, and on a bad / expired / foreign token', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    db.rates[0].approvedPaise = 1300n; // e01 now costs more
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p) })).rejects.toThrow(/amount, vendor or rate/);
    db.rates[0].approvedPaise = 1250n;
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p), confirmLineCount: 2 })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p), previewToken: p.previewToken + 'x' })).rejects.toThrow(/not valid/);
    await expect(svc.generate(lead, { vendorIds: ['v1'], ...confirmOf(p) })).rejects.toThrow(/not valid/); // other scope
    const other: JwtPayload = { ...lead, sub: 'a9' };
    await expect(svc.generate(other, { vendorIds: [], ...confirmOf(p) })).rejects.toThrow(/not valid/); // other lead
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p), fingerprint: FP0 })).rejects.toThrow(/not valid/);
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60_000;
    try {
      await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p) })).rejects.toThrow(/older than 30 minutes/);
    } finally {
      Date.now = realNow;
    }
    expect(db.reports).toHaveLength(0);
    // The unchanged preview still pays.
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p) })).resolves.toBeDefined();
  });

  it('never paid twice: re-sending the SAME preview after it was generated → 409 "Already paid in PR-0001"', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    await svc.generate(lead, { vendorIds: [], ...confirmOf(p) });
    const err = await svc.generate(lead, { vendorIds: [], ...confirmOf(p) }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().data.problems[0].reason).toBe('Already paid in PR-0001.');
    expect(db.reports).toHaveLength(1);
  });

  it('never paid twice: the next report contains only newly payable work, numbered PR-0002', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const p1 = await svc.preview(lead, []);
    await svc.generate(lead, confirmOf(p1));
    // Immediately again: nothing left → 400, no empty report.
    await expect(genNow(svc, lead)).rejects.toBeInstanceOf(BadRequestException);
    // A held item is released (rate approved) + a late audit of an old install.
    db.rates.find((r) => r.id === 'rd')!.approvedPaise = 2000n;
    db.els.find((e) => e.id === 'e08')!.status = 'AUDIT_APPROVED';
    const p2 = await svc.preview(lead, []);
    expect(p2).toMatchObject({ lineCount: 2, totalPaise: 2000 + 7500 });
    const { report } = await svc.generate(lead, confirmOf(p2));
    expect(report.code).toBe('PR-0002');
    expect(db.lines.filter((l) => l.reportId === report.id).map((l) => l.installPosmId).sort()).toEqual(['e04', 'e08']);
    expect(new Set(db.lines.map((l) => l.installPosmId)).size).toBe(db.lines.length);
  });

  it('a concurrent generation (unique violation on installPosmId) fails cleanly with 409, nothing saved', async () => {
    const { svc, db, prisma } = makeDb();
    seed(db);
    const p = await svc.preview(lead, []);
    // The other run committed e01 between our scan and our insert (lock bypassed — the unique backstop).
    prisma.paymentReportLine.createMany.mockImplementationOnce(async () => {
      throw uniqueErr();
    });
    await expect(svc.generate(lead, confirmOf(p))).rejects.toThrow(/at the same time/);
    expect(db.reports).toHaveLength(0);
    // Same for a clash on the per-tenant report number.
    prisma.paymentReport.aggregate.mockResolvedValueOnce({ _max: { number: null } });
    db.reports.push({ id: 'x', clientId: 'c1', number: 1, code: 'PR-0001', vendorIds: [] });
    await expect(svc.generate(lead, confirmOf(p))).rejects.toThrow(/at the same time/);
  });

  it('report numbers are per tenant', async () => {
    const { svc, db } = makeDb();
    seed(db);
    await genNow(svc, leadC2);
    const p = await svc.preview(lead, ['v1']);
    const { report } = await svc.generate(lead, { vendorIds: ['v1'], ...confirmOf(p) });
    expect(report).toMatchObject({ code: 'PR-0001', vendorIds: ['v1'], vendors: [{ id: 'v1', code: 'VEN1', name: 'Vendor One' }] });
  });
});

describe('PaymentsService — vendor attribution (the INSTALLING vendor is paid)', () => {
  it('an outlet re-assigned to v2 after v1 installed it: v1 is paid at v1’s rate, and v1’s filter selects it', async () => {
    const { svc, db } = makeDb();
    // Outlet now belongs to v2; the installer was v1's rep. State Maharashtra → only v1 has a rate there.
    db.els.push({ id: 'e20', vendorId: 'v2', installer: 'v1', state: 'Maharashtra', posmTypeId: 'pt1' });
    const all = await svc.preview(lead, []);
    expect(all.vendors.map((v) => [v.vendorId, v.totalPaise, v.fallbackLineCount])).toEqual([['v1', 7500, 0]]);
    expect((await svc.preview(lead, ['v1'])).lineCount).toBe(1);
    expect((await svc.preview(lead, ['v2'])).lineCount).toBe(0); // the outlet's NEW vendor is not paid
    const { report } = await genNow(svc, lead, ['v1']);
    expect(db.lines.find((l) => l.reportId === report.id)).toMatchObject({ vendorId: 'v1', vendorCode: 'VEN1', rateId: 'r1', vendorNote: null });
    const s = await svc.summary(ho);
    expect(s.rows.find((r) => r.paidCount > 0)).toMatchObject({ vendorId: 'v1', paidAmountPaise: 7500 });
  });

  it('installer without a vendor → outlet’s vendor, flagged on the line, preview and held detail', async () => {
    const { svc, db } = makeDb();
    db.els.push(
      { id: 'e21', vendorId: 'v1', installer: null, state: 'Maharashtra', posmTypeId: 'pt1' },
      { id: 'e22', vendorId: 'v1', installer: null, state: 'Maharashtra', posmTypeId: 'pt1', dims: null },
      { id: 'e23', vendorId: null, installer: null, state: 'Goa', posmTypeId: 'pt1' },
    );
    const p = await svc.preview(lead, ['v1']);
    expect(p.vendors[0]).toMatchObject({ vendorId: 'v1', lineCount: 1, fallbackLineCount: 1 });
    expect(p.held.find((h) => h.installPosmId === 'e22')!.detail).toMatch(/paid to outlet's vendor — installer has no vendor/);
    const everything = await svc.preview(lead, []);
    expect(everything.held.find((h) => h.installPosmId === 'e23')).toMatchObject({ vendorId: null, detail: expect.stringMatching(/Neither the installer nor the outlet/) });
    const { report } = await svc.generate(lead, { vendorIds: ['v1'], ...confirmOf(p) });
    expect(db.lines.find((l) => l.reportId === report.id)!.vendorNote).toBe("paid to outlet's vendor — installer has no vendor");
    const wb = XLSX.read((await svc.reportXlsx(ho, report.id)).buffer, { type: 'buffer' });
    const lines = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Lines, { header: 1, defval: '' });
    expect(lines[1][(lines[0] as string[]).indexOf('Note')]).toBe("paid to outlet's vendor — installer has no vendor");
  });
});

describe('PaymentsService — audit fixes', () => {
  it('pays the vendor FROZEN on the installation even after the installer moved to another vendor', async () => {
    const { svc, db } = makeDb();
    // Installed by a v1 rep (frozen v1); the rep is now in v2 and the outlet is serviced by v2.
    db.els.push({ id: 'e30', vendorId: 'v2', installer: 'v2', frozen: 'v1', state: 'Maharashtra', posmTypeId: 'pt1' });
    expect((await svc.preview(lead, ['v1'])).lineCount).toBe(1);
    expect((await svc.preview(lead, ['v2'])).lineCount).toBe(0);
    const { report } = await genNow(svc, lead, ['v1']);
    expect(db.lines.find((l) => l.reportId === report.id)).toMatchObject({ vendorId: 'v1', rateId: 'r1', vendorNote: null });
  });

  it('approved amount is paired with approvedUnit, never the draft unit', async () => {
    const { svc, db } = makeDb();
    // The ₹50/PIECE rate r2 was approved per piece; someone edited the draft unit to SQFT. The element
    // (pt2 → UNIT) still costs per piece. If the element became DIMENSION, the PIECE approval must NOT be
    // reused as ₹/sq ft: held "Rate missing", re-enter.
    Object.assign(db.rates.find((r) => r.id === 'r2')!, { unit: 'SQFT', approvedUnit: 'PIECE' });
    db.els.push({ id: 'e31', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt2', dims: null });
    expect((await svc.preview(lead, [])).totalPaise).toBe(5000);
    db.types.pt2.measurement = 'DIMENSION';
    db.els[0].dims = { width: 10, height: 10, unit: 'ft' };
    const p = await svc.preview(lead, []);
    expect(p.lineCount).toBe(0);
    expect(p.held[0]).toMatchObject({ reason: 'RATE_MISSING', detail: expect.stringMatching(/approved rate is per piece/) });
    // An approved amount without an approvedUnit is never used.
    Object.assign(db.rates.find((r) => r.id === 'r1')!, { approvedUnit: null });
    db.els.push({ id: 'e32', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1' });
    expect((await svc.preview(lead, [])).held.find((h) => h.installPosmId === 'e32')?.reason).toBe('RATE_MISSING');
  });

  it('₹0 amounts are held as AMOUNT_ZERO; unknown size units are held as SIZE_MISSING', async () => {
    const { svc, db } = makeDb();
    db.rates.push({ id: 'r9', clientId: 'c1', vendorId: 'v1', stateKey: 'kerala', posmTypeId: 'pt1', approvedPaise: 1n, approvedVersion: 1, unit: 'SQFT' });
    db.els.push(
      { id: 'e33', vendorId: 'v1', state: 'Kerala', posmTypeId: 'pt1', dims: { width: 0.1, height: 0.1, unit: 'ft' } }, // 0.01 sq ft × ₹0.01 → 0
      { id: 'e34', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', dims: { width: 30, height: 30, unit: 'cms' } },
    );
    const p = await svc.preview(lead, []);
    expect(p.lineCount).toBe(0);
    expect(Object.fromEntries(p.held.map((h) => [h.installPosmId, [h.reason, h.reasonLabel]]))).toEqual({
      e33: ['AMOUNT_ZERO', 'Amount rounds to ₹0'],
      e34: ['SIZE_MISSING', 'Size missing'],
    });
    expect(p.held.find((h) => h.installPosmId === 'e34')!.detail).toMatch(/Unknown size unit 'cms'/);
    expect((await svc.summary(ho)).totals.held).toMatchObject({ AMOUNT_ZERO: 1, SIZE_MISSING: 1 });
  });

  it('fingerprint = sha256 over sorted installPosmId|vendorId|amountPaise|rateId|rateVersion; a same-total swap is caught', async () => {
    const { svc, db } = makeDb();
    db.els.push({ id: 'e40', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1' });
    const p = await svc.preview(lead, []);
    const { createHash } = await import('node:crypto');
    expect(p.fingerprint).toBe(createHash('sha256').update('e40|v1|7500|r1|3').digest('hex'));
    // Same total + count, different element/rate version → different fingerprint → 409.
    db.els[0].id = 'e41';
    db.rates[0].approvedVersion = 4;
    await expect(svc.generate(lead, { vendorIds: [], ...confirmOf(p) })).rejects.toBeInstanceOf(ConflictException);
    expect(db.reports).toHaveLength(0);
  });

  it('every xlsx download writes a central EXPORT audit row', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const { report } = await genNow(svc, lead);
    db.audit.length = 0;
    await svc.reportXlsx(ho, report.id);
    expect(db.audit).toEqual([
      expect.objectContaining({ actorId: 'h1', action: 'EXPORT', entityType: 'PAYMENT_REPORT', entityId: report.id, metadata: expect.objectContaining({ code: 'PR-0001', event: 'PAYMENT_REPORT_DOWNLOAD' }) }),
    ]);
    await expect(svc.reportXlsx(leadC2, report.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.audit).toHaveLength(1); // a refused download isn't logged as a download
  });
});

describe('PaymentsService — history, xlsx, summary', () => {
  it('xlsx is rebuilt from the stored snapshot (rates / outlets changing later does not move it)', async () => {
    const { svc, db } = makeDb();
    seed(db);
    db.els.push({ id: 'e12', vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', site: '=EVIL()' });
    const p = await svc.preview(lead, []);
    const { report } = await svc.generate(lead, confirmOf(p));
    // Later edits: rate re-approved, outlet vendor changed — the file must not change.
    db.rates[0].approvedPaise = 1n;
    db.vendors[0].name = 'Renamed';
    const { buffer, code } = await svc.reportXlsx(ho, report.id);
    expect(code).toBe('PR-0001');
    const wb = XLSX.read(buffer, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Summary', 'Lines', 'Held']);
    const aoa = (n: string) => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[n], { header: 1, defval: '' });
    const lines = aoa('Lines');
    expect(lines).toHaveLength(1 + 4);
    const h = lines[0] as string[];
    const e01 = lines.find((r) => r[h.indexOf('Outlet Code')] === 'OUT-A')!;
    expect(e01[h.indexOf('Amount (₹)')]).toBe(75);
    expect(e01[h.indexOf('Rate (₹)')]).toBe(12.5);
    expect(e01[h.indexOf('Vendor')]).toBe('Vendor One');
    // A formula-looking outlet name is text, never a live formula.
    expect(lines.some((r) => r[h.indexOf('Outlet Code')] === "'OUT-=EVIL()" || r[h.indexOf('Outlet Name')] === 'Outlet =EVIL()')).toBe(true);
    expect(Object.values(wb.Sheets.Lines).some((c) => c && typeof c === 'object' && 'f' in (c as object))).toBe(false);
    const summary = aoa('Summary');
    expect(summary.find((r) => r[0] === 'Total (₹)')?.[1]).toBe(p.totalPaise / 100);
    expect(aoa('Held').slice(1).map((r) => r[8]).sort()).toEqual(['No state on outlet', 'Rate missing', 'Rate missing', 'Size missing']);
    // Cross-tenant download → 404.
    await expect(svc.reportXlsx(leadC2, report.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('history: newest first, HO can read', async () => {
    const { svc, db } = makeDb();
    seed(db);
    await genNow(svc, lead, ['v2']);
    await genNow(svc, lead, ['v1']);
    const { reports } = await svc.history(ho);
    expect(reports.map((r) => r.code)).toEqual(['PR-0002', 'PR-0001']);
    expect((await svc.history(leadC2)).reports).toEqual([]);
  });

  it('summary: unpaid / paid / held / not payable per vendor × element', async () => {
    const { svc, db } = makeDb();
    seed(db);
    await genNow(svc, lead, ['v2']);
    const s = await svc.summary(ho);
    const row = (v: string | null, t: string) => s.rows.find((r) => r.vendorId === v && r.posmTypeId === t)!;
    expect(row('v1', 'pt1')).toMatchObject({ unpaidCount: 1, unpaidQty: 6, unpaidAmountPaise: 7500, heldCount: 2, held: { NO_STATE: 1, SIZE_MISSING: 1, RATE_MISSING: 0 }, notPayableCount: 2, paidCount: 0 });
    expect(row('v2', 'pt1')).toMatchObject({ paidCount: 1, paidQty: 11.63, paidAmountPaise: 11630, unpaidCount: 0 });
    expect(row(null, 'pt1')).toMatchObject({ vendorName: 'No vendor (installer or outlet)', held: { RATE_MISSING: 1 } });
    expect(s.totals).toMatchObject({ unpaidCount: 2, unpaidAmountPaise: 12500, paidCount: 1, paidAmountPaise: 11630, heldCount: 4, notPayableCount: 2 });
    expect((await svc.summary(ho, 'v2')).rows.every((r) => r.vendorId === 'v2')).toBe(true);
  });

  it('controller @Roles: AUDITOR / VENDOR_HO / VENDOR_FIELD / ASM → 403 everywhere; only AUDITOR_ADMIN previews / generates; summary / history / xlsx = AUDITOR_ADMIN + HO', () => {
    const reflector = new Reflector();
    const guard = new RolesGuard(reflector);
    const proto = PaymentsController.prototype as unknown as Record<string, unknown>;
    const ctx = (role: string, h: string) =>
      ({ getHandler: () => proto[h], getClass: () => PaymentsController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;
    for (const h of ['summary', 'preview', 'generate', 'history', 'download']) {
      for (const role of ['AUDITOR', 'VENDOR_HO', 'VENDOR_FIELD', 'ASM']) expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
      expect(guard.canActivate(ctx('AUDITOR_ADMIN', h))).toBe(true);
    }
    for (const h of ['preview', 'generate']) expect(() => guard.canActivate(ctx('CLIENT_ADMIN', h))).toThrow(ForbiddenException);
    for (const h of ['summary', 'history', 'download']) expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
    // GIFSY_ADMIN passes every @Roles check by design — the SERVICE refuses its preview / generate (see above).
  });

  it('history / xlsx / summary: AUDITOR_ADMIN can read (service)', async () => {
    const { svc, db } = makeDb();
    seed(db);
    const { report } = await genNow(svc, lead, ['v2']);
    expect((await svc.history(lead)).reports.map((r) => r.code)).toEqual(['PR-0001']);
    expect((await svc.reportXlsx(lead, report.id)).code).toBe('PR-0001');
    expect((await svc.summary(lead)).totals).toMatchObject({ paidCount: 1 });
  });
});
