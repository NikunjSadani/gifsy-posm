import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ASSIGNMENT_BUSY_MESSAGE, REQUEST_TX_OPTIONS } from '../audit-assignment/audit-assignment.service';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HoReviewService } from './ho-review.service';
import { AuditReviewService } from '../audit-review/audit-review.service';
import { HoReclassifyRejectDto } from './dto/ho-reclassify-reject.dto';
import type { AuditAssignmentService } from '../audit-assignment/audit-assignment.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

/** A Prisma "record to update not found" error — what a 0-row guarded write throws. */
const notFoundError = () =>
  new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
    code: 'P2025',
    clientVersion: 'x',
  } as never);

/**
 * HO/Admin escalation stage — scoping + transition proofs. The HO stage is an APPROVAL/AUTHORITY
 * path (owner decision 2026-09-30), so it locks: only PENDING rows transition; the write is
 * status-guarded (concurrency → 409); the auditor's AUDIT_REJECTED status is NEVER rewritten
 * (only hoReviewStatus changes); cross-tenant id → 404; and every transition appends an audit row.
 */
function makePrisma() {
  const fns: Record<string, any> = {
    installation: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    reccePosm: { update: jest.fn().mockResolvedValue({}) },
    installPosm: { update: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(fns)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

/** Multi-auditor split engine stub (the engine itself is proven in audit-assignment.service.spec). */
const assignStub = () =>
  ({ assignRecheck: jest.fn().mockResolvedValue('aud1') }) as unknown as AuditAssignmentService;

const user = (over: Partial<JwtPayload>): JwtPayload => ({
  sub: 'ho1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'HO', ...over,
});

describe('HoReviewService.listQueue — the escalation queue', () => {
  it('CLIENT_ADMIN: pins the tenant + ORs the audit-reject escalation with the reclassify-pending kind', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new HoReviewService(prisma, assignStub());
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    const where = fns.installation.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.OR).toEqual([
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' },
      { reclassifyStatus: 'PENDING' },
    ]);
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new HoReviewService(prisma, assignStub());
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), {});
    expect(fns.installation.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('surfaces the auditor rejection reason + before/after compare so HO can decide', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      {
        id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING', version: 1,
        capturedAt: null, receivedAt: new Date(), auditedAt: new Date(), hoReviewedAt: null,
        rejectionReasonCode: 'POSM_NOT_VISIBLE', rejectionReason: 'blocked', hoRejectionReason: null,
        site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: { id: 'a1', name: 'Auditor' }, hoReviewedBy: null,
        recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', photo: { key: 'posm-media/c1/install.jpg' },
            captureLat: null, captureLng: null, geoFenceOk: true,
            distanceFromRecce: 3.5, beforeAfterDiffOk: true, qualityFlags: null,
            reccePosm: { photo: 'posm-media/c1/recce.jpg', dimensions: { width: 1, height: 1, unit: 'm' }, markup: null, posmType: { id: 'pt1', code: 'BOARD', name: 'Board' } },
          },
        ],
      },
    ]);
    const svc = new HoReviewService(prisma, assignStub());
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].auditRejection).toEqual({ reasonCode: 'POSM_NOT_VISIBLE', reason: 'blocked' });
    expect(res.items[0].auditedBy).toEqual({ id: 'a1', name: 'Auditor' });
    expect(res.items[0].compare[0].installPhoto?.viewPath).toContain('install.jpg');
    expect(res.items[0].compare[0].reccePhoto?.viewPath).toContain('recce.jpg');
  });
});

describe('HoReviewService.approve/reject — transitions', () => {
  it('approve: hoReviewStatus PENDING → APPROVED + stamps reviewer; status is NOT rewritten', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' });
    fns.installation.update.mockResolvedValue({ id: 'i1', hoReviewStatus: 'APPROVED' });
    const svc = new HoReviewService(prisma, assignStub());
    await svc.approve(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'i1');
    const call = fns.installation.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'i1', hoReviewStatus: 'PENDING' });
    expect(call.data.hoReviewStatus).toBe('APPROVED');
    expect(call.data.hoReviewedById).toBe('ho-1');
    expect(call.data.hoReviewedAt).toBeInstanceOf(Date);
    // The auditor's decision (installation.status) is never touched by the HO stage.
    expect(call.data.status).toBeUndefined();
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'APPROVE', entityType: 'INSTALLATION_HO_REVIEW', entityId: 'i1',
    });
  });

  it('reject: hoReviewStatus PENDING → REJECTED + stores the HO note (terminal)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' });
    fns.installation.update.mockResolvedValue({ id: 'i1', hoReviewStatus: 'REJECTED' });
    const svc = new HoReviewService(prisma, assignStub());
    await svc.reject(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'i1', { reason: 'upheld' });
    const call = fns.installation.update.mock.calls[0][0];
    expect(call.data.hoReviewStatus).toBe('REJECTED');
    expect(call.data.hoRejectionReason).toBe('upheld');
    expect(call.data.status).toBeUndefined();
    expect(fns.auditLog.create.mock.calls[0][0].data.action).toBe('REJECT');
  });

  it('the transition + its audit row run inside ONE $transaction, in order', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' });
    const order: string[] = [];
    fns.installation.update.mockImplementation(async () => { order.push('update'); return { id: 'i1' }; });
    fns.auditLog.create.mockImplementation(async () => { order.push('audit'); return {}; });
    const svc = new HoReviewService(prisma, assignStub());
    await svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'i1');
    expect(fns.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['update', 'audit']);
  });

  it('a non-PENDING row (already decided) → 409, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' });
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('cross-tenant id (findFirst → null) → 404, carried the clientId filter', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(null);
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'other')).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.installation.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('concurrency: guarded write matches 0 rows (P2025) → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' });
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', hoReviewStatus: 'PENDING' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('HoReviewService — reclassify queue + decisions (Workstream C)', () => {
  it('listQueue surfaces BOTH kinds via OR (audit-reject escalation + reclassify-pending)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new HoReviewService(prisma, assignStub());
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    const where = fns.installation.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.OR).toEqual([
      { status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' },
      { reclassifyStatus: 'PENDING' },
    ]);
  });

  it('a reclassify row maps to kind=RECLASSIFY and carries proposed-vs-current per element', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      {
        id: 'i1', status: 'SUBMITTED', hoReviewStatus: 'NONE', reclassifyStatus: 'PENDING', version: 1,
        capturedAt: null, receivedAt: new Date(), auditedAt: null, hoReviewedAt: null,
        rejectionReasonCode: null, rejectionReason: null, hoRejectionReason: null,
        site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: { id: 'a1', name: 'Auditor' }, hoReviewedBy: null,
        reclassifyProposedBy: { id: 'a1', name: 'Auditor' },
        recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', photo: { key: 'posm-media/c1/install.jpg' },
            captureLat: null, captureLng: null, geoFenceOk: true,
            distanceFromRecce: 3.5, beforeAfterDiffOk: true, qualityFlags: null,
            reccePosm: { slotNo: 1, photo: 'posm-media/c1/recce.jpg', dimensions: { width: 1, height: 1, unit: 'm' }, markup: null, posmType: { id: 'old1', code: 'BOARD', name: 'Board' } },
            proposedPosmType: { id: 'new1', code: 'GSB', name: 'Glow Sign Board' },
          },
        ],
      },
    ]);
    const svc = new HoReviewService(prisma, assignStub());
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].kind).toBe('RECLASSIFY');
    expect(res.items[0].reclassifyProposedBy).toEqual({ id: 'a1', name: 'Auditor' });
    expect(res.items[0].compare[0].slotNo).toBe(1);
    expect(res.items[0].compare[0].posmType.code).toBe('BOARD'); // current
    expect(res.items[0].compare[0].proposedPosmType).toEqual({ id: 'new1', code: 'GSB', name: 'Glow Sign Board' }); // proposed
  });

  it('an audit-reject row maps to kind=AUDIT_REJECT with no proposed type', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      {
        id: 'i2', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING', reclassifyStatus: 'NONE', version: 1,
        capturedAt: null, receivedAt: new Date(), auditedAt: new Date(), hoReviewedAt: null,
        rejectionReasonCode: 'POSM_NOT_VISIBLE', rejectionReason: null, hoRejectionReason: null,
        site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: { id: 'a1', name: 'Auditor' }, hoReviewedBy: null,
        reclassifyProposedBy: null,
        recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', photo: { key: 'k' }, captureLat: null, captureLng: null, geoFenceOk: true,
            distanceFromRecce: null, beforeAfterDiffOk: true, qualityFlags: null,
            reccePosm: { slotNo: 1, photo: 'k', dimensions: null, markup: null, posmType: { id: 'old1', code: 'BOARD', name: 'Board' } },
            proposedPosmType: null,
          },
        ],
      },
    ]);
    const svc = new HoReviewService(prisma, assignStub());
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    expect(res.items[0].kind).toBe('AUDIT_REJECT');
    expect(res.items[0].compare[0].proposedPosmType).toBeNull();
  });

  const reclassifyLoad = (over: Record<string, unknown> = {}) => ({
    id: 'i1',
    status: 'SUBMITTED',
    clientId: 'c1',
    reclassifyStatus: 'PENDING',
    hoReviewStatus: 'NONE',
    // FIX 2: the outlet's live GSB allow-flag, re-checked at commit.
    site: { gsbAllowed: true },
    posms: [
      {
        id: 'ip1',
        reccePosmId: 'rp1',
        proposedPosmTypeId: 'new1',
        // The proposed type as it stands NOW (re-validated at commit). UNIT so dims are auto-cleared.
        proposedPosmType: { id: 'new1', name: 'Shelf Strip', measurement: 'UNIT', isActive: true, isGsb: false },
        // The element's CURRENT state: live name 'Board', sized dims, not yet reclassified.
        reccePosm: { posmTypeId: 'old1', dimensions: { width: 2, height: 3, unit: 'ft' }, originalElementName: null, posmType: { name: 'Board' } },
      },
      {
        id: 'ip2',
        reccePosmId: 'rp2',
        proposedPosmTypeId: null, // slot 2 unchanged
        proposedPosmType: null,
        reccePosm: { posmTypeId: 'old2', dimensions: null, originalElementName: null, posmType: { name: 'Danglers' } },
      },
    ],
    ...over,
  });

  it('approveReclassify commits the new type + clears dimensions + clears the proposal + leaves status SUBMITTED', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockResolvedValue({ id: 'i1', reclassifyStatus: 'APPROVED' });
    const svc = new HoReviewService(prisma, assignStub());
    await svc.approveReclassify(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'i1');

    // The guarded flip keys on reclassifyStatus (NOT hoReviewStatus — never collides with the escalation),
    // and (FIX 1) also pins status=SUBMITTED so it can't commit onto a settled audit.
    const instCall = fns.installation.update.mock.calls[0][0];
    expect(instCall.where).toEqual({ id: 'i1', reclassifyStatus: 'PENDING', status: 'SUBMITTED' });
    expect(instCall.data.reclassifyStatus).toBe('APPROVED');
    expect(instCall.data.status).toBeUndefined(); // stays SUBMITTED → re-enters the audit queue
    expect(instCall.data.hoReviewStatus).toBeUndefined(); // the audit-reject field is untouched

    // Only the staged element (slot 1) commits: posmTypeId := proposal; dimensions auto-cleared (UNIT).
    expect(fns.reccePosm.update).toHaveBeenCalledTimes(1);
    const recceCall = fns.reccePosm.update.mock.calls[0][0];
    expect(recceCall.where).toEqual({ id: 'rp1' });
    expect(recceCall.data.posmTypeId).toBe('new1');
    expect(recceCall.data.dimensions).toBe(Prisma.JsonNull); // proposed type is UNIT → cleared
    // FIX 4: the as-recced name is snapshotted the first time (was null → set to the live name 'Board').
    expect(recceCall.data.originalElementName).toBe('Board');
    // The proposal is cleared off the InstallPosm.
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip1' }, data: { proposedPosmTypeId: null } });
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'APPROVE', entityType: 'INSTALLATION_RECLASSIFY', entityId: 'i1' });
    // FIX 4: oldValues records the OLD type + OLD dimensions so the change is reconstructable.
    expect(fns.auditLog.create.mock.calls[0][0].data.oldValues).toMatchObject({
      elements: [{ reccePosmId: 'rp1', posmTypeId: 'old1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
    });
  });

  it('approveReclassify: the re-check is routed back to an auditor (rule 7) INSIDE the same transaction', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockResolvedValue({ id: 'i1', reclassifyStatus: 'APPROVED' });
    const assign = assignStub();
    await new HoReviewService(prisma, assign).approveReclassify(user({ sub: 'ho-1', clientId: 'c1' }), 'i1');
    expect(assign.assignRecheck).toHaveBeenCalledTimes(1);
    // tx client = the same object the $transaction callback received (fns), tenant from the loaded row.
    expect(assign.assignRecheck).toHaveBeenCalledWith(fns, 'c1', 'i1', 'ho-1');
    expect(fns.$transaction).toHaveBeenCalledTimes(1);
  });

  it('approveReclassify runs with an explicit transaction timeout (finding 1)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockResolvedValue({ id: 'i1', reclassifyStatus: 'APPROVED' });
    await new HoReviewService(prisma, assignStub()).approveReclassify(user({ clientId: 'c1' }), 'i1');
    expect(fns.$transaction.mock.calls[0][1]).toEqual(REQUEST_TX_OPTIONS);
  });

  it('approveReclassify: assignment lock busy (503) or tx timeout (P2028) → clean 503, never a 500', async () => {
    for (const err of [
      new ServiceUnavailableException(ASSIGNMENT_BUSY_MESSAGE),
      new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 'x' } as never),
    ]) {
      const { prisma, fns } = makePrisma();
      fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
      fns.installation.update.mockResolvedValue({ id: 'i1', reclassifyStatus: 'APPROVED' });
      const assign = assignStub();
      (assign.assignRecheck as jest.Mock).mockRejectedValueOnce(err);
      const got = await new HoReviewService(prisma, assign).approveReclassify(user({ clientId: 'c1' }), 'i1').catch((e) => e);
      expect(got).toBeInstanceOf(ServiceUnavailableException);
      expect(got.message).toBe(ASSIGNMENT_BUSY_MESSAGE);
    }
  });

  it('approveReclassify lost race (P2025 → 409) never re-assigns', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockRejectedValue(notFoundError());
    const assign = assignStub();
    await expect(
      new HoReviewService(prisma, assign).approveReclassify(user({ clientId: 'c1' }), 'i1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(assign.assignRecheck).not.toHaveBeenCalled();
  });

  it('rejectReclassify (final) and HO approve/reject of an audit rejection never re-assign', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockResolvedValue({ id: 'i1' });
    const assign = assignStub();
    await new HoReviewService(prisma, assign).rejectReclassify(user({ clientId: 'c1' }), 'i1', { reason: 'Wrong element' });
    expect(assign.assignRecheck).not.toHaveBeenCalled();
  });

  // ── Owner decision 2026-11-07: HO REJECTING an element change is FINAL ─────────────────────────
  // Remarks are required, and the whole installation becomes rejected + terminal — the SAME end
  // state as HO upholding an audit rejection (status AUDIT_REJECTED + hoReviewStatus REJECTED).

  it('rejectReclassify: remarks REQUIRED — blank/whitespace/missing → 400, NOTHING written', async () => {
    for (const body of [{}, { reason: '' }, { reason: '   ' }] as { reason?: string }[]) {
      const { prisma, fns } = makePrisma();
      fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
      const svc = new HoReviewService(prisma, assignStub());
      await expect(
        svc.rejectReclassify(user({ clientId: 'c1' }), 'i1', body as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fns.$transaction).not.toHaveBeenCalled();
      expect(fns.installation.update).not.toHaveBeenCalled();
      expect(fns.installPosm.update).not.toHaveBeenCalled();
      expect(fns.auditLog.create).not.toHaveBeenCalled();
    }
  });

  it('rejectReclassify: the installation becomes REJECTED + TERMINAL (exact fields), proposal discarded, no type change', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockResolvedValue({ id: 'i1' });
    const svc = new HoReviewService(prisma, assignStub());
    await svc.rejectReclassify(user({ role: 'CLIENT_ADMIN', sub: 'ho-1', clientId: 'c1' }), 'i1', {
      reason: '  Wrong element installed — not acceptable  ',
    });

    expect(fns.$transaction).toHaveBeenCalledTimes(1);
    const instCall = fns.installation.update.mock.calls[0][0];
    // Status-guarded: only a still-pending reclassify on a still-live audit transitions.
    expect(instCall.where).toEqual({ id: 'i1', reclassifyStatus: 'PENDING', status: 'SUBMITTED' });
    expect(instCall.data).toEqual({
      reclassifyStatus: 'REJECTED',
      status: 'AUDIT_REJECTED',
      hoReviewStatus: 'REJECTED',
      hoReviewedById: 'ho-1',
      hoReviewedAt: expect.any(Date),
      hoRejectionReason: 'Wrong element installed — not acceptable', // trimmed
    });
    // The auditor never settled this audit → no audit sign-off or auditor reason is fabricated.
    expect(instCall.data.auditedById).toBeUndefined();
    expect(instCall.data.auditedAt).toBeUndefined();
    expect(instCall.data.rejectionReasonCode).toBeUndefined();
    expect(instCall.data.rejectionReason).toBeUndefined();

    // No element type is committed on a reject; the staged proposal is cleared.
    expect(fns.reccePosm.update).not.toHaveBeenCalled();
    expect(fns.installPosm.update).toHaveBeenCalledTimes(1);
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip1' }, data: { proposedPosmTypeId: null } });

    const audit = fns.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ action: 'REJECT', entityType: 'INSTALLATION_RECLASSIFY', entityId: 'i1', actorId: 'ho-1' });
    expect(audit.oldValues).toEqual({
      status: 'SUBMITTED',
      reclassifyStatus: 'PENDING',
      hoReviewStatus: 'NONE',
      elements: [{ reccePosmId: 'rp1', posmTypeId: 'old1', proposedPosmTypeId: 'new1' }],
    });
    expect(audit.newValues).toEqual({
      status: 'AUDIT_REJECTED',
      reclassifyStatus: 'REJECTED',
      hoReviewStatus: 'REJECTED',
      reason: 'Wrong element installed — not acceptable',
      rejectedProposals: [{ reccePosmId: 'rp1', posmTypeId: 'old1', proposedPosmTypeId: 'new1' }],
    });
  });

  it('rejectReclassify lost race: guarded write matches 0 rows (P2025) → 409, nothing cleared, no audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new HoReviewService(prisma, assignStub());
    await expect(
      svc.rejectReclassify(user({ clientId: 'c1' }), 'i1', { reason: 'no' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installPosm.update).not.toHaveBeenCalled();
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('rejectReclassify on a non-PENDING reclassify → 409, never writes', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad({ reclassifyStatus: 'APPROVED' }));
    const svc = new HoReviewService(prisma, assignStub());
    await expect(
      svc.rejectReclassify(user({ clientId: 'c1' }), 'i1', { reason: 'no' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('reclassify decision on a non-PENDING row → 409, never writes', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad({ reclassifyStatus: 'NONE' }));
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
    expect(fns.reccePosm.update).not.toHaveBeenCalled();
  });

  it('approveReclassify lost race: guarded flip matches 0 rows (P2025) → 409, no commit, no audit', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('FIX 3: dimensions are KEPT for a DIMENSION target (sized → sized), not cleared', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(
      reclassifyLoad({
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', proposedPosmTypeId: 'new1',
            // Proposed type is DIMENSION → the element keeps its existing dimensions.
            proposedPosmType: { id: 'new1', name: 'Glow Sign Board', measurement: 'DIMENSION', isActive: true, isGsb: false },
            reccePosm: { posmTypeId: 'old1', dimensions: { width: 4, height: 6, unit: 'ft' }, originalElementName: null, posmType: { name: 'Board' } },
          },
        ],
      }),
    );
    const svc = new HoReviewService(prisma, assignStub());
    await svc.approveReclassify(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'i1');
    const recceCall = fns.reccePosm.update.mock.calls[0][0];
    expect(recceCall.data.posmTypeId).toBe('new1');
    expect('dimensions' in recceCall.data).toBe(false); // NOT cleared for a sized → sized reclassify
  });

  it('FIX 4: originalElementName is snapshotted ONCE — not overwritten on a second reclassify', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(
      reclassifyLoad({
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', proposedPosmTypeId: 'new1',
            proposedPosmType: { id: 'new1', name: 'Shelf Strip', measurement: 'UNIT', isActive: true, isGsb: false },
            // Already reclassified once → originalElementName is set; the first snapshot must win.
            reccePosm: { posmTypeId: 'mid1', dimensions: null, originalElementName: 'Board', posmType: { name: 'Glow Sign Board' } },
          },
        ],
      }),
    );
    const svc = new HoReviewService(prisma, assignStub());
    await svc.approveReclassify(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'i1');
    const recceCall = fns.reccePosm.update.mock.calls[0][0];
    expect('originalElementName' in recceCall.data).toBe(false); // not overwritten
  });

  it('FIX 2 (TOCTOU): a proposed type that went INACTIVE during the pending window → 409, no commit', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(
      reclassifyLoad({
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', proposedPosmTypeId: 'new1',
            proposedPosmType: { id: 'new1', name: 'Shelf Strip', measurement: 'UNIT', isActive: false, isGsb: false },
            reccePosm: { posmTypeId: 'old1', dimensions: null, originalElementName: null, posmType: { name: 'Board' } },
          },
        ],
      }),
    );
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
    expect(fns.reccePosm.update).not.toHaveBeenCalled();
  });

  it('FIX 2 (TOCTOU): a GSB type whose outlet lost gsbAllowed during the window → 409, no commit', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(
      reclassifyLoad({
        site: { gsbAllowed: false }, // outlet no longer approved for GSB
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', proposedPosmTypeId: 'gsb1',
            proposedPosmType: { id: 'gsb1', name: 'Glow Sign Board', measurement: 'DIMENSION', isActive: true, isGsb: true },
            reccePosm: { posmTypeId: 'old1', dimensions: { width: 2, height: 3, unit: 'ft' }, originalElementName: null, posmType: { name: 'Board' } },
          },
        ],
      }),
    );
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
    expect(fns.reccePosm.update).not.toHaveBeenCalled();
  });

  it('FIX 1: approveReclassify 409s when the guarded flip matches 0 rows (installation no longer SUBMITTED)', async () => {
    const { prisma, fns } = makePrisma();
    // Validation passes, but the status-guarded write (status=SUBMITTED) matches 0 rows because the
    // installation was audited during the pending window → P2025 → 409, nothing committed.
    fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', reclassifyStatus: 'PENDING', status: 'SUBMITTED' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('cross-tenant id on a reclassify decision → 404 (carried the clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(null);
    const svc = new HoReviewService(prisma, assignStub());
    await expect(svc.approveReclassify(user({ clientId: 'c1' }), 'other')).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.installation.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('the audit-reject escalation and the reclassification do not cross-trigger each other', async () => {
    // The audit-reject `approve` keys on hoReviewStatus and must NOT fire a reclassify commit...
    const a = makePrisma();
    a.fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' });
    const svcA = new HoReviewService(a.prisma, assignStub());
    await svcA.approve(user({ clientId: 'c1' }), 'i1');
    expect(a.fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', hoReviewStatus: 'PENDING' });
    expect(a.fns.reccePosm.update).not.toHaveBeenCalled(); // no element committed by the escalation path

    // ...and the reclassify `approve` keys on reclassifyStatus and must NOT touch hoReviewStatus.
    const b = makePrisma();
    b.fns.installation.findFirst.mockResolvedValue(reclassifyLoad());
    const svcB = new HoReviewService(b.prisma, assignStub());
    await svcB.approveReclassify(user({ clientId: 'c1' }), 'i1');
    expect(b.fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', reclassifyStatus: 'PENDING', status: 'SUBMITTED' });
    expect(b.fns.installation.update.mock.calls[0][0].data.hoReviewStatus).toBeUndefined();
  });
});

/**
 * After HO rejects an element change the installation is TERMINAL — it must not re-enter ANY queue
 * (audit, install-HO escalation, reclassify) and must not be re-auditable, re-proposable or
 * re-decidable. The queues are asserted by evaluating each queue's REAL `where` against the terminal
 * row (a tiny matcher for the flat equality / `not` / `OR` shapes these queues use).
 */
describe('HO-rejected element change — terminal afterwards', () => {
  const TERMINAL = {
    id: 'i1',
    clientId: 'c1',
    status: 'AUDIT_REJECTED',
    hoReviewStatus: 'REJECTED',
    reclassifyStatus: 'REJECTED',
    hoRejectionReason: 'Wrong element installed',
    rejectionReasonCode: null,
    auditedById: null,
  };

  type Where = Record<string, unknown>;
  const matches = (where: Where, row: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Where[]).some((w) => matches(w, row));
      if (k === 'site') return true; // site filters not exercised here
      if (v && typeof v === 'object' && 'not' in (v as Where)) return row[k] !== (v as Where).not;
      return row[k] === v;
    });

  it('is NOT in the install-HO queue (neither the escalation nor the reclassify kind)', async () => {
    const { prisma, fns } = makePrisma();
    await new HoReviewService(prisma, assignStub()).listQueue(user({ clientId: 'c1' }), {});
    expect(matches(fns.installation.findMany.mock.calls[0][0].where, TERMINAL)).toBe(false);
  });

  it('is NOT in the auditor queue', async () => {
    const { prisma, fns } = makePrisma();
    await new AuditReviewService(prisma).listQueue(user({ role: 'AUDITOR', clientId: 'c1' }), {});
    expect(matches(fns.installation.findMany.mock.calls[0][0].where, TERMINAL)).toBe(false);
  });

  it('auditor approve / reject afterwards → 409, no write', async () => {
    for (const act of ['approve', 'reject'] as const) {
      const { prisma, fns } = makePrisma();
      fns.installation.findFirst.mockResolvedValue(TERMINAL);
      const svc = new AuditReviewService(prisma);
      const p =
        act === 'approve'
          ? svc.approve(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1')
          : svc.reject(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1', { reasonCode: 'OTHER' } as never);
      await expect(p).rejects.toBeInstanceOf(ConflictException);
      expect(fns.installation.update).not.toHaveBeenCalled();
    }
  });

  it('auditor proposing another element change afterwards → 409, no write', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ ...TERMINAL, site: { gsbAllowed: true }, posms: [] });
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1', { changes: [{ slotNo: 1, posmTypeId: 'x' }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('HO escalation approve / reject afterwards → 409 (it is not awaiting HO), no write', async () => {
    for (const act of ['approve', 'reject'] as const) {
      const { prisma, fns } = makePrisma();
      fns.installation.findFirst.mockResolvedValue(TERMINAL);
      const svc = new HoReviewService(prisma, assignStub());
      const p =
        act === 'approve'
          ? svc.approve(user({ clientId: 'c1' }), 'i1')
          : svc.reject(user({ clientId: 'c1' }), 'i1', {});
      await expect(p).rejects.toBeInstanceOf(ConflictException);
      expect(fns.installation.update).not.toHaveBeenCalled();
    }
  });

  it('the HO detail read flags the terminal element-change rejection (kind stays non-actionable)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...TERMINAL,
      version: 1, capturedAt: null, receivedAt: new Date(), auditedAt: null, hoReviewedAt: new Date(),
      rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Site', town: null, lat: null, lng: null },
      submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: null, hoReviewedBy: { id: 'ho-1', name: 'HO' },
      reclassifyProposedBy: { id: 'a1', name: 'Auditor' },
      recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: null, geoFenceOk: null },
      posms: [],
    });
    const item = await new HoReviewService(prisma, assignStub()).getInstallation(user({ clientId: 'c1' }), 'i1');
    expect(item.reclassifyRejectedFinal).toBe(true);
    expect(item.hoRejectionReason).toBe('Wrong element installed');
    expect(item.reclassifyStatus).toBe('REJECTED');
    expect(item.hoReviewStatus).toBe('REJECTED');
  });

  it("the HO detail read exposes the tenant's geofence radius as fenceRadiusMeters", async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...TERMINAL,
      version: 1, capturedAt: null, receivedAt: new Date(), auditedAt: null, hoReviewedAt: null,
      rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Site', town: null, lat: null, lng: null },
      submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: null, hoReviewedBy: null, reclassifyProposedBy: null,
      recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: null, geoFenceOk: null },
      posms: [],
      client: { settings: { posmCapture: { geoFence: { enabled: true, radiusMeters: 40 } } } },
    });
    const item = await new HoReviewService(prisma, assignStub()).getInstallation(user({ clientId: 'c1' }), 'i1');
    expect(fns.installation.findFirst.mock.calls[0][0].include.client).toEqual({ select: { settings: true } });
    expect(item.fenceRadiusMeters).toBe(40);
  });

  it('an HO-upheld AUDIT rejection is NOT flagged as an element-change rejection', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...TERMINAL,
      reclassifyStatus: 'NONE',
      rejectionReasonCode: 'BLURRY',
      version: 1, capturedAt: null, receivedAt: new Date(), auditedAt: new Date(), hoReviewedAt: new Date(),
      rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Site', town: null, lat: null, lng: null },
      submittedBy: { id: 'v1', name: 'Rep' }, auditedBy: { id: 'a1', name: 'Auditor' }, hoReviewedBy: null,
      reclassifyProposedBy: null,
      recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: null, geoFenceOk: null },
      posms: [],
    });
    const item = await new HoReviewService(prisma, assignStub()).getInstallation(user({ clientId: 'c1' }), 'i1');
    expect(item.reclassifyRejectedFinal).toBe(false);
  });
});

describe('HoReclassifyRejectDto — remarks are REQUIRED (the request 400s at the pipe)', () => {
  const errs = async (body: unknown) =>
    validate(plainToInstance(HoReclassifyRejectDto, body as object));

  it('missing / empty / whitespace-only / non-string → invalid', async () => {
    for (const body of [{}, { reason: '' }, { reason: '    ' }, { reason: 42 }]) {
      expect((await errs(body)).length).toBeGreaterThan(0);
    }
  });

  it('over 500 chars → invalid; a normal remark is valid and trimmed', async () => {
    expect((await errs({ reason: 'x'.repeat(501) })).length).toBeGreaterThan(0);
    const dto: HoReclassifyRejectDto = plainToInstance(HoReclassifyRejectDto, { reason: '  wrong element  ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.reason).toBe('wrong element');
  });
});
