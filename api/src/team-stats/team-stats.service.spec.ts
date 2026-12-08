// TeamStatsService — the Auditor team snapshot (docs/plans/MULTI-AUDITOR-PLAN.md §6). Every figure on
// fixed fixtures whose dates are computed RELATIVE to now (never hardcoded), tenant pinning, roles,
// range validation and the IST daily buckets.
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TeamStatsService, resolveRange, istDayKey } from './team-stats.service';
import { TeamStatsController } from './team-stats.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, any>;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = new Date();
const ago = (ms: number) => new Date(now.getTime() - ms);

/** A tiny evaluator for exactly the Prisma `where` shapes the service sends. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    const v = row[k];
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return v === cond;
    if ('path' in cond) {
      let cur: any = v;
      for (const p of cond.path) cur = cur?.[p];
      return cur === cond.equals;
    }
    if ('in' in cond) return (cond.in as unknown[]).includes(v);
    if ('not' in cond && cond.not === null) return v !== null && v !== undefined;
    if ('gte' in cond || 'lt' in cond) {
      if (!(v instanceof Date)) return false;
      if (cond.gte && v < cond.gte) return false;
      if (cond.lt && v >= cond.lt) return false;
      return true;
    }
    throw new Error(`fake prisma: unsupported condition on ${k}: ${JSON.stringify(cond)}`);
  });
}

function makeDb() {
  const db = {
    users: [
      { id: 'a1', clientId: 'c1', name: 'Asha', role: 'AUDITOR', isActive: true },
      { id: 'a2', clientId: 'c1', name: 'Bala', role: 'AUDITOR', isActive: true },
      // Deactivated WITH activity in range → listed, inactive.
      { id: 'a3', clientId: 'c1', name: 'Chitra', role: 'AUDITOR', isActive: false },
      // Deactivated with NO activity in range → not listed.
      { id: 'a4', clientId: 'c1', name: 'Dev', role: 'AUDITOR', isActive: false },
      { id: 'ho', clientId: 'c1', name: 'HO Admin', role: 'CLIENT_ADMIN', isActive: true },
      { id: 'x1', clientId: 'c2', name: 'Other tenant', role: 'AUDITOR', isActive: true },
    ] as Row[],
    installs: [] as Row[],
    logs: [] as Row[],
  };
  const inst = (r: Row) =>
    db.installs.push({
      clientId: 'c1',
      status: 'SUBMITTED',
      assignedAuditorId: null,
      assignedAt: null,
      auditedById: null,
      auditedAt: null,
      hoReviewStatus: 'NONE',
      hoReviewedAt: null,
      ...r,
    });
  const pick = (rows: Row[], select?: Row) =>
    select ? rows.map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))) : rows;
  const prisma = {
    installation: {
      findMany: jest.fn(async ({ where, select }) => pick(db.installs.filter((r) => matches(r, where)), select)),
      count: jest.fn(async ({ where }) => db.installs.filter((r) => matches(r, where)).length),
    },
    auditLog: {
      findMany: jest.fn(async ({ where, select }) => pick(db.logs.filter((r) => matches(r, where)), select)),
    },
    user: {
      findMany: jest.fn(async ({ where, select }) => pick(db.users.filter((r) => matches(r, where)), select)),
    },
  };
  return { db, inst, prisma };
}

const HO: JwtPayload = { sub: 'ho', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'HO' };
const AA: JwtPayload = { sub: 'aa', role: 'AUDITOR_ADMIN', clientId: 'c1', name: 'Lead' };
const AUD: JwtPayload = { sub: 'a1', role: 'AUDITOR', clientId: 'c1', name: 'Asha' };
const GIFSY: JwtPayload = { sub: 'g', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Op' };
const GIFSY_ASSUMED: JwtPayload = { ...GIFSY, clientId: 'c1', assumed: true };

function setup() {
  const m = makeDb();
  const svc = new TeamStatsService(m.prisma as unknown as PrismaService);
  return { ...m, svc };
}

describe('resolveRange', () => {
  it('defaults to the last 30 IST calendar days ending today', () => {
    const r = resolveRange(undefined, undefined, now);
    expect(r.to).toBe(istDayKey(now));
    expect(r.days).toHaveLength(30);
    expect(r.days[29]).toBe(r.to);
    expect(r.days[0]).toBe(r.from);
  });

  it('treats from/to as IST days: start = from 00:00 IST, end = the day after `to` 00:00 IST', () => {
    const r = resolveRange('2026-01-01', '2026-01-02', now);
    expect(r.start.toISOString()).toBe('2025-12-31T18:30:00.000Z');
    expect(r.end.toISOString()).toBe('2026-01-02T18:30:00.000Z');
    expect(r.days).toEqual(['2026-01-01', '2026-01-02']);
  });

  it('rejects a range over 366 days, from after to, and impossible dates with 400', () => {
    expect(() => resolveRange('2024-01-01', '2025-01-02', now)).toThrow(BadRequestException); // 368 days
    expect(() => resolveRange('2024-01-01', '2024-12-31', now)).not.toThrow(); // 366 days (leap year)
    expect(() => resolveRange('2026-03-02', '2026-03-01', now)).toThrow(BadRequestException);
    expect(() => resolveRange('2026-02-30', '2026-03-01', now)).toThrow(BadRequestException);
    expect(() => resolveRange('01-02-2026', undefined, now)).toThrow(BadRequestException);
  });

  it('a lone `from` runs to today; a lone `to` covers the 30 days ending on it', () => {
    const today = istDayKey(now);
    const tenAgo = istDayKey(ago(10 * DAY));
    expect(resolveRange(tenAgo, undefined, now).to).toBe(today);
    const r = resolveRange(undefined, tenAgo, now);
    expect(r.to).toBe(tenAgo);
    expect(r.days).toHaveLength(30);
  });
});

describe('TeamStatsService.teamStats', () => {
  it('computes every §6 figure per auditor from fixtures relative to now', async () => {
    const { inst, db, svc } = setup();
    // a1: two assigned in range; one approved after 4h, one rejected after 2h (HO overturned it in range).
    inst({ id: 'i1', assignedAuditorId: 'a1', assignedAt: ago(3 * DAY), auditedById: 'a1', auditedAt: ago(3 * DAY - 4 * HOUR), status: 'AUDIT_APPROVED' });
    inst({ id: 'i2', assignedAuditorId: 'a1', assignedAt: ago(2 * DAY), auditedById: 'a1', auditedAt: ago(2 * DAY - 2 * HOUR), status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', hoReviewedAt: ago(1 * DAY) });
    // a1: a rejection HO UPHELD → not overruled.
    inst({ id: 'i3', assignedAuditorId: 'a1', assignedAt: ago(40 * DAY), auditedById: 'a1', auditedAt: ago(1 * DAY), status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED', hoReviewedAt: ago(1 * DAY) });
    // a1: two pending — the oldest assigned 50h ago (outside range filters don't apply to pending).
    inst({ id: 'i4', assignedAuditorId: 'a1', assignedAt: ago(50 * HOUR) });
    inst({ id: 'i5', assignedAuditorId: 'a1', assignedAt: ago(5 * HOUR) });
    // a1: decided OUTSIDE the range → ignored for approved/avg/daily.
    inst({ id: 'i6', assignedAuditorId: 'a1', assignedAt: ago(90 * DAY), auditedById: 'a1', auditedAt: ago(80 * DAY), status: 'AUDIT_APPROVED' });
    // a2: one approved with no assignedAt (pre-launch) → counted, but excluded from the average.
    inst({ id: 'i7', auditedById: 'a2', auditedAt: ago(1 * HOUR), status: 'AUDIT_APPROVED' });
    // a3 (inactive): one approved in range.
    inst({ id: 'i8', assignedAuditorId: 'a3', assignedAt: ago(6 * DAY), auditedById: 'a3', auditedAt: ago(5 * DAY), status: 'AUDIT_APPROVED' });
    // HO audited one itself → never shown as an auditor row.
    inst({ id: 'i9', auditedById: 'ho', auditedAt: ago(1 * DAY), status: 'AUDIT_APPROVED' });
    // Two unassigned pending items + another tenant's noise.
    inst({ id: 'u1' });
    inst({ id: 'u2' });
    inst({ id: 'x1', clientId: 'c2', assignedAuditorId: 'x1', assignedAt: ago(1 * DAY), auditedById: 'x1', auditedAt: ago(1 * HOUR), status: 'AUDIT_APPROVED' });
    inst({ id: 'x2', clientId: 'c2' });
    // Element-change proposals (the reclassify audit rows): a1 twice in range, once outside; other tenant ignored.
    const log = (actorId: string, at: Date, clientId = 'c1', status = 'PENDING') =>
      db.logs.push({ actorId, action: 'UPDATE', entityType: 'INSTALLATION', createdAt: at, metadata: { clientId }, newValues: { reclassifyStatus: status } });
    log('a1', ago(2 * DAY));
    log('a1', ago(3 * DAY));
    log('a1', ago(60 * DAY));
    log('a2', ago(1 * DAY), 'c1', 'APPROVED'); // not a proposal
    log('x1', ago(1 * DAY), 'c2');

    const res = await svc.teamStats(HO, {});

    expect(res.unassignedPending).toBe(2);
    expect(res.auditors.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']); // active first, then inactive; no HO, no a4, no c2
    const a1 = res.auditors.find((a) => a.id === 'a1')!;
    expect(a1).toMatchObject({
      name: 'Asha',
      isActive: true,
      assigned: 4, // i1, i2, i4, i5 (i3 assigned 40 days ago, i6 90 days ago)
      approved: 1,
      rejected: 2, // i2 + i3
      elementChangesProposed: 2,
      pendingNow: 2,
      overruledByHo: 1,
    });
    // (4h + 2h + i3's 39 days) / 3
    expect(a1.avgHoursToDecide).toBeCloseTo((4 + 2 + 39 * 24) / 3, 1);
    expect(a1.oldestPendingHours).toBeCloseTo(50, 0);
    const a1Decided = a1.daily.reduce((s, d) => s + d.decided, 0);
    expect(a1Decided).toBe(3);
    expect(a1.daily).toHaveLength(30);
    expect(a1.daily.find((d) => d.date === istDayKey(ago(3 * DAY - 4 * HOUR)))!.decided).toBeGreaterThanOrEqual(1);

    const a2 = res.auditors.find((a) => a.id === 'a2')!;
    expect(a2).toMatchObject({ approved: 1, rejected: 0, pendingNow: 0, avgHoursToDecide: null, oldestPendingHours: null, overruledByHo: 0, elementChangesProposed: 0 });
    const a3 = res.auditors.find((a) => a.id === 'a3')!;
    expect(a3).toMatchObject({ isActive: false, approved: 1 });
  });

  it('items waiting with HO (reclassifyStatus PENDING) are counted as waitingOnHo, NOT in pendingNow / oldest pending', async () => {
    const { inst, svc } = setup();
    // a1: one normal pending (5h) + one with HO (assigned 80h ago — must not drive "oldest pending").
    inst({ id: 'p1', assignedAuditorId: 'a1', assignedAt: ago(5 * HOUR), reclassifyStatus: 'NONE' });
    inst({ id: 'p2', assignedAuditorId: 'a1', assignedAt: ago(80 * HOUR), reclassifyStatus: 'PENDING' });
    // a2: only an item with HO → pendingNow 0, oldest null, waitingOnHo 1.
    inst({ id: 'p3', assignedAuditorId: 'a2', assignedAt: ago(10 * HOUR), reclassifyStatus: 'PENDING' });
    // An HO re-check that came back APPROVED is normal pending again.
    inst({ id: 'p4', assignedAuditorId: 'a2', assignedAt: ago(2 * HOUR), reclassifyStatus: 'APPROVED' });

    const res = await svc.teamStats(HO, {});
    const a1 = res.auditors.find((a) => a.id === 'a1')!;
    const a2 = res.auditors.find((a) => a.id === 'a2')!;
    expect(a1).toMatchObject({ pendingNow: 1, waitingOnHo: 1 });
    expect(a1.oldestPendingHours).toBeCloseTo(5, 0);
    expect(a2).toMatchObject({ pendingNow: 1, waitingOnHo: 1 });
    expect(a2.oldestPendingHours).toBeCloseTo(2, 0);
  });

  it('every query is pinned to the caller tenant', async () => {
    const { svc, prisma } = setup();
    await svc.teamStats(AA, {});
    for (const call of prisma.installation.findMany.mock.calls) expect(call[0].where.clientId).toBe('c1');
    for (const call of prisma.installation.count.mock.calls) expect(call[0].where.clientId).toBe('c1');
    for (const call of prisma.user.findMany.mock.calls) expect(call[0].where.clientId).toBe('c1');
    for (const call of prisma.auditLog.findMany.mock.calls) expect(call[0].where.metadata).toEqual({ path: ['clientId'], equals: 'c1' });
  });

  it('an assumed GIFSY operator reads the assumed tenant; un-assumed GIFSY gets 400', async () => {
    const { svc } = setup();
    await expect(svc.teamStats(GIFSY, {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.teamStats(GIFSY_ASSUMED, {})).resolves.toMatchObject({ unassignedPending: 0 });
  });

  it('an AUDITOR is refused in the service too (defence in depth)', async () => {
    const { svc } = setup();
    await expect(svc.teamStats(AUD, {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an empty tenant lists its active auditors with zeros and nulls', async () => {
    const { svc } = setup();
    const res = await svc.teamStats(HO, {});
    expect(res.auditors.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(res.auditors[0]).toMatchObject({ assigned: 0, approved: 0, rejected: 0, pendingNow: 0, waitingOnHo: 0, avgHoursToDecide: null, oldestPendingHours: null });
    expect(res.auditors[0].daily.every((d) => d.decided === 0)).toBe(true);
  });

  it('echoes the resolved range', async () => {
    const { svc } = setup();
    const from = istDayKey(ago(6 * DAY));
    const to = istDayKey(now);
    const res = await svc.teamStats(HO, { from, to });
    expect(res).toMatchObject({ from, to });
    expect(res.auditors[0].daily.map((d) => d.date)[0]).toBe(from);
    expect(res.auditors[0].daily).toHaveLength(7);
  });
});

describe('TeamStatsController @Roles', () => {
  const guard = new RolesGuard(new Reflector());
  const ctx = (role: string) =>
    ({
      getHandler: () => TeamStatsController.prototype.teamStats,
      getClass: () => TeamStatsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    }) as never;

  it.each(['AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN'])('%s may read the snapshot', (role) => {
    expect(guard.canActivate(ctx(role))).toBe(true);
  });

  it.each(['AUDITOR', 'ASM', 'VENDOR_HO', 'VENDOR_FIELD'])('%s gets 403', (role) => {
    expect(() => guard.canActivate(ctx(role))).toThrow(ForbiddenException);
  });
});
