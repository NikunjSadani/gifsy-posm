import {
  Injectable, UnauthorizedException, BadRequestException,
  Logger, ForbiddenException, NotFoundException,
  HttpException, HttpStatus,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, User } from '@prisma/client';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  comparePassword,
  normalizeEmail,
  DUMMY_PASSWORD_HASH,
  MAX_LOGIN_ATTEMPTS,
  LOGIN_LOCKOUT_MINUTES,
} from '../common/password';
import { SESSION_TTL_DAYS, ACCESS_TTL } from './auth.constants';
import * as crypto from 'crypto';

/**
 * Idempotent-rotation grace window (ms). A refresh token that has JUST been rotated by a
 * concurrent tab is treated as a benign concurrent refresh (→ 401 + must retry) rather than
 * theft while within this window; outside it, replay of an already-revoked token trips
 * reuse detection. Kept short so the reuse-detection window stays tight.
 */
const ROTATION_GRACE_MS = 5_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma:  PrismaService,
    private readonly jwt:     JwtService,
    private readonly config:  ConfigService,
  ) {}

  // ── Current user ──────────────────────────────────────────────────────────────

  /**
   * GET /v1/auth/me — the POSM-minimal identity ({id,name,role,email,clientId,vendorId?,mustChangePassword}).
   * Allowed while a password change is pending (the FE reads `mustChangePassword` to route the user to
   * the forced change-password screen).
   */
  async getMe(user: JwtPayload) {
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { name: true, role: true, clientId: true, vendorId: true, mustChangePassword: true, email: true },
    });
    return {
      id: user.sub,
      name: dbUser?.name ?? user.name,
      role: dbUser?.role ?? user.role,
      // The login email (live DB value) — e.g. shown on the change-password screen.
      email: dbUser?.email ?? user.email ?? null,
      clientId: user.clientId,
      vendorId: dbUser?.vendorId ?? user.vendorId ?? null,
      assumed: user.assumed ?? false,
      mustChangePassword: dbUser?.mustChangePassword === true,
    };
  }

  // ── Login (email + password) ──────────────────────────────────────────────────

  /**
   * Email + password login (replaced phone + OTP, owner decision 2026-10-01). Resolves the ACTIVE
   * user by `(clientId, email)`, enforces a brute-force lockout, verifies the bcrypt hash, then
   * mints the SAME rolling session the rest of the app uses. The error is intentionally IDENTICAL
   * for unknown-email / no-password-set / wrong-password so a caller cannot enumerate accounts.
   */
  async login(
    clientId: string,
    email: string,
    password: string,
  ): Promise<{ accessToken: string; refreshToken: string; user: Partial<User> }> {
    // A login is ALWAYS tenant-scoped (defense in depth; the DTO also requires it).
    if (!clientId) {
      throw new BadRequestException('A tenant is required to log in.');
    }
    if (!email || !password) {
      throw new UnauthorizedException('Invalid email or password.');
    }
    const normEmail = normalizeEmail(email);
    const invalid = new UnauthorizedException('Invalid email or password.');

    const user = await this.prisma.user.findFirst({
      where: { clientId, email: normEmail },
    });

    // Timing-equalisation: ALWAYS run a bcrypt compare (against a dummy hash when there is no
    // account / no password set) so response time doesn't reveal whether the email exists.
    const ok = await comparePassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);

    // Uniform failure for missing account / inactive / no password set — no enumeration signal.
    if (!user || !user.isActive || !user.passwordHash) {
      throw invalid;
    }

    // Brute-force lockout: a locked account is refused until the window elapses. We return the
    // SAME uniform 401 as any other failure (NOT a distinct 403/message) so the lockout state is
    // not an account-enumeration oracle — an attacker can't tell a locked real account from a
    // non-existent one. (The lock still blocks guessing; an admin password reset clears it.)
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw invalid;
    }

    if (!ok) {
      // ATOMIC increment (closes the read-modify-write race where a concurrent burst of wrong
      // passwords all read the same stale count and lose increments, defeating the lock). Decide
      // the lock from the value the DB returns; a second small write sets the lock window.
      const bumped = await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: { increment: 1 } },
        select: { failedLoginAttempts: true },
      });
      if (bumped.failedLoginAttempts >= MAX_LOGIN_ATTEMPTS) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: { failedLoginAttempts: 0, lockedUntil: new Date(Date.now() + LOGIN_LOCKOUT_MINUTES * 60 * 1000) },
        });
      }
      throw invalid;
    }

    // VENDOR login gate — a vendor login is blocked when its Vendor entity is inactive.
    await this.assertVendorLoginAllowed(user);

    // Success — clear any failed-attempt/lock state, then mint the rolling session.
    if (user.failedLoginAttempts !== 0 || user.lockedUntil) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: 0, lockedUntil: null },
      });
    }

    const { accessToken, refreshToken, sid } = await this.mintSession(user);
    const tokens = { accessToken, refreshToken };

    // Login racing a reset / change / admin reset (final audit 2026-12-29): the password we verified may
    // have been replaced while we were minting, and that transaction's revoke could have run before our
    // session row existed. Re-read the hash: if it changed since it was verified, kill the session we just
    // made and answer the SAME 401 as a wrong password (no information leak).
    const after = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { passwordHash: true, sessionsInvalidBefore: true },
    });
    if (!after || after.passwordHash !== user.passwordHash) {
      await this.prisma.userSession.updateMany({
        where: { id: sid, revokedAt: null },
        data:  { revokedAt: new Date() },
      });
      this.logger.warn(`User ${user.id}: password changed during login — the new session was revoked`);
      throw invalid;
    }
    this.logger.log(`User ${user.id} (${user.role}) logged in — client: ${clientId}`);

    return {
      ...tokens,
      // mustChangePassword: an admin set this password → the FE routes straight to the forced
      // change-password screen (the API also refuses every other route until it is changed).
      user: {
        id: user.id, name: user.name, role: user.role, email: user.email,
        mustChangePassword: user.mustChangePassword === true,
      },
    };
  }


  // ── Generate JWT + Refresh token ─────────────────────────────────────────────

  /**
   * Mint an access + refresh token and persist a session row. The refresh token is returned
   * to the client in PLAINTEXT but stored only as a SHA-256 hash (UserSession.refreshTokenHash),
   * so a DB read cannot recover a usable refresh token.
   *
   * `opts.clientIdOverride` / `opts.assumed` support the operator-context (assume-tenant) flow.
   */
  async generateTokens(
    user: User,
    opts?: { clientIdOverride?: string; assumed?: boolean; expiresIn?: string; rotatedFromId?: string },
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { accessToken, refreshToken } = await this.mintSession(user, opts);
    return { accessToken, refreshToken };
  }

  /**
   * {@link generateTokens} plus the new session's id (`sid`) — for callers that must exclude the fresh
   * session from a sweep (change-password re-issue). `createdAt` (optional) pins the row's createdAt to an
   * APP-clock instant (e.g. kill-switch stamp + 1 ms) so the stamp comparison never depends on DB↔app skew.
   */
  async mintSession(
    user: User,
    opts?: {
      clientIdOverride?: string; assumed?: boolean; expiresIn?: string; rotatedFromId?: string; createdAt?: Date;
      /** Create the session row inside the caller's transaction (change-password re-issue). */
      tx?: Prisma.TransactionClient;
    },
  ): Promise<{ accessToken: string; refreshToken: string; sid: string }> {
    const clientId = opts?.clientIdOverride ?? user.clientId;
    // Pre-generate the session id so it can be embedded in the JWT (`sid`) AND used as the
    // UserSession PK — jwt.strategy binds the bearer token to THIS session.
    const sid = crypto.randomUUID();
    const payload = {
      sub:      user.id,
      role:     user.role,
      clientId,
      name:     user.name,
      sid,
      ...(user.email ? { email: user.email } : {}),
      ...(user.phone ? { phone: user.phone } : {}),
      ...(opts?.assumed ? { assumed: true } : {}),
      ...(user.vendorId ? { vendorId: user.vendorId } : {}),
    };

    const expiresIn = (opts?.expiresIn ?? this.config.get('JWT_EXPIRES_IN') ?? ACCESS_TTL) as string;
    const accessToken = this.jwt.sign(payload, {
      secret:    this.config.get('JWT_SECRET'),
      expiresIn: expiresIn as unknown as number,
      algorithm: 'HS256', // pinned both sides (verify: jwt.strategy algorithms:['HS256'])
    });

    const refreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = this.hashToken(refreshToken);
    const ttlMs = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000; // 7 days
    const expiresAt = new Date(Date.now() + ttlMs);

    await (opts?.tx ?? this.prisma).userSession.create({
      data: {
        id:               sid,
        userId:           user.id,
        refreshTokenHash,
        expiresAt,
        ...(opts?.rotatedFromId ? { rotatedFromId: opts.rotatedFromId } : {}),
        ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });

    return { accessToken, refreshToken, sid };
  }

  /**
   * POST /v1/auth/assume-tenant — operator-context switcher.
   *
   * A GIFSY_ADMIN exchanges their session for one scoped to ONE tenant's context, so per-brand
   * operations run under the normal `clientId` discipline. `sub` stays the real operator (audit).
   *
   * CHASSIS NOTE: the POSM UserSession row does not persist the assumed clientId, so an assumed
   * session reverts to the operator's home scope on its next refresh (~hourly). Acceptable for
   * the chassis; a domain wave that needs durable assumed sessions would add a session column.
   */
  async assumeTenant(
    operator: JwtPayload,
    targetClientId: string,
  ): Promise<{ accessToken: string; refreshToken: string; clientId: string; brandName: string }> {
    if (operator.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException('Only Gifsy operators may switch brand context');
    }
    if (targetClientId === operator.clientId) {
      throw new BadRequestException('Already in this context');
    }

    const target = await this.prisma.client.findUnique({
      where: { id: targetClientId },
      select: { id: true, name: true },
    });
    if (!target) {
      throw new NotFoundException('Tenant not found');
    }

    const opUser = await this.prisma.user.findFirst({ where: { id: operator.sub } });
    if (!opUser) throw new UnauthorizedException('Operator account not found');

    await this.prisma.auditLog.create({
      data: {
        action: 'LOGIN',
        entityType: 'CLIENT',
        entityId: targetClientId,
        actorId: operator.sub,
        metadata: { event: 'ASSUME_TENANT', fromClientId: operator.clientId, toClientId: targetClientId },
      },
    });

    const tokens = await this.generateTokens(opUser, {
      clientIdOverride: targetClientId,
      assumed: true,
      expiresIn: ACCESS_TTL,
    });

    this.logger.log(`GIFSY operator ${operator.sub} assumed tenant ${targetClientId}`);
    return { ...tokens, clientId: targetClientId, brandName: target.name };
  }

  // ── Refresh token ────────────────────────────────────────────────────────────

  async refreshToken(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
    const hash = this.hashToken(refreshToken);
    const session = await this.prisma.userSession.findUnique({
      where:   { refreshTokenHash: hash },
      include: { user: true },
    });

    // Unknown token → 401 (genuine bad/forged token).
    if (!session) {
      throw new UnauthorizedException('Session expired — please log in again.');
    }

    // ── Deactivated user (finding 5) ─────────────────────────────────────────────
    // A user deactivated mid-session cannot roll their session forward — hard-stop within the
    // access-token TTL. The atomic claim below already revoked live rows on the winning path,
    // but a deactivated user must be refused even before minting a successor.
    if (!session.user.isActive) {
      throw new UnauthorizedException('Session expired — please log in again.');
    }

    // ── logout-all / kill-switch authority — predecessor-predates-sweep guard (finding 4) ─────
    // If a "log out everywhere" / deactivation / reuse-detection stamped sessionsInvalidBefore
    // AFTER this session was created, the predecessor predates the sweep and is dead — refuse
    // regardless of the grace/reuse machinery below, so a session that existed at logout time
    // can never be rolled forward. (The DURING-refresh race is closed by the post-mint re-read.)
    if (
      session.user.sessionsInvalidBefore &&
      session.createdAt < session.user.sessionsInvalidBefore
    ) {
      throw new UnauthorizedException('Session expired — please log in again.');
    }

    // ── Live path: unrevoked and unexpired ───────────────────────────────────────
    if (session.revokedAt === null && new Date() <= session.expiresAt) {
      // ATOMIC single-use claim: revoke THIS row in one statement; only the winner proceeds.
      const claim = await this.prisma.userSession.updateMany({
        where: { refreshTokenHash: hash, revokedAt: null },
        data:  { revokedAt: new Date() },
      });

      if (claim.count === 1) {
        // Re-apply the vendor login gate on every refresh — a vendor deactivated mid-session
        // loses the ability to roll their session forward.
        await this.assertVendorLoginAllowed(session.user);

        // Mint the successor, chaining rotatedFromId back to THIS predecessor.
        // CHASSIS NOTE: assumed scope is not preserved (no clientId column on the session).
        const tokens = await this.generateTokens(session.user, { rotatedFromId: session.id });

        // ── kill-switch authority, DURING-refresh race (finding 4) ─────────────────────────
        // A concurrent "log out everywhere" (or reuse-detection) can land AFTER the predecessor
        // read but AROUND the successor create — the classic "successor survives the sweep" hole.
        // RE-READ the stamp now and compare it to the PREDECESSOR's createdAt. Note the two
        // timestamps have DIFFERENT clocks: predecessor.createdAt is DB-written (`now()`), while
        // sessionsInvalidBefore is stamped with the app clock (`new Date()`), so this is a
        // predecessor.createdAt (DB) vs app-written-stamp comparison — NOT two DB timestamps.
        // The guarantee still holds: a REAL predecessor is created long before any logout-all
        // (seconds-to-days earlier), so createdAt < stamp is decided by that large gap, and
        // sub-second app↔DB skew under NTP is negligible against it. Stampers write
        // sessionsInvalidBefore BEFORE revoking, so a sweep that missed our just-minted successor
        // is always preceded by a committed stamp this re-read observes → we revoke our own
        // successor and 401, leaving nothing live after logout-all.
        const fresh = await this.prisma.user.findUnique({
          where:  { id: session.user.id },
          select: { sessionsInvalidBefore: true },
        });
        if (fresh?.sessionsInvalidBefore && session.createdAt < fresh.sessionsInvalidBefore) {
          await this.prisma.userSession.updateMany({
            where: { refreshTokenHash: this.hashToken(tokens.refreshToken), revokedAt: null },
            data:  { revokedAt: new Date() },
          });
          throw new UnauthorizedException('Session expired — please log in again.');
        }

        return tokens;
      }
      // claim LOST: a concurrent winner revoked this row ~now — fall through.
    }

    // ── Revoked BY LOGOUT → plain 401, never a theft signal ─────────────────────
    // logoutSession revokes with `revokedAt` and `expiresAt` set to the SAME instant (it pulls expiresAt
    // to now so the bound access token dies); a rotation claim, the lineage kill and invalidateAllSessions
    // only set `revokedAt`, leaving expiresAt ~7 d out. So `expiresAt === revokedAt` marks a session the
    // user ended themselves — no schema column needed. Presenting it again (a stale tab, a request that
    // raced the logout) is expected noise, not reuse: no sessionsInvalidBefore stamp, no all-device
    // revoke, no refresh_token_reuse event — just a low-severity SESSION audit entry.
    if (session.revokedAt !== null && session.expiresAt.getTime() === session.revokedAt.getTime()) {
      await this.prisma.auditLog
        .create({
          data: {
            action: 'LOGOUT',
            entityType: 'SESSION',
            entityId: session.userId,
            actorId: session.userId,
            metadata: { event: 'refresh_after_logout', sessionId: session.id },
          },
        })
        .catch(() => undefined);
      throw new UnauthorizedException('Session expired — please log in again.');
    }

    // ── Revoked/expired predecessor ──────────────────────────────────────────────
    const predecessorRevokedAt = session.revokedAt ?? new Date();
    const withinGrace = Date.now() - predecessorRevokedAt.getTime() <= ROTATION_GRACE_MS;

    // Reuse detection: an ALREADY-REVOKED token replayed AFTER the grace window is a POSSIBLE
    // theft signal — but only when NO live token descends from it. A merely EXPIRED-but-never-
    // revoked session is NOT reuse.
    if (!withinGrace && session.revokedAt !== null) {
      // Distinguish TRUE reuse from a BENIGN stale rotation before nuking. A backgrounded PWA
      // tab (or an in-flight XHR that lost the atomic claim) can replay a token that was JUST
      // rotated: the winning refresh already minted a LIVE successor in this token's lineage.
      // Nuking on that false-positive would stamp sessionsInvalidBefore + revoke-all and log the
      // whole ACTIVE user out of every device — a real regression. So look for a live successor
      // FIRST, and treat the replay as theft ONLY when none exists.
      const liveSuccessor = await this.prisma.userSession.findFirst({
        where:  { rotatedFromId: session.id, revokedAt: null },
        select: { id: true },
      });

      // Benign rotation: a live successor exists → this is a legitimate concurrent/stale refresh,
      // not theft. Fall through to the 401 WITHOUT the lineage kill (no stamp, no revoke-all, no
      // audit) so the racing tab simply retries with the successor token it already holds.
      // (A replay whose DIRECT successor is ITSELF revoked is many rotation cycles stale — there
      // is no live token descending from THIS one — so it is still treated as reuse below.)
      if (!liveSuccessor) {
        const now = new Date();
        try {
          // TRUE reuse — no live descendant. STAMP sessionsInvalidBefore FIRST, then revoke
          // (stamp-before-revoke, finding 4) — the same authority logout-all uses, so any
          // in-flight refresh's post-mint re-read observes the stamp and drops its successor
          // rather than surviving the lineage kill. Best-effort; never masks the 401.
          await this.stampSessionsInvalidBefore(session.userId, now); // monotonic, like every stamper
          await this.prisma.userSession.updateMany({
            where: { userId: session.userId, revokedAt: null },
            data:  { revokedAt: now },
          });
          await this.prisma.auditLog.create({
            data: {
              action: 'LOGOUT',
              entityType: 'SECURITY_EVENT',
              entityId: session.userId,
              actorId: session.userId,
              metadata: { event: 'refresh_token_reuse', sessionId: session.id, detectedAt: now.toISOString() },
            },
          });
        } catch {
          /* best-effort lineage kill — never mask the 401 below */
        }
        this.logger.warn(`Refresh-token reuse detected for user ${session.userId} — revoked all sessions`);
      } else {
        // AMBIGUOUS reuse: a revoked token replayed OUTSIDE the 5s grace while a LIVE successor
        // descends from it. This is EITHER a legitimate multi-device / stale-cookie-jar replay
        // OR stolen-token reuse where the thief won the rotation race — the server cannot tell
        // them apart, and auto-nuking here would log legitimate multi-device users out (with a
        // 5s grace + per-browser shared cookie jar, this branch is normally the stale-device
        // case). We deliberately do NOT nuke (UX), but we RECORD a SECURITY EVENT so the reuse
        // is no longer SILENT (the audit's core gap): it can be monitored and an owner can
        // escalate to a manual logout-all. Best-effort — never masks the 401.
        await this.prisma.auditLog
          .create({
            data: {
              action: 'LOGOUT',
              entityType: 'SECURITY_EVENT',
              entityId: session.userId,
              actorId: session.userId,
              metadata: {
                event: 'refresh_token_reuse_ambiguous',
                sessionId: session.id,
                liveSuccessorId: liveSuccessor.id,
                detectedAt: new Date().toISOString(),
              },
            },
          })
          .catch(() => undefined);
        this.logger.warn(
          `Ambiguous refresh-token reuse for user ${session.userId} (live successor exists) — logged for review, not auto-revoked`,
        );
      }
    }

    throw new UnauthorizedException('Session expired — please log in again.');
  }

  // ── Single-session logout ────────────────────────────────────────────────────

  /**
   * POST /v1/auth/logout — revoke ONLY the session whose refresh token is presented (looked up by its
   * SHA-256 hash). Authenticates by the refresh token, not a Bearer, so it works after the ~60m access
   * token has expired. The user's other sessions (devices) are untouched — no sessionsInvalidBefore
   * stamp (that is logout-all's authority).
   *
   * IDEMPOTENT + NON-ENUMERATING: an unknown, garbage, already-revoked or expired token resolves exactly
   * like a live one (the controller answers 204 either way), so the endpoint never reveals whether a
   * token existed. The revoke is a guarded updateMany (`revokedAt: null`), so a concurrent refresh that
   * already claimed the row simply makes this a no-op (its successor is a NEW session the browser's
   * cookie deletion abandons). `expiresAt` is pulled to now as well, so the bound access token (`sid`)
   * dies on its next request (JwtStrategy requires revokedAt null AND expiresAt > now).
   *
   * Note: `revokedAt` and `expiresAt` are written with the SAME instant — that equality is the
   * "revoked by logout" marker {@link refreshToken} reads: replaying a logged-out token at /auth/refresh
   * gets a plain 401 plus a low-severity `refresh_after_logout` audit entry, NOT the refresh-token-reuse
   * (theft) response reserved for a replayed ROTATED token. Keep the two writes identical.
   */
  async logoutSession(refreshToken: string): Promise<void> {
    const hash = this.hashToken(refreshToken);
    const session = await this.prisma.userSession.findUnique({
      where:  { refreshTokenHash: hash },
      select: { id: true, userId: true, revokedAt: true },
    });
    if (!session || session.revokedAt !== null) return;

    const now = new Date();
    const res = await this.prisma.userSession.updateMany({
      where: { refreshTokenHash: hash, revokedAt: null },
      data:  { revokedAt: now, expiresAt: now },
    });
    if (res.count !== 1) return;

    await this.prisma.auditLog
      .create({
        data: {
          action: 'LOGOUT',
          entityType: 'SESSION',
          entityId: session.userId,
          actorId: session.userId,
          metadata: { event: 'logout_session', sessionId: session.id },
        },
      })
      .catch(() => undefined);
  }

  // ── Self-service "log out everywhere" ────────────────────────────────────────

  /** POST /v1/auth/logout-all — revoke ALL of the current user's non-revoked sessions. */
  async logoutAllSessions(user: JwtPayload): Promise<{ revoked: number }> {
    const revoked = await this.invalidateAllSessions(user.sub);

    await this.prisma.auditLog.create({
      data: {
        action: 'LOGOUT',
        entityType: 'SESSION',
        entityId: user.sub,
        actorId: user.sub,
        // clientId lets the admin user-activity log scope this row to the tenant (GET /users/activity).
        metadata: { event: 'logout_all_sessions', revoked, clientId: user.clientId },
      },
    });

    this.logger.log(`User ${user.sub} logged out of all sessions (${revoked} revoked)`);
    return { revoked };
  }

  /**
   * Reusable session kill-switch (finding 4) — STAMP `sessionsInvalidBefore` FIRST (the authority;
   * monotonic — moved forward to `now` only, never back, see {@link stampSessionsInvalidBefore}), THEN
   * revoke every live session. Stamp-before-revoke guarantees that a
   * concurrent refresh's post-mint re-read observes the stamp and drops its just-minted
   * successor, so nothing can outlive the kill. Call this from logout-all AND from user
   * deactivation (flip isActive=false, then invalidateAllSessions(userId)) so a deactivated
   * user is evicted from the refresh path immediately, not merely within the access-token TTL.
   * Returns the number of live sessions revoked.
   *
   * `tx` (optional) runs both writes inside the caller's transaction (password reset / change — the
   * new hash and the eviction commit together); `now` (optional) is the stamp to write.
   */
  async invalidateAllSessions(
    userId: string,
    tx?: Prisma.TransactionClient,
    now: Date = new Date(),
  ): Promise<number> {
    const db = tx ?? this.prisma;
    // MONOTONIC (final audit 2026-12-29): never move the stamp backwards — a slower writer with an
    // earlier instant (another instance's clock, a long transaction) must not resurrect sessions a later
    // stamp killed. The revoke below still kills every live row regardless of the stamp.
    await this.stampSessionsInvalidBefore(userId, now, tx);
    const result = await db.userSession.updateMany({
      where: { userId, revokedAt: null },
      data:  { revokedAt: now },
    });
    return result.count;
  }

  /**
   * MONOTONIC kill-switch stamp: set `sessionsInvalidBefore = stamp` only if it is null or EARLIER, so a
   * slower writer can never move it backwards (which would resurrect sessions a later stamp killed).
   */
  async stampSessionsInvalidBefore(userId: string, stamp: Date, tx?: Prisma.TransactionClient): Promise<void> {
    const db = tx ?? this.prisma;
    await db.user.updateMany({
      where: { id: userId, OR: [{ sessionsInvalidBefore: null }, { sessionsInvalidBefore: { lt: stamp } }] },
      data:  { sessionsInvalidBefore: stamp },
    });
  }

  /**
   * Post-commit sweep after a password / user transaction: revoke live sessions a concurrent refresh
   * minted while the transaction was open (it could not see the uncommitted stamp). Bounded:
   *  - `createdAtOrBefore` (the commit instant) — a session from a FRESH login after the commit survives;
   *  - `keepSids` (e.g. the session re-issued to the caller by change-password) are never touched.
   * (The admin "edit your own password" path that kept the caller's refresh chain is gone — final audit
   * 2026-12-29: an admin must use Change password for their own password.)
   */
  async sweepSessionsAfterCommit(
    userId: string,
    opts: { createdAtOrBefore: Date; keepSids?: string[] },
  ): Promise<number> {
    const keep = [...(opts.keepSids ?? [])];
    const res = await this.prisma.userSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        createdAt: { lte: opts.createdAtOrBefore },
        ...(keep.length > 0 ? { id: { notIn: keep } } : {}),
      },
      data: { revokedAt: new Date() },
    });
    return res.count;
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  /** SHA-256 hex of a refresh token — the only form persisted (UserSession.refreshTokenHash). */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Block a vendor login whose Vendor entity is inactive. A non-vendor user is a no-op; a
   * VENDOR_* user with no vendorId is refused (misconfigured login).
   */
  private async assertVendorLoginAllowed(user: {
    role: string;
    vendorId: string | null;
  }): Promise<void> {
    const blocked = await this.vendorLoginBlock(user);
    if (blocked === 'unlinked') {
      throw new ForbiddenException('This vendor login is not linked to a vendor. Contact support.');
    }
    if (blocked === 'inactive') {
      throw new ForbiddenException('This vendor account is inactive. Please contact support.');
    }
  }

  /**
   * The vendor login rule as a value (no throw) — shared by login / refresh ({@link assertVendorLoginAllowed})
   * and the forgot / reset password flows (which must answer generically instead of throwing a 403):
   * a VENDOR_FIELD / VENDOR_HO user with no vendorId → 'unlinked'; whose Vendor is missing or inactive →
   * 'inactive'; anyone else → null (allowed).
   */
  async vendorLoginBlock(
    user: { role: string; vendorId: string | null },
    tx?: Prisma.TransactionClient,
  ): Promise<'unlinked' | 'inactive' | null> {
    if (user.role !== 'VENDOR_FIELD' && user.role !== 'VENDOR_HO') return null;
    if (!user.vendorId) return 'unlinked';
    const vendor = await (tx ?? this.prisma).vendor.findUnique({
      where: { id: user.vendorId },
      select: { isActive: true },
    });
    return !vendor || !vendor.isActive ? 'inactive' : null;
  }
}
