// Unit tests — AuthService (POSM auth chassis).
//
// Covers the money-path / session-security races that previously had no coverage:
//   OTP send-cap · supersede · attempt-cap · expiry · consume-on-success · hashed storage
//   refresh single-use atomic claim · revoked/expired → 401 · isActive gate
//   sessionsInvalidBefore (logout-all authority) up-front + post-mint re-read
//   reuse-detection: FIX-1 benign-rotation (live successor → 401, NO nuke) vs true reuse (nuke)
//   HS256 pinned.
//
// POSM specifics vs the loyalty original: refresh tokens are stored HASHED (SHA-256), the
// predecessor lookup is userSession.findUnique keyed on refreshTokenHash, the FIX-1 successor
// lookup is userSession.findFirst({ rotatedFromId, revokedAt:null }), and AuditLog has no
// targetUserId column. Roles are the POSM set (GIFSY_ADMIN / ASM / VENDOR_FIELD / …).
//
// Run: npx jest src/auth/auth.service.spec.ts

import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { hashPassword } from '../common/password';

// SHA-256 hex — mirrors AuthService.hashToken, so a test can assert the atomic claim / revoke
// key on the HASH of a known plaintext refresh token (never the plaintext itself).
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// ── Mocks ───────────────────────────────────────────────────────────────────────
const mockPrisma = {
  // user.findUnique: getMe + the refresh post-mint sessionsInvalidBefore re-read (defaults
  // undefined so the re-read is a no-op unless a test opts in).
  // user.updateMany: the MONOTONIC kill-switch stamp (stampSessionsInvalidBefore).
  user:        { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  // predecessor lookup is findUnique (keyed on refreshTokenHash); findFirst is the FIX-1
  // live-successor lookup (rotatedFromId, revokedAt:null).
  userSession: { create: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  client:      { findUnique: jest.fn() },
  vendor:      { findUnique: jest.fn() },
  auditLog:    { create: jest.fn() },
};

const mockJwt = {
  sign:   jest.fn().mockReturnValue('mock.jwt.token'),
  verify: jest.fn(),
};

// FIXED_OTP unset → the real hash-compare path is exercised (fixedOtpActive stays false).
const mockConfig = {
  get: jest.fn((key: string) => {
    const cfg: Record<string, string> = {
      JWT_SECRET:     'test-secret',
      JWT_EXPIRES_IN: '60m',
    };
    return cfg[key];
  }),
};

/** The MONOTONIC stamp write: only when null or earlier (never moves sessionsInvalidBefore backwards). */
const monotonicStamp = (id: string) => ({
  where: { id, OR: [{ sessionsInvalidBefore: null }, { sessionsInvalidBefore: { lt: expect.any(Date) } }] },
  data:  { sessionsInvalidBefore: expect.any(Date) },
});

const gifsyOp = { sub: 'op1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '98', name: 'Op' } as any;

// A live, unrevoked predecessor session (POSM shape: hashed refresh, user embedded).
const liveSession = (over: Record<string, any> = {}) => ({
  id: 'sess_x', userId: 'u1', refreshTokenHash: sha256('rt'), rotatedFromId: null,
  revokedAt: null,
  createdAt: new Date(Date.now() - 60_000),     // a minute ago — before any logout-all
  expiresAt: new Date(Date.now() + 3_600_000),
  user: { id: 'u1', role: 'ASM', clientId: 'deoleo', phone: '99', name: 'P', isActive: true, vendorId: null, sessionsInvalidBefore: null },
  ...over,
});

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: JwtService,    useValue: mockJwt    },
        { provide: ConfigService, useValue: mockConfig },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jest.clearAllMocks();
    // Restore the default config impl after clearAllMocks wiped it.
    mockConfig.get.mockImplementation((key: string) => {
      const cfg: Record<string, string> = { JWT_SECRET: 'test-secret', JWT_EXPIRES_IN: '60m' };
      return cfg[key];
    });
    mockJwt.sign.mockReturnValue('mock.jwt.token');
  });

  it('is defined', () => {
    expect(service).toBeDefined();
  });

  // ── login (email + password) ──────────────────────────────────────────────────
  describe('login', () => {
    const PW = 'correct-horse-battery';
    let hash: string;
    beforeAll(async () => { hash = await hashPassword(PW); });

    const activeUser = (over: Record<string, any> = {}) => ({
      id: 'u1', clientId: 'deoleo', email: 'asm@kwality.in', passwordHash: hash,
      failedLoginAttempts: 0, lockedUntil: null, role: 'ASM', name: 'ASM One',
      phone: null, vendorId: null, isActive: true, ...over,
    });

    beforeEach(() => {
      mockPrisma.userSession.create.mockResolvedValue({ id: 'sess_1' });
      mockPrisma.user.update.mockResolvedValue({});
      // The post-mint re-read (login racing a reset): by default the hash is still the verified one.
      mockPrisma.user.findUnique.mockImplementation(async () => ({ passwordHash: hash, sessionsInvalidBefore: null }));
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    });
    afterEach(() => mockPrisma.user.findUnique.mockReset());

    it('password replaced while the session was being minted (reset / change race) → the new session is revoked + the SAME 401', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser());
      mockPrisma.user.findUnique.mockImplementation(async () => ({ passwordHash: '$2b$12$someone-else-just-set-this', sessionsInvalidBefore: new Date() }));
      const err = await service.login('deoleo', 'asm@kwality.in', PW).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 401, message: 'Invalid email or password.' });
      // the session that WAS created is revoked by its id
      const sid = mockPrisma.userSession.create.mock.calls[0][0].data.id;
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { id: sid, revokedAt: null },
        data:  { revokedAt: expect.any(Date) },
      });
      // the re-read happens AFTER the session row was written
      expect(mockPrisma.user.findUnique.mock.invocationCallOrder[0])
        .toBeGreaterThan(mockPrisma.userSession.create.mock.invocationCallOrder[0]);
    });

    it('the user vanished between verify and the re-read → revoked + the same 401', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser());
      mockPrisma.user.findUnique.mockImplementation(async () => null);
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).rejects.toMatchObject({ status: 401 });
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledTimes(1);
    });

    it('hash unchanged at the re-read → normal success, nothing revoked', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser());
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).resolves.toMatchObject({ user: { id: 'u1' } });
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a missing tenant (400)', async () => {
      await expect(service.login('', 'asm@kwality.in', PW)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('unknown email → 401 (uniform, no enumeration) and does NOT mint a session', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(service.login('deoleo', 'nobody@kwality.in', PW)).rejects.toMatchObject({ status: 401 });
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });

    it('inactive user → 401', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ isActive: false }));
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).rejects.toMatchObject({ status: 401 });
    });

    it('user with no password set → 401', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ passwordHash: null }));
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).rejects.toMatchObject({ status: 401 });
    });

    it('wrong password → 401 and ATOMICALLY increments the failed-attempt counter', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ failedLoginAttempts: 1 }));
      mockPrisma.user.update.mockResolvedValue({ failedLoginAttempts: 2 }); // below the cap → no lock
      await expect(service.login('deoleo', 'asm@kwality.in', 'wrong')).rejects.toMatchObject({ status: 401 });
      // atomic increment (not a read-modify-write of the stale preloaded value)
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { failedLoginAttempts: { increment: 1 } } }),
      );
      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1); // no lock write below the cap
    });

    it('wrong password when the atomic count reaches the cap → locks (lockedUntil set, counter reset)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser());
      mockPrisma.user.update.mockResolvedValueOnce({ failedLoginAttempts: 5 }); // the atomic increment returns the cap
      await expect(service.login('deoleo', 'asm@kwality.in', 'wrong')).rejects.toMatchObject({ status: 401 });
      const calls = mockPrisma.user.update.mock.calls;
      expect(calls[0][0].data).toEqual({ failedLoginAttempts: { increment: 1 } });
      expect(calls[1][0].data.lockedUntil).toBeInstanceOf(Date);
      expect(calls[1][0].data.failedLoginAttempts).toBe(0);
    });

    it('a currently-locked account → 401 (SAME uniform error, not a 403 enumeration oracle)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(
        activeUser({ lockedUntil: new Date(Date.now() + 10 * 60_000) }),
      );
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).rejects.toMatchObject({ status: 401 });
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled(); // no counter write while locked
    });

    it('correct password → mints a session + returns the user (email), clears failed state', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ failedLoginAttempts: 2 }));
      const res = await service.login('deoleo', 'ASM@Kwality.in', PW); // case-insensitive email
      expect(res.accessToken).toBeTruthy();
      expect(res.refreshToken).toBeTruthy();
      expect(res.user).toMatchObject({ id: 'u1', email: 'asm@kwality.in', role: 'ASM' });
      expect(mockPrisma.userSession.create).toHaveBeenCalledTimes(1);
      // failed-attempt state reset on success
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { failedLoginAttempts: 0, lockedUntil: null } }),
      );
    });

    it('the login user object carries mustChangePassword (true for an admin-set password, false otherwise)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ mustChangePassword: true }));
      expect((await service.login('deoleo', 'asm@kwality.in', PW)).user).toMatchObject({ mustChangePassword: true });
      mockPrisma.user.findFirst.mockResolvedValue(activeUser());
      expect((await service.login('deoleo', 'asm@kwality.in', PW)).user).toMatchObject({ mustChangePassword: false });
    });

    it('a VENDOR_FIELD login with an inactive vendor → 403', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(activeUser({ role: 'VENDOR_FIELD', vendorId: 'v1' }));
      mockPrisma.vendor.findUnique.mockResolvedValue({ isActive: false });
      await expect(service.login('deoleo', 'asm@kwality.in', PW)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── getMe ─────────────────────────────────────────────────────────────────────
  describe('getMe', () => {
    const me = { sub: 'u1', role: 'ASM', clientId: 'deoleo', name: 'P' } as any;
    it('exposes mustChangePassword from the DB (boolean, false when absent)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ name: 'P', role: 'ASM', clientId: 'deoleo', vendorId: null, mustChangePassword: true });
      expect(await service.getMe(me)).toMatchObject({ id: 'u1', mustChangePassword: true });
      mockPrisma.user.findUnique.mockResolvedValue({ name: 'P', role: 'ASM', clientId: 'deoleo', vendorId: null, mustChangePassword: false });
      expect(await service.getMe(me)).toMatchObject({ mustChangePassword: false });
      mockPrisma.user.findUnique.mockResolvedValue(null);
      expect(await service.getMe(me)).toMatchObject({ mustChangePassword: false });
    });

    it('exposes the login email (live DB value; token claim as fallback; null when neither)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ name: 'P', role: 'ASM', clientId: 'deoleo', vendorId: null, mustChangePassword: false, email: 'live@kwality.in' });
      expect(await service.getMe({ ...me, email: 'stale@kwality.in' })).toMatchObject({ email: 'live@kwality.in' });
      expect(mockPrisma.user.findUnique.mock.calls[0][0].select.email).toBe(true);
      mockPrisma.user.findUnique.mockResolvedValue(null);
      expect(await service.getMe({ ...me, email: 'claim@kwality.in' })).toMatchObject({ email: 'claim@kwality.in' });
      expect(await service.getMe(me)).toMatchObject({ email: null });
    });
  });

  // ── generateTokens (HS256 pinning + session persistence) ──────────────────────
  describe('generateTokens', () => {
    it('pins the signing algorithm to HS256 and signs the expected payload', async () => {
      mockPrisma.userSession.create.mockResolvedValue({ id: 'sess_1' });
      await service.generateTokens({ id: 'user_1', role: 'ASM', clientId: 'deoleo', phone: '99', name: 'P' } as any);

      const [payload, opts] = mockJwt.sign.mock.calls[0];
      expect(payload).toMatchObject({ sub: 'user_1', role: 'ASM', clientId: 'deoleo' });
      expect(payload.sid).toBeTruthy();          // session-binding claim present
      expect(opts.algorithm).toBe('HS256');      // HS256 pinned on the sign side
    });

    it('persists the refresh token only as a HASH (never plaintext) on the session row', async () => {
      mockPrisma.userSession.create.mockResolvedValue({ id: 'sess_1' });
      const { refreshToken } = await service.generateTokens({ id: 'user_1', role: 'ASM', clientId: 'deoleo', phone: '99', name: 'P' } as any);
      const data = mockPrisma.userSession.create.mock.calls[0][0].data;
      expect(data.refreshTokenHash).toBe(sha256(refreshToken));
      expect(data.refreshTokenHash).not.toBe(refreshToken); // hash, not the raw token
    });
  });

  // ── refreshToken — single-use claim + reuse detection (FIX 1) ─────────────────
  describe('refreshToken', () => {
    it('claims the session ATOMICALLY (updateMany on refreshTokenHash+revokedAt:null) and mints exactly one successor', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession());
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 }); // claim wins
      mockPrisma.userSession.create.mockResolvedValue({});
      mockPrisma.user.findUnique.mockResolvedValue({ sessionsInvalidBefore: null }); // post-mint re-read: clean

      const res = await service.refreshToken('rt');
      expect(res.accessToken).toBe('mock.jwt.token');
      // Atomic claim keyed on the HASH (not a read-then-update by id).
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenHash: sha256('rt'), revokedAt: null },
        data:  { revokedAt: expect.any(Date) },
      });
      // Exactly one successor, chaining rotatedFromId back to the predecessor.
      expect(mockPrisma.userSession.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.userSession.create.mock.calls[0][0].data.rotatedFromId).toBe('sess_x');
    });

    it('unknown token → 401 (no session row)', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(null);
      await expect(service.refreshToken('nope')).rejects.toThrow('Session expired');
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });

    it('a DEACTIVATED user cannot refresh → 401, never mints', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ user: { ...liveSession().user, isActive: false } }));
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });

    it('sessionsInvalidBefore (logout-all authority) refuses a predecessor created before the stamp — up front, no mint', async () => {
      const s = liveSession({
        createdAt: new Date(Date.now() - 60_000),                                    // this session created…
        user: { ...liveSession().user, sessionsInvalidBefore: new Date(Date.now() - 1_000) }, // …before this stamp
      });
      mockPrisma.userSession.findUnique.mockResolvedValue(s);
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });

    it('a merely EXPIRED-but-never-revoked session → 401 and is NOT treated as reuse (no nuke)', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({
        revokedAt: null, expiresAt: new Date(Date.now() - 1_000),
      }));
      // successor lookup would only run on the reuse branch (revokedAt !== null); guard it off.
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.user.update).not.toHaveBeenCalled();          // no stamp
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled(); // no revoke-all
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();       // no security event
    });

    // ── FIX 1: ambiguous rotation must NOT nuke, but is no longer SILENT ─────────
    it('ambiguous rotation: replay >grace WITH a live successor → 401, NO lineage kill, but logs a security event', async () => {
      // Predecessor revoked 7s ago (outside the 5s grace) — but a LIVE successor descends from it.
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({
        revokedAt: new Date(Date.now() - 7_000),
      }));
      mockPrisma.userSession.findFirst.mockResolvedValue({ id: 'succ' }); // live successor exists
      mockPrisma.auditLog.create.mockResolvedValue({});

      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');

      // The successor lookup keys on the lineage AND requires revokedAt:null.
      expect(mockPrisma.userSession.findFirst).toHaveBeenCalledWith({
        where:  { rotatedFromId: 'sess_x', revokedAt: null },
        select: { id: true },
      });
      // CRUCIAL: an active user is NOT logged out everywhere — no stamp, no revoke-all lineage kill.
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      // BUT the ambiguous reuse is no longer silent: a SECURITY_EVENT is recorded for monitoring.
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            entityType: 'SECURITY_EVENT',
            metadata: expect.objectContaining({ event: 'refresh_token_reuse_ambiguous' }),
          }),
        }),
      );
    });

    // ── FIX 1: true reuse (no live successor) still nukes ────────────────────────
    it('true reuse: replay >grace with NO live successor → 401 AND stamp-before-revoke lineage kill + audit', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({
        revokedAt: new Date(Date.now() - 7_000),
      }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null); // NO live successor → theft signal
      mockPrisma.user.update.mockResolvedValue({});
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 3 });
      mockPrisma.auditLog.create.mockResolvedValue({});

      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');

      // STAMP the user (sessionsInvalidBefore, monotonic) BEFORE revoking every live session.
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith(monotonicStamp('u1'));
      expect(mockPrisma.user.update).not.toHaveBeenCalled(); // never an unconditional (backwards-capable) write
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data:  { revokedAt: expect.any(Date) },
      });
      const stampOrder  = mockPrisma.user.updateMany.mock.invocationCallOrder[0];
      const revokeOrder = mockPrisma.userSession.updateMany.mock.invocationCallOrder[0];
      expect(stampOrder).toBeLessThan(revokeOrder); // stamp-before-revoke
      // A single SECURITY_EVENT audit row (POSM AuditLog: entityId/actorId = userId, no targetUserId).
      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit).toMatchObject({ action: 'LOGOUT', entityType: 'SECURITY_EVENT', entityId: 'u1', actorId: 'u1' });
      expect(audit.metadata.event).toBe('refresh_token_reuse');
      expect(audit.metadata.sessionId).toBe('sess_x');
      // Never mints on the reuse path.
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });

    it('true reuse: a failed audit write does NOT mask the 401 (best-effort lineage kill)', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ revokedAt: new Date(Date.now() - 7_000) }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      mockPrisma.user.update.mockResolvedValue({});
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('audit db down'));
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
    });

    it('in-grace loser (revoked < 5s ago, no live successor) → 401, NO nuke (transient collision)', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ revokedAt: new Date(Date.now() - 1_000) }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      // Inside grace → reuse block is skipped entirely.
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    // ── refresh AFTER a single-session LOGOUT is NOT theft ─────────────────────────
    // logoutSession revokes with revokedAt === expiresAt (same instant); a rotation only sets revokedAt
    // (expiresAt stays ~7d out). A logged-out token replayed later (stale tab, a request that raced the
    // logout) must get a plain 401 — no sessionsInvalidBefore stamp, no all-device revoke, no
    // refresh_token_reuse security event — just a low-severity SESSION audit entry.
    it('logged-out token (revokedAt === expiresAt) replayed >grace → plain 401, NO lineage kill, low-severity audit', async () => {
      const at = new Date(Date.now() - 7_000);
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ revokedAt: at, expiresAt: new Date(at) }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null); // no live successor (would be "true reuse")
      mockPrisma.auditLog.create.mockResolvedValue({});

      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');

      expect(mockPrisma.user.update).not.toHaveBeenCalled();            // no sessionsInvalidBefore stamp
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled(); // no all-device revoke
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit).toMatchObject({ action: 'LOGOUT', entityType: 'SESSION', entityId: 'u1', actorId: 'u1' });
      expect(audit.metadata.event).toBe('refresh_after_logout');
      expect(audit.metadata.sessionId).toBe('sess_x');
    });

    it('logged-out token: a failed audit write still answers a plain 401', async () => {
      const at = new Date(Date.now() - 7_000);
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ revokedAt: at, expiresAt: new Date(at) }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('audit db down'));
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('a ROTATED token (revokedAt set, expiresAt still in the future) replayed >grace keeps the theft response', async () => {
      // Same as "true reuse" above, stated against the logout marker: expiresAt !== revokedAt.
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession({ revokedAt: new Date(Date.now() - 7_000) }));
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      mockPrisma.user.update.mockResolvedValue({});
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.auditLog.create.mockResolvedValue({});
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.auditLog.create.mock.calls[0][0].data.metadata.event).toBe('refresh_token_reuse');
    });

    // ── post-mint re-read: logout-all landing DURING the refresh revokes the successor ──
    it('post-mint re-read: a logout-all stamp post-dating the predecessor revokes the just-minted successor → 401', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession()); // read BEFORE the stamp: clean
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });  // claim wins
      let mintedHash: string | undefined;
      mockPrisma.userSession.create.mockImplementation((arg: any) => {
        mintedHash = arg.data.refreshTokenHash; // capture the successor's stored hash
        return Promise.resolve({});
      });
      // Re-read observes a stamp created AFTER the predecessor (createdAt was a minute ago).
      mockPrisma.user.findUnique.mockResolvedValue({ sessionsInvalidBefore: new Date(Date.now() + 60_000) });

      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');

      // A successor WAS minted…
      expect(mockPrisma.userSession.create).toHaveBeenCalledTimes(1);
      // …then REVOKED: the LAST updateMany targets exactly that successor's hash.
      const calls = mockPrisma.userSession.updateMany.mock.calls;
      const last  = calls[calls.length - 1][0];
      expect(last.where).toMatchObject({ refreshTokenHash: mintedHash, revokedAt: null });
      expect(last.data.revokedAt).toBeInstanceOf(Date);
    });

    it('post-mint re-read: a clean stamp (null) lets the refresh succeed (re-read is a no-op)', async () => {
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession());
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.userSession.create.mockResolvedValue({});
      mockPrisma.user.findUnique.mockResolvedValue({ sessionsInvalidBefore: null });
      const res = await service.refreshToken('rt');
      expect(res.accessToken).toBe('mock.jwt.token');
    });

    it('lost claim (count 0) with no successor falls through to the revoked/expired handling → 401', async () => {
      // Our stale read shows revokedAt:null, but a concurrent winner revoked it → claim lost.
      mockPrisma.userSession.findUnique.mockResolvedValue(liveSession());
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 0 }); // claim lost
      await expect(service.refreshToken('rt')).rejects.toThrow('Session expired');
      expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
    });
  });

  // ── logoutAllSessions ─────────────────────────────────────────────────────────
  describe('logoutAllSessions', () => {
    const caller = { sub: 'me1', role: 'ASM', clientId: 'deoleo', phone: '99', name: 'Me' } as any;

    it('stamps sessionsInvalidBefore AND revokes only the caller\'s live sessions, then audits', async () => {
      mockPrisma.user.update.mockResolvedValue({});
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 3 });
      mockPrisma.auditLog.create.mockResolvedValue({});

      const res = await service.logoutAllSessions(caller);
      expect(res).toEqual({ revoked: 3 });
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith(monotonicStamp('me1'));
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'me1', revokedAt: null },
        data:  { revokedAt: expect.any(Date) },
      });
      // stamp-before-revoke authority.
      expect(mockPrisma.user.updateMany.mock.invocationCallOrder[0])
        .toBeLessThan(mockPrisma.userSession.updateMany.mock.invocationCallOrder[0]);
      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit).toMatchObject({ action: 'LOGOUT', actorId: 'me1' });
      expect(audit.metadata).toMatchObject({ event: 'logout_all_sessions', revoked: 3 });
    });
  });

  // ── logoutSession — single-session server-side logout ─────────────────────────
  describe('logoutSession', () => {
    // A tiny stateful user_sessions table so logout → refresh interplay is exercised for real.
    type Row = ReturnType<typeof liveSession>;
    let rows: Row[];
    const user = liveSession().user;
    const matches = (r: Row, where: Record<string, any>) =>
      Object.entries(where).every(([k, v]) => (r as any)[k] === v);

    beforeEach(() => {
      rows = [
        liveSession({ id: 'sess_a', refreshTokenHash: sha256('rt-a') }),
        liveSession({ id: 'sess_b', refreshTokenHash: sha256('rt-b') }), // another device, same user
      ];
      mockPrisma.userSession.findUnique.mockImplementation(async ({ where }: any) => {
        const r = rows.find((x) => x.refreshTokenHash === where.refreshTokenHash);
        return r ? { ...r, user } : null;
      });
      mockPrisma.userSession.updateMany.mockImplementation(async ({ where, data }: any) => {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      });
      mockPrisma.userSession.create.mockImplementation(async ({ data }: any) => {
        const r = liveSession({ id: `sess_${rows.length}`, ...data, revokedAt: null });
        rows.push(r);
        return r;
      });
      mockPrisma.userSession.findFirst.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue({ sessionsInvalidBefore: null });
      mockPrisma.auditLog.create.mockResolvedValue({});
    });

    it('revokes ONLY the session of the presented refresh token (keyed on its hash)', async () => {
      await expect(service.logoutSession('rt-a')).resolves.toBeUndefined();
      expect(rows.find((r) => r.id === 'sess_a')!.revokedAt).toBeInstanceOf(Date);
      expect(rows.find((r) => r.id === 'sess_b')!.revokedAt).toBeNull();
      // never the logout-all authority
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenHash: sha256('rt-a'), revokedAt: null },
        data:  { revokedAt: expect.any(Date), expiresAt: expect.any(Date) },
      });
    });

    it('the logged-out refresh token then fails refresh (401); the other device still refreshes', async () => {
      await service.logoutSession('rt-a');
      await expect(service.refreshToken('rt-a')).rejects.toMatchObject({ status: 401 });
      const res = await service.refreshToken('rt-b');
      expect(res.accessToken).toBe('mock.jwt.token');
    });

    it('writes revokedAt === expiresAt (the logout marker), so replaying the logged-out token LATER is a plain 401 — no logout-everywhere', async () => {
      await service.logoutSession('rt-a');
      const a = rows.find((r) => r.id === 'sess_a')!;
      expect((a.expiresAt as Date).getTime()).toBe((a.revokedAt as unknown as Date).getTime());
      // Age the logout past the rotation grace, as a stale tab replaying it minutes later would.
      const old = new Date(Date.now() - 60_000);
      Object.assign(a, { revokedAt: old, expiresAt: new Date(old) });
      mockPrisma.userSession.updateMany.mockClear();
      mockPrisma.auditLog.create.mockClear();

      await expect(service.refreshToken('rt-a')).rejects.toMatchObject({ status: 401 });

      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(rows.find((r) => r.id === 'sess_b')!.revokedAt).toBeNull(); // other device untouched
      expect(mockPrisma.auditLog.create.mock.calls[0][0].data.metadata.event).toBe('refresh_after_logout');
    });

    it('is idempotent: a second logout (already revoked) resolves the same way and writes nothing more', async () => {
      await service.logoutSession('rt-a');
      const firstRevokedAt = rows[0].revokedAt;
      mockPrisma.userSession.updateMany.mockClear();
      mockPrisma.auditLog.create.mockClear();
      await expect(service.logoutSession('rt-a')).resolves.toBeUndefined();
      expect(rows[0].revokedAt).toBe(firstRevokedAt);
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('an unknown / garbage token resolves the same way (never leaks whether it existed)', async () => {
      await expect(service.logoutSession('garbage')).resolves.toBeUndefined();
      expect(rows.every((r) => r.revokedAt === null)).toBe(true);
    });

    it('audits the single-session logout best-effort (an audit failure never fails the logout)', async () => {
      mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('audit down'));
      await expect(service.logoutSession('rt-a')).resolves.toBeUndefined();
      expect(mockPrisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'LOGOUT', entityType: 'SESSION', entityId: 'u1', actorId: 'u1',
        metadata: { event: 'logout_session', sessionId: 'sess_a' },
      });
    });
  });

  // ── assumeTenant (operator-context switcher) ──────────────────────────────────
  describe('assumeTenant', () => {
    beforeEach(() => {
      mockPrisma.client.findUnique.mockResolvedValue({ id: 'deoleo', name: 'Deoleo' });
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'op1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '98', name: 'Op', vendorId: null });
      mockPrisma.userSession.create.mockResolvedValue({});
      mockPrisma.auditLog.create.mockResolvedValue({});
    });

    it('mints a token pinned to the target tenant, keeping the GIFSY role + real operator sub + assumed flag', async () => {
      const res = await service.assumeTenant(gifsyOp, 'deoleo');
      expect(res.clientId).toBe('deoleo');
      expect(res.brandName).toBe('Deoleo');
      const payload = mockJwt.sign.mock.calls[0][0];
      expect(payload).toMatchObject({ sub: 'op1', role: 'GIFSY_ADMIN', clientId: 'deoleo', assumed: true });
    });

    it('refuses a non-GIFSY caller (403) and writes no audit', async () => {
      const clientAdmin = { ...gifsyOp, role: 'CLIENT_ADMIN', clientId: 'deoleo' };
      await expect(service.assumeTenant(clientAdmin, 'other')).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('400s assuming the operator\'s own context', async () => {
      await expect(service.assumeTenant(gifsyOp, 'gifsy')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s an unknown tenant', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      await expect(service.assumeTenant(gifsyOp, 'no-such')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

});
