import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Prisma } from '@prisma/client';
import { RecceHoReviewService } from './recce-ho-review.service';
import { RecceHoRejectDto } from './dto/recce-ho-reject.dto';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

/** A Prisma "record to update not found" error — what a 0-row guarded write throws. */
const notFoundError = () =>
  new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
    code: 'P2025',
    clientVersion: 'x',
  } as never);

/**
 * Recce-HO approval stage — scoping + transition proofs. This is the HO approval that sits between
 * ASM approval and installation, so it locks: the queue is status=APPROVED + hoReviewStatus=PENDING
 * (tenant-scoped, fail-closed); approve PENDING→APPROVED (status untouched); reject sets
 * hoReviewStatus=REJECTED AND status=REJECTED (back to the field) with a required reason code; the
 * write is status-guarded (concurrency → 409); cross-tenant id → 404; every transition audits.
 */
function makePrisma() {
  const fns: Record<string, any> = {
    recce: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    // Shared ImageHash store backing the duplicate-photo fraud signal (empty = no duplicate).
    imageHash: { findMany: jest.fn().mockResolvedValue([]) },
    // Site used by the manual-recce Outlet-ID exists-check + code write at approve.
    // findFirst = the tenant-scoped read of the colliding outlet resolved by $queryRaw (below).
    // updateMany = the guarded blank-only fill of the attach target's details from the walk-in.
    site: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    // Installation count backs the attach orphan-cleanup guard (0 = source outlet now empty).
    installation: { count: jest.fn().mockResolvedValue(0) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  // The exact lower("code") Outlet-ID collision lookup (common/outlet-code) — no clash by default.
  fns.$queryRaw = jest.fn().mockResolvedValue([]);
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(fns)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

/** The Outlet-ID collision lookup finds `row` (a DIFFERENT outlet already holding the code). */
const siteHit = (fns: Record<string, any>, row: Record<string, unknown>) => {
  fns.$queryRaw.mockResolvedValue([{ id: row.id, code: row.code }]);
  fns.site.findFirst.mockResolvedValue(row);
};

const user = (over: Partial<JwtPayload>): JwtPayload => ({
  sub: 'ho1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'HO', ...over,
});

/** Is this findFirst the shared D6 outlet-closed check (common/asm-rejected)? */
const isClosureQuery = (args: any) =>
  args?.select?.id === true &&
  args?.where?.recceMode === 'APP' &&
  args?.where?.status === 'REJECTED' &&
  args?.where?.hoReviewStatus === 'NONE';

/** recce.findFirst → the D6 closed-outlet check answers `closed`; the load returns `row`. */
const routeHo = (fns: Record<string, any>, row: unknown, closed = false) =>
  fns.recce.findFirst.mockImplementation(async (args: any) =>
    isClosureQuery(args) ? (closed ? { id: 'rAsm' } : null) : row,
  );

describe('RecceHoReviewService.listQueue — the recce-HO queue', () => {
  it('CLIENT_ADMIN: pins the tenant + matches ANY recce pending HO (hoReviewStatus PENDING)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new RecceHoReviewService(prisma);
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    // Simplified: ANY recce at hoReviewStatus PENDING — covers app ASM-approved (status APPROVED),
    // manual (status SUBMITTED), AND resubmitted-app (status SUBMITTED), which the old app/manual OR
    // clauses would have silently dropped. No recceMode pin for the default (all) mode.
    expect(where.hoReviewStatus).toBe('PENDING');
    expect(where.recceMode).toBeUndefined();
    expect(where.OR).toBeUndefined();
  });

  it('mode=manual narrows to recceMode MANUAL; mode=app to recceMode APP (both still pending HO)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new RecceHoReviewService(prisma);
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { mode: 'manual' });
    expect(fns.recce.findMany.mock.calls[0][0].where).toMatchObject({
      hoReviewStatus: 'PENDING', recceMode: 'MANUAL',
    });
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { mode: 'app' });
    expect(fns.recce.findMany.mock.calls[1][0].where).toMatchObject({
      hoReviewStatus: 'PENDING', recceMode: 'APP',
    });
    // mode=app now matches a resubmitted APP recce (SUBMITTED) too — no status pin excludes it.
    expect(fns.recce.findMany.mock.calls[1][0].where.status).toBeUndefined();
  });

  it('a manual queue item carries recceMode + outletId (null while the code is provisional)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      {
        id: 'rM', clientId: 'c1', status: 'SUBMITTED', recceMode: 'MANUAL', hoReviewStatus: 'PENDING', version: 1,
        capturedAt: null, receivedAt: new Date(), reviewedAt: null, hoReviewedAt: null,
        hoRejectionReasonCode: null, hoRejectionReason: null,
        geoFenceOk: null, distanceMeters: null, captureAccuracy: null, captureLat: null, captureLng: null,
        site: { id: 's1', code: 'MAN-abc', name: 'Prov Shop', town: null, lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' }, hoReviewedBy: null,
        posms: [{ id: 'rp1', slotNo: 1, dimensions: {}, photo: { key: 'posm-media/c1/p.jpg' }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'B', name: 'Board' } }],
      },
    ]);
    const svc = new RecceHoReviewService(prisma);
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].recceMode).toBe('MANUAL');
    expect(res.items[0].outletId).toBeNull(); // provisional MAN- code → no real Outlet ID yet
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new RecceHoReviewService(prisma);
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), {});
    expect(fns.recce.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('an assumed GIFSY_ADMIN is pinned to the assumed tenant', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new RecceHoReviewService(prisma);
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'cX', assumed: true }), {});
    expect(fns.recce.findMany.mock.calls[0][0].where.clientId).toBe('cX');
  });

  it('includes the site + POSM photo view-paths so the HO console can render the recce', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      {
        id: 'r1', clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'PENDING', version: 1,
        capturedAt: null, receivedAt: new Date(), reviewedAt: new Date(), hoReviewedAt: null,
        hoRejectionReasonCode: null, hoRejectionReason: null,
        geoFenceOk: true, distanceMeters: 3, captureAccuracy: 12, captureLat: null, captureLng: null,
        site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' }, hoReviewedBy: null,
        posms: [
          {
            id: 'rp1', slotNo: 1, dimensions: { width: 1, height: 1, unit: 'm' },
            photo: { key: 'posm-media/c1/recce.jpg' }, markup: null, qualityFlags: null,
            posmType: { id: 'pt1', code: 'BOARD', name: 'Board' },
          },
        ],
      },
    ]);
    const svc = new RecceHoReviewService(prisma);
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].posms[0].photo?.viewPath).toContain('recce.jpg');
    expect(res.items[0].integrity.geoFenceOk).toBe(true);
    expect(res.items[0].hoReviewStatus).toBe('PENDING');
    // No reused photo in the store → the fraud flag is false (never dropped/undefined).
    expect(res.items[0].integrity.duplicatePhoto).toBe(false);
  });
});

describe('RecceHoReviewService — duplicate-photo fraud flag (mirrors the ASM console)', () => {
  /** One queue row shaped like RECCE_HO_INCLUDE, carrying the clientId the dup scan needs. */
  const recceRow = (over: Record<string, unknown> = {}) => ({
    id: 'r1', clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'PENDING', version: 1,
    capturedAt: null, receivedAt: new Date(), reviewedAt: new Date(), hoReviewedAt: null,
    hoRejectionReasonCode: null, hoRejectionReason: null,
    geoFenceOk: true, distanceMeters: 3, captureAccuracy: 12, captureLat: null, captureLng: null,
    site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
    submittedBy: { id: 'v1', name: 'Rep' }, hoReviewedBy: null,
    posms: [{
      id: 'rp1', slotNo: 1, dimensions: { width: 1, height: 1, unit: 'm' },
      photo: { key: 'posm-media/c1/recce.jpg' }, markup: null, qualityFlags: null,
      posmType: { id: 'pt1', code: 'BOARD', name: 'Board' },
    }],
    ...over,
  });

  it('listQueue: surfaces duplicatePhoto=true when a photo hash is reused on a DIFFERENT owner', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([recceRow()]);
    // This recce's own hash...
    fns.imageHash.findMany
      .mockResolvedValueOnce([{ ownerId: 'r1', hash: 'h1' }])
      // ...also recorded under a DIFFERENT owner (another recce) in the same tenant → duplicate.
      .mockResolvedValueOnce([
        { ownerKind: 'RECCE', ownerId: 'r1', hash: 'h1' },
        { ownerKind: 'RECCE', ownerId: 'r2', hash: 'h1' },
      ]);
    const svc = new RecceHoReviewService(prisma);
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].integrity.duplicatePhoto).toBe(true);
  });

  it('getRecce: surfaces duplicatePhoto=false when the hash appears only under this recce', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(recceRow());
    fns.imageHash.findMany
      .mockResolvedValueOnce([{ ownerId: 'r1', hash: 'h1' }])
      .mockResolvedValueOnce([{ ownerKind: 'RECCE', ownerId: 'r1', hash: 'h1' }]);
    const svc = new RecceHoReviewService(prisma);
    const res = await svc.getRecce(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'r1');
    expect(res.integrity.duplicatePhoto).toBe(false);
  });
});

describe('RecceHoReviewService.approve/reject — transitions', () => {
  it('approve (app): hoReviewStatus PENDING → APPROVED + stamps reviewer; status set to APPROVED (no-op for an ASM-approved recce, promotes a resubmit)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'PENDING' });
    fns.recce.update.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'r1');
    const call = fns.recce.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'r1', hoReviewStatus: 'PENDING' });
    expect(call.data.hoReviewStatus).toBe('APPROVED');
    expect(call.data.hoReviewedById).toBe('ho-1');
    expect(call.data.hoReviewedAt).toBeInstanceOf(Date);
    // HO approve now sets status APPROVED unconditionally so a RESUBMITTED app recce (status
    // SUBMITTED) is promoted to APPROVED here too, making the install gate pass (same as manual).
    expect(call.data.status).toBe('APPROVED');
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'APPROVE', entityType: 'RECCE_HO_REVIEW', entityId: 'r1',
    });
  });

  it('approve (app) promotes a RESUBMITTED recce (status SUBMITTED) → APPROVED + hoReviewStatus APPROVED', async () => {
    const { prisma, fns } = makePrisma();
    // A resubmitted APP recce arrives at HO as SUBMITTED + hoReviewStatus PENDING (no recceMode set → app).
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', hoReviewStatus: 'PENDING' });
    fns.recce.update.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'r1');
    const data = fns.recce.update.mock.calls[0][0].data;
    expect(data.status).toBe('APPROVED'); // promoted from SUBMITTED → install gate passes
    expect(data.hoReviewStatus).toBe('APPROVED');
  });

  it('reject: hoReviewStatus PENDING → REJECTED AND status → REJECTED + stores the reason code', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'PENDING' });
    fns.recce.update.mockResolvedValue({ id: 'r1', hoReviewStatus: 'REJECTED', status: 'REJECTED' });
    const svc = new RecceHoReviewService(prisma);
    await svc.reject(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'r1', { reasonCode: 'BLURRY', reason: 'redo' } as RecceHoRejectDto);
    const call = fns.recce.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'r1', hoReviewStatus: 'PENDING' });
    expect(call.data.hoReviewStatus).toBe('REJECTED');
    // The recce goes BACK to the field (status REJECTED), unlike the install-side HO reject.
    expect(call.data.status).toBe('REJECTED');
    expect(call.data.hoRejectionReasonCode).toBe('BLURRY');
    expect(call.data.hoRejectionReason).toBe('redo');
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'REJECT', entityType: 'RECCE_HO_REVIEW', entityId: 'r1',
    });
  });

  it('the transition + its audit row run inside ONE $transaction, in order', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'PENDING' });
    const order: string[] = [];
    fns.recce.update.mockImplementation(async () => { order.push('update'); return { id: 'r1' }; });
    fns.auditLog.create.mockImplementation(async () => { order.push('audit'); return {}; });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'r1');
    expect(fns.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['update', 'audit']);
  });

  it('a non-PENDING row (already decided) → 409, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    const svc = new RecceHoReviewService(prisma);
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'r1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('cross-tenant id (findFirst → null) → 404, carried the clientId filter (fail-closed)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new RecceHoReviewService(prisma);
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'other')).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('concurrency: guarded write matches 0 rows (P2025) → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'PENDING' });
    fns.recce.update.mockRejectedValue(notFoundError());
    const svc = new RecceHoReviewService(prisma);
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'r1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.recce.update.mock.calls[0][0].where).toEqual({ id: 'r1', hoReviewStatus: 'PENDING' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('RecceHoReviewService.approve — MANUAL recces (Outlet-ID gate)', () => {
  const manualRecce = (over: Record<string, unknown> = {}) => ({
    id: 'rM', clientId: 'c1', status: 'SUBMITTED', hoReviewStatus: 'PENDING', recceMode: 'MANUAL',
    site: { id: 's1', code: 'MAN-abc', name: 'Prov Shop', vendorId: 'V1' },
    ...over,
  });

  it('no outletId + a provisional outlet code → 400, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fns.recce.update).not.toHaveBeenCalled();
    expect(fns.site.update).not.toHaveBeenCalled();
  });

  it('with a new outletId → writes site.code AND sets status=APPROVED + hoReviewStatus=APPROVED', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    fns.$queryRaw.mockResolvedValue([]); // no collision
    fns.recce.update.mockResolvedValue({ id: 'rM', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'rM', { outletId: 'OUT-9' });
    // The provisional code is overwritten with the real Outlet ID.
    expect(fns.site.update.mock.calls[0][0]).toMatchObject({ where: { id: 's1' }, data: { code: 'OUT-9' } });
    const data = fns.recce.update.mock.calls[0][0].data;
    // No ASM stage → HO sets BOTH, so the install gate (status===APPROVED && hoReviewStatus===APPROVED) passes.
    expect(data.status).toBe('APPROVED');
    expect(data.hoReviewStatus).toBe('APPROVED');
    expect(fns.recce.update.mock.calls[0][0].where).toEqual({ id: 'rM', hoReviewStatus: 'PENDING' });
  });

  it('D6 exists-check: an outletId matching a DIFFERENT outlet → 409 with that outlet name, no write', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores' }); // OUT-9 already belongs elsewhere
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9' }),
    ).rejects.toThrow(/Shah Stores/);
    expect(fns.recce.update).not.toHaveBeenCalled();
    // Exact lower() match pinned to the recce's tenant, then the tenant-scoped read of the clash.
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'OUT-9']);
    expect(fns.site.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: { in: ['s2'] } });
  });

  // ── Outlet IDs are case-insensitive + trimmed ──────────────────────────────────────
  it('CI: "out-9" collides with the existing "OUT-9" → 409 naming it (no new code written)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE' });
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: ' out-9 ' }),
    ).rejects.toThrow(/Shah Stores/);
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'out-9']);
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('CI: "out-9" + attachToExisting → ATTACHES to the existing "OUT-9" (same path as an exact match)', async () => {
    const { prisma, fns } = makePrisma();
    routeHo(fns, manualRecce());
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE' });
    fns.recce.update.mockResolvedValue({ id: 'rM', siteId: 's2' });
    fns.recce.count.mockResolvedValue(0);
    fns.installation.count.mockResolvedValue(0);
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'out-9', attachToExisting: true });
    expect(fns.recce.update.mock.calls[0][0].data).toMatchObject({ siteId: 's2', status: 'APPROVED' });
    // No rename of either outlet's code.
    expect(fns.site.update.mock.calls.some((c: any[]) => 'code' in c[0].data)).toBe(false);
  });

  it.each([['OUT_9'], ['OUT%9'], ['OUT\\9'], ['OUT9\\']])('CI: a new Outlet ID with special chars %s is bound verbatim (no wildcard/escape) → written as the code', async (outletId) => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    fns.recce.update.mockResolvedValue({ id: 'rM' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId });
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', outletId]);
    expect(fns.site.findFirst).not.toHaveBeenCalled(); // no clash ids → no read
    expect(fns.site.update.mock.calls[0][0]).toMatchObject({ where: { id: 's1' }, data: { code: outletId } });
  });

  it('CI: the raw lookup returning only the recce\'s OWN outlet is NOT a collision (self excluded)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    fns.$queryRaw.mockResolvedValue([{ id: 's1', code: 'MAN-abc' }]);
    fns.recce.update.mockResolvedValue({ id: 'rM' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9' });
    expect(fns.site.findFirst).not.toHaveBeenCalled();
    expect(fns.site.update.mock.calls[0][0]).toMatchObject({ where: { id: 's1' }, data: { code: 'OUT-9' } });
  });

  it('CI: a REAL code "OUT1" re-confirmed as "out1" is the SAME outlet → approves, no rename, no 409', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce({ site: { id: 's1', code: 'OUT1', name: 'Real Shop', vendorId: 'V1' } }));
    fns.recce.update.mockResolvedValue({ id: 'rM' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'out1' });
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update.mock.calls[0][0].data).toMatchObject({ status: 'APPROVED', hoReviewStatus: 'APPROVED' });
  });

  it('CI: a P2002 on the code write (race on the case-insensitive unique) → 409, not a 500', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    fns.site.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' } as never),
    );
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('outlet already carries a REAL code, no outletId → approves without rewriting the code', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce({ site: { id: 's1', code: 'OUT1', name: 'Real Shop' } }));
    fns.recce.update.mockResolvedValue({ id: 'rM' });
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', {});
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update.mock.calls[0][0].data.status).toBe('APPROVED');
    expect(fns.recce.update.mock.calls[0][0].data.hoReviewStatus).toBe('APPROVED');
  });

  it('outlet already carries a REAL code + a DIFFERENT outletId → 409, never renames the master outlet (audit F1)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce({ site: { id: 's1', code: 'OUT1', name: 'Real Shop' } }));
    fns.$queryRaw.mockResolvedValue([]); // the new id is free elsewhere — still must not rename an established outlet
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-2' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('a provided outletId using the reserved MAN- prefix → 400, no write (audit F2)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'MAN-xyz' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it.each(['man-xyz', ' Man-xyz ', 'mAn-1'])('a provided outletId "%s" (reserved prefix, any case/padding) → 400, no lookup/write', async (outletId) => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId }),
    ).rejects.toThrow(new BadRequestException('Outlet ID cannot start with the reserved prefix "MAN-".'));
    expect(fns.$queryRaw).not.toHaveBeenCalled();
    expect(fns.site.update).not.toHaveBeenCalled();
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('ATTACH on collision (attachToExisting) — re-parents onto the existing outlet, approves, deactivates + audits the orphan provisional', async () => {
    const { prisma, fns } = makePrisma();
    routeHo(fns, manualRecce()); // provisional MAN-abc, vendor V1
    // Target: active, same fleet, NO lat/lng → geo re-fence is skipped (returns {}).
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE' });
    fns.recce.update.mockResolvedValue({ id: 'rM', status: 'APPROVED', hoReviewStatus: 'APPROVED', siteId: 's2' });
    fns.recce.count.mockResolvedValue(0); // source now empty
    fns.installation.count.mockResolvedValue(0);
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true });
    const upd = fns.recce.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: 'rM', hoReviewStatus: 'PENDING' });
    expect(upd.data).toMatchObject({ siteId: 's2', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    // the orphaned provisional source outlet is deactivated AND the Site change is audited (F4)
    expect(fns.site.update.mock.calls[0][0]).toMatchObject({ where: { id: 's1' }, data: { status: 'INACTIVE' } });
    expect(fns.auditLog.create.mock.calls.some((c: any[]) => c[0].data.entityType === 'SITE' && c[0].data.entityId === 's1')).toBe(true);
  });

  it('ATTACH blocked across fleets — target serviced by a different vendor → 409, no write', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce()); // vendor V1
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Other Fleet Shop', vendorId: 'V2', status: 'ACTIVE' });
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true }),
    ).rejects.toThrow(/different fleet/i);
    expect(fns.recce.update).not.toHaveBeenCalled();
    expect(fns.site.update).not.toHaveBeenCalled();
  });

  it('ATTACH onto a FLEET-LESS target → succeeds + the outlet adopts the recce\'s fleet (audit F5)', async () => {
    const { prisma, fns } = makePrisma();
    routeHo(fns, manualRecce()); // provisional, vendor V1
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Unassigned Outlet', vendorId: null, status: 'ACTIVE' });
    fns.recce.update.mockResolvedValue({ id: 'rM', siteId: 's2' });
    fns.recce.count.mockResolvedValue(0);
    fns.installation.count.mockResolvedValue(0);
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true });
    expect(fns.recce.update.mock.calls[0][0].data.siteId).toBe('s2'); // re-parented
    // the fleet-less target adopts the recce's fleet (V1)
    expect(fns.site.update.mock.calls.some((c: any[]) => c[0].where.id === 's2' && c[0].data.vendorId === 'V1')).toBe(true);
  });

  it('ATTACH blocked onto a DEACTIVATED target outlet → 409, no write (audit F2)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce()); // provisional, vendor V1
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Dead Outlet', vendorId: 'V1', status: 'INACTIVE' });
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true }),
    ).rejects.toThrow(/deactivated/i);
    expect(fns.recce.update).not.toHaveBeenCalled();
    expect(fns.site.update).not.toHaveBeenCalled();
  });

  it('ATTACH refused from a REAL (non-provisional) source — can\'t MOVE an established-outlet recce (audit F3)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce({ site: { id: 's1', code: 'OUT1', name: 'Real Source', vendorId: 'V1' } }));
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Target', vendorId: 'V1', status: 'ACTIVE' });
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true }),
    ).rejects.toThrow(/can't be moved to another outlet/i);
    expect(fns.recce.update).not.toHaveBeenCalled();
    expect(fns.site.update).not.toHaveBeenCalled();
  });

  it('D6 (manual unaffected): ATTACH a walk-in onto an outlet whose APP flow is closed by an ASM rejection → SUCCEEDS, no closed check', async () => {
    const { prisma, fns } = makePrisma();
    routeHo(fns, manualRecce(), true); // the target outlet s2 carries an ASM-rejected APP recce
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE' });
    fns.recce.update.mockResolvedValue({ id: 'rM', status: 'APPROVED', hoReviewStatus: 'APPROVED', siteId: 's2' });
    fns.recce.count.mockResolvedValue(0);
    fns.installation.count.mockResolvedValue(0);
    const svc = new RecceHoReviewService(prisma);
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true });
    expect(fns.recce.update.mock.calls[0][0].data).toMatchObject({ siteId: 's2', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    // Manual is outside the app flow: no outlet-closed query on the HO attach path.
    expect(fns.recce.findFirst.mock.calls.some((c: any[]) => isClosureQuery(c[0]))).toBe(false);
  });

  // ── ATTACH carries the walk-in's captured details onto the target — BLANK fields only ──────────
  describe('ATTACH fills the target outlet\'s BLANK details from the walk-in (never overwrites)', () => {
    const FILL_REASON = 'blank details filled from manual-recce walk-in on attach';
    const attach = async (
      source: Record<string, unknown>,
      target: Record<string, unknown>,
      tweak?: (fns: Record<string, any>) => void,
    ) => {
      const { prisma, fns } = makePrisma();
      routeHo(fns, manualRecce({ site: { id: 's1', code: 'MAN-abc', name: 'Prov Shop', vendorId: 'V1', ...source } }));
      siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE', ...target });
      fns.recce.update.mockResolvedValue({ id: 'rM', siteId: 's2' });
      tweak?.(fns);
      const svc = new RecceHoReviewService(prisma);
      await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true });
      const fillAudits = fns.auditLog.create.mock.calls
        .map((c: any[]) => c[0].data)
        .filter((d: any) => d.entityType === 'SITE' && d.entityId === 's2' && JSON.stringify(d.newValues).includes(FILL_REASON));
      return { fns, fillAudits };
    };

    it('fills ONLY the target\'s blank (null / empty / whitespace) fields, trimmed; never overwrites a set one', async () => {
      const { fns, fillAudits } = await attach(
        { address: '  12 Main St ', phone: '9876543210', pincode: ' 560001 ', beatName: 'Beat 4' },
        { address: null, phone: '9000000000', pincode: '   ', beatName: '' },
      );
      // One guarded write per filled field, each pinned to the value we saw (blank) — a concurrent
      // fill in between matches 0 rows instead of being overwritten.
      const writes = fns.site.updateMany.mock.calls.map((c: any[]) => c[0]);
      expect(writes).toEqual([
        { where: { id: 's2', address: null }, data: { address: '12 Main St' } },
        { where: { id: 's2', pincode: '   ' }, data: { pincode: '560001' } },
        { where: { id: 's2', beatName: '' }, data: { beatName: 'Beat 4' } },
      ]);
      // The set phone is never touched — by any write.
      expect(writes.some((w: any) => 'phone' in w.data)).toBe(false);
      expect(fns.site.update.mock.calls.some((c: any[]) => c[0].where.id === 's2' && 'phone' in c[0].data)).toBe(false);
      // ONE audit row on the target SITE with EXACTLY the filled fields, old → new.
      expect(fillAudits).toHaveLength(1);
      expect(fillAudits[0]).toMatchObject({ actorId: 'ho-1', action: 'UPDATE', entityType: 'SITE', entityId: 's2' });
      expect(fillAudits[0].oldValues).toEqual({ address: null, pincode: '   ', beatName: '' });
      expect(fillAudits[0].newValues).toEqual({
        address: '12 Main St', pincode: '560001', beatName: 'Beat 4',
        reason: FILL_REASON, recceId: 'rM', fromSiteId: 's1',
      });
    });

    it('blank / whitespace-only walk-in values are NOT copied', async () => {
      const { fns, fillAudits } = await attach(
        { address: '   ', phone: '', pincode: null, beatName: 'Beat 4' },
        { address: null, phone: null, pincode: null, beatName: null },
      );
      expect(fns.site.updateMany.mock.calls.map((c: any[]) => c[0].data)).toEqual([{ beatName: 'Beat 4' }]);
      expect(fillAudits).toHaveLength(1);
      expect(fillAudits[0].oldValues).toEqual({ beatName: null });
    });

    it('nothing blank on the target → no fill write, no fill audit row (attach still approves)', async () => {
      const { fns, fillAudits } = await attach(
        { address: 'A', phone: '1', pincode: '2', beatName: 'B' },
        { address: 'X', phone: '9', pincode: '8', beatName: 'Y' },
      );
      expect(fns.site.updateMany).not.toHaveBeenCalled();
      expect(fillAudits).toHaveLength(0);
      expect(fns.recce.update.mock.calls[0][0].data).toMatchObject({ siteId: 's2', status: 'APPROVED' });
    });

    it('a field filled concurrently (guarded write matches 0 rows) is NOT overwritten and NOT audited', async () => {
      const { fillAudits } = await attach(
        { address: '12 Main St', pincode: '560001' },
        { address: null, pincode: null },
        (fns) => fns.site.updateMany.mockImplementation(async (a: any) => ({ count: 'address' in a.data ? 0 : 1 })),
      );
      expect(fillAudits).toHaveLength(1);
      expect(fillAudits[0].oldValues).toEqual({ pincode: null });
      expect(fillAudits[0].newValues).toMatchObject({ pincode: '560001' });
      expect(fillAudits[0].newValues).not.toHaveProperty('address');
    });

    it('never copies identity/geo/fleet fields (code, name, lat, lng, vendor, status) from the walk-in', async () => {
      const { fns } = await attach(
        { address: 'A', name: 'Walk-in Name', lat: 1, lng: 2, status: 'ACTIVE' },
        { address: null, name: 'Shah Stores', lat: null, lng: null },
      );
      expect(fns.site.updateMany).toHaveBeenCalledTimes(1); // only the blank address
      for (const c of fns.site.updateMany.mock.calls) {
        for (const k of Object.keys(c[0].data)) expect(['address', 'phone', 'pincode', 'beatName']).toContain(k);
      }
    });

    it('the fill runs INSIDE the attach transaction, after the guarded recce re-parent', async () => {
      const order: string[] = [];
      await attach(
        { pincode: '560001' },
        { pincode: null },
        (fns) => {
          fns.$transaction.mockImplementation((fn: any) => { order.push('tx'); return fn(fns); });
          fns.recce.update.mockImplementation(async () => { order.push('recce'); return { id: 'rM' }; });
          fns.site.updateMany.mockImplementation(async () => { order.push('fill'); return { count: 1 }; });
        },
      );
      expect(order.slice(0, 3)).toEqual(['tx', 'recce', 'fill']);
    });

    it('a lost HO race (recce already decided) → 409 and NO fill write', async () => {
      const { prisma, fns } = makePrisma();
      routeHo(fns, manualRecce({ site: { id: 's1', code: 'MAN-abc', name: 'Prov Shop', vendorId: 'V1', pincode: '560001' } }));
      siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1', status: 'ACTIVE', pincode: null });
      fns.recce.update.mockRejectedValue(notFoundError());
      const svc = new RecceHoReviewService(prisma);
      await expect(
        svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9', attachToExisting: true }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(fns.site.updateMany).not.toHaveBeenCalled();
    });

    it('loads the walk-in\'s and the target\'s detail fields (so the fill can see them)', async () => {
      const { fns } = await attach({}, {});
      const load = fns.recce.findFirst.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.select?.site);
      expect(load.select.site.select).toMatchObject({ address: true, phone: true, pincode: true, beatName: true });
      expect(fns.site.findFirst.mock.calls[0][0].select).toMatchObject({ address: true, phone: true, pincode: true, beatName: true });
    });
  });

  it('without attachToExisting a colliding Outlet ID still 409s (default stays "pick another ID")', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(manualRecce());
    siteHit(fns, { id: 's2', code: 'OUT-9', name: 'Shah Stores', vendorId: 'V1' });
    const svc = new RecceHoReviewService(prisma);
    await expect(
      svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'rM', { outletId: 'OUT-9' }),
    ).rejects.toThrow(/already belongs to another outlet/i);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });
});

describe('RecceHoRejectDto — a valid reason code is required', () => {
  it('rejects a missing reasonCode', async () => {
    const dto = plainToInstance(RecceHoRejectDto, { reason: 'text only' });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'reasonCode')).toBe(true);
  });

  it('rejects an unknown reasonCode', async () => {
    const dto = plainToInstance(RecceHoRejectDto, { reasonCode: 'NOT_A_CODE' });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'reasonCode')).toBe(true);
  });

  it('accepts a known reasonCode (+ optional note)', async () => {
    const dto = plainToInstance(RecceHoRejectDto, { reasonCode: 'GEO_MISMATCH', reason: 'too far' });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });
});
