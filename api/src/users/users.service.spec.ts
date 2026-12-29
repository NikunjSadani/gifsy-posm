// Unit tests — UsersService (POSM Wave 1 identity/provisioning).
// Covers: tenant scoping on read; the vendor-role-must-have-vendorId / non-vendor-must-not
// invariant on BOTH create and update; duplicate-phone 409; and deactivate calling
// AuthService.invalidateAllSessions (immediate eviction of a disabled login).

import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { AuditAssignmentService } from '../audit-assignment/audit-assignment.service';

const mockPrisma = {
  user: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  vendor: { findFirst: jest.fn() },
  auditLog: { create: jest.fn() },
  passwordResetToken: { updateMany: jest.fn() },
  // The user-row lock (`SELECT … FOR UPDATE`) taken inside update / deactivate.
  $queryRaw: jest.fn(async () => []),
};

// Interactive transactions hand the same mock back as the tx client.
(mockPrisma as any).$transaction = jest.fn((cb: (tx: unknown) => unknown) => cb(mockPrisma));

const mockAuth = { invalidateAllSessions: jest.fn(), sweepSessionsAfterCommit: jest.fn() };
/** invalidateAllSessions now runs INSIDE the user write's transaction (tx client + stamp). */
const inTx = (id: string) => [id, mockPrisma, expect.any(Date)] as const;
// Multi-auditor split engine (proven in audit-assignment.service.spec) — here we prove the HOOKS.
const mockAssignment = { rebalance: jest.fn(), auditorLeft: jest.fn(), lockTenant: jest.fn() };

const owner = { sub: 'op1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '9', name: 'Op' } as any;
const clientAdmin = { sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 'kwality', phone: '9', name: 'CA' } as any;

const dupError = () =>
  new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' } as any);

describe('UsersService', () => {
  let service: UsersService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AuthService, useValue: mockAuth },
        { provide: AuditAssignmentService, useValue: mockAssignment },
      ],
    }).compile();
    service = module.get(UsersService);
    jest.clearAllMocks();
    mockPrisma.auditLog.create.mockResolvedValue({});
    mockAuth.invalidateAllSessions.mockResolvedValue(2);
    mockAuth.sweepSessionsAfterCommit.mockResolvedValue(0);
    mockPrisma.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });
    // Default: plenty of active admins so unrelated tests never trip the F6 last-admin guard.
    mockPrisma.user.count.mockResolvedValue(5);
  });

  describe('list (tenant scoping)', () => {
    it('platform-wide for un-assumed OWNER, but always excludes GIFSY_ADMIN rows', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      await service.list(owner);
      expect(mockPrisma.user.findMany.mock.calls[0][0].where).toEqual({ role: { not: 'GIFSY_ADMIN' } });
    });

    it('pins to the caller tenant for CLIENT_ADMIN', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      await service.list(clientAdmin);
      expect(mockPrisma.user.findMany.mock.calls[0][0].where).toEqual({ clientId: 'kwality', role: { not: 'GIFSY_ADMIN' } });
    });
  });

  describe('create — vendor-linkage invariant', () => {
    it('rejects a VENDOR_FIELD user with NO vendorId (400)', async () => {
      await expect(
        service.create(clientAdmin, { phone: '9876543210', name: 'F', role: 'VENDOR_FIELD' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('rejects a VENDOR_HO user whose vendorId is not in the tenant (400)', async () => {
      mockPrisma.vendor.findFirst.mockResolvedValue(null); // vendor not found in tenant
      await expect(
        service.create(clientAdmin, { phone: '9876543210', name: 'H', role: 'VENDOR_HO', vendorId: 'ven-x' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.vendor.findFirst.mock.calls[0][0].where).toEqual({ id: 'ven-x', clientId: 'kwality', isActive: true });
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('rejects a non-vendor role (ASM) that carries a vendorId (400)', async () => {
      await expect(
        service.create(clientAdmin, { phone: '9876543210', name: 'A', role: 'ASM', vendorId: 'ven1' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('creates a VENDOR_FIELD user tied to a valid tenant vendor + pins clientId + audits', async () => {
      mockPrisma.vendor.findFirst.mockResolvedValue({ id: 'ven1' });
      mockPrisma.user.create.mockResolvedValue({ id: 'u1', clientId: 'kwality', phone: '9876543210', name: 'F', role: 'VENDOR_FIELD', vendorId: 'ven1', isActive: true, createdAt: new Date(), updatedAt: new Date() });
      const res = await service.create(clientAdmin, { phone: '9876543210', name: 'F', role: 'VENDOR_FIELD', vendorId: 'ven1' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data).toMatchObject({ clientId: 'kwality', vendorId: 'ven1', role: 'VENDOR_FIELD' });
      expect(res.id).toBe('u1');
      expect(mockPrisma.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'CREATE', entityType: 'USER', entityId: 'u1' });
    });

    it('creates a plain ASM user with no vendorId', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u2', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { phone: '9876500000', name: 'A', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.vendorId).toBeNull();
      expect(mockPrisma.vendor.findFirst).not.toHaveBeenCalled();
    });

    it('a duplicate (clientId, phone) surfaces as 409', async () => {
      mockPrisma.user.create.mockRejectedValue(dupError());
      await expect(
        service.create(clientAdmin, { phone: '9876543210', name: 'A', role: 'ASM' } as any),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('persists a promoter code on a vendor login', async () => {
      mockPrisma.vendor.findFirst.mockResolvedValue({ id: 'ven1' });
      mockPrisma.user.create.mockResolvedValue({ id: 'u1', clientId: 'kwality', role: 'VENDOR_FIELD', vendorId: 'ven1', promoterCode: 'P100', isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { phone: '9876543210', name: 'F', role: 'VENDOR_FIELD', vendorId: 'ven1', promoterCode: ' P100 ' } as any);
      // trimmed to a clean code
      expect(mockPrisma.user.create.mock.calls[0][0].data.promoterCode).toBe('P100');
    });

    it('a duplicate (clientId, promoterCode) is reported as a PROMOTER-CODE clash, not a phone clash', async () => {
      mockPrisma.vendor.findFirst.mockResolvedValue({ id: 'ven1' });
      // P2002 whose meta.target names the promoter-code unique index.
      const promoterDup = new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002', clientVersion: 'x', meta: { target: ['clientId', 'promoterCode'] },
      } as any);
      mockPrisma.user.create.mockRejectedValue(promoterDup);
      await expect(
        service.create(clientAdmin, { phone: '9876543210', name: 'F', role: 'VENDOR_FIELD', vendorId: 'ven1', promoterCode: 'P100' } as any),
      ).rejects.toThrow(/promoter code .* already assigned/i);
    });

    it('normalises the email (lowercase/trim) and stores a bcrypt hash of the password', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u3', clientId: 'kwality', role: 'ASM', email: 'asm@kw.in', isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { email: '  ASM@KW.in ', password: 'supersecret', name: 'A', role: 'ASM' } as any);
      const data = mockPrisma.user.create.mock.calls[0][0].data;
      expect(data.email).toBe('asm@kw.in');
      expect(typeof data.passwordHash).toBe('string');
      expect(data.passwordHash).not.toContain('supersecret'); // hashed, never plaintext
      // an ADMIN-set password must be changed by the user at first sign-in
      expect(data.mustChangePassword).toBe(true);
    });

    it('a create WITHOUT a password does not set mustChangePassword (nothing to change yet)', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u4', clientId: 'kwality', role: 'ASM', email: 'np@kw.in', isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { email: 'np@kw.in', name: 'A', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data).not.toHaveProperty('mustChangePassword');
    });

    it('a duplicate (clientId, email) is reported as an EMAIL clash', async () => {
      const emailDup = new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002', clientVersion: 'x', meta: { target: ['clientId', 'email'] },
      } as any);
      mockPrisma.user.create.mockRejectedValue(emailDup);
      await expect(
        service.create(clientAdmin, { email: 'dupe@kw.in', name: 'A', role: 'ASM' } as any),
      ).rejects.toThrow(/email "dupe@kw.in" already exists/i);
    });

    it('persists an optional asmIdCode (null when omitted)', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u1', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { email: 'asm@kw.in', name: 'A', role: 'ASM', asmIdCode: 'ASM-42' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.asmIdCode).toBe('ASM-42');
      await service.create(clientAdmin, { email: 'asm2@kw.in', name: 'B', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[1][0].data.asmIdCode).toBeNull();
    });
  });

  describe('update — invariant re-checked against the resulting role', () => {
    const existingVendorUser = { id: 'u1', clientId: 'kwality', phone: '9876543210', name: 'F', role: 'VENDOR_FIELD', vendorId: 'ven1', isActive: true, createdAt: new Date(), updatedAt: new Date() };

    it('rejects flipping a VENDOR_FIELD to ASM without clearing vendorId (400)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingVendorUser);
      await expect(service.update(clientAdmin, 'u1', { role: 'ASM' })).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('allows flipping VENDOR_FIELD → ASM when vendorId is cleared (null)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingVendorUser);
      mockPrisma.user.update.mockResolvedValue({ ...existingVendorUser, role: 'ASM', vendorId: null });
      await service.update(clientAdmin, 'u1', { role: 'ASM', vendorId: null });
      expect(mockPrisma.user.update.mock.calls[0][0].data).toMatchObject({ role: 'ASM', vendorId: null });
    });

    it('deactivate via update (isActive=false) also evicts sessions', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingVendorUser);
      mockPrisma.user.update.mockResolvedValue({ ...existingVendorUser, isActive: false });
      await service.update(clientAdmin, 'u1', { isActive: false });
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('a PASSWORD RESET evicts ALL sessions (so a stolen/stale session dies with the reset)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingVendorUser);
      mockPrisma.user.update.mockResolvedValue({ ...existingVendorUser });
      await service.update(clientAdmin, 'u1', { password: 'brand-new-pass' });
      const data = mockPrisma.user.update.mock.calls[0][0].data;
      expect(typeof data.passwordHash).toBe('string');
      expect(data.failedLoginAttempts).toBe(0); // reset also clears lockout
      expect(data.mustChangePassword).toBe(true); // admin reset → forced change at next sign-in
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('an edit WITHOUT a password never touches mustChangePassword', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingVendorUser);
      mockPrisma.user.update.mockResolvedValue({ ...existingVendorUser, name: 'New' });
      await service.update(clientAdmin, 'u1', { name: 'New' });
      expect(mockPrisma.user.update.mock.calls[0][0].data).not.toHaveProperty('mustChangePassword');
    });

    it('F8: an un-assumed GIFSY_ADMIN cannot UPDATE a tenant user (no cross-tenant write)', async () => {
      await expect(service.update(owner, 'u1', { password: 'x1234567' })).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('writes asmIdCode when provided, and leaves it untouched when omitted', async () => {
      const existingAsm = { id: 'u1', clientId: 'kwality', phone: '+919876543210', name: 'A', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
      mockPrisma.user.findFirst.mockResolvedValue(existingAsm);
      mockPrisma.user.update.mockResolvedValue({ ...existingAsm });
      await service.update(clientAdmin, 'u1', { asmIdCode: 'ASM-9' } as any);
      expect(mockPrisma.user.update.mock.calls[0][0].data).toMatchObject({ asmIdCode: 'ASM-9' });

      jest.clearAllMocks();
      mockPrisma.user.findFirst.mockResolvedValue(existingAsm);
      mockPrisma.user.update.mockResolvedValue({ ...existingAsm });
      await service.update(clientAdmin, 'u1', { name: 'Renamed' });
      expect(mockPrisma.user.update.mock.calls[0][0].data).not.toHaveProperty('asmIdCode');
    });
  });

  describe('deactivate', () => {
    it('sets isActive=false, audits DELETE, and evicts ALL sessions immediately', async () => {
      const existing = { id: 'u1', clientId: 'kwality', phone: '9876543210', name: 'F', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
      mockPrisma.user.findFirst.mockResolvedValue(existing);
      mockPrisma.user.update.mockResolvedValue({ ...existing, isActive: false });

      await service.deactivate(clientAdmin, 'u1');

      expect(mockPrisma.user.update.mock.calls[0][0].data).toEqual({ isActive: false });
      expect(mockPrisma.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'DELETE', entityType: 'USER', entityId: 'u1' });
      // The eviction wiring MUST fire.
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('F8: an un-assumed GIFSY_ADMIN cannot DEACTIVATE a tenant user', async () => {
      await expect(service.deactivate(owner, 'u1')).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('404s an id outside the caller tenant (never touches sessions)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(service.deactivate(clientAdmin, 'nope')).rejects.toBeInstanceOf(NotFoundException);
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
    });
  });

  // ── F4 — a role or vendorId change must evict live sessions immediately ─────────
  describe('F4 — role/vendorId change evicts sessions', () => {
    const existingAsm = { id: 'u1', clientId: 'kwality', phone: '+919876543210', name: 'A', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };

    it('a role change (ASM → AUDITOR) evicts all sessions', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingAsm);
      mockPrisma.user.update.mockResolvedValue({ ...existingAsm, role: 'AUDITOR' });
      await service.update(clientAdmin, 'u1', { role: 'AUDITOR' });
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('a vendorId re-scope evicts all sessions', async () => {
      const vendorUser = { ...existingAsm, role: 'VENDOR_FIELD', vendorId: 'ven1' };
      mockPrisma.user.findFirst.mockResolvedValue(vendorUser);
      mockPrisma.vendor.findFirst.mockResolvedValue({ id: 'ven2' }); // new vendor is active + in tenant
      mockPrisma.user.update.mockResolvedValue({ ...vendorUser, vendorId: 'ven2' });
      await service.update(clientAdmin, 'u1', { vendorId: 'ven2' });
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('a name-only update does NOT evict sessions (role + vendor unchanged)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(existingAsm);
      mockPrisma.user.update.mockResolvedValue({ ...existingAsm, name: 'A2' });
      await service.update(clientAdmin, 'u1', { name: 'A2' });
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
    });
  });

  // ── F5 — phone normalized to canonical E.164 before uniqueness + store ──────────
  describe('F5 — phone normalization', () => {
    it('stores the canonical +91XXXXXXXXXX form on create', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u9', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { phone: '9830011252', name: 'A', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.phone).toBe('+919830011252');
    });

    it('collapses 9830011252 and +919830011252 to the SAME stored identity', async () => {
      mockPrisma.user.create.mockResolvedValue({ id: 'u1', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(clientAdmin, { phone: '9830011252', name: 'A', role: 'ASM' } as any);
      await service.create(clientAdmin, { phone: '+919830011252', name: 'B', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.phone).toBe('+919830011252');
      expect(mockPrisma.user.create.mock.calls[1][0].data.phone).toBe('+919830011252');
    });

    it('a second insert of the same normalized phone collides → 409', async () => {
      mockPrisma.user.create
        .mockResolvedValueOnce({ id: 'u1', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() })
        .mockRejectedValueOnce(dupError());
      await service.create(clientAdmin, { phone: '9830011252', name: 'A', role: 'ASM' } as any);
      await expect(
        service.create(clientAdmin, { phone: '+919830011252', name: 'B', role: 'ASM' } as any),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('normalizes on update too', async () => {
      const existing = { id: 'u1', clientId: 'kwality', phone: '+919000000000', name: 'A', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
      mockPrisma.user.findFirst.mockResolvedValue(existing);
      mockPrisma.user.update.mockResolvedValue({ ...existing, phone: '+919830011252' });
      await service.update(clientAdmin, 'u1', { phone: '+91 98300 11252' });
      expect(mockPrisma.user.update.mock.calls[0][0].data.phone).toBe('+919830011252');
    });
  });

  // ── F6 — tenant lock-out guards ────────────────────────────────────────────────
  describe('F6 — tenant lock-out guards', () => {
    const selfAdmin = { id: 'ca1', clientId: 'kwality', phone: '+919876543210', name: 'CA', role: 'CLIENT_ADMIN', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
    const otherAdmin = { id: 'ca2', clientId: 'kwality', phone: '+919000000000', name: 'CA2', role: 'CLIENT_ADMIN', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };

    it('blocks a caller deactivating THEIR OWN account (400, no DB write, no eviction)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(selfAdmin); // id === clientAdmin.sub ('ca1')
      await expect(service.deactivate(clientAdmin, 'ca1')).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
    });

    it('refuses to deactivate the LAST active CLIENT_ADMIN of the tenant (400)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(otherAdmin);
      mockPrisma.user.count.mockResolvedValue(1); // only one active admin remains
      await expect(service.deactivate(clientAdmin, 'ca2')).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.count.mock.calls[0][0].where).toEqual({ clientId: 'kwality', role: 'CLIENT_ADMIN', isActive: true });
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('ALLOWS deactivating a CLIENT_ADMIN when another active admin remains', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(otherAdmin);
      mockPrisma.user.count.mockResolvedValue(2);
      mockPrisma.user.update.mockResolvedValue({ ...otherAdmin, isActive: false });
      await service.deactivate(clientAdmin, 'ca2');
      expect(mockPrisma.user.update).toHaveBeenCalled();
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('ca2'));
    });

    it('blocks DEMOTING the last CLIENT_ADMIN away from the role via update (400)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(otherAdmin);
      mockPrisma.user.count.mockResolvedValue(1);
      await expect(service.update(clientAdmin, 'ca2', { role: 'ASM' })).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });
  });

  // ── Multi-auditor split hooks (MULTI-AUDITOR-PLAN §4.2 / §4.3) ──────────────────
  describe('multi-auditor hooks — join → rebalance, leave → auditorLeft, in the SAME transaction', () => {
    const row = (over: Record<string, unknown>) => ({
      id: 'u1', clientId: 'kwality', phone: null, name: 'Aud', role: 'AUDITOR', vendorId: null,
      isActive: true, createdAt: new Date(), updatedAt: new Date(), ...over,
    });

    it('create AUDITOR (active) → rebalance once, with the tx client', async () => {
      mockPrisma.user.create.mockResolvedValue(row({}));
      await service.create(clientAdmin, { email: 'a@kw.in', name: 'Aud', role: 'AUDITOR' } as any);
      expect(mockAssignment.rebalance).toHaveBeenCalledTimes(1);
      expect(mockAssignment.rebalance).toHaveBeenCalledWith(mockPrisma, 'kwality', 'ca1');
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
      expect((mockPrisma as any).$transaction).toHaveBeenCalledTimes(1);
    });

    it('create ASM / AUDITOR_ADMIN → no re-share', async () => {
      for (const role of ['ASM', 'AUDITOR_ADMIN']) {
        mockPrisma.user.create.mockResolvedValue(row({ role }));
        await service.create(clientAdmin, { email: 'x@kw.in', name: 'X', role } as any);
      }
      expect(mockAssignment.rebalance).not.toHaveBeenCalled();
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
    });

    it('a rebalance failure fails the create (all-or-nothing, never silent)', async () => {
      mockPrisma.user.create.mockResolvedValue(row({}));
      mockAssignment.rebalance.mockRejectedValueOnce(new Error('lock timeout'));
      await expect(
        service.create(clientAdmin, { email: 'a@kw.in', name: 'Aud', role: 'AUDITOR' } as any),
      ).rejects.toThrow('lock timeout');
    });

    it('role changed INTO AUDITOR → rebalance', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({ role: 'ASM' }));
      mockPrisma.user.update.mockResolvedValue(row({}));
      await service.update(clientAdmin, 'u1', { role: 'AUDITOR' });
      expect(mockAssignment.rebalance).toHaveBeenCalledWith(mockPrisma, 'kwality', 'ca1');
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
    });

    it('re-activating an AUDITOR → rebalance', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({ isActive: false }));
      mockPrisma.user.update.mockResolvedValue(row({}));
      await service.update(clientAdmin, 'u1', { isActive: true });
      expect(mockAssignment.rebalance).toHaveBeenCalledTimes(1);
    });

    it('role changed AWAY from AUDITOR (e.g. to AUDITOR_ADMIN) → auditorLeft for that user', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ role: 'AUDITOR_ADMIN' }));
      await service.update(clientAdmin, 'u1', { role: 'AUDITOR_ADMIN' } as any);
      expect(mockAssignment.auditorLeft).toHaveBeenCalledWith(mockPrisma, 'kwality', 'u1', 'ca1');
      expect(mockAssignment.rebalance).not.toHaveBeenCalled();
    });

    it('deactivating an AUDITOR via update(isActive=false) → auditorLeft', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.update(clientAdmin, 'u1', { isActive: false });
      expect(mockAssignment.auditorLeft).toHaveBeenCalledWith(mockPrisma, 'kwality', 'u1', 'ca1');
    });

    it('deactivate() of an active AUDITOR → auditorLeft (and sessions still evicted)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.deactivate(clientAdmin, 'u1');
      expect(mockAssignment.auditorLeft).toHaveBeenCalledWith(mockPrisma, 'kwality', 'u1', 'ca1');
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
    });

    it('an auditorLeft failure rolls the deactivation back and evicts nothing', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      mockAssignment.auditorLeft.mockRejectedValueOnce(new Error('boom'));
      await expect(service.deactivate(clientAdmin, 'u1')).rejects.toThrow('boom');
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
    });

    it('name-only edit of an AUDITOR, or deactivating an ASM → no re-share', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ name: 'New' }));
      await service.update(clientAdmin, 'u1', { name: 'New' });
      mockPrisma.user.findFirst.mockResolvedValue(row({ role: 'ASM' }));
      mockPrisma.user.update.mockResolvedValue(row({ role: 'ASM', isActive: false }));
      await service.deactivate(clientAdmin, 'u1');
      expect(mockAssignment.rebalance).not.toHaveBeenCalled();
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
    });

    it('deactivating an already-inactive AUDITOR → no re-share', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({ isActive: false }));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.deactivate(clientAdmin, 'u1');
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
    });

    // ── Finding 2 (deadlock): lock order is ALWAYS advisory lock → user row ──────────────
    const order = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];

    it('create AUDITOR → the tenant lock is taken BEFORE the user row is inserted', async () => {
      mockPrisma.user.create.mockResolvedValue(row({}));
      await service.create(clientAdmin, { email: 'a@kw.in', name: 'Aud', role: 'AUDITOR' } as any);
      expect(mockAssignment.lockTenant).toHaveBeenCalledWith(mockPrisma, 'kwality');
      expect(order(mockAssignment.lockTenant)).toBeLessThan(order(mockPrisma.user.create));
    });

    it('create ASM → no tenant lock', async () => {
      mockPrisma.user.create.mockResolvedValue(row({ role: 'ASM' }));
      await service.create(clientAdmin, { email: 'x@kw.in', name: 'X', role: 'ASM' } as any);
      expect(mockAssignment.lockTenant).not.toHaveBeenCalled();
    });

    it('update of an AUDITOR, and role changed INTO AUDITOR → lock BEFORE user.update', async () => {
      for (const [existingRole, dto] of [
        ['AUDITOR', { isActive: false }],
        ['ASM', { role: 'AUDITOR' }],
      ] as const) {
        jest.clearAllMocks();
        mockPrisma.user.count.mockResolvedValue(5);
        mockPrisma.user.findFirst.mockResolvedValue(row({ role: existingRole }));
        mockPrisma.user.update.mockResolvedValue(row({}));
        await service.update(clientAdmin, 'u1', dto as any);
        expect(mockAssignment.lockTenant).toHaveBeenCalledWith(mockPrisma, 'kwality');
        expect(order(mockAssignment.lockTenant)).toBeLessThan(order(mockPrisma.user.update));
      }
    });

    it('deactivate() of an AUDITOR → lock BEFORE user.update', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({}));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.deactivate(clientAdmin, 'u1');
      expect(order(mockAssignment.lockTenant)).toBeLessThan(order(mockPrisma.user.update));
    });

    it('name-only edit of an ASM → no tenant lock', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(row({ role: 'ASM' }));
      mockPrisma.user.update.mockResolvedValue(row({ role: 'ASM', name: 'N' }));
      await service.update(clientAdmin, 'u1', { name: 'N' });
      expect(mockAssignment.lockTenant).not.toHaveBeenCalled();
    });

    // ── Finding 5: `before` is re-read INSIDE the tx, after the lock ─────────────────────
    it('stale pre-read says inactive, fresh in-tx read says ACTIVE auditor → deactivation still re-shares', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(row({ isActive: false })) // findScopedOrThrow (outside the tx, stale)
        .mockResolvedValueOnce(row({ isActive: true })); // fresh, inside the tx after the lock
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.update(clientAdmin, 'u1', { isActive: false });
      expect(mockAssignment.auditorLeft).toHaveBeenCalledWith(mockPrisma, 'kwality', 'u1', 'ca1');
      const freshCall = mockPrisma.user.findFirst.mock.calls[1];
      expect(freshCall[0].where).toEqual({ id: 'u1', clientId: 'kwality' });
      expect(order(mockAssignment.lockTenant)).toBeLessThan(mockPrisma.user.findFirst.mock.invocationCallOrder[1]);
    });

    it('stale pre-read says ACTIVE auditor, fresh read says already inactive → no double re-share', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(row({ isActive: true }))
        .mockResolvedValueOnce(row({ isActive: false }));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.deactivate(clientAdmin, 'u1');
      expect(mockAssignment.auditorLeft).not.toHaveBeenCalled();
    });

    it('stale pre-read says ASM but the row became an AUDITOR concurrently → lock is still taken before the write', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(row({ role: 'ASM' }))
        .mockResolvedValueOnce(row({ role: 'AUDITOR' }))
        .mockResolvedValueOnce(row({ role: 'AUDITOR' }));
      mockPrisma.user.update.mockResolvedValue(row({ isActive: false }));
      await service.update(clientAdmin, 'u1', { isActive: false });
      expect(mockAssignment.lockTenant).toHaveBeenCalledTimes(1);
      expect(order(mockAssignment.lockTenant)).toBeLessThan(order(mockPrisma.user.update));
      expect(mockAssignment.auditorLeft).toHaveBeenCalledWith(mockPrisma, 'kwality', 'u1', 'ca1');
    });
  });

  // ── Security audit 2026-12-29 H1 — admin corrective actions kill outstanding reset links ─────
  describe('outstanding forgot-password links die with an admin corrective action (in the same tx)', () => {
    const asm = { id: 'u1', clientId: 'kwality', email: 'asm@kw.in', phone: null, name: 'A', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
    const killed = { where: { userId: 'u1', usedAt: null }, data: { usedAt: expect.any(Date) } };
    const order = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ['password', { password: 'brand-new-pass' }, {}],
      ['email', { email: 'new-asm@kw.in' }, {}],
      ['deactivation', { isActive: false }, {}],
      ['reactivation', { isActive: true }, { isActive: false }],
      ['role', { role: 'AUDITOR' }, {}],
    ])('%s change → every unused link for that user is stamped used, inside the transaction', async (_l, dto, over) => {
      mockPrisma.user.findFirst.mockResolvedValue({ ...asm, ...over });
      mockPrisma.user.update.mockResolvedValue({ ...asm, ...over, ...dto });
      // Prove "same transaction": the tx callback is still running when the link kill happens.
      let inside = false;
      (mockPrisma as any).$transaction.mockImplementationOnce(async (cb: (tx: unknown) => unknown) => {
        inside = true;
        try { return await cb(mockPrisma); } finally { inside = false; }
      });
      mockPrisma.passwordResetToken.updateMany.mockImplementationOnce(async () => {
        expect(inside).toBe(true);
        return { count: 1 };
      });
      await service.update(clientAdmin, 'u1', dto as any);
      expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith(killed);
    });

    it('a vendorId re-scope also kills links', async () => {
      const v = { ...asm, role: 'VENDOR_FIELD', vendorId: 'ven1' };
      mockPrisma.user.findFirst.mockResolvedValue(v);
      mockPrisma.vendor.findFirst.mockResolvedValue({ id: 'ven2' });
      mockPrisma.user.update.mockResolvedValue({ ...v, vendorId: 'ven2' });
      await service.update(clientAdmin, 'u1', { vendorId: 'ven2' });
      expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith(killed);
    });

    it('name / phone / same-email edits leave links alone', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { name: 'B', phone: '9876543210', email: ' ASM@kw.in ' } as any);
      expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
    });

    it('deactivate() kills links + evicts sessions in the tx, then sweeps after commit', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue({ ...asm, isActive: false });
      await service.deactivate(clientAdmin, 'u1');
      expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith(killed);
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
      expect(mockAuth.sweepSessionsAfterCommit).toHaveBeenCalledWith('u1', { createdAtOrBefore: expect.any(Date) });
      expect(order(mockAuth.invalidateAllSessions)).toBeLessThan(order(mockAuth.sweepSessionsAfterCommit));
    });

    it('a failure inside the tx (link kill) fails the update and runs no post-commit sweep', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      mockPrisma.passwordResetToken.updateMany.mockRejectedValueOnce(new Error('db gone'));
      await expect(service.update(clientAdmin, 'u1', { password: 'brand-new-pass' })).rejects.toThrow('db gone');
      expect(mockAuth.sweepSessionsAfterCommit).not.toHaveBeenCalled();
    });
  });

  // ── Final audit 2026-12-29 — an admin's OWN password is refused in Edit User ────────────────
  describe('admin edits their OWN password → refused (use Change password)', () => {
    const me = { id: 'ca1', clientId: 'kwality', email: 'ca@kw.in', phone: null, name: 'CA', role: 'CLIENT_ADMIN', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
    const caller = { ...clientAdmin, sid: 'sid-mine' };

    it.each<[string, Record<string, unknown>]>([
      ['password alone', { password: 'my-own-new-pass' }],
      ['password + other fields', { password: 'my-own-new-pass', name: 'New name', requirePasswordChange: false }],
    ])('%s → 400 "Use Change password…" and NO other effect (no read, no write, no eviction, no audit)', async (_l, dto) => {
      mockPrisma.user.findFirst.mockResolvedValue(me);
      const err = await service.update(caller, 'ca1', dto as any).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toBe('Use Change password to change your own password.');
      expect((mockPrisma as any).$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
      expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('editing your own NAME (no password) still works', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(me);
      mockPrisma.user.update.mockResolvedValue({ ...me, name: 'Renamed' });
      await expect(service.update(caller, 'ca1', { name: 'Renamed' })).resolves.toMatchObject({ name: 'Renamed' });
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
    });

    it('an admin setting SOMEONE ELSE’s password still forces the change and evicts every session', async () => {
      const other = { ...me, id: 'ca2', email: 'ca2@kw.in' };
      mockPrisma.user.findFirst.mockResolvedValue(other);
      mockPrisma.user.update.mockResolvedValue(other);
      await service.update(caller, 'ca2', { password: 'their-new-pass' });
      expect(mockPrisma.user.update.mock.calls[0][0].data.mustChangePassword).toBe(true);
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('ca2'));
      expect(mockAuth.sweepSessionsAfterCommit).toHaveBeenCalledWith('ca2', { createdAtOrBefore: expect.any(Date) });
    });
  });

  // ── Final audit 2026-12-29 — the eviction stamp is taken INSIDE the tx, after the user-row lock ──
  describe('kill-switch stamp is taken after the user row is locked', () => {
    const asm = { id: 'u1', clientId: 'kwality', email: 'asm@kw.in', phone: null, name: 'A', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
    const order = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];

    it.each<[string, (s: UsersService) => Promise<unknown>]>([
      ['update (password reset)', (s) => s.update(clientAdmin, 'u1', { password: 'brand-new-pass' })],
      ['deactivate', (s) => s.deactivate(clientAdmin, 'u1')],
    ])('%s: FOR UPDATE lock → user write → eviction, and the stamp is not earlier than the lock', async (_l, run) => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      let lockedAt = 0;
      mockPrisma.$queryRaw.mockImplementationOnce(async () => {
        lockedAt = Date.now();
        await new Promise((r) => setTimeout(r, 15)); // the lock is held by another tx for a moment
        return [];
      });
      await run(service);
      const sql = (mockPrisma.$queryRaw.mock.calls[0] as unknown[])[0] as TemplateStringsArray;
      expect(sql.join('?')).toMatch(/FOR UPDATE/);
      expect(order(mockPrisma.$queryRaw)).toBeLessThan(order(mockPrisma.user.update));
      expect(order(mockPrisma.user.update)).toBeLessThan(order(mockAuth.invalidateAllSessions));
      const stamp: Date = mockAuth.invalidateAllSessions.mock.calls[0][2];
      expect(stamp.getTime()).toBeGreaterThanOrEqual(lockedAt + 10); // computed after the lock was granted
    });
  });

  // ── Owner decision 7 (2026-12-29) — per-user "require password change", default on ─────────
  describe('requirePasswordChange (owner decision 7)', () => {
    const created = { id: 'u9', clientId: 'kwality', role: 'ASM', email: 'fe@kw.in', isActive: true, mustChangePassword: false, createdAt: new Date(), updatedAt: new Date() };
    const asm = { id: 'u1', clientId: 'kwality', email: 'asm@kw.in', phone: null, name: 'A', role: 'ASM', vendorId: null, isActive: true, mustChangePassword: false, createdAt: new Date(), updatedAt: new Date() };
    const auditMeta = () => mockPrisma.auditLog.create.mock.calls[0][0].data.metadata;

    it('create with a password + requirePasswordChange:false → mustChangePassword false; audit says so', async () => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', password: 'easypass1', name: 'FE', role: 'ASM', requirePasswordChange: false } as any);
      const data = mockPrisma.user.create.mock.calls[0][0].data;
      expect(typeof data.passwordHash).toBe('string');
      expect(data.mustChangePassword).toBe(false);
      expect(auditMeta()).toMatchObject({ passwordSet: true, passwordChangeRequired: false });
    });

    it('create with a password + requirePasswordChange:true → forced (same as absent)', async () => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', password: 'easypass1', name: 'FE', role: 'ASM', requirePasswordChange: true } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.mustChangePassword).toBe(true);
      expect(auditMeta()).toMatchObject({ passwordSet: true, passwordChangeRequired: true });
    });

    it('create with a password and the flag ABSENT → forced (default on)', async () => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', password: 'easypass1', name: 'FE', role: 'ASM' } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data.mustChangePassword).toBe(true);
      expect(auditMeta()).toMatchObject({ passwordChangeRequired: true });
    });

    it('create WITHOUT a password + requirePasswordChange:false → flag ignored (no hash, no mustChangePassword key)', async () => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', name: 'FE', role: 'ASM', requirePasswordChange: false } as any);
      const data = mockPrisma.user.create.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('passwordHash');
      expect(data).not.toHaveProperty('mustChangePassword');
      expect(auditMeta()).toMatchObject({ passwordSet: false });
      expect(auditMeta()).not.toHaveProperty('passwordChangeRequired');
    });

    it('admin reset with requirePasswordChange:false → mustChangePassword false, but sessions + reset links still die', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { password: 'easypass1', requirePasswordChange: false });
      const data = mockPrisma.user.update.mock.calls[0][0].data;
      expect(typeof data.passwordHash).toBe('string');
      expect(data).toMatchObject({ mustChangePassword: false, failedLoginAttempts: 0, lockedUntil: null });
      expect(mockAuth.invalidateAllSessions).toHaveBeenCalledWith(...inTx('u1'));
      expect(mockAuth.sweepSessionsAfterCommit).toHaveBeenCalledWith('u1', { createdAtOrBefore: expect.any(Date) });
      expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', usedAt: null }, data: { usedAt: expect.any(Date) } });
      expect(auditMeta()).toMatchObject({ passwordReset: true, sessionsRevoked: true, passwordChangeRequired: false });
    });

    // ── Owner decision 8 — emailResetAllowed follows requirePasswordChange on admin-set passwords ──
    it.each([true, false])('create with a password + requirePasswordChange:%s → emailResetAllowed the same; audit records it', async (flag) => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', password: 'easypass1', name: 'FE', role: 'ASM', requirePasswordChange: flag } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data).toMatchObject({ mustChangePassword: flag, emailResetAllowed: flag });
      expect(auditMeta()).toMatchObject({ passwordChangeRequired: flag, emailResetAllowed: flag });
    });

    it('create WITHOUT a password never writes emailResetAllowed (DB default true)', async () => {
      mockPrisma.user.create.mockResolvedValue(created);
      await service.create(clientAdmin, { email: 'fe@kw.in', name: 'FE', role: 'ASM', requirePasswordChange: false } as any);
      expect(mockPrisma.user.create.mock.calls[0][0].data).not.toHaveProperty('emailResetAllowed');
    });

    it.each([true, false])('admin reset with requirePasswordChange:%s → emailResetAllowed the same, and outstanding links die in the tx', async (flag) => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { password: 'easypass1', requirePasswordChange: flag });
      expect(mockPrisma.user.update.mock.calls[0][0].data).toMatchObject({ mustChangePassword: flag, emailResetAllowed: flag });
      expect(mockPrisma.passwordResetToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', usedAt: null }, data: { usedAt: expect.any(Date) } });
      expect(auditMeta()).toMatchObject({ emailResetAllowed: flag });
    });

    it('an edit WITHOUT a password never touches emailResetAllowed', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { name: 'Renamed', requirePasswordChange: false });
      expect(mockPrisma.user.update.mock.calls[0][0].data).not.toHaveProperty('emailResetAllowed');
    });

    it('list / detail select emailResetAllowed (read-only)', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      await service.list(clientAdmin);
      expect(mockPrisma.user.findMany.mock.calls[0][0].select.emailResetAllowed).toBe(true);
    });

    it('admin reset with requirePasswordChange:true → forced', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { password: 'easypass1', requirePasswordChange: true });
      expect(mockPrisma.user.update.mock.calls[0][0].data.mustChangePassword).toBe(true);
      expect(auditMeta()).toMatchObject({ passwordChangeRequired: true });
    });

    it('admin reset with the flag ABSENT → forced (default on)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      mockPrisma.user.update.mockResolvedValue(asm);
      await service.update(clientAdmin, 'u1', { password: 'easypass1' });
      expect(mockPrisma.user.update.mock.calls[0][0].data.mustChangePassword).toBe(true);
      expect(auditMeta()).toMatchObject({ passwordChangeRequired: true });
    });

    it.each([false, true])('requirePasswordChange:%s WITHOUT a password is ignored — never toggles the flag, no eviction', async (flag) => {
      mockPrisma.user.findFirst.mockResolvedValue({ ...asm, mustChangePassword: true });
      mockPrisma.user.update.mockResolvedValue({ ...asm, mustChangePassword: true });
      await service.update(clientAdmin, 'u1', { name: 'Renamed', requirePasswordChange: flag });
      const data = mockPrisma.user.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('mustChangePassword');
      expect(data).not.toHaveProperty('passwordHash');
      expect(mockAuth.invalidateAllSessions).not.toHaveBeenCalled();
      expect(mockPrisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(auditMeta()).not.toHaveProperty('passwordChangeRequired');
    });

    it.each([false, true])('an admin editing their OWN password with requirePasswordChange:%s is refused (400, nothing written)', async (flag) => {
      const me = { ...asm, id: 'ca1', role: 'CLIENT_ADMIN' };
      mockPrisma.user.findFirst.mockResolvedValue(me);
      await expect(
        service.update({ ...clientAdmin, sid: 'sid-mine' }, 'ca1', { password: 'my-own-new-pass', requirePasswordChange: flag }),
      ).rejects.toThrow('Use Change password to change your own password.');
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('list / detail select mustChangePassword (read-only) but never the hash or lockout fields', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      await service.list(clientAdmin);
      const select = mockPrisma.user.findMany.mock.calls[0][0].select;
      expect(select.mustChangePassword).toBe(true);
      for (const k of ['passwordHash', 'failedLoginAttempts', 'lockedUntil', 'sessionsInvalidBefore']) expect(select).not.toHaveProperty(k);
      mockPrisma.user.findFirst.mockResolvedValue(asm);
      await service.get(clientAdmin, 'u1');
      expect(mockPrisma.user.findFirst.mock.calls[0][0].select.mustChangePassword).toBe(true);
    });
  });

  // ── F8 — an un-assumed GIFSY_ADMIN has no tenant context → cannot create ────────
  describe('F8 — un-assumed GIFSY_ADMIN cannot create tenant data', () => {
    it('rejects create from an un-assumed GIFSY_ADMIN (400) and never touches the DB', async () => {
      await expect(
        service.create(owner, { phone: '9876543210', name: 'X', role: 'ASM' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('ALLOWS create from an ASSUMED GIFSY operator (working inside a tenant)', async () => {
      const assumed = { ...owner, assumed: true, clientId: 'kwality' } as any;
      mockPrisma.user.create.mockResolvedValue({ id: 'u1', clientId: 'kwality', role: 'ASM', vendorId: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
      await service.create(assumed, { phone: '9876543210', name: 'X', role: 'ASM' } as any);
      expect(mockPrisma.user.create).toHaveBeenCalled();
    });
  });
});
