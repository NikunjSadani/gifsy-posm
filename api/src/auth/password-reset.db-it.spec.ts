import { config } from 'dotenv';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { PasswordService, RESET_LINK_INVALID } from './password.service';
import { comparePassword, hashPassword } from '../common/password';

config({ path: join(__dirname, '..', '..', '.env'), quiet: true } as never);

/**
 * DB-GATED integration test (real local Postgres) for the forgot-password flow's race + revocation
 * guarantees — the things a mock can't prove:
 *  - the forgot-password USER-ROW LOCK: while another transaction holds the row, two forgot requests
 *    wait (no token written), then serialise → exactly ONE live link, ONE email;
 *  - two CONCURRENT confirms of one link: exactly one wins (user-row lock + guarded `usedAt IS NULL`),
 *    the loser gets the generic error, the winner's password is the stored one;
 *  - every session is revoked + stamped; change-password re-issues ONE fresh session INSIDE its
 *    transaction, so an admin eviction queued behind it revokes that session too;
 *  - the kill-switch stamp never moves backwards; reset links cascade-delete with their user.
 * Creates a throw-away `zz-pwreset-*` user in the `kwality` tenant and deletes it afterwards.
 *
 * Skipped in the normal gate. To run (LOCAL dev DB only — needs the `kwality` tenant, e.g. posm_dev):
 *   1. DATABASE_URL — taken from api/.env (dotenv, below) or the environment, e.g. in PowerShell:
 *        $env:DATABASE_URL='postgresql://postgres@localhost:5433/posm_dev'
 *   2. from api/:
 *        npx jest --no-coverage --maxWorkers=1 src/auth/password-reset.db-it.spec.ts --globals '{"PASSWORD_DB_IT":true}'
 *      (or, where quoting JSON is awkward, set $env:PASSWORD_DB_IT='1' and drop --globals).
 * The schema must be migrated (`npx prisma migrate deploy`) and the client generated (`npx prisma generate`).
 */
const enabled =
  (globalThis as { PASSWORD_DB_IT?: boolean }).PASSWORD_DB_IT === true || process.env.PASSWORD_DB_IT === '1';
const run = process.env.DATABASE_URL && enabled ? describe : describe.skip;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

run('forgot / reset / change password on real Postgres', () => {
  // Built in beforeAll, NOT at describe time: a describe.skip body still runs, and a PrismaService made
  // there (never disconnected — afterAll is skipped) kept the Jest worker alive ("did not exit").
  let pool: Pool;
  let prisma: PrismaService;
  let auth: AuthService;
  let svc: PasswordService;
  const cfg: Record<string, string> = { APP_PUBLIC_URL: 'http://localhost:3000', NODE_ENV: 'test' };
  const configSvc = { get: (k: string) => cfg[k] } as never;
  const sent: string[] = [];
  const email = `zz-pwreset-${Date.now()}@kwality.in`;
  let userId = '';
  let clientId = '';

  const cleanup = async () => {
    if (!userId) return;
    await prisma.passwordResetToken.deleteMany({ where: { userId } });
    await prisma.userSession.deleteMany({ where: { userId } });
    await prisma.auditLog.deleteMany({ where: { entityId: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  };
  const tokenFromLastMail = () => decodeURIComponent(/token=([A-Za-z0-9_-]+)/.exec(sent[sent.length - 1])![1]);
  const addSession = (id: string) =>
    prisma.userSession.create({
      data: { id, userId, refreshTokenHash: `${id}-${Date.now()}`, expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(Date.now() - 3_600_000) },
    });

  beforeAll(async () => {
    // Our OWN pg Pool (ended in afterAll): PrismaService builds an internal Pool that `$disconnect()`
    // does not end (the adapter doesn't own it), and its idle clients kept Jest from exiting.
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) }) as unknown as PrismaService;
    auth = new AuthService(prisma, { sign: () => 'jwt' } as never, configSvc);
    svc = new PasswordService(prisma, auth, { sendEmail: async ({ html }: { html: string }) => { sent.push(html); } } as never, configSvc);
    svc.minResponseMs = 0;
    clientId = (await prisma.client.findUnique({ where: { slug: 'kwality' }, select: { id: true } }))!.id;
    const u = await prisma.user.create({
      data: { clientId, email, name: 'ZZ Reset', role: 'ASM', passwordHash: await hashPassword('initial-pass-1'), mustChangePassword: true, failedLoginAttempts: 3 },
    });
    userId = u.id;
  });
  afterAll(async () => {
    if (!prisma) return;
    await cleanup();
    await prisma.$disconnect();
    await pool.end();
  });

  it('concurrent double-confirm: exactly one wins; sessions revoked; flags cleared', async () => {
    await addSession(`zzs-a-${userId}`);
    await addSession(`zzs-b-${userId}`);
    await svc.requestReset(clientId, email);
    const token = tokenFromLastMail();
    const results = await Promise.allSettled([svc.resetPassword(token, 'racer-AAAA-1'), svc.resetPassword(token, 'racer-BBBB-2')]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason.message).toBe(RESET_LINK_INVALID);
    const winner = results[0].status === 'fulfilled' ? 'racer-AAAA-1' : 'racer-BBBB-2';
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(await comparePassword(winner, u.passwordHash!)).toBe(true);
    expect(u).toMatchObject({ mustChangePassword: false, failedLoginAttempts: 0, lockedUntil: null });
    expect(u.sessionsInvalidBefore).toBeInstanceOf(Date);
    const live = await prisma.userSession.count({ where: { userId, revokedAt: null } });
    expect(live).toBe(0);
    expect(await prisma.auditLog.count({ where: { entityId: userId, metadata: { path: ['event'], equals: 'password_reset_via_email' } } })).toBe(1);
  });

  it('change-password revokes EVERY old session (the caller’s too) and re-issues ONE fresh session past the stamp', async () => {
    const u0 = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const winner = (await comparePassword('racer-AAAA-1', u0.passwordHash!)) ? 'racer-AAAA-1' : 'racer-BBBB-2';
    const me = await addSession(`zzs-me-${userId}`);
    await addSession(`zzs-other-${userId}`);
    const res = await svc.changePassword({ sub: userId, role: 'ASM', clientId, name: 'ZZ', sid: me.id }, winner, 'final-pass-3');
    expect(res).toMatchObject({ ok: true, accessToken: 'jwt', refreshToken: expect.any(String) });
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect((await prisma.userSession.findUniqueOrThrow({ where: { id: me.id } })).revokedAt).toBeInstanceOf(Date);
    expect((await prisma.userSession.findUniqueOrThrow({ where: { id: `zzs-other-${userId}` } })).revokedAt).toBeInstanceOf(Date);
    const live = await prisma.userSession.findMany({ where: { userId, revokedAt: null } });
    expect(live).toHaveLength(1);
    expect(live[0].createdAt.getTime()).toBeGreaterThan(u.sessionsInvalidBefore!.getTime()); // JwtStrategy keeps it
  });

  it('change-password against a hash replaced concurrently → 409, the other write is NOT undone', async () => {
    const before = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const real = prisma.user.findUnique.bind(prisma.user);
    const adminHash = await hashPassword('admin-set-pass-7');
    const spy = jest.spyOn(prisma.user, 'findUnique').mockImplementationOnce((async (args: never) => {
      const snap = await real(args);
      await prisma.user.update({ where: { id: userId }, data: { passwordHash: adminHash } }); // lands after our read
      return snap;
    }) as never);
    await expect(
      svc.changePassword({ sub: userId, role: 'ASM', clientId, name: 'ZZ', sid: 'any' }, 'final-pass-3', 'never-applied-4'),
    ).rejects.toMatchObject({ status: 409 });
    spy.mockRestore();
    const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(after.passwordHash).toBe(adminHash);
    expect(before.passwordHash).not.toBe(adminHash);
  });

  it('two CONCURRENT forgot requests → exactly one live link (row lock), one email', async () => {
    await prisma.passwordResetToken.deleteMany({ where: { userId } });
    const sentBefore = sent.length;
    await Promise.all([svc.requestReset(clientId, email), svc.requestReset(clientId, email)]);
    expect(sent.length - sentBefore).toBe(1);
    expect(await prisma.passwordResetToken.count({ where: { userId, usedAt: null } })).toBe(1);
    const row = await prisma.passwordResetToken.findFirstOrThrow({ where: { userId, usedAt: null } });
    expect(row.sentToEmail).toBe(email);
  });

  it('the forgot transaction really takes the USER-ROW LOCK: requests wait while another tx holds it, then serialise to ONE link', async () => {
    await prisma.passwordResetToken.deleteMany({ where: { userId } });
    const sentBefore = sent.length;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Transaction A holds `FOR UPDATE` on the user row until we release it.
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 20_000 });
    await isLocked;
    const both = Promise.all([svc.requestReset(clientId, email), svc.requestReset(clientId, email)]);
    await pause(800);
    // Both forgot transactions are parked on the lock — nothing written yet.
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    release();
    await holder;
    await both;
    expect(sent.length - sentBefore).toBe(1);
    expect(await prisma.passwordResetToken.count({ where: { userId, usedAt: null } })).toBe(1);
  });

  it('a confirm also waits on the USER-ROW lock (locked before the token claim), then wins once', async () => {
    const token = tokenFromLastMail();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 20_000 });
    await isLocked;
    const confirms = Promise.allSettled([svc.resetPassword(token, 'locked-race-C-3'), svc.resetPassword(token, 'locked-race-D-4')]);
    await pause(800);
    // Neither confirm has claimed the token while the user row is held by someone else.
    expect((await prisma.passwordResetToken.findFirstOrThrow({ where: { userId, usedAt: null } })).id).toBeTruthy();
    release();
    await holder;
    const results = await confirms;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.message).toBe(RESET_LINK_INVALID);
    const winner = results[0].status === 'fulfilled' ? 'locked-race-C-3' : 'locked-race-D-4';
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(await comparePassword(winner, u.passwordHash!)).toBe(true);
    // Leave a known password for the tests below.
    await prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword('db-it-known-5') } });
  });

  it('an admin eviction queued BEHIND a change-password (waiting on the row lock) revokes the re-issued session too', async () => {
    const me = await addSession(`zzs-evict-${userId}`);
    let adminDone: Promise<unknown> | null = null;
    // Start the admin transaction the moment the change transaction has taken the row lock.
    const realStamp = auth.stampSessionsInvalidBefore.bind(auth);
    const spy = jest.spyOn(auth, 'stampSessionsInvalidBefore').mockImplementationOnce(async (id, stamp, tx) => {
      adminDone = prisma.$transaction(async (atx) => {
        await atx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`; // waits for the change tx
        await auth.invalidateAllSessions(userId, atx, new Date()); // stamp taken AFTER the lock
      });
      await pause(200); // the admin tx is now parked on our lock
      return realStamp(id, stamp, tx);
    });
    const res = await svc.changePassword({ sub: userId, role: 'ASM', clientId, name: 'ZZ', sid: me.id }, 'db-it-known-5', 'db-it-after-6');
    await adminDone;
    spy.mockRestore();
    const live = await prisma.userSession.count({ where: { userId, revokedAt: null } });
    expect(res.ok).toBe(true);
    expect(live).toBe(0); // the re-issued session committed with the change, so the admin tx revoked it
  });

  it('emailResetAllowed=false (decision 8): no link is issued, and a link issued earlier no longer works', async () => {
    await prisma.passwordResetToken.deleteMany({ where: { userId } });
    await svc.requestReset(clientId, email); // issued while reset emails were still allowed
    const earlier = tokenFromLastMail();
    await prisma.user.update({ where: { id: userId }, data: { emailResetAllowed: false } });
    try {
      await prisma.passwordResetToken.updateMany({ where: { userId }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } }); // past the 5-min rule
      const sentBefore = sent.length;
      await svc.requestReset(clientId, email);
      expect(sent.length).toBe(sentBefore);
      expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1); // nothing new
      const before = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash;
      await expect(svc.resetPassword(earlier, 'never-applied-8')).rejects.toThrow(RESET_LINK_INVALID);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash).toBe(before);
    } finally {
      await prisma.user.update({ where: { id: userId }, data: { emailResetAllowed: true } });
    }
  });

  it('the kill-switch stamp never moves backwards on a real row (GREATEST semantics)', async () => {
    const later = new Date(Date.now() + 10 * 60_000);
    await prisma.user.update({ where: { id: userId }, data: { sessionsInvalidBefore: later } });
    await prisma.$transaction((tx) => auth.invalidateAllSessions(userId, tx, new Date()));
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(u.sessionsInvalidBefore!.getTime()).toBe(later.getTime());
    await prisma.user.update({ where: { id: userId }, data: { sessionsInvalidBefore: null } });
  });

  it('a link mailed before an email change no longer works (sentToEmail ≠ current email)', async () => {
    const token = tokenFromLastMail();
    await prisma.user.update({ where: { id: userId }, data: { email: `moved-${email}` } });
    try {
      await expect(svc.resetPassword(token, 'should-not-apply-5')).rejects.toThrow(RESET_LINK_INVALID);
    } finally {
      await prisma.user.update({ where: { id: userId }, data: { email } });
    }
  });

  it('reset tokens cascade-delete with their user (FK ON DELETE CASCADE)', async () => {
    const tmp = await prisma.user.create({ data: { clientId, email: `zz-cascade-${Date.now()}@kwality.in`, name: 'ZZ Cascade', role: 'ASM' } });
    await prisma.passwordResetToken.create({
      data: { userId: tmp.id, tokenHash: `zz-cascade-${tmp.id}`, sentToEmail: tmp.email!, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    await prisma.user.delete({ where: { id: tmp.id } });
    expect(await prisma.passwordResetToken.count({ where: { userId: tmp.id } })).toBe(0);
  });
});
