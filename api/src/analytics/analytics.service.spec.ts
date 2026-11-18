import { ForbiddenException, NotFoundException, StreamableFile } from '@nestjs/common';
import { Readable } from 'node:stream';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AnalyticsService } from './analytics.service';
import { DrilldownQueryDto } from './dto/drilldown-query.dto';
import { RecceModeFilter, RecceModeQueryDto } from '../common/recce-mode-filter';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import type { ListOutletReportDto } from '../reports/dto/list-outlet-report.dto';

/**
 * The drill-down .xlsx export now delegates to the reports' full-column outlet-execution stream,
 * so the service takes ReportsService. A lightweight stub records the delegated call; the report
 * stream itself is covered by the reports service's own specs.
 */
const reportsStream = jest.fn(
  (
    _user: JwtPayload,
    _q: ListOutletReportDto,
    _opts?: { siteIds?: ReadonlySet<string>; onlyRecceIds?: ReadonlySet<string> },
  ): Readable =>
    Readable.from(['x']),
);
const reportsMock = { outletExecutionXlsxStream: reportsStream } as unknown as import('../reports/reports.service').ReportsService;

/**
 * AnalyticsService — SECURITY (scoping) + correctness proofs.
 *
 * Locks the module's single security invariant on every surface: a VENDOR_HO is confined to its
 * OWN fleet (site.vendorId / recce.site.vendorId) and FAILS CLOSED with no vendorId; a
 * CLIENT_ADMIN is tenant-pinned; an un-assumed GIFSY_ADMIN is platform-wide (no clientId); an
 * ASM is territory-pinned (site.asmUserId). Plus a rate 0-guard (no divide-by-zero).
 */
function makePrisma() {
  const fns: Record<string, any> = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    site: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    recce: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    installation: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    vendor: { findMany: jest.fn().mockResolvedValue([]) },
    manualTask: { count: jest.fn().mockResolvedValue(0) },
    manualTaskSubmission: { count: jest.fn().mockResolvedValue(0) },
    reccePosm: { groupBy: jest.fn().mockResolvedValue([]) },
    posmType: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { prisma: fns as unknown as PrismaService, fns };
}

/** The shared install-outcome predicates (common/install-outcome) as they appear in a Prisma where. */
// AND-wrapped so a consumer's spread can never overwrite (or be overwritten by) a scope OR / status key.
const AUDITED_W = { AND: [{ OR: [{ status: 'AUDIT_APPROVED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }] }] };
const REJECTED_W = { AND: [{ status: 'AUDIT_REJECTED', hoReviewStatus: { not: 'APPROVED' } }] };

const user = (over: Partial<JwtPayload>): JwtPayload => ({
  sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'T', ...over,
});

// The where used by the FIRST site.count call in summary() (the totalSites universe).
const firstSiteWhere = (fns: Record<string, any>) => fns.site.count.mock.calls[0][0].where;
const firstRecceWhere = (fns: Record<string, any>) => fns.recce.count.mock.calls[0][0].where;

describe('AnalyticsService.summary — scoping', () => {
  it('CLIENT_ADMIN: every base query is tenant-pinned, no vendor/asm narrowing', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    expect(firstSiteWhere(fns)).toEqual({ clientId: 'c1' });
    expect(firstRecceWhere(fns)).toEqual({ clientId: 'c1' });
    expect(fns.installation.count.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
    expect(fns.manualTask.count.mock.calls[0][0].where).toMatchObject({ clientId: 'c1', status: 'OPEN' });
    // No fleet / territory predicate leaked onto the site scope.
    expect(firstSiteWhere(fns).vendorId).toBeUndefined();
    expect(firstSiteWhere(fns).asmUserId).toBeUndefined();
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (NO clientId filter anywhere)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }));

    expect(firstSiteWhere(fns).clientId).toBeUndefined();
    expect(firstRecceWhere(fns).clientId).toBeUndefined();
    expect(fns.installation.count.mock.calls[0][0].where.clientId).toBeUndefined();
    expect(fns.manualTask.count.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('assumed GIFSY_ADMIN: pinned to the assumed tenant (NOT platform-wide)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'GIFSY_ADMIN', clientId: 'cB', assumed: true }));
    expect(firstSiteWhere(fns)).toEqual({ clientId: 'cB' });
  });

  it('VENDOR_HO: confined to their OWN fleet on site AND recce (site.vendorId)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }));

    expect(firstSiteWhere(fns)).toEqual({ clientId: 'c1', vendorId: 'v-7' });
    // Recce/Installation carry no vendorId column → confinement rides the site relation.
    expect(firstRecceWhere(fns)).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
    expect(fns.installation.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
    // Manual submissions are fleet-scoped by their denormalized vendorId.
    expect(fns.manualTaskSubmission.count.mock.calls[0][0].where).toMatchObject({ clientId: 'c1', vendorId: 'v-7' });
  });

  it('VENDOR_HO with NO vendorId: FAILS CLOSED (403), never runs an unscoped query', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await expect(
      svc.summary(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.site.count).not.toHaveBeenCalled();
    expect(fns.recce.count).not.toHaveBeenCalled();
  });

  it('ASM: confined to their territory (site.asmUserId), recce via the site relation', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }));

    expect(firstSiteWhere(fns)).toEqual({ clientId: 'c1', asmUserId: 'asm-3' });
    expect(firstRecceWhere(fns)).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-3' } });
  });

  it('pendingRecceReview pins hoReviewStatus NONE; pendingHoReview is just hoReviewStatus PENDING', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));
    // recce.count order: 0 recced, 1 approved, 2 hoApproved, 3 rejectedRecce, 4 pendingRecceReview,
    // 5 geoTrue, 6 geoDecided, 7 recceManual, 8 pendingHoReview.
    // pendingRecceReview = SUBMITTED app recces STILL in the ASM stage (hoReviewStatus NONE).
    expect(fns.recce.count.mock.calls[4][0].where).toEqual({
      clientId: 'c1', status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE',
    });
    // pendingHoReview = ANY recce awaiting HO sign-off (covers app-approved, manual, resubmitted-app).
    expect(fns.recce.count.mock.calls[8][0].where).toEqual({ clientId: 'c1', hoReviewStatus: 'PENDING' });
  });
});

describe('AnalyticsService.summary — KPI math + 0-guards', () => {
  it('rates are NULL when denominators are 0 (no data → null → "—", never a misleading 0)', async () => {
    const { prisma } = makePrisma(); // all counts default to 0
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    expect(res.kpis.recceApprovalRatePct).toBeNull();
    expect(res.kpis.installAuditApprovalRatePct).toBeNull();
    expect(res.kpis.geoFencePassRatePct).toBeNull();
    // No AUDIT_APPROVED install with timestamps → avgTurnaroundDays omitted entirely.
    expect(res.kpis).not.toHaveProperty('avgTurnaroundDays');
  });

  it('computes approval rate among DECIDED recces + geo pass among verifiable fixes', async () => {
    const { prisma, fns } = makePrisma();
    // Order of the Promise.all in summary(): [totalSites(site), recced, approved(ASM), hoApproved,
    // rejectedRecce, pendingRecceReview, geoTrue, geoDecided](recce ×7), then installation ×4,
    // then manual ×2, then recceManual(recce, LAST) for the app-vs-manual split.
    fns.site.count.mockResolvedValueOnce(10); // totalSites
    // recced, approved(ASM), hoApproved, rejectedRecce, pending, geoTrue, geoDecided, …, recceManual
    const recceCounts = [8, 6, 4, 2, 0, 9, 10, /* recceManual (last recce.count) */ 3];
    let ri = 0;
    fns.recce.count.mockImplementation(() => Promise.resolve(recceCounts[ri++]));
    const installCounts = [5, 3, 1, 1]; // installed, audited, rejectedInstall, pending
    let ii = 0;
    fns.installation.count.mockImplementation(() => Promise.resolve(installCounts[ii++]));
    // avgTurnaround: one AUDIT_APPROVED row, 2-day turnaround.
    const received = new Date('2026-01-01T00:00:00Z');
    const audited = new Date('2026-01-03T00:00:00Z');
    fns.installation.findMany.mockResolvedValue([{ status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE', auditedAt: audited, recce: { receivedAt: received } }]);

    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    // audited / rejected counts use the SHARED outcome rule (HO overrule → audited, not rejected).
    expect(fns.installation.count.mock.calls[1][0].where).toEqual({ clientId: 'c1', ...AUDITED_W });
    expect(fns.installation.count.mock.calls[2][0].where).toEqual({ clientId: 'c1', ...REJECTED_W });
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', ...AUDITED_W });

    // approved = ASM-approved (6); hoApproved = installable (4), a strict subset.
    expect(res.waterfall).toEqual({ totalSites: 10, recced: 8, approved: 6, hoApproved: 4, installed: 5, audited: 3 });
    expect(res.waterfall.hoApproved).toBeLessThanOrEqual(res.waterfall.approved as number);
    // App-vs-manual recce split: manual = 3 (last recce.count), app = recced − manual = 5. The
    // funnel total (recced=8) still COUNTS the manual recces — the split only breaks them out.
    expect(res.byRecceMode).toEqual({ app: 5, manual: 3 });
    expect(res.byRecceMode.app + res.byRecceMode.manual).toBe(res.waterfall.recced);
    // The manual-split count (LAST recce.count) pins recceMode MANUAL within the same scope.
    expect(fns.recce.count.mock.calls[7][0].where).toEqual({ clientId: 'c1', recceMode: 'MANUAL' });
    // The ASM-approved count (2nd recce.count) pins status APPROVED && approvedById NOT NULL — the
    // recce was actually stamped by an ASM, NOT a recceMode proxy (a manual / resubmitted-then-
    // HO-approved APP recce leaves approvedById null and is excluded).
    expect(fns.recce.count.mock.calls[1][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', approvedById: { not: null },
    });
    // The hoApproved count (3rd recce.count) pins status APPROVED && hoReviewStatus APPROVED.
    expect(fns.recce.count.mock.calls[2][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
    });
    // ASM-approval rate: approved 6 / decided (6 approved + 2 rejected = 8) = 75
    expect(res.kpis.recceApprovalRatePct).toBe(75);
    // audited 3 / (3 + 1 rejected = 4) = 75
    expect(res.kpis.installAuditApprovalRatePct).toBe(75);
    // geoTrue 9 / geoDecided 10 = 90
    expect(res.kpis.geoFencePassRatePct).toBe(90);
    expect(res.kpis.avgTurnaroundDays).toBe(2);
  });

  it('avg turnaround: an HO-overruled install stops the clock at the HO decision (hoReviewedAt), not the audit reject', async () => {
    const { prisma, fns } = makePrisma();
    const received = new Date('2026-01-01T00:00:00Z');
    fns.installation.findMany.mockResolvedValue([
      // auditor approved after 2 days
      { status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE', auditedAt: new Date('2026-01-03T00:00:00Z'), hoReviewedAt: null, recce: { receivedAt: received } },
      // audit-rejected on day 1, HO overruled on day 4 → 4 days
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', auditedAt: new Date('2026-01-02T00:00:00Z'), hoReviewedAt: new Date('2026-01-05T00:00:00Z'), recce: { receivedAt: received } },
    ]);
    const res = await new AnalyticsService(prisma, reportsMock).summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));
    expect(res.kpis.avgTurnaroundDays).toBe(3); // (2 + 4) / 2
  });
});

describe('AnalyticsService.summary — elementFunnels (per-PosmType, element grain)', () => {
  it('empty when no element lines are in scope', async () => {
    const { prisma } = makePrisma(); // reccePosm.groupBy defaults to []
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));
    expect(res.elementFunnels).toEqual([]);
  });

  it('assembles per-type stage counts, counts pendingInstall directly, orders by recced desc then name', async () => {
    const { prisma, fns } = makePrisma();
    // reccePosm.groupBy is called 5×, IN ORDER: recced, asmApproved, hoApproved, installed, pendingInstall.
    // pendingInstall is counted DIRECTLY (HO-approved element lines with no InstallPosm) — only groups
    // with ≥1 appear, so Banner/Shelf (0) are absent and default to 0.
    // GSB: recced 5, asm 4, ho 3, installed 1, pending 2.
    // Banner: recced 5, asm 2, ho 2, installed 2, pending 0 (ties GSB on recced → name breaks it).
    // Shelf: recced 2, asm 0, ho 0, installed 0, pending 0.
    fns.reccePosm.groupBy
      .mockResolvedValueOnce([
        { posmTypeId: 'p-gsb', _count: { _all: 5 } },
        { posmTypeId: 'p-ban', _count: { _all: 5 } },
        { posmTypeId: 'p-shelf', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([
        { posmTypeId: 'p-gsb', _count: { _all: 4 } },
        { posmTypeId: 'p-ban', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([
        { posmTypeId: 'p-gsb', _count: { _all: 3 } },
        { posmTypeId: 'p-ban', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([
        { posmTypeId: 'p-gsb', _count: { _all: 1 } },
        { posmTypeId: 'p-ban', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([
        { posmTypeId: 'p-gsb', _count: { _all: 2 } }, // pendingInstall: GSB only
      ]);
    fns.posmType.findMany.mockResolvedValue([
      { id: 'p-gsb', code: 'GSB', name: 'Glow Sign Board' },
      { id: 'p-ban', code: 'BAN', name: 'Banner' },
      { id: 'p-shelf', code: 'SHF', name: 'Shelf' },
    ]);

    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    expect(res.elementFunnels).toEqual([
      // recced 5 (tie) → name: "Banner" sorts before "Glow Sign Board".
      { code: 'BAN', name: 'Banner', recced: 5, asmApproved: 2, hoApproved: 2, pendingInstall: 0, installed: 2 },
      { code: 'GSB', name: 'Glow Sign Board', recced: 5, asmApproved: 4, hoApproved: 3, pendingInstall: 2, installed: 1 },
      { code: 'SHF', name: 'Shelf', recced: 2, asmApproved: 0, hoApproved: 0, pendingInstall: 0, installed: 0 },
    ]);
  });

  it('each stage mirrors the summary where-clause, reached through the reccePosm→recce / installPosm relation', async () => {
    const { prisma, fns } = makePrisma();
    fns.reccePosm.groupBy.mockResolvedValue([{ posmTypeId: 'p1', _count: { _all: 1 } }]);
    fns.posmType.findMany.mockResolvedValue([{ id: 'p1', code: 'A', name: 'Alpha' }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    const calls = fns.reccePosm.groupBy.mock.calls;
    // recced: any-status scoped recce.
    expect(calls[0][0].where).toEqual({ recce: { clientId: 'c1' } });
    // asmApproved: APPROVED && approvedById set (ASM-signed-off), same as summary `approved`.
    expect(calls[1][0].where).toEqual({ recce: { clientId: 'c1', status: 'APPROVED', approvedById: { not: null } } });
    // hoApproved: APPROVED && hoReviewStatus APPROVED (installable).
    expect(calls[2][0].where).toEqual({ recce: { clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED' } });
    // installed: via the InstallPosm back-relation, installation in scope.
    expect(calls[3][0].where).toEqual({ installPosm: { installation: { clientId: 'c1' } } });
    // pendingInstall: HO-approved element lines with NO InstallPosm (directly counted, not derived).
    expect(calls[4][0].where).toEqual({ recce: { clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED' }, installPosm: { is: null } });
    // All grouped by the PosmType.
    for (const c of calls) expect(c[0].by).toEqual(['posmTypeId']);
  });

  it('VENDOR_HO: element funnels confined to their fleet via the site relation (isolation)', async () => {
    const { prisma, fns } = makePrisma();
    fns.reccePosm.groupBy.mockResolvedValue([{ posmTypeId: 'p1', _count: { _all: 1 } }]);
    fns.posmType.findMany.mockResolvedValue([{ id: 'p1', code: 'A', name: 'Alpha' }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }));

    const calls = fns.reccePosm.groupBy.mock.calls;
    // recce-side stages ride the recce scope (clientId + site.vendorId).
    expect(calls[0][0].where).toEqual({ recce: { clientId: 'c1', site: { vendorId: 'v-7' } } });
    // installed rides the install scope (clientId + site.vendorId).
    expect(calls[3][0].where).toEqual({ installPosm: { installation: { clientId: 'c1', site: { vendorId: 'v-7' } } } });
    expect(JSON.stringify(calls)).not.toContain('v-OTHER');
  });

  it('ASM: element funnels territory-pinned (site.asmUserId)', async () => {
    const { prisma, fns } = makePrisma();
    fns.reccePosm.groupBy.mockResolvedValue([{ posmTypeId: 'p1', _count: { _all: 1 } }]);
    fns.posmType.findMany.mockResolvedValue([{ id: 'p1', code: 'A', name: 'Alpha' }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.summary(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }));

    const calls = fns.reccePosm.groupBy.mock.calls;
    expect(calls[0][0].where).toEqual({ recce: { clientId: 'c1', site: { asmUserId: 'asm-3' } } });
    expect(calls[3][0].where).toEqual({ installPosm: { installation: { clientId: 'c1', site: { asmUserId: 'asm-3' } } } });
  });
});

describe('AnalyticsService.vendorScorecards — scoping', () => {
  it('VENDOR_HO: vendor universe pinned to their own id (only their row)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.vendorScorecards(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }));

    expect(fns.site.groupBy.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v-7' });
    expect(fns.vendor.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: 'v-7' });
    // Counts now come from EXACT groupBy over the scoped recce set (no ROW_CAP findMany).
    expect(fns.recce.groupBy.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
  });

  it('ASM: vendor universe restricted to vendors in their territory (from site groupBy)', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.groupBy.mockResolvedValue([{ vendorId: 'v-1', _count: { _all: 3 } }, { vendorId: null, _count: { _all: 1 } }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.vendorScorecards(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }));

    expect(fns.site.groupBy.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-3' });
    expect(fns.vendor.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: { in: ['v-1'] } });
  });

  it('attributes EXACT groupBy aggregates to the site vendorId and nulls the rates on no data', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.groupBy.mockResolvedValue([{ vendorId: 'v-1', _count: { _all: 4 } }]);
    // siteId → vendorId map (three sites all under v-1).
    fns.site.findMany.mockResolvedValue([
      { id: 's1', vendorId: 'v-1' }, { id: 's2', vendorId: 'v-1' }, { id: 's3', vendorId: 'v-1' },
    ]);
    fns.vendor.findMany.mockResolvedValue([{ id: 'v-1', code: 'VC1', name: 'Vendor One' }]);
    // EXACT per-site groupBy results: 3 recces (1 APPROVED, 1 REJECTED, 1 SUBMITTED).
    // recce.groupBy call order: #1 by status (recced/rejected), #2 ASM-approved (approvedById set),
    // #3 by geoFenceOk, #4 the HO-approved (installable) count.
    fns.recce.groupBy
      .mockResolvedValueOnce([
        { siteId: 's1', status: 'APPROVED', _count: { _all: 1 } },
        { siteId: 's2', status: 'REJECTED', _count: { _all: 1 } },
        { siteId: 's3', status: 'SUBMITTED', _count: { _all: 1 } },
      ])
      // ASM-approved per site (status APPROVED && approvedById set): the one APPROVED recce on s1 was
      // actually ASM-signed-off, so it is counted here (NOT derived from status/recceMode).
      .mockResolvedValueOnce([{ siteId: 's1', _count: { _all: 1 } }])
      .mockResolvedValueOnce([
        { siteId: 's1', geoFenceOk: true, _count: { _all: 1 } },
        { siteId: 's2', geoFenceOk: false, _count: { _all: 1 } },
        { siteId: 's3', geoFenceOk: null, _count: { _all: 1 } },
      ])
      // HO-approved (installable): the one APPROVED recce on s1 has ALSO been HO-signed-off.
      .mockResolvedValueOnce([{ siteId: 's1', _count: { _all: 1 } }]);
    fns.installation.groupBy.mockResolvedValue([]);
    fns.installation.findMany.mockResolvedValue([]); // no AUDIT_APPROVED turnaround rows
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.vendorScorecards(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    expect(res.items).toHaveLength(1);
    const row = res.items[0];
    expect(row).toMatchObject({ vendorId: 'v-1', vendorCode: 'VC1', vendorName: 'Vendor One', sites: 4, recced: 3, approved: 1, hoApproved: 1 });
    // hoApproved (installable) is a subset of ASM-approved.
    expect(row.hoApproved).toBeLessThanOrEqual(row.approved);
    // The ASM-approved groupBy (2nd recce.groupBy) pins status APPROVED && approvedById NOT NULL.
    expect(fns.recce.groupBy.mock.calls[1][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', approvedById: { not: null },
    });
    // The HO-approved groupBy (4th recce.groupBy) pins status APPROVED && hoReviewStatus APPROVED.
    expect(fns.recce.groupBy.mock.calls[3][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
    });
    // approved 1 / decided (1+1)=2 → 50
    expect(row.recceApprovalRatePct).toBe(50);
    // geoTrue 1 / geoDecided 2 → 50
    expect(row.geoFencePassPct).toBe(50);
    // no audited installs → null (not 0/NaN)
    expect(row.avgTurnaroundDays).toBeNull();
    expect(row.rejectedCount).toBe(1);
    // Counts must come from groupBy, never a bounded findMany over the recce/install rows.
    expect(fns.recce.findMany).not.toHaveBeenCalled();
  });

  it('EXACT counts do not depend on ROW_CAP: a groupBy summing past 20k rows is honored in full', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.groupBy.mockResolvedValue([{ vendorId: 'v-1', _count: { _all: 30_000 } }]);
    fns.site.findMany.mockResolvedValue([
      { id: 's1', vendorId: 'v-1' }, { id: 's2', vendorId: 'v-1' },
    ]);
    fns.vendor.findMany.mockResolvedValue([{ id: 'v-1', code: 'VC1', name: 'Vendor One' }]);
    // A single group whose exact count far exceeds ROW_CAP (20k) — the old bounded findMany
    // would have undercounted; the groupBy _count carries the true total.
    // groupBy order: #1 by status, #2 ASM-approved (approvedById), #3 by geoFenceOk, #4 HO-approved.
    fns.recce.groupBy
      .mockResolvedValueOnce([
        { siteId: 's1', status: 'APPROVED', _count: { _all: 25_000 } },
        { siteId: 's2', status: 'REJECTED', _count: { _all: 5_000 } },
      ])
      // ASM-approved per site (approvedById set): all 25k APPROVED recces on s1 were ASM-stamped.
      .mockResolvedValueOnce([
        { siteId: 's1', _count: { _all: 25_000 } },
      ])
      .mockResolvedValueOnce([
        { siteId: 's1', geoFenceOk: true, _count: { _all: 25_000 } },
      ]);
    fns.installation.groupBy.mockResolvedValue([
      { siteId: 's1', status: 'AUDIT_APPROVED', _count: { _all: 22_000 } },
    ]);
    fns.installation.findMany.mockResolvedValue([]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.vendorScorecards(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    const row = res.items[0];
    expect(row.recced).toBe(30_000); // 25k + 5k — no ROW_CAP truncation
    expect(row.approved).toBe(25_000);
    expect(row.installed).toBe(22_000);
    expect(row.audited).toBe(22_000);
    expect(row.rejectedCount).toBe(5_000); // 5k rejected recces + 0 rejected installs
    expect(row.recceApprovalRatePct).toBe(83.3); // approved 25k / decided (25k+5k=30k) → 83.3
  });

  it('installs by outcome rule: HO-overruled → audited (not rejected); HO pending / upheld → rejected; turnaround ends at hoReviewedAt', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.groupBy.mockResolvedValue([{ vendorId: 'v-1', _count: { _all: 1 } }]);
    fns.site.findMany.mockResolvedValue([{ id: 's1', vendorId: 'v-1' }]);
    fns.vendor.findMany.mockResolvedValue([{ id: 'v-1', code: 'VC1', name: 'Vendor One' }]);
    fns.installation.groupBy.mockResolvedValue([
      { siteId: 's1', status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE', _count: { _all: 2 } },
      { siteId: 's1', status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', _count: { _all: 3 } }, // overruled
      { siteId: 's1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING', _count: { _all: 4 } },  // awaiting HO
      { siteId: 's1', status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED', _count: { _all: 5 } }, // upheld
      { siteId: 's1', status: 'SUBMITTED', hoReviewStatus: 'NONE', _count: { _all: 1 } },
    ]);
    const received = new Date('2026-01-01T00:00:00Z');
    fns.installation.findMany.mockResolvedValue([
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', auditedAt: new Date('2026-01-02T00:00:00Z'),
        hoReviewedAt: new Date('2026-01-07T00:00:00Z'), recce: { receivedAt: received }, site: { vendorId: 'v-1' } },
    ]);
    const res = await new AnalyticsService(prisma, reportsMock).vendorScorecards(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));
    const row = res.items[0];
    expect(row.installed).toBe(15);
    expect(row.audited).toBe(5); // 2 approved + 3 overruled
    expect(row.rejectedCount).toBe(9); // 4 pending + 5 upheld (no rejected recces)
    expect(row.avgTurnaroundDays).toBe(6); // ends at hoReviewedAt (Jan 7), not auditedAt
    expect(fns.installation.groupBy.mock.calls[0][0].by).toEqual(['siteId', 'status', 'hoReviewStatus']);
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', ...AUDITED_W });
  });

  it('ASM-approved counts approvedById, NOT a recceMode proxy: a manual + a resubmitted-then-HO-approved APP recce are NOT ASM-approved', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.groupBy.mockResolvedValue([{ vendorId: 'v-1', _count: { _all: 2 } }]);
    fns.site.findMany.mockResolvedValue([
      { id: 's1', vendorId: 'v-1' }, { id: 's2', vendorId: 'v-1' },
    ]);
    fns.vendor.findMany.mockResolvedValue([{ id: 'v-1', code: 'VC1', name: 'Vendor One' }]);
    // s1 = a MANUAL recce HO-approved (status APPROVED, approvedById null — never ASM-stamped).
    // s2 = a RESUBMITTED APP recce HO-approved (status APPROVED, approvedById nulled on resubmit).
    // Both are APPROVED (so counted in `recced`) and HO-signed-off (so counted in `hoApproved`),
    // but NEITHER was ASM-signed-off → the ASM-approved aggregate (#2) returns them for NO site.
    fns.recce.groupBy
      .mockResolvedValueOnce([
        { siteId: 's1', status: 'APPROVED', _count: { _all: 1 } },
        { siteId: 's2', status: 'APPROVED', _count: { _all: 1 } },
      ])
      // ASM-approved (approvedById NOT NULL): EMPTY — the DB filter excluded both approvedById-null recces.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]) // geo
      // HO-approved: BOTH are HO-signed-off.
      .mockResolvedValueOnce([
        { siteId: 's1', _count: { _all: 1 } },
        { siteId: 's2', _count: { _all: 1 } },
      ]);
    fns.installation.groupBy.mockResolvedValue([]);
    fns.installation.findMany.mockResolvedValue([]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.vendorScorecards(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));

    const row = res.items[0];
    expect(row.recced).toBe(2); // both APPROVED recces are still recces
    expect(row.hoApproved).toBe(2); // both are HO-signed-off / installable
    expect(row.approved).toBe(0); // but NEITHER was ASM-signed-off (approvedById null)
    // And the ASM-approved aggregate filtered on approvedById, never status/recceMode.
    expect(fns.recce.groupBy.mock.calls[1][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', approvedById: { not: null },
    });
  });
});

describe('AnalyticsService.geo — ONE scoped SQL aggregate, compact payload, 50k cap', () => {
  const sqlOf = (fns: Record<string, any>) => fns.$queryRaw.mock.calls[0][0];

  it('VENDOR_HO: one $queryRaw pinned to tenant + fleet, coords not null; install stage INNER-joins installs; no findMany', async () => {
    const { prisma, fns } = makePrisma();
    await new AnalyticsService(prisma, reportsMock).geo(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), { stage: 'install' });
    expect(fns.$queryRaw).toHaveBeenCalledTimes(1);
    expect(fns.site.findMany).not.toHaveBeenCalled();
    const q = sqlOf(fns);
    expect(q.sql).toContain('WHERE "clientId" = ? AND "vendorId" = ? AND "lat" IS NOT NULL AND "lng" IS NOT NULL');
    expect(q.sql).toMatch(/\nJOIN ir ON/);
    expect(q.values).toEqual(['c1', 'v-7', AnalyticsService.GEO_CAP + 1]);
  });

  it('ASM: territory-pinned (asmUserId = sub); recce stage LEFT-joins installs', async () => {
    const { prisma, fns } = makePrisma();
    await new AnalyticsService(prisma, reportsMock).geo(user({ role: 'ASM', clientId: 'c1', sub: 'asm-9' }), {});
    const q = sqlOf(fns);
    expect(q.sql).toContain('WHERE "clientId" = ? AND "asmUserId" = ? AND');
    expect(q.sql).toMatch(/LEFT JOIN ir ON/);
    expect(q.values).toEqual(['c1', 'asm-9', AnalyticsService.GEO_CAP + 1]);
  });

  it('CLIENT_ADMIN: tenant only; a VENDOR_HO with no vendorId fails closed before any query', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.geo(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(sqlOf(fns).values).toEqual(['c1', AnalyticsService.GEO_CAP + 1]);
    fns.$queryRaw.mockClear();
    await expect(svc.geo(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined }), {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns { stages, points:[id,lat,lng,idx], total, truncated } and truncates past 50,000', async () => {
    const { prisma, fns } = makePrisma();
    const cap = AnalyticsService.GEO_CAP;
    fns.$queryRaw.mockResolvedValue(
      Array.from({ length: cap + 1 }, (_, i) => ({ id: `s${i}`, lat: 12.9, lng: 77.6, stage: 5, total: 61_234 })),
    );
    const res = await new AnalyticsService(prisma, reportsMock).geo(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(cap).toBe(50_000);
    expect(res.truncated).toBe(true);
    expect(res.total).toBe(61_234);
    expect(res.points).toHaveLength(cap);
    expect(res.points[0]).toEqual(['s0', 12.9, 77.6, 5]);
    expect(res.stages[res.points[0][3]]).toBe('AUDITED');
  });

  it('under the cap: not truncated; empty scope → total 0', async () => {
    const { prisma, fns } = makePrisma();
    fns.$queryRaw.mockResolvedValue([{ id: 's1', lat: 1, lng: 2, stage: 0, total: 1 }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.geo(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: 'recce' });
    expect(res).toMatchObject({ truncated: false, total: 1, points: [['s1', 1, 2, 0]] });
    expect(res.stages[0]).toBe('NONE');
    fns.$queryRaw.mockResolvedValue([]);
    expect(await svc.geo(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {})).toMatchObject({ total: 0, points: [], truncated: false });
  });
});

describe('AnalyticsService.geoSite — one pin detail, same scope, 404 out of scope', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 's1', code: 'C1', name: 'N1', town: 'T', vendor: { name: 'Vendor One' }, recces: [], installs: [], ...over,
  });

  it('scoped by resolveScope().site + id (vendor fleet)', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findFirst.mockResolvedValue(row({}));
    await new AnalyticsService(prisma, reportsMock).geoSite(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), 's1');
    expect(fns.site.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v-7', id: 's1' });
  });

  it('ASM: territory-pinned', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findFirst.mockResolvedValue(row({}));
    await new AnalyticsService(prisma, reportsMock).geoSite(user({ role: 'ASM', clientId: 'c1', sub: 'asm-9' }), 's1');
    expect(fns.site.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-9', id: 's1' });
  });

  it('cross-scope / unknown id → 404', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findFirst.mockResolvedValue(null);
    await expect(
      new AnalyticsService(prisma, reportsMock).geoSite(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), 'other-fleet-site'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['no recce → NONE / NONE', [], [], 'NONE', 'NONE', 'Recce pending'],
    ['manual at HO → RECCED / SUBMITTED', [{ status: 'SUBMITTED', hoReviewStatus: 'PENDING' }], [], 'RECCED', 'SUBMITTED', 'HO approval pending'],
    ['rejected → RECCED / REJECTED', [{ status: 'REJECTED', hoReviewStatus: 'NONE' }], [], 'RECCED', 'REJECTED', 'Recce rejected'],
    ['ASM approved → ASM_APPROVED / APPROVED', [{ status: 'APPROVED', hoReviewStatus: 'PENDING' }], [], 'ASM_APPROVED', 'APPROVED', 'HO approval pending'],
    ['HO approved → HO_APPROVED / APPROVED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [], 'HO_APPROVED', 'APPROVED', 'Installation pending'],
    ['latest install rejected → INSTALLED / AUDIT_REJECTED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' }, { status: 'SUBMITTED' }], 'INSTALLED', 'AUDIT_REJECTED', 'Audit rejected'],
    ['any audited → AUDITED / AUDIT_APPROVED', [], [{ status: 'SUBMITTED' }, { status: 'AUDIT_APPROVED' }], 'AUDITED', 'AUDIT_APPROVED', 'Audited'],
    ['HO overruled audit reject → AUDITED (= badge) / raw AUDIT_REJECTED, readable label', [], [{ status: 'SUBMITTED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }], 'AUDITED', 'AUDIT_REJECTED', 'Audit rejected → HO approved'],
    ['HO upheld audit reject → INSTALLED / AUDIT_REJECTED', [], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' }], 'INSTALLED', 'AUDIT_REJECTED', 'Audit rejected'],
  ])('%s', async (_l, recces, installs, furthestStage, latestStatus, latestStatusLabel) => {
    const { prisma, fns } = makePrisma();
    fns.site.findFirst.mockResolvedValue(row({ recces, installs }));
    const res = await new AnalyticsService(prisma, reportsMock).geoSite(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 's1');
    expect(res).toEqual({ siteId: 's1', code: 'C1', name: 'N1', town: 'T', vendorName: 'Vendor One', furthestStage, latestStatus, latestStatusLabel });
  });
});

describe('AnalyticsService.records — scoping, any-status, media → view paths', () => {
  it('VENDOR_HO recce list: scoped to fleet via site relation; resolves photos to view paths', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      {
        id: 'r1', status: 'REJECTED', capturedAt: null, geoFenceOk: true,
        site: { code: 'C1', name: 'N1', vendor: { name: 'Vendor One' } },
        posms: [{ photo: 'key/abc 1' }, { photo: { key: 'key/def' } }],
      },
    ]);
    fns.recce.count.mockResolvedValue(1);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.records(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), { stage: 'recce', status: 'REJECTED' });

    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' }, status: 'REJECTED' });
    expect(res.items[0]).toMatchObject({ id: 'r1', siteCode: 'C1', vendorName: 'Vendor One', status: 'REJECTED', geoFenceOk: true });
    expect(res.items[0].photos).toEqual([
      '/v1/media/view?key=key%2Fabc%201',
      '/v1/media/view?key=key%2Fdef',
    ]);
    expect(res).toMatchObject({ total: 1, page: 1, limit: 50 });
  });

  it('ASM install list: scoped via site.asmUserId; folds per-posm geoFenceOk', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      {
        id: 'i1', status: 'AUDIT_APPROVED', capturedAt: null,
        site: { code: 'C1', name: 'N1', vendor: null },
        posms: [{ photo: 'k1', geoFenceOk: true }, { photo: 'k2', geoFenceOk: false }],
      },
    ]);
    fns.installation.count.mockResolvedValue(1);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.records(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }), { stage: 'install' });

    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-3' } });
    // one posm false → folded geoFenceOk false; null vendor → vendorName null
    expect(res.items[0]).toMatchObject({ id: 'i1', vendorName: null, geoFenceOk: false });
    expect(res.items[0].photos).toEqual(['/v1/media/view?key=k1', '/v1/media/view?key=k2']);
  });

  it('CLIENT_ADMIN drill-down: an explicit vendorId narrows the site relation server-side', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: 'recce', vendorId: 'v-9' });
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-9' } });
  });

  it('VENDOR_HO passing a FOREIGN vendorId still only gets their OWN fleet (drill-down ignored)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    // A VENDOR_HO for fleet v-7 tries to drill into v-OTHER — it must be ignored, staying v-7.
    await svc.records(
      user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }),
      { stage: 'recce', vendorId: 'v-OTHER' },
    );
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
    expect(JSON.stringify(where)).not.toContain('v-OTHER');
  });
});

describe('AnalyticsService.drilldown — scoped sheet-shaped per-tile lists', () => {
  it('total-outlets: lists scoped SITES (site fragment), recceId null, byElementType []', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findMany.mockResolvedValue([
      // Outlet whose LATEST recce (2026-02) has an audit-approved install → badge "Audited". An older
      // recce (2026-01) sits beneath it and must NOT change the latest-recce badge.
      {
        id: 's1', code: 'C1', name: 'N1', town: 'Pune', status: 'ACTIVE',
        recces: [
          { capturedAt: new Date('2026-01-10'), status: 'SUBMITTED', hoReviewStatus: 'NONE', installation: null },
          { capturedAt: new Date('2026-02-20'), status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE' } },
        ],
      },
    ]);
    fns.site.count.mockResolvedValue(1);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'total-outlets' } as any);

    expect(fns.site.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
    expect(res.items[0]).toMatchObject({ id: 's1', outletCode: 'C1', outletName: 'N1', town: 'Pune', recceId: null, status: 'ACTIVE' });
    // Enriched outlet row: no capture/element data, human status label, vendor null (none on mock).
    expect(res.items[0]).toMatchObject({ recceDate: null, elementSummary: null, dimensions: null, vendorName: null, statusLabel: 'Active' });
    // Execution-funnel badge: the LATEST recce's own stage (its install folded in) — "Audited".
    expect(res.items[0]).toMatchObject({ funnelStage: 'Audited', funnelTone: 'approved' });
    expect(res.byElementType).toEqual([]);
    expect(res).toMatchObject({ total: 1, limit: 50 });
    // Keyset: no page index in the response, and the first page carries no cursor.
    expect(res).not.toHaveProperty('page');
    expect(fns.site.findMany.mock.calls[0][0]).not.toHaveProperty('cursor');
    expect(fns.site.findMany.mock.calls[0][0]).not.toHaveProperty('skip');
    // No recce/install query runs for a site metric.
    expect(fns.recce.findMany).not.toHaveBeenCalled();
    expect(fns.installation.findMany).not.toHaveBeenCalled();
  });

  it('recce: all scoped recces; APP recce links (recceId set), MANUAL listed un-linked', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      { id: 'r1', status: 'SUBMITTED', recceMode: 'APP', site: { code: 'C1', name: 'N1', town: 't' } },
      { id: 'r2', status: 'SUBMITTED', recceMode: 'MANUAL', site: { code: 'C2', name: 'N2', town: null } },
    ]);
    fns.recce.count.mockResolvedValue(2);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce' } as any);

    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
    expect(res.items[0]).toMatchObject({ id: 'r1', outletCode: 'C1', outletName: 'N1', town: 't', recceId: 'r1', status: 'SUBMITTED', statusLabel: 'Submitted' });
    // Execution-funnel badge from the recce's own status (no install context) — a SUBMITTED recce
    // is waiting on ASM approval next.
    expect(res.items[0]).toMatchObject({ funnelStage: 'ASM approval pending', funnelTone: 'pending' });
    // MANUAL recce: listed (count matches tile) but recceId null (un-linkable).
    expect(res.items[1]).toMatchObject({ id: 'r2', recceId: null });
  });

  it('asm-approved: APPROVED && approvedById set (matches summary — manual + resubmitted-then-HO-approved APP excluded)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'asm-approved' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'APPROVED', approvedById: { not: null } });
  });

  it('ho-approved: APPROVED && hoReviewStatus APPROVED', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'ho-approved' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
  });

  it('pending-asm-review: SUBMITTED app recces STILL in the ASM stage (hoReviewStatus NONE)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'pending-asm-review' } as any);
    // hoReviewStatus NONE excludes a resubmitted app recce (SUBMITTED + APP but HO-bound).
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' });
  });

  it('pending-ho-review: ANY recce at hoReviewStatus PENDING (mirrors summary — app/manual/resubmit)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'pending-ho-review' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', hoReviewStatus: 'PENDING' });
  });

  it('rejected-recce / recces-app / recces-manual pin the expected recce predicate', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'rejected-recce' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'REJECTED' });
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recces-app' } as any);
    expect(fns.recce.findMany.mock.calls[1][0].where).toEqual({ clientId: 'c1', recceMode: 'APP' });
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recces-manual' } as any);
    expect(fns.recce.findMany.mock.calls[2][0].where).toEqual({ clientId: 'c1', recceMode: 'MANUAL' });
  });

  it('installed / audited / pending-install-audit / rejected-install pin the install outcome (shared rule)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
    await svc.drilldown(u, { metric: 'installed' } as any);
    // `installed` = all scoped installations (no status filter).
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
    await svc.drilldown(u, { metric: 'audited' } as any);
    // audited = AUDIT_APPROVED OR (AUDIT_REJECTED + HO APPROVED) — the summary `audited` tile predicate.
    expect(fns.installation.findMany.mock.calls[1][0].where).toEqual({ clientId: 'c1', ...AUDITED_W });
    await svc.drilldown(u, { metric: 'pending-install-audit' } as any);
    expect(fns.installation.findMany.mock.calls[2][0].where).toEqual({ clientId: 'c1', status: 'SUBMITTED' });
    await svc.drilldown(u, { metric: 'rejected-install' } as any);
    // rejected = AUDIT_REJECTED not overruled (HO pending / upheld / none stay rejected).
    expect(fns.installation.findMany.mock.calls[3][0].where).toEqual({ clientId: 'c1', ...REJECTED_W });
    // The tile counts use the SAME predicates.
    await svc.summary(u);
    const counts = fns.installation.count.mock.calls.map((c: any[]) => c[0].where);
    expect(counts).toContainEqual({ clientId: 'c1', ...AUDITED_W });
    expect(counts).toContainEqual({ clientId: 'c1', ...REJECTED_W });
  });

  it('install row of an HO-overruled audit reject: label "Audit rejected → HO approved", badge Audited', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      { id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', site: { code: 'C1', name: 'N1', town: 't' } },
      { id: 'i2', status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED', site: { code: 'C2', name: 'N2', town: 't' } },
      { id: 'i3', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING', site: { code: 'C3', name: 'N3', town: 't' } },
    ]);
    const res = await new AnalyticsService(prisma, reportsMock).drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'installed' } as any);
    expect(res.items.map((i: any) => [i.statusLabel, i.statusTone, i.funnelStage, i.funnelTone])).toEqual([
      // The overrule is FINAL APPROVED → approved tone (never a red chip under the Audited tile).
      ['Audit rejected → HO approved', 'approved', 'Audited', 'approved'],
      ['Audit rejected', 'rejected', 'Install rejected', 'rejected'],
      // HO pending → a rejected rung awaiting HO, never "Audit pending" (the audit already happened).
      ['Audit rejected', 'rejected', 'Audit rejected — HO review pending', 'pending'],
    ]);
  });

  it('install-based metric: recceId null + element breakdown via the installPosm back-relation', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      { id: 'i1', status: 'AUDIT_APPROVED', site: { code: 'C1', name: 'N1', town: 't' } },
    ]);
    fns.installation.count.mockResolvedValue(1);
    fns.reccePosm.groupBy.mockResolvedValue([{ posmTypeId: 'p1', _count: { _all: 2 } }]);
    fns.posmType.findMany.mockResolvedValue([{ id: 'p1', code: 'GSB', name: 'Glow Sign Board' }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'audited' } as any);

    expect(res.items[0]).toMatchObject({ id: 'i1', outletCode: 'C1', outletName: 'N1', town: 't', recceId: null, status: 'AUDIT_APPROVED', statusLabel: 'Audited' });
    // Execution-funnel badge from the install's status (an audit-approved install → Audited).
    expect(res.items[0]).toMatchObject({ funnelStage: 'Audited', funnelTone: 'approved' });
    // Breakdown rides the install scope through the back-relation (no new query surface).
    expect(fns.reccePosm.groupBy.mock.calls[0][0].where).toEqual({
      installPosm: { installation: { clientId: 'c1', ...AUDITED_W } },
    });
    expect(res.byElementType).toEqual([{ code: 'GSB', name: 'Glow Sign Board', count: 2 }]);
  });

  it('recce-based element breakdown is busiest-first and rides the recce scope', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([]);
    fns.recce.count.mockResolvedValue(0);
    fns.reccePosm.groupBy.mockResolvedValue([
      { posmTypeId: 'p1', _count: { _all: 1 } },
      { posmTypeId: 'p2', _count: { _all: 5 } },
    ]);
    fns.posmType.findMany.mockResolvedValue([
      { id: 'p1', code: 'A', name: 'Alpha' },
      { id: 'p2', code: 'B', name: 'Beta' },
    ]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce' } as any);
    expect(fns.reccePosm.groupBy.mock.calls[0][0].where).toEqual({ recce: { clientId: 'c1' } });
    expect(res.byElementType).toEqual([
      { code: 'B', name: 'Beta', count: 5 },
      { code: 'A', name: 'Alpha', count: 1 },
    ]);
  });

  it('VENDOR_HO: recce metric confined to their fleet via the site relation', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), { metric: 'recce' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
  });

  it('CLIENT_ADMIN drill-down: an explicit vendorId narrows the site relation (recce + install + site)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
    await svc.drilldown(u, { metric: 'recce', vendorId: 'v-9' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-9' } });
    await svc.drilldown(u, { metric: 'installed', vendorId: 'v-9' } as any);
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-9' } });
    await svc.drilldown(u, { metric: 'total-outlets', vendorId: 'v-9' } as any);
    expect(fns.site.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v-9' });
  });

  it('VENDOR_HO passing a FOREIGN vendorId still only gets their OWN fleet (drill-down ignored)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(
      user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }),
      { metric: 'recce', vendorId: 'v-OTHER' } as any,
    );
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
    expect(JSON.stringify(where)).not.toContain('v-OTHER');
  });

  it('ASM: recce metric territory-pinned (site.asmUserId); admin vendorId ignored for ASM', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }), { metric: 'recce', vendorId: 'v-9' } as any);
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-3' } });
    expect(JSON.stringify(where)).not.toContain('v-9');
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId) on a recce metric', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), { metric: 'recce' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({});
  });

  it('VENDOR_HO with NO vendorId: FAILS CLOSED (403), never runs a query', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await expect(
      svc.drilldown(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined }), { metric: 'recce' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.recce.findMany).not.toHaveBeenCalled();
    expect(fns.installation.findMany).not.toHaveBeenCalled();
    expect(fns.site.findMany).not.toHaveBeenCalled();
  });

  it('limit is capped at 200', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce', limit: 5000 } as any);
    expect(fns.recce.findMany.mock.calls[0][0].take).toBe(200);
  });

  it('KEYSET first page: no cursor/skip, compound date-DESC + id-DESC order, computes byElementType', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([{ id: 'r1', status: 'SUBMITTED', recceMode: 'APP', site: { code: 'C1', name: 'N1', town: 't' } }]);
    fns.recce.count.mockResolvedValue(10);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce', limit: 50 } as any);
    const call = fns.recce.findMany.mock.calls[0][0];
    expect(call.take).toBe(50);
    expect(call.cursor).toBeUndefined();
    expect(call.skip).toBeUndefined();
    expect(call.orderBy).toEqual([{ receivedAt: 'desc' }, { id: 'desc' }]);
    // First page => the whole-metric element rollup IS computed (groupBy ran).
    expect(fns.reccePosm.groupBy).toHaveBeenCalled();
  });

  it('KEYSET next page: seeks PAST afterId (cursor + skip:1) and SKIPS byElementType', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([{ id: 'r9', status: 'SUBMITTED', recceMode: 'APP', site: { code: 'C9', name: 'N9', town: 't' } }]);
    fns.recce.count.mockResolvedValue(10);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce', afterId: 'r5', limit: 50 } as any);
    const call = fns.recce.findMany.mock.calls[0][0];
    expect(call.cursor).toEqual({ id: 'r5' });
    expect(call.skip).toBe(1);
    expect(call.take).toBe(50);
    expect(call.orderBy).toEqual([{ receivedAt: 'desc' }, { id: 'desc' }]);
    // Cursor pages never re-sum the whole-metric rollup.
    expect(fns.reccePosm.groupBy).not.toHaveBeenCalled();
  });

  it('KEYSET site metric: afterId seeks past the cursor on the site branch too', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findMany.mockResolvedValue([{ id: 's2', code: 'C2', name: 'N2', town: 'Pune', status: 'ACTIVE' }]);
    fns.site.count.mockResolvedValue(5);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'total-outlets', afterId: 's1', limit: 50 } as any);
    const call = fns.site.findMany.mock.calls[0][0];
    expect(call.cursor).toEqual({ id: 's1' });
    expect(call.skip).toBe(1);
    expect(call.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('ENRICHED recce row: recceDate, vendor, element summary, W×H, human status label', async () => {
    const { prisma, fns } = makePrisma();
    const captured = new Date('2026-10-20T06:30:00.000Z');
    fns.recce.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: 'APPROVED',
        recceMode: 'APP',
        hoReviewStatus: 'APPROVED',
        capturedAt: captured,
        site: { code: 'C1', name: 'N1', town: 't', vendor: { name: 'Vendor One' } },
        posms: [
          { dimensions: { width: 4, height: 3, unit: 'ft' }, posmType: { name: 'Glow Sign Board' } },
          { dimensions: { width: 4, height: 3, unit: 'ft' }, posmType: { name: 'Banner' } },
        ],
      },
    ]);
    fns.recce.count.mockResolvedValue(1);
    const svc = new AnalyticsService(prisma, reportsMock);
    const res = await svc.drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce' } as any);
    expect(res.items[0]).toEqual({
      id: 'r1',
      outletCode: 'C1',
      outletName: 'N1',
      town: 't',
      recceId: 'r1',
      status: 'APPROVED',
      recceDate: captured,
      vendorName: 'Vendor One',
      elementSummary: 'Glow Sign Board, Banner',
      dimensions: '4 × 3 ft', // de-duped across the two same-sized elements
      statusLabel: 'HO approved', // APPROVED + hoReviewStatus APPROVED → terminal good
      statusTone: 'approved',
      funnelStage: 'Installation pending', // HO-approved → the next action due is installation
      funnelTone: 'pending',
    });
    // The enriched recce select pulls the vendor + element lines for the summary.
    expect(fns.recce.findMany.mock.calls[0][0].select).toMatchObject({
      capturedAt: true,
      hoReviewStatus: true,
      site: { select: { vendor: { select: { name: true } } } },
      posms: { select: { dimensions: true, posmType: { select: { name: true } } } },
    });
  });
});

describe('AnalyticsService.export — scoped xlsx stream', () => {
  it('returns a StreamableFile; VENDOR_HO export runs the SAME fleet-scoped queries', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    const file = await svc.export(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }));
    expect(file).toBeInstanceOf(StreamableFile);
    // summary() + vendorScorecards() both ran under the fleet scope.
    expect(fns.site.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v-7' });
    expect(fns.vendor.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: 'v-7' });
  });

  it('VENDOR_HO with no vendorId: export FAILS CLOSED (403)', async () => {
    const { prisma } = makePrisma();
    const svc = new AnalyticsService(prisma, reportsMock);
    await expect(
      svc.export(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('AnalyticsService.drilldownXlsx — full-column report, scoped to the drilled outlets', () => {
  it('recce metric: record-strict — delegates scoped to the matched SITE IDS + the matched RECCE IDS', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    // The export resolves the matched recces (recce id + site id) under the metric's scope.
    fns.recce.findMany.mockResolvedValueOnce([
      { id: 'r1', site: { id: 's1' } },
      { id: 'r2', site: { id: 's1' } },
      { id: 'r3', site: { id: 's2' } },
    ]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
    const file = await svc.drilldownXlsx(u, { metric: 'recce' } as any);
    expect(file).toBeInstanceOf(StreamableFile);
    expect(fns.recce.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'c1' });
    // Delegates with the SAME caller (report ANDs its own scope), recce mode, the matched site ids,
    // and — record-strict — the matched recce ids so the export is EXACTLY those recces.
    expect(reportsStream).toHaveBeenCalledTimes(1);
    expect(reportsStream.mock.calls[0]![0]).toBe(u);
    expect(reportsStream.mock.calls[0]![1]).toEqual({ mode: 'all' });
    expect([...(reportsStream.mock.calls[0]![2]?.siteIds ?? [])].sort()).toEqual(['s1', 's2']);
    expect([...(reportsStream.mock.calls[0]![2]?.onlyRecceIds ?? [])].sort()).toEqual(['r1', 'r2', 'r3']);
  });

  it('site metric ("Total outlets"): site-id scope, NO record-strict filter (full per-recce report)', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.site.findMany.mockResolvedValueOnce([{ id: 's1' }, { id: 's2' }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldownXlsx(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'total-outlets' } as any);
    // `all` mode — NOT `recce`, which would drop the no-recce outlets' "Not started" rows.
    expect(reportsStream.mock.calls[0]![1]).toEqual({ mode: 'all' });
    expect([...(reportsStream.mock.calls[0]![2]?.siteIds ?? [])].sort()).toEqual(['s1', 's2']);
    // No onlyRecceIds → one row per recce + a Not-started row per no-recce outlet (row count ≥ tile).
    expect(reportsStream.mock.calls[0]![2]?.onlyRecceIds).toBeUndefined();
  });

  it('VENDOR_HO export is FLEET-SCOPED (isolation): the record query is pinned to their vendorId; a foreign vendorId is ignored', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.recce.findMany.mockResolvedValueOnce([{ id: 'r1', site: { id: 's1' } }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    const u = user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' });
    await svc.drilldownXlsx(u, { metric: 'recce', vendorId: 'v-OTHER' } as any); // foreign fleet MUST be ignored
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' } });
    expect(JSON.stringify(where)).not.toContain('v-OTHER');
    expect(reportsStream.mock.calls[0]![0]).toBe(u); // report re-confines to their fleet
  });

  it('VENDOR_HO with NO vendorId: export FAILS CLOSED (403) before any row is read or delegated', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    const svc = new AnalyticsService(prisma, reportsMock);
    await expect(
      svc.drilldownXlsx(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined }), { metric: 'recce' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.recce.findMany).not.toHaveBeenCalled();
    expect(reportsStream).not.toHaveBeenCalled();
  });

  it('install metric: record-strict via the installs OWN recce ids, delegated in INSTALLED mode', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.installation.findMany.mockResolvedValueOnce([
      { recceId: 'r9', site: { id: 's9' } },
      { recceId: 'r10', site: { id: 's9' } },
    ]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldownXlsx(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'audited' } as any);
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', ...AUDITED_W });
    expect(reportsStream.mock.calls[0]![1]).toEqual({ mode: 'installed' });
    expect([...(reportsStream.mock.calls[0]![2]?.siteIds ?? [])].sort()).toEqual(['s9']);
    expect([...(reportsStream.mock.calls[0]![2]?.onlyRecceIds ?? [])].sort()).toEqual(['r10', 'r9']);
  });

  it('a metric matching NO outlets delegates with an EMPTY site-id set → `id in []` → zero rows (never "export everything")', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.recce.findMany.mockResolvedValueOnce([]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldownXlsx(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce' } as any);
    expect(reportsStream.mock.calls[0]![2]?.siteIds?.size).toBe(0);
  });

  it('ISOLATION: an ASM export is territory-pinned and confined to the matched site ids', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.recce.findMany.mockResolvedValueOnce([{ id: 'r1', site: { id: 's1' } }]);
    const svc = new AnalyticsService(prisma, reportsMock);
    await svc.drilldownXlsx(user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }), { metric: 'recce' } as any);
    // The record query is territory-pinned, so the site ids (the ONLY confinement in the report for an
    // ASM) can only ever be that ASM's territory outlets.
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-3' } });
    expect([...(reportsStream.mock.calls[0]![2]?.siteIds ?? [])]).toEqual(['s1']);
  });
});

// ── Execution-funnel All / App / Manual toggle (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md) ──────────────
describe('AnalyticsService — recceMode funnel toggle', () => {
  const admin = () => user({ role: 'CLIENT_ADMIN', clientId: 'c1' });

  it('summary ALL / omitted: byte-identical queries (no extra counts), echoes recceMode ALL', async () => {
    const a = makePrisma();
    const b = makePrisma();
    const resOmitted = await new AnalyticsService(a.prisma, reportsMock).summary(admin());
    const resAll = await new AnalyticsService(b.prisma, reportsMock).summary(admin(), RecceModeFilter.ALL);
    // Same number of queries, each with the SAME where, as before the toggle existed.
    expect(a.fns.recce.count.mock.calls.length).toBe(9);
    expect(a.fns.installation.count.mock.calls.length).toBe(4);
    expect(b.fns.recce.count.mock.calls).toEqual(a.fns.recce.count.mock.calls);
    expect(b.fns.installation.count.mock.calls).toEqual(a.fns.installation.count.mock.calls);
    expect(b.fns.site.count.mock.calls).toEqual(a.fns.site.count.mock.calls);
    // No query anywhere mentions recceMode except the pre-existing app/manual split + ASM-queue KPI.
    expect(JSON.stringify(a.fns.installation.count.mock.calls)).not.toContain('recceMode');
    expect(resOmitted.recceMode).toBe('ALL');
    expect(resAll.recceMode).toBe('ALL');
  });

  it('summary APP: funnel recce stages pin recceMode, install stages pin recce.recceMode; KPIs + totalSites stay unfiltered', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.count.mockResolvedValueOnce(10);
    // 9 unfiltered recce counts (recced, approved, hoApproved, rejected, pendingAsm, geoTrue, geoDecided,
    // recceManual, pendingHo) then the 3 APP funnel counts (recced, approved, hoApproved).
    const recceCounts = [18, 15, 17, 1, 0, 9, 10, 2, 0, /* APP */ 16, 15, 15];
    let ri = 0;
    fns.recce.count.mockImplementation(() => Promise.resolve(recceCounts[ri++]));
    // 4 unfiltered install counts (installed, audited, rejected, pending) then 2 APP (installed, audited).
    const installCounts = [7, 4, 1, 2, /* APP */ 6, 3];
    let ii = 0;
    fns.installation.count.mockImplementation(() => Promise.resolve(installCounts[ii++]));

    const res = await new AnalyticsService(prisma, reportsMock).summary(admin(), RecceModeFilter.APP);

    const rc = fns.recce.count.mock.calls.map((c: any[]) => c[0].where);
    expect(rc).toHaveLength(12);
    expect(rc[9]).toEqual({ clientId: 'c1', recceMode: 'APP' });
    expect(rc[10]).toEqual({ clientId: 'c1', recceMode: 'APP', status: 'APPROVED', approvedById: { not: null } });
    expect(rc[11]).toEqual({ clientId: 'c1', recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    const ic = fns.installation.count.mock.calls.map((c: any[]) => c[0].where);
    expect(ic[4]).toEqual({ clientId: 'c1', recce: { recceMode: 'APP' } });
    expect(ic[5]).toEqual({ clientId: 'c1', recce: { recceMode: 'APP' }, ...AUDITED_W });
    // The 9 + 4 unfiltered queries are exactly as under ALL (no recceMode leaked onto the funnel ones).
    expect(rc[0]).toEqual({ clientId: 'c1' });
    expect(ic[0]).toEqual({ clientId: 'c1' });

    expect(res.recceMode).toBe('APP');
    expect(res.waterfall).toEqual({ totalSites: 10, recced: 16, approved: 15, hoApproved: 15, installed: 6, audited: 3 });
    // D7: KPI tiles + byRecceMode are computed from the UNFILTERED counts.
    expect(res.kpis.recceApprovalRatePct).toBe(93.8); // 15 / (15 + 1)
    expect(res.kpis.installAuditApprovalRatePct).toBe(80); // 4 / (4 + 1)
    expect(res.byRecceMode).toEqual({ app: 16, manual: 2 });
  });

  it('summary MANUAL: ASM-approved is null (N/A, no ASM query), other stages pin MANUAL', async () => {
    const { prisma, fns } = makePrisma();
    const res = await new AnalyticsService(prisma, reportsMock).summary(admin(), RecceModeFilter.MANUAL);
    const rc = fns.recce.count.mock.calls.map((c: any[]) => c[0].where);
    expect(rc).toHaveLength(11); // 9 unfiltered + recced + hoApproved (no ASM-approved count)
    expect(rc[9]).toEqual({ clientId: 'c1', recceMode: 'MANUAL' });
    expect(rc[10]).toEqual({ clientId: 'c1', recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    expect(rc.slice(9).some((w: any) => 'approvedById' in w)).toBe(false);
    expect(res.waterfall.approved).toBeNull();
    expect(res.recceMode).toBe('MANUAL');
  });

  it('summary: recceMode NEVER widens scope — VENDOR_HO keeps the fleet pin, ASM keeps the territory pin', async () => {
    const v = makePrisma();
    await new AnalyticsService(v.prisma, reportsMock).summary(
      user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }), RecceModeFilter.APP,
    );
    expect(v.fns.recce.count.mock.calls[9][0].where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' }, recceMode: 'APP' });
    expect(v.fns.installation.count.mock.calls[4][0].where).toEqual({
      clientId: 'c1', site: { vendorId: 'v-7' }, recce: { recceMode: 'APP' },
    });
    // totalSites stays the (fleet-scoped) outlet universe — unaffected by the mode (D2).
    expect(v.fns.site.count.mock.calls).toHaveLength(1);
    expect(v.fns.site.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v-7' });

    const a = makePrisma();
    await new AnalyticsService(a.prisma, reportsMock).summary(
      user({ role: 'ASM', sub: 'asm-3', clientId: 'c1' }), RecceModeFilter.MANUAL,
    );
    expect(a.fns.recce.count.mock.calls[9][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-3' }, recceMode: 'MANUAL' });

    // A vendor with no fleet still fails closed regardless of the mode.
    const n = makePrisma();
    await expect(
      new AnalyticsService(n.prisma, reportsMock).summary(user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: undefined }), RecceModeFilter.APP),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('drilldown: ho-approved narrows by recceMode; installed narrows by recce.recceMode', async () => {
    const r = makePrisma();
    await new AnalyticsService(r.prisma, reportsMock).drilldown(admin(), { metric: 'ho-approved', recceMode: 'APP' } as any);
    expect(r.fns.recce.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED', recceMode: 'APP',
    });
    expect(r.fns.recce.count.mock.calls[0][0].where).toEqual(r.fns.recce.findMany.mock.calls[0][0].where);

    const i = makePrisma();
    await new AnalyticsService(i.prisma, reportsMock).drilldown(admin(), { metric: 'installed', recceMode: 'MANUAL' } as any);
    expect(i.fns.installation.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', recce: { recceMode: 'MANUAL' } });
  });

  it('drilldown: omitted / ALL recceMode leaves the where unchanged', async () => {
    const a = makePrisma();
    await new AnalyticsService(a.prisma, reportsMock).drilldown(admin(), { metric: 'ho-approved', recceMode: 'ALL' } as any);
    expect(a.fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
  });

  it('drilldown: total-outlets IGNORES recceMode (D2)', async () => {
    const { prisma, fns } = makePrisma();
    await new AnalyticsService(prisma, reportsMock).drilldown(admin(), { metric: 'total-outlets', recceMode: 'MANUAL' } as any);
    expect(fns.site.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
    expect(fns.site.count.mock.calls[0][0].where).toEqual({ clientId: 'c1' });
  });

  it('drilldown: a metric that already pins recceMode is AND-ed, never overwritten (recces-app ∧ MANUAL = nothing)', async () => {
    const { prisma, fns } = makePrisma();
    await new AnalyticsService(prisma, reportsMock).drilldown(admin(), { metric: 'recces-app', recceMode: 'MANUAL' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', recceMode: 'APP', AND: [{ recceMode: 'MANUAL' }],
    });
  });

  it('drilldown: VENDOR_HO + recceMode keeps the fleet pin and ignores a foreign vendorId', async () => {
    const { prisma, fns } = makePrisma();
    await new AnalyticsService(prisma, reportsMock).drilldown(
      user({ role: 'VENDOR_HO', clientId: 'c1', vendorId: 'v-7' }),
      { metric: 'recce', recceMode: 'APP', vendorId: 'v-OTHER' } as any,
    );
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: 'c1', site: { vendorId: 'v-7' }, recceMode: 'APP' });
    expect(JSON.stringify(where)).not.toContain('v-OTHER');
  });

  it('drilldown.xlsx passes recceMode through the shared plan (record-strict ids are mode-filtered)', async () => {
    const { prisma, fns } = makePrisma();
    reportsStream.mockClear();
    fns.recce.findMany.mockResolvedValueOnce([{ id: 'r1', site: { id: 's1' } }]);
    await new AnalyticsService(prisma, reportsMock).drilldownXlsx(admin(), { metric: 'ho-approved', recceMode: 'APP' } as any);
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED', recceMode: 'APP',
    });
    expect([...(reportsStream.mock.calls[0]![2]?.onlyRecceIds ?? [])]).toEqual(['r1']);

    const i = makePrisma();
    i.fns.installation.findMany.mockResolvedValueOnce([]);
    await new AnalyticsService(i.prisma, reportsMock).drilldownXlsx(admin(), { metric: 'audited', recceMode: 'MANUAL' } as any);
    expect(i.fns.installation.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', ...AUDITED_W, recce: { recceMode: 'MANUAL' },
    });
  });

  it('DTO: recceMode=foo is rejected (→ 400); ALL/APP/MANUAL/omitted accepted', async () => {
    const bad = await validate(plainToInstance(DrilldownQueryDto, { metric: 'recce', recceMode: 'foo' }));
    expect(bad.map((e) => e.property)).toContain('recceMode');
    const badSummary = await validate(plainToInstance(RecceModeQueryDto, { recceMode: 'app' })); // case-sensitive
    expect(badSummary.map((e) => e.property)).toContain('recceMode');
    for (const ok of [undefined, 'ALL', 'APP', 'MANUAL']) {
      expect(await validate(plainToInstance(DrilldownQueryDto, { metric: 'recce', recceMode: ok }))).toHaveLength(0);
      expect(await validate(plainToInstance(RecceModeQueryDto, { recceMode: ok }))).toHaveLength(0);
    }
  });
});

describe('AnalyticsService — HO_REVIEW_PENDING badge (SUBMITTED + hoReviewStatus PENDING)', () => {
  it('drilldown recce row: a manual / re-captured recce at HO reads "HO approval pending", an ASM-stage one "ASM approval pending"', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      { id: 'm', status: 'SUBMITTED', recceMode: 'MANUAL', hoReviewStatus: 'PENDING', site: { code: 'C1', name: 'N1', town: null } },
      { id: 'r', status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'PENDING', site: { code: 'C2', name: 'N2', town: null } },
      { id: 'a', status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE', site: { code: 'C3', name: 'N3', town: null } },
    ]);
    const res = await new AnalyticsService(prisma, reportsMock).drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'recce' } as any);
    expect(res.items.map((i: any) => i.funnelStage)).toEqual(['HO approval pending', 'HO approval pending', 'ASM approval pending']);
  });

  it('total-outlets badge (latest recce) reads "HO approval pending" for a manual recce awaiting HO', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findMany.mockResolvedValue([
      { id: 's1', code: 'C1', name: 'N1', town: null, status: 'ACTIVE',
        recces: [{ capturedAt: new Date('2026-03-01'), status: 'SUBMITTED', hoReviewStatus: 'PENDING', installation: null }] },
    ]);
    const res = await new AnalyticsService(prisma, reportsMock).drilldown(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { metric: 'total-outlets' } as any);
    expect(res.items[0]).toMatchObject({ funnelStage: 'HO approval pending', funnelTone: 'pending' });
  });

  it('geo pin detail: a manual recce awaiting HO stays on the RECCED map bucket (never "ASM approved"), raw status SUBMITTED', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findFirst.mockResolvedValue(
      { id: 's1', code: 'C1', name: 'N1', town: null, vendor: null,
        recces: [{ status: 'SUBMITTED', hoReviewStatus: 'PENDING' }], installs: [] },
    );
    const res = await new AnalyticsService(prisma, reportsMock).geoSite(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 's1');
    expect(res).toMatchObject({ furthestStage: 'RECCED', latestStatus: 'SUBMITTED', vendorName: null });
  });
});