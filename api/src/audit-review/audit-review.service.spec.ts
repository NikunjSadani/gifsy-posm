import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Prisma } from '@prisma/client';
import { AuditReviewService } from './audit-review.service';
import { AuditReviewController } from './audit-review.controller';
import { ListInstallQueueDto } from './dto/list-install-queue.dto';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { RejectInstallationDto } from './dto/reject-installation.dto';
import { ReclassifyInstallationDto } from './dto/reclassify-installation.dto';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

/** A Prisma "record to update/delete does not exist" error — what a 0-row guarded write throws. */
const notFoundError = () =>
  new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
    code: 'P2025',
    clientVersion: 'x',
  } as never);

/**
 * Wave-2 Auditor review — scoping + transition proofs.
 * Locks: tenant-scoped queue; approve/reject transitions; cross-tenant id → 404;
 * double-audit → 409; reject requires a valid reason code.
 */
function makePrisma() {
  const fns: Record<string, any> = {
    installation: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    installPosm: { update: jest.fn().mockResolvedValue({}) },
    posmType: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  // Interactive-callback form: the transition + its audit row run inside ONE transaction; the
  // same mock object is handed back as the tx client.
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(fns)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

const user = (over: Partial<JwtPayload>): JwtPayload => ({
  sub: 'u1', role: 'AUDITOR', clientId: 'c1', phone: '9800000000', name: 'T', ...over,
});

describe('AuditReviewService.listQueue — tenant scoping', () => {
  it('AUDITOR: where pins the tenant + status SUBMITTED', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AuditReviewService(prisma);
    await svc.listQueue(user({ role: 'AUDITOR', clientId: 'c1' }), {});
    const where = fns.installation.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.status).toBe('SUBMITTED');
  });

  it('GIFSY_ADMIN un-assumed: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AuditReviewService(prisma);
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), {});
    expect(fns.installation.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('assumed GIFSY operator: pinned to the assumed tenant', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AuditReviewService(prisma);
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'cAssumed', assumed: true }), {});
    expect(fns.installation.findMany.mock.calls[0][0].where.clientId).toBe('cAssumed');
  });

  it('builds the per-image compare payload (recce vs install photo + distance + flags)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      {
        id: 'i1', status: 'SUBMITTED', version: 1, capturedAt: null, receivedAt: new Date(),
        site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
        submittedBy: { id: 'v1', name: 'Rep' },
        recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
        posms: [
          {
            id: 'ip1', reccePosmId: 'rp1', photo: { key: 'posm-media/c1/install.jpg' },
            captureLat: null, captureLng: null, geoFenceOk: true,
            distanceFromRecce: 3.5, beforeAfterDiffOk: true, qualityFlags: { blur: false },
            reccePosm: { photo: 'posm-media/c1/recce.jpg', dimensions: { width: 1, height: 1, unit: 'm' }, markup: null, posmType: { id: 'pt1', code: 'BOARD', name: 'Board' } },
          },
        ],
      },
    ]);
    const svc = new AuditReviewService(prisma);
    const res = await svc.listQueue(user({ role: 'AUDITOR', clientId: 'c1' }), {});
    const row = res.items[0].compare[0];
    expect(row.reccePhoto?.viewPath).toContain('recce.jpg');
    expect(row.installPhoto?.viewPath).toContain('install.jpg');
    expect(row.posmType.code).toBe('BOARD');
    expect(row.distanceFromRecce).toBe(3.5);
    expect(row.beforeAfterDiffOk).toBe(true);
  });
});

describe('AuditReviewService.getInstallation — scoped detail read (any status)', () => {
  const installRow = () => ({
    id: 'i1', status: 'AUDIT_APPROVED', version: 1, capturedAt: null, receivedAt: new Date(),
    site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
    submittedBy: { id: 'v1', name: 'Rep' },
    recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
    posms: [
      {
        id: 'ip1', reccePosmId: 'rp1', photo: { key: 'posm-media/c1/install.jpg' },
        captureLat: null, captureLng: null, geoFenceOk: true,
        distanceFromRecce: 3.5, beforeAfterDiffOk: true, qualityFlags: null,
        reccePosm: { photo: 'posm-media/c1/recce.jpg', dimensions: { width: 1, height: 1, unit: 'm' }, markup: null, posmType: { id: 'pt1', code: 'BOARD', name: 'Board' } },
      },
    ],
  });

  it('AUDITOR: findFirst pins the tenant + id; returns the mapped compare item (even when already audited)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(installRow());
    const svc = new AuditReviewService(prisma);
    const item = await svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1');
    expect(fns.installation.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'i1', clientId: 'c1' });
    expect(item).toMatchObject({ id: 'i1', status: 'AUDIT_APPROVED' });
    expect(item.compare[0].installPhoto?.viewPath).toContain('install.jpg');
    expect(item.compare[0].reccePhoto?.viewPath).toContain('recce.jpg');
  });

  it('a cross-tenant / missing id (findFirst → null) → 404', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(null);
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'x'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('surfaces reclassifyStatus + per-element slotNo + any pending proposedPosmType (Workstream C)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...installRow(),
      status: 'SUBMITTED',
      reclassifyStatus: 'PENDING',
      posms: [
        {
          id: 'ip1', reccePosmId: 'rp1', photo: { key: 'posm-media/c1/install.jpg' },
          captureLat: null, captureLng: null, geoFenceOk: true,
          distanceFromRecce: null, beforeAfterDiffOk: true, qualityFlags: null,
          reccePosm: { slotNo: 1, photo: 'posm-media/c1/recce.jpg', dimensions: null, markup: null, posmType: { id: 'old1', code: 'BOARD', name: 'Board' } },
          proposedPosmType: { id: 'new1', code: 'GSB', name: 'Glow Sign Board' },
        },
      ],
    });
    const svc = new AuditReviewService(prisma);
    const item = await svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1');
    expect(item.reclassifyStatus).toBe('PENDING');
    expect(item.compare[0].slotNo).toBe(1);
    expect(item.compare[0].proposedPosmType).toEqual({ id: 'new1', code: 'GSB', name: 'Glow Sign Board' });
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(installRow());
    const svc = new AuditReviewService(prisma);
    await svc.getInstallation(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), 'i1');
    expect(fns.installation.findFirst.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it("exposes the installation tenant's geofence radius as fenceRadiusMeters (same source as install capture)", async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...installRow(),
      client: { settings: { posmCapture: { geoFence: { enabled: true, radiusMeters: 75 } } } },
    });
    const svc = new AuditReviewService(prisma);
    const item = await svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1');
    // The detail read pulls the tenant settings alongside the row (no extra round-trip).
    expect(fns.installation.findFirst.mock.calls[0][0].include.client).toEqual({ select: { settings: true } });
    expect(item.fenceRadiusMeters).toBe(75);
  });

  it('fenceRadiusMeters falls back to the shared default when the tenant has no fence config', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ ...installRow(), client: { settings: {} } });
    const svc = new AuditReviewService(prisma);
    const item = await svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1');
    expect(item.fenceRadiusMeters).toBe(100);
  });

  it('flags an installation closed by an HO-rejected element change (terminal) with HO remarks', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({
      ...installRow(),
      status: 'AUDIT_REJECTED',
      hoReviewStatus: 'REJECTED',
      reclassifyStatus: 'REJECTED',
      rejectionReasonCode: null,
      hoRejectionReason: 'Wrong element installed',
    });
    const svc = new AuditReviewService(prisma);
    const item = await svc.getInstallation(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1');
    expect(item.reclassifyRejectedFinal).toBe(true);
    expect(item.hoReviewStatus).toBe('REJECTED');
    expect(item.hoRejectionReason).toBe('Wrong element installed');
  });
});

describe('AuditReviewService.approve/reject — transitions', () => {
  it('approves a SUBMITTED installation → AUDIT_APPROVED + stamps auditedById/auditedAt', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    fns.installation.update.mockResolvedValue({ id: 'i1', status: 'AUDIT_APPROVED' });
    const svc = new AuditReviewService(prisma);
    await svc.approve(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1');
    const data = fns.installation.update.mock.calls[0][0].data;
    expect(data.status).toBe('AUDIT_APPROVED');
    expect(data.auditedById).toBe('aud-1');
    expect(data.auditedAt).toBeInstanceOf(Date);
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'APPROVE', entityType: 'INSTALLATION', entityId: 'i1' });
  });

  it('Fix 3: the transition + its audit row run inside ONE $transaction (atomic)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    fns.installation.update.mockResolvedValue({ id: 'i1', status: 'AUDIT_APPROVED' });
    const order: string[] = [];
    fns.installation.update.mockImplementation(async () => { order.push('update'); return { id: 'i1', status: 'AUDIT_APPROVED' }; });
    fns.auditLog.create.mockImplementation(async () => { order.push('audit'); return {}; });
    const svc = new AuditReviewService(prisma);
    await svc.approve(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1');
    // A single transaction wraps both writes, in order (state change then append-only audit).
    expect(fns.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['update', 'audit']);
  });

  it('rejects a SUBMITTED installation → AUDIT_REJECTED + reason code, audit REJECT', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    fns.installation.update.mockResolvedValue({ id: 'i1', status: 'AUDIT_REJECTED' });
    const svc = new AuditReviewService(prisma);
    await svc.reject(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1', { reasonCode: 'POSM_NOT_VISIBLE' } as RejectInstallationDto);
    const data = fns.installation.update.mock.calls[0][0].data;
    expect(data.status).toBe('AUDIT_REJECTED');
    expect(data.rejectionReasonCode).toBe('POSM_NOT_VISIBLE');
    // Escalation: an audit reject is not terminal — it stamps hoReviewStatus PENDING for HO review.
    expect(data.hoReviewStatus).toBe('PENDING');
    expect(fns.auditLog.create.mock.calls[0][0].data.action).toBe('REJECT');
  });

  it('a cross-tenant installation id → 404 (findFirst carried the clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(null);
    const svc = new AuditReviewService(prisma);
    await expect(svc.approve(user({ role: 'AUDITOR', clientId: 'c1' }), 'other')).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.installation.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('double-audit (already AUDIT_APPROVED) → 409, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'AUDIT_APPROVED' });
    const svc = new AuditReviewService(prisma);
    await expect(svc.approve(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('A2: a concurrent approve whose guarded write matches 0 rows → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    // Pre-read still sees SUBMITTED (both racers pass assertSubmitted)...
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    // ...but the status-guarded update matches 0 rows because the winner already flipped it.
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new AuditReviewService(prisma);
    await expect(svc.approve(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: 'aud-1' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('A2: a concurrent reject whose guarded write matches 0 rows → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.reject(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1', {
        reasonCode: 'POSM_NOT_VISIBLE',
      } as RejectInstallationDto),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update.mock.calls[0][0].where).toEqual({ id: 'i1', status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: 'aud-1' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  // FIX 1: an audit may not settle while an element reclassification is awaiting install-HO review.
  it('Fix 1: approve → 409 when a reclassification is PENDING (never updates)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', reclassifyStatus: 'PENDING', assignedAuditorId: 'u1' });
    const svc = new AuditReviewService(prisma);
    await expect(svc.approve(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('Fix 1: reject → 409 when a reclassification is PENDING (never updates)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', reclassifyStatus: 'PENDING', assignedAuditorId: 'u1' });
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.reject(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1', { reasonCode: 'WRONG_POSM' } as RejectInstallationDto),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });
});

describe('AuditReviewService.proposeReclassify — Workstream C (auditor element-change)', () => {
  /** The tenant-scoped load shape the service reads before staging a reclassify. */
  const load = (over: Record<string, unknown> = {}) => ({
    id: 'i1',
    clientId: 'c1',
    status: 'SUBMITTED',
    reclassifyStatus: 'NONE',
    assignedAuditorId: 'u1', // the default test AUDITOR's own item
    site: { gsbAllowed: false },
    posms: [
      { id: 'ip1', reccePosm: { slotNo: 1, posmTypeId: 'old1' } },
      { id: 'ip2', reccePosm: { slotNo: 2, posmTypeId: 'old2' } },
    ],
    ...over,
  });

  const dto = (changes: { slotNo: number; posmTypeId: string }[]) =>
    ({ changes }) as ReclassifyInstallationDto;

  it('stages the proposed type on the targeted InstallPosm + flips reclassifyStatus=PENDING + audits UPDATE', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ assignedAuditorId: 'aud-1' }));
    fns.posmType.findMany.mockResolvedValue([{ id: 'new1', isActive: true, isGsb: false }]);
    fns.installation.update.mockResolvedValue({ id: 'i1', reclassifyStatus: 'PENDING' });
    const svc = new AuditReviewService(prisma);

    await svc.proposeReclassify(user({ role: 'AUDITOR', sub: 'aud-1', clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'new1' }]));

    // The guarded Installation flip: still-SUBMITTED AND not already reclassify-PENDING.
    const instCall = fns.installation.update.mock.calls[0][0];
    expect(instCall.where).toEqual({ id: 'i1', status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: 'aud-1' });
    expect(instCall.data).toMatchObject({ reclassifyStatus: 'PENDING', reclassifyProposedById: 'aud-1' });
    // slot 1 → ip1 gets the staged proposal (the original type on ReccePosm is untouched here).
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip1' }, data: { proposedPosmTypeId: 'new1' } });
    // Posm-type validation was tenant-scoped to the installation's own clientId.
    expect(fns.posmType.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'c1', id: { in: ['new1'] } });
    expect(fns.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'UPDATE', entityType: 'INSTALLATION', entityId: 'i1' });
  });

  it('stages BOTH slots when both are changed', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load());
    fns.posmType.findMany.mockResolvedValue([
      { id: 'new1', isActive: true, isGsb: false },
      { id: 'new2', isActive: true, isGsb: false },
    ]);
    const svc = new AuditReviewService(prisma);
    await svc.proposeReclassify(user({ role: 'AUDITOR', clientId: 'c1' }), 'i1', dto([
      { slotNo: 1, posmTypeId: 'new1' },
      { slotNo: 2, posmTypeId: 'new2' },
    ]));
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip1' }, data: { proposedPosmTypeId: 'new1' } });
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip2' }, data: { proposedPosmTypeId: 'new2' } });
  });

  it('409 when the installation is not SUBMITTED (cannot reclassify a settled audit)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ status: 'AUDIT_APPROVED' }));
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'new1' }])),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
    expect(fns.installPosm.update).not.toHaveBeenCalled();
  });

  it('409 when a reclassification is already PENDING (no double-propose)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ reclassifyStatus: 'PENDING' }));
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'new1' }])),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('400 when a proposed type is not an element type in this tenant', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load());
    fns.posmType.findMany.mockResolvedValue([]); // nothing matched
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'ghost' }])),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('400 when a proposed type is inactive', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load());
    fns.posmType.findMany.mockResolvedValue([{ id: 'new1', isActive: false, isGsb: false }]);
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'new1' }])),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('400 when a GSB element is proposed at a non-GSB outlet (GSB gate re-check)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ site: { gsbAllowed: false } }));
    fns.posmType.findMany.mockResolvedValue([{ id: 'gsb1', isActive: true, isGsb: true }]);
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'gsb1' }])),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fns.installation.update).not.toHaveBeenCalled();
  });

  it('allows a GSB element at a GSB-approved outlet', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ site: { gsbAllowed: true } }));
    fns.posmType.findMany.mockResolvedValue([{ id: 'gsb1', isActive: true, isGsb: true }]);
    const svc = new AuditReviewService(prisma);
    await svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'gsb1' }]));
    expect(fns.installPosm.update).toHaveBeenCalledWith({ where: { id: 'ip1' }, data: { proposedPosmTypeId: 'gsb1' } });
  });

  it('400 on an unknown slot number (no element there)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load({ posms: [{ id: 'ip1', reccePosm: { slotNo: 1, posmTypeId: 'old1' } }] }));
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 2, posmTypeId: 'new2' }])),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('400 on a duplicate slot in the request (ambiguous)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load());
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([
        { slotNo: 1, posmTypeId: 'new1' },
        { slotNo: 1, posmTypeId: 'newX' },
      ])),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a cross-tenant / missing id → 404', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(null);
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'other', dto([{ slotNo: 1, posmTypeId: 'new1' }])),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.installation.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('lost race: the status-guarded flip matches 0 rows (P2025) → 409, no audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue(load());
    fns.posmType.findMany.mockResolvedValue([{ id: 'new1', isActive: true, isGsb: false }]);
    fns.installation.update.mockRejectedValue(notFoundError());
    const svc = new AuditReviewService(prisma);
    await expect(
      svc.proposeReclassify(user({ clientId: 'c1' }), 'i1', dto([{ slotNo: 1, posmTypeId: 'new1' }])),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });
});

// ── Multi-auditor (docs/plans/MULTI-AUDITOR-PLAN.md §4.5 / §5) ─────────────────────────────────
const MOVED = 'This installation was moved to another auditor — refresh your queue.';

describe('AuditReviewService — multi-auditor queue ownership', () => {
  it('AUDITOR sees ONLY their own items (query assignedAuditorId is ignored for them)', async () => {
    const { prisma, fns } = makePrisma();
    await new AuditReviewService(prisma).listQueue(user({ role: 'AUDITOR', sub: 'aud-1' }), { assignedAuditorId: 'aud-2' });
    const where = fns.installation.findMany.mock.calls[0][0].where;
    expect(where.assignedAuditorId).toBe('aud-1');
    expect(fns.installation.count.mock.calls[0][0].where.assignedAuditorId).toBe('aud-1');
  });

  it.each(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN'])('%s sees all (no assignee filter by default)', async (role) => {
    const { prisma, fns } = makePrisma();
    await new AuditReviewService(prisma).listQueue(user({ role, assumed: true }), {});
    expect(fns.installation.findMany.mock.calls[0][0].where).not.toHaveProperty('assignedAuditorId');
  });

  it('admins may filter by an auditor id, or by the literal "unassigned" (→ null)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new AuditReviewService(prisma);
    await svc.listQueue(user({ role: 'CLIENT_ADMIN' }), { assignedAuditorId: 'aud-2' });
    await svc.listQueue(user({ role: 'AUDITOR_ADMIN' }), { assignedAuditorId: 'unassigned' });
    expect(fns.installation.findMany.mock.calls[0][0].where.assignedAuditorId).toBe('aud-2');
    expect(fns.installation.findMany.mock.calls[1][0].where.assignedAuditorId).toBeNull();
  });

  it('each queue item and the detail carry assignedAuditor {id, name} | null', async () => {
    const { prisma, fns } = makePrisma();
    const base = {
      id: 'i1', status: 'SUBMITTED', version: 1, capturedAt: null, receivedAt: new Date(),
      site: { id: 's1', code: 'S1', name: 'Site', town: 'Pune', lat: null, lng: null },
      submittedBy: { id: 'v1', name: 'Rep' },
      recce: { id: 'r1', captureLat: null, captureLng: null, captureAccuracy: 12, geoFenceOk: true },
      posms: [],
    };
    fns.installation.findMany.mockResolvedValue([
      { ...base, assignedAuditor: { id: 'aud-1', name: 'Asha' }, assignedAt: new Date() },
      { ...base, id: 'i2', assignedAuditor: null, assignedAt: null },
    ]);
    fns.installation.findFirst.mockResolvedValue({ ...base, assignedAuditor: { id: 'aud-1', name: 'Asha' } });
    const svc = new AuditReviewService(prisma);
    const res = await svc.listQueue(user({ role: 'CLIENT_ADMIN' }), {});
    expect(fns.installation.findMany.mock.calls[0][0].include.assignedAuditor).toEqual({ select: { id: true, name: true } });
    expect(res.items[0].assignedAuditor).toEqual({ id: 'aud-1', name: 'Asha' });
    expect(res.items[1].assignedAuditor).toBeNull();
    const detail = await svc.getInstallation(user({ role: 'AUDITOR_ADMIN' }), 'i1');
    expect(detail.assignedAuditor).toEqual({ id: 'aud-1', name: 'Asha' });
  });
});

describe('AuditReviewService — multi-auditor write guards', () => {
  const settle = (svc: AuditReviewService, u: JwtPayload, kind: 'approve' | 'reject') =>
    kind === 'approve'
      ? svc.approve(u, 'i1')
      : svc.reject(u, 'i1', { reasonCode: 'POSM_NOT_VISIBLE' } as RejectInstallationDto);

  it.each(['approve', 'reject'] as const)('AUDITOR %s: guarded where pins assignedAuditorId = me', async (kind) => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    await settle(new AuditReviewService(prisma), user({ sub: 'aud-1' }), kind);
    expect(fns.installation.update.mock.calls[0][0].where).toMatchObject({ assignedAuditorId: 'aud-1' });
  });

  it.each(['approve', 'reject'] as const)('AUDITOR %s an item assigned to someone else → 409 "moved", no write', async (kind) => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-2' });
    const p = settle(new AuditReviewService(prisma), user({ sub: 'aud-1' }), kind);
    await expect(p).rejects.toBeInstanceOf(ConflictException);
    await expect(p).rejects.toThrow(MOVED);
    expect(fns.installation.update).not.toHaveBeenCalled();
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('AUDITOR on an UNASSIGNED item → 409 "moved" too (it is not theirs)', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: null });
    await expect(new AuditReviewService(prisma).approve(user({ sub: 'aud-1' }), 'i1')).rejects.toThrow(MOVED);
  });

  it('race: moved between the load and the write (P2025, row now someone else\'s) → 409 "moved", no audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst
      .mockResolvedValueOnce({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' }) // pre-read
      .mockResolvedValueOnce({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-2' }); // re-read after miss
    fns.installation.update.mockRejectedValue(notFoundError());
    await expect(new AuditReviewService(prisma).approve(user({ sub: 'aud-1' }), 'i1')).rejects.toThrow(MOVED);
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('race: P2025 but still mine (someone audited it) → the original "already audited" 409', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-1' });
    fns.installation.update.mockRejectedValue(notFoundError());
    await expect(new AuditReviewService(prisma).approve(user({ sub: 'aud-1' }), 'i1')).rejects.toThrow(/already audited/);
  });

  it.each(['CLIENT_ADMIN', 'GIFSY_ADMIN'])('%s can still settle ANY item (no assignee in the guard)', async (role) => {
    const { prisma, fns } = makePrisma();
    fns.installation.findFirst.mockResolvedValue({ id: 'i1', status: 'SUBMITTED', assignedAuditorId: 'aud-2' });
    await new AuditReviewService(prisma).approve(user({ role, sub: 'ho-1', assumed: true }), 'i1');
    expect(fns.installation.update.mock.calls[0][0].where).toEqual({
      id: 'i1', status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' },
    });
    expect(fns.installation.update.mock.calls[0][0].data.auditedById).toBe('ho-1');
  });

  it('AUDITOR reclassify on someone else\'s item → 409 "moved"; own item pins the assignee in the guard', async () => {
    const { prisma, fns } = makePrisma();
    const load = (assignedAuditorId: string) => ({
      id: 'i1', clientId: 'c1', status: 'SUBMITTED', reclassifyStatus: 'NONE', assignedAuditorId,
      site: { gsbAllowed: false }, posms: [{ id: 'ip1', reccePosm: { slotNo: 1, posmTypeId: 'old1' } }],
    });
    fns.posmType.findMany.mockResolvedValue([{ id: 'new1', isActive: true, isGsb: false }]);
    const svc = new AuditReviewService(prisma);
    const body = { changes: [{ slotNo: 1, posmTypeId: 'new1' }] } as ReclassifyInstallationDto;
    fns.installation.findFirst.mockResolvedValueOnce(load('aud-2'));
    await expect(svc.proposeReclassify(user({ sub: 'aud-1' }), 'i1', body)).rejects.toThrow(MOVED);
    expect(fns.installation.update).not.toHaveBeenCalled();
    fns.installation.findFirst.mockResolvedValueOnce(load('aud-1'));
    await svc.proposeReclassify(user({ sub: 'aud-1' }), 'i1', body);
    expect(fns.installation.update.mock.calls[0][0].where).toMatchObject({ assignedAuditorId: 'aud-1' });
  });

  it('reclassify race: P2025 and the row moved → 409 "moved", nothing staged', async () => {
    const { prisma, fns } = makePrisma();
    const load = (assignedAuditorId: string) => ({
      id: 'i1', clientId: 'c1', status: 'SUBMITTED', reclassifyStatus: 'NONE', assignedAuditorId,
      site: { gsbAllowed: false }, posms: [{ id: 'ip1', reccePosm: { slotNo: 1, posmTypeId: 'old1' } }],
    });
    fns.posmType.findMany.mockResolvedValue([{ id: 'new1', isActive: true, isGsb: false }]);
    fns.installation.findFirst.mockResolvedValueOnce(load('aud-1')).mockResolvedValueOnce(load('aud-2'));
    fns.installation.update.mockRejectedValue(notFoundError());
    await expect(
      new AuditReviewService(prisma).proposeReclassify(user({ sub: 'aud-1' }), 'i1', { changes: [{ slotNo: 1, posmTypeId: 'new1' }] } as ReclassifyInstallationDto),
    ).rejects.toThrow(MOVED);
    expect(fns.installPosm.update).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject', 'reclassify'] as const)('AUDITOR_ADMIN is read-only: %s → 403, nothing read or written', async (kind) => {
    const { prisma, fns } = makePrisma();
    const svc = new AuditReviewService(prisma);
    const u = user({ role: 'AUDITOR_ADMIN', sub: 'aa-1' });
    const p =
      kind === 'reclassify'
        ? svc.proposeReclassify(u, 'i1', { changes: [{ slotNo: 1, posmTypeId: 'new1' }] } as ReclassifyInstallationDto)
        : settle(svc, u, kind);
    await expect(p).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.installation.findFirst).not.toHaveBeenCalled();
    expect(fns.installation.update).not.toHaveBeenCalled();
  });
});

describe('AuditReviewController — AUDITOR_ADMIN may read, never write (@Roles)', () => {
  const rolesOf = (name: keyof AuditReviewController) =>
    new Reflector().getAllAndOverride<string[]>(ROLES_KEY, [
      AuditReviewController.prototype[name] as never,
      AuditReviewController,
    ]);

  it('queue list + detail allow AUDITOR_ADMIN', () => {
    expect(rolesOf('listQueue')).toContain('AUDITOR_ADMIN');
    expect(rolesOf('getInstallation')).toContain('AUDITOR_ADMIN');
  });

  it('approve / reject / reclassify do NOT allow AUDITOR_ADMIN', () => {
    for (const m of ['approve', 'reject', 'reclassify'] as const) {
      expect(rolesOf(m)).not.toContain('AUDITOR_ADMIN');
      expect(rolesOf(m)).toEqual(expect.arrayContaining(['AUDITOR', 'CLIENT_ADMIN', 'GIFSY_ADMIN']));
    }
  });
});

describe('ListInstallQueueDto — assignedAuditorId filter', () => {
  it('accepts an id or "unassigned"', async () => {
    for (const v of ['ckxyz123', 'unassigned']) {
      expect(await validate(plainToInstance(ListInstallQueueDto, { assignedAuditorId: v }))).toHaveLength(0);
    }
  });
});

describe('ReclassifyInstallationDto — validation', () => {
  it('requires at least one change', async () => {
    const errors = await validate(plainToInstance(ReclassifyInstallationDto, { changes: [] }));
    expect(errors.length).toBeGreaterThan(0);
  });
  it('rejects a slotNo outside 1..2 and an empty posmTypeId', async () => {
    const errors = await validate(
      plainToInstance(ReclassifyInstallationDto, { changes: [{ slotNo: 3, posmTypeId: '' }] }),
    );
    expect(errors.length).toBeGreaterThan(0);
  });
  it('accepts a well-formed change', async () => {
    const errors = await validate(
      plainToInstance(ReclassifyInstallationDto, { changes: [{ slotNo: 1, posmTypeId: 'pt-123' }] }),
    );
    expect(errors).toHaveLength(0);
  });
});

describe('RejectInstallationDto — a valid reason code is required', () => {
  it('rejects an unknown reasonCode', async () => {
    const errors = await validate(plainToInstance(RejectInstallationDto, { reasonCode: 'NOPE' }));
    expect(errors.some((e) => e.property === 'reasonCode')).toBe(true);
  });

  it('accepts a known reasonCode', async () => {
    const errors = await validate(plainToInstance(RejectInstallationDto, { reasonCode: 'WRONG_POSM' }));
    expect(errors).toHaveLength(0);
  });
});
