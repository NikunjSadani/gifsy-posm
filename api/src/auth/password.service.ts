import { BadRequestException, ConflictException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from '../notifications/msg91.service';
import { AuthService } from './auth.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  comparePassword,
  hashPassword,
  normalizeEmail,
  DUMMY_PASSWORD_HASH,
  MAX_LOGIN_ATTEMPTS,
  LOGIN_LOCKOUT_MINUTES,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  PASSWORD_MIN_MESSAGE,
  PASSWORD_MAX_MESSAGE,
} from '../common/password';
import {
  FORGOT_PASSWORD_MIN_RESPONSE_MS,
  RESET_LINK_REUSE_WINDOW_MS,
  RESET_TOKEN_BYTES,
  RESET_TOKEN_PURGE_AFTER_MS,
  RESET_TOKEN_TTL_HOURS,
} from './auth.constants';

/** The ONE body every forgot-password request gets (known / unknown / inactive / no-password alike). */
export const FORGOT_PASSWORD_RESPONSE = { ok: true } as const;

/** The ONE error every unusable reset link gets (missing / used / expired / inactive user / email changed). */
export const RESET_LINK_INVALID = 'This reset link is invalid or has expired. Request a new one.';
/** Machine-readable `code` on that 400, so the reset page never has to match the wording. */
export const RESET_LINK_INVALID_CODE = 'RESET_LINK_INVALID';
export const WRONG_CURRENT_PASSWORD = 'Your current password is incorrect.';
export const SAME_AS_CURRENT_PASSWORD = 'Your new password must be different from the current one.';
/** 409 when the password the caller just verified was replaced concurrently (admin reset / another tab). */
export const PASSWORD_CHANGED_ELSEWHERE = 'Your password was just changed elsewhere. Sign in again.';

/** Audit-log `metadata.event` values for the self-service password events (read by users/user-activity.ts). */
export const PASSWORD_EVENT_RESET_VIA_EMAIL = 'password_reset_via_email';
export const PASSWORD_EVENT_CHANGED_BY_USER = 'password_changed_by_user';

/** SHA-256 hex — the only stored form of a reset token. */
export const hashResetToken = (token: string) => crypto.createHash('sha256').update(token, 'utf8').digest('hex');

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const errMsg = (e: unknown) => (e as Error)?.message ?? String(e);

/** What change-password returns: the login shape (`accessToken`, `refreshToken`, `user`) plus `ok`. */
export type ChangePasswordResult = {
  ok: true;
  accessToken: string;
  refreshToken: string;
  user: { id: string; name: string; role: string; email: string | null; mustChangePassword: false };
};

/**
 * Self-service password flows (docs/plans/FORGOT-PASSWORD-PLAN.md, owner-approved 2026-12-29):
 *  - {@link requestReset}  — POST /auth/forgot-password (public): email a single-use 24 h link;
 *  - {@link resetPassword} — POST /auth/reset-password (public): set a new password from the link;
 *  - {@link changePassword} — POST /auth/change-password (authenticated): current + new.
 * All three clear `mustChangePassword`, revoke sessions through the kill switch and write an activity row
 * (Admin → Users → Activity).
 */
@Injectable()
export class PasswordService {
  private readonly logger = new Logger(PasswordService.name);
  /** CONSTANT response time of forgot-password (see FORGOT_PASSWORD_MIN_RESPONSE_MS). Tests lower it. */
  minResponseMs = FORGOT_PASSWORD_MIN_RESPONSE_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly msg91: Msg91Service,
    private readonly config: ConfigService,
  ) {}

  // ── Forgot password (request a link) ─────────────────────────────────────────

  /**
   * Always resolves to {@link FORGOT_PASSWORD_RESPONSE} — whether or not the email exists, is active, has
   * a password or already has a fresh link — and never throws for those cases (no account enumeration).
   *
   * TIMING (security audit 2026-12-29): the response time is CONSTANT at {@link minResponseMs}:
   *  1. the floor timer starts when the request arrives;
   *  2. the DB work runs (similar in both branches: opportunistic purge + user lookup, and for an eligible
   *     user a locked transaction that issues the link);
   *  3. the email send (eligible branch only) is raced against the floor — `await Promise.race([send,
   *     floor])` — so a slow SMTP relay can never stretch the eligible branch past the floor;
   *  4. we always await the floor, then return.
   * A send still running at the floor finishes in the BACKGROUND; it carries its own `.catch` that logs at
   * ERROR, so it is never an unhandled rejection. (Cloud Run throttles CPU after the response, so a send
   * that slow may stall — the floor sits well above a normal SMTP send so that is the rare case, and it is
   * loud.) Only DB work slower than the floor can stretch a response; that is logged as a warning.
   *
   * Only an ACTIVE user WITH a password gets a link (a login without a password is disabled by its admin;
   * a reset link must not switch it on), and a VENDOR_* user only while their vendor is active (the same
   * rule login uses — {@link AuthService.vendorLoginBlock}), and never a login whose `emailResetAllowed` is
   * false (owner decision 8: an admin-issued password with no change required). `opts.repeat` (set by the controller from the
   * throttle layer's repeat marker) skips all link work. If an unused, unexpired link was issued in the last
   * {@link RESET_LINK_REUSE_WINDOW_MS} (5 min), NO new link is created and NO email is sent. Otherwise
   * every older unused link is killed and one new link is issued. A send failure / missing APP_PUBLIC_URL /
   * missing SMTP on production is logged at ERROR and the generic answer is still returned.
   */
  async requestReset(
    clientId: string,
    rawEmail: string,
    opts: { repeat?: boolean } = {},
  ): Promise<typeof FORGOT_PASSWORD_RESPONSE> {
    const started = Date.now();
    const floor = sleep(this.minResponseMs);
    let send: Promise<void> | null = null;
    try {
      // A REPEAT (the throttle layer saw a counted request for this tenant + email < 5 min ago — known
      // and unknown emails alike) can never issue a link: no link work at all, same answer at the floor.
      const deliver = opts.repeat ? null : await this.prepareReset(clientId, rawEmail);
      if (deliver) {
        let settled = false;
        send = deliver()
          .catch((e) => {
            this.logger.error(`forgot-password: the reset email could NOT be sent: ${errMsg(e)}`);
          })
          .finally(() => {
            settled = true;
          });
        void floor.then(() => {
          if (!settled && this.minResponseMs > 0) {
            this.logger.warn(`forgot-password: the email send is still running at the ${this.minResponseMs} ms floor — finishing in the background`);
          }
        });
      }
    } catch (e) {
      // Never let an internal failure become an enumeration signal (or a 500) — but make it loud.
      this.logger.error(`forgot-password: request failed: ${errMsg(e)}`);
    }
    if (send) await Promise.race([send, floor]);
    await floor;
    const elapsed = Date.now() - started;
    if (this.minResponseMs > 0 && elapsed > this.minResponseMs + 250) {
      this.logger.warn(`forgot-password: took ${elapsed} ms (over the ${this.minResponseMs} ms floor — slow DB work)`);
    }
    return FORGOT_PASSWORD_RESPONSE;
  }

  /**
   * The DB half of forgot-password. Returns a `deliver` thunk (the email send) when a link was issued,
   * else null. Never sends itself — {@link requestReset} owns the send/timing.
   */
  private async prepareReset(clientId: string, rawEmail: string): Promise<(() => Promise<void>) | null> {
    const now = new Date();
    await this.purgeOldTokens(now);
    const email = normalizeEmail(rawEmail ?? '');
    if (!clientId || !email) return null;
    const user = await this.prisma.user.findFirst({
      where: { clientId, email },
      select: {
        id: true, name: true, email: true, isActive: true, passwordHash: true, role: true, vendorId: true,
        emailResetAllowed: true,
        client: { select: { name: true } },
      },
    });
    // A VENDOR_* login whose vendor is inactive / missing can't sign in (login's rule) → no link either.
    const vendorBlocked = user ? (await this.auth.vendorLoginBlock(user)) !== null : false;
    // Owner decision 8: a login whose password the admin hands out (no change required) never gets a
    // reset email — the same silent no-link branch as every other ineligible case.
    if (!user || !user.isActive || !user.passwordHash || !user.email || !user.emailResetAllowed || vendorBlocked) {
      // Equivalent work on the no-link branch (a token hash) — the constant floor does the rest.
      hashResetToken(crypto.randomBytes(RESET_TOKEN_BYTES).toString('base64url'));
      return null;
    }

    const origin = this.appOrigin();
    if (!origin) {
      this.logger.error(
        'forgot-password: APP_PUBLIC_URL is not set (or not a valid http(s) URL) — no reset link was sent. ' +
          'Set APP_PUBLIC_URL to the app\'s public origin (e.g. https://kwalityvisibility.gifsy.in).',
      );
      return null;
    }
    const smtpConfigured = !!this.config.get<string>('MSG91_SMTP_PASS')?.trim();
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    if (!smtpConfigured && isProd) {
      // Production without the SMTP secret would silently "send" nothing (Msg91Service's dev bypass) —
      // make it loud and don't issue a link nobody will receive.
      this.logger.error(
        'forgot-password: MSG91_SMTP_PASS is not set on production — no reset email can be sent. ' +
          'Set the SMTP secret (same one the email reports use).',
      );
      return null;
    }

    const token = crypto.randomBytes(RESET_TOKEN_BYTES).toString('base64url');
    const expiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_HOURS * 60 * 60 * 1000);
    const sentToEmail = user.email;
    const issued = await this.prisma.$transaction(async (tx) => {
      // Serialise concurrent requests for ONE user (row lock): the second waits, then sees the first's
      // fresh link below and issues nothing — so at most one live link exists.
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${user.id} FOR UPDATE`;
      const recent = await tx.passwordResetToken.findFirst({
        where: {
          userId: user.id,
          usedAt: null,
          expiresAt: { gt: now },
          createdAt: { gt: new Date(now.getTime() - RESET_LINK_REUSE_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (recent) return false;
      // A new request invalidates every older unused link (owner decision 3).
      await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
      await tx.passwordResetToken.create({
        data: { userId: user.id, tokenHash: hashResetToken(token), sentToEmail, expiresAt, createdAt: now },
      });
      // Security trail only (not shown in the activity feed): a link was issued. Never the token.
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'SECURITY_EVENT',
          entityId: user.id,
          actorId: null,
          metadata: { event: 'password_reset_requested', clientId, expiresAt: expiresAt.toISOString() },
        },
      });
      return true;
    });
    if (!issued) {
      this.logger.log(`forgot-password: user ${user.id} already has a link issued < 5 min ago — nothing new sent`);
      return null;
    }

    // Link shape: /auth/reset-password#token=…  — the token sits in the URL FRAGMENT, which browsers never
    // send to a server, so it can't land in request logs, proxies or Referer headers. The reset page
    // reads it client-side from location.hash and posts it in the body.
    const link = `${origin}/auth/reset-password#token=${encodeURIComponent(token)}`;
    const appName = `${user.client?.name ?? 'Field Execution'} Field Execution`;
    if (!smtpConfigured) {
      // Local / test only (no SMTP, not production): print the link so the flow can be exercised end to end.
      this.logger.warn(`[DEV] password reset link for ${sentToEmail}: ${link}`);
    }
    const html = this.resetEmailHtml(user.name, sentToEmail, appName, link);
    return () =>
      this.msg91.sendEmail({ to: [sentToEmail], subject: `Reset your ${appName} password`, html }).catch((e) => {
        throw new Error(`user ${user.id}: ${errMsg(e)}`);
      });
  }

  /** Delete reset-token rows that expired more than 7 days ago. Best-effort; never blocks the request. */
  private async purgeOldTokens(now: Date): Promise<void> {
    try {
      await this.prisma.passwordResetToken.deleteMany({
        where: { expiresAt: { lt: new Date(now.getTime() - RESET_TOKEN_PURGE_AFTER_MS) } },
      });
    } catch (e) {
      this.logger.error(`forgot-password: purging old reset tokens failed: ${errMsg(e)}`);
    }
  }

  /** The app's public origin for links — from APP_PUBLIC_URL only, NEVER from the request Host header. */
  appOrigin(): string | null {
    const raw = this.config.get<string>('APP_PUBLIC_URL')?.trim();
    const fallback =
      ['development', 'test'].includes(this.config.get<string>('NODE_ENV') ?? '') ? 'http://localhost:3000' : '';
    const value = raw || fallback;
    if (!value) return null;
    try {
      const u = new URL(value);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      if (u.protocol === 'http:' && this.config.get<string>('NODE_ENV') === 'production' && u.hostname !== 'localhost') {
        return null; // a real deployment must link over https
      }
      return u.origin;
    } catch {
      return null;
    }
  }

  private resetEmailHtml(name: string, email: string, appName: string, link: string): string {
    const n = escapeHtml(name || 'there');
    const e = escapeHtml(email);
    const a = escapeHtml(appName);
    const l = escapeHtml(link);
    return [
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;line-height:1.5">',
      `<p>Hi ${n},</p>`,
      `<p>We received a request to reset the password for <b>${e}</b> on ${a}.</p>`,
      `<p><a href="${l}" style="display:inline-block;background:#c8102e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:bold">Set a new password</a></p>`,
      `<p>Or copy this link into your browser:<br><span style="word-break:break-all">${l}</span></p>`,
      `<p>The link works once and expires in ${RESET_TOKEN_TTL_HOURS} hours.</p>`,
      '<p>If you did not ask for this, ignore this email — your password stays the same.</p>',
      '</div>',
    ].join('');
  }

  // ── Reset password (confirm the link) ────────────────────────────────────────

  /**
   * Set a new password from an emailed link → `{ ok: true }`. Missing / used / expired link, an inactive
   * user, or a link mailed to an address that is no longer the user's email → one generic 400
   * ({@link RESET_LINK_INVALID}); so does a VENDOR_* user whose vendor is inactive. In ONE transaction:
   * lock the user row (`SELECT … FOR UPDATE`, the shared lock order), claim the link (guarded update — two concurrent
   * confirms can't both win), set the hash (guarded on active + the same email), clear the lockout +
   * mustChangePassword, kill any other unused links, revoke ALL sessions (the logout-all kill switch),
   * write the activity row. Then a post-commit sweep bounded by the commit instant (a fresh login made
   * after the reset is never swept). Does NOT sign the user in — the FE sends them to the login page.
   */
  async resetPassword(token: string, password: string): Promise<{ ok: true }> {
    this.assertPasswordRules(password);
    const invalid = new BadRequestException({ message: RESET_LINK_INVALID, code: RESET_LINK_INVALID_CODE });
    if (typeof token !== 'string' || token.length < 16 || token.length > 512) throw invalid;

    const row = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashResetToken(token) },
      select: {
        id: true, userId: true, usedAt: true, expiresAt: true, sentToEmail: true,
        user: {
          select: { id: true, isActive: true, clientId: true, name: true, role: true, email: true, vendorId: true, emailResetAllowed: true },
        },
      },
    });
    if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now() || !row.user.isActive) throw invalid;
    // Owner decision 8: reset emails are off for this login → an outstanding link is dead too.
    if (!row.user.emailResetAllowed) throw invalid;
    // Defence in depth: an admin changed the login's email after the link was mailed → the link is dead.
    if (!row.user.email || row.user.email !== row.sentToEmail) throw invalid;
    // A VENDOR_* login whose vendor is inactive can't sign in → the link can't set a password either.
    if ((await this.auth.vendorLoginBlock(row.user)) !== null) throw invalid;

    const passwordHash = await hashPassword(password);
    await this.prisma.$transaction(async (tx) => {
      // Lock order (final audit 2026-12-29): the USER row first, then the token — the same order as admin
      // update / deactivate / forgot-password, so two of them can never deadlock on (user, token).
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${row.userId} FOR UPDATE`;
      // Stamp taken AFTER the lock: it is later than anything a transaction we waited for committed.
      const now = new Date();
      // Single-use claim: only ONE statement can flip usedAt null → now; a concurrent loser gets 0 rows
      // (it blocks on the user-row lock, then re-checks `usedAt IS NULL` and matches nothing) → rolled back.
      const claim = await tx.passwordResetToken.updateMany({
        where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claim.count !== 1) throw invalid;
      const upd = await tx.user.updateMany({
        // emailResetAllowed is NOT written: setting your own password never changes it (decision 8).
        where: { id: row.userId, isActive: true, email: row.sentToEmail, emailResetAllowed: true },
        data: { passwordHash, failedLoginAttempts: 0, lockedUntil: null, mustChangePassword: false },
      });
      if (upd.count !== 1) throw invalid; // deactivated / email changed / reset emails switched off meanwhile
      await tx.passwordResetToken.updateMany({ where: { userId: row.userId, usedAt: null }, data: { usedAt: now } });
      const revoked = await this.auth.invalidateAllSessions(row.userId, tx, now);
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'USER',
          entityId: row.userId,
          actorId: row.userId,
          oldValues: { name: row.user.name, role: row.user.role, email: row.user.email },
          newValues: { name: row.user.name, role: row.user.role, email: row.user.email },
          metadata: {
            event: PASSWORD_EVENT_RESET_VIA_EMAIL,
            clientId: row.user.clientId,
            sessionsRevoked: true,
            revoked,
          } as Prisma.InputJsonValue,
        },
      });
    });
    await this.sweep(row.userId, { createdAtOrBefore: new Date() });
    this.logger.log(`User ${row.userId} reset their password via the email link — all sessions revoked`);
    return { ok: true };
  }

  // ── Change password (signed in) ──────────────────────────────────────────────

  /**
   * Current + new password → {@link ChangePasswordResult} (the login shape + `ok`). The current-password
   * check counts toward the login lockout (5 wrong → 15 min); a wrong one is a 400 (never 401 — the FE
   * treats 401 as a dead session).
   *
   * Session handling (security audit 2026-12-29): EVERY session — the caller's too — is revoked and the
   * caller gets a FRESH session (new access + refresh tokens), so a copied session cookie can't survive a
   * change. The new session is minted from the verified user id (it does not depend on the old session
   * row still being live, so a refresh of the caller's session racing the change can't make a correct
   * change fail). In one transaction: the hash is replaced ONLY if it is still the one just verified
   * (`updateMany where {id, passwordHash: verified}` — a concurrent admin reset / other-tab change wins and
   * this call is a 409 {@link PASSWORD_CHANGED_ELSEWHERE}); mustChangePassword + lockout cleared; the
   * kill-switch stamp (taken after that row lock) moved FORWARD only; every live session revoked; unused
   * reset links killed; activity row; and the NEW session row (createdAt = stamp + 1 ms, app clock) — inside
   * the transaction, so a later admin eviction revokes it too. After the commit: a sweep of sessions a
   * concurrent refresh minted during the transaction (bounded by the commit instant, sparing the new one).
   */
  async changePassword(caller: JwtPayload, currentPassword: string, newPassword: string): Promise<ChangePasswordResult> {
    const user = await this.prisma.user.findUnique({ where: { id: caller.sub } });
    // A token always maps to a real active user + session (JwtStrategy); stay defensive anyway.
    if (!user || !user.isActive || !caller.sid) {
      throw new UnauthorizedException('Session expired — please log in again.');
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const mins = Math.max(1, Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000));
      throw new BadRequestException(
        `Too many wrong passwords. Your account is locked — try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
      );
    }

    const ok = await comparePassword(currentPassword ?? '', user.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!ok || !user.passwordHash) {
      // Same ATOMIC increment + lock as login.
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
        throw new BadRequestException(
          `${WRONG_CURRENT_PASSWORD} Too many wrong attempts — your account is locked for ${LOGIN_LOCKOUT_MINUTES} minutes.`,
        );
      }
      throw new BadRequestException(WRONG_CURRENT_PASSWORD);
    }

    this.assertPasswordRules(newPassword);
    if (newPassword === currentPassword) throw new BadRequestException(SAME_AS_CURRENT_PASSWORD);

    const verifiedHash = user.passwordHash;
    const passwordHash = await hashPassword(newPassword);
    const fresh = { ...user, passwordHash, mustChangePassword: false, failedLoginAttempts: 0, lockedUntil: null };
    const assumed = caller.assumed === true && caller.clientId !== user.clientId;
    const issued = await this.prisma.$transaction(async (tx) => {
      // The guarded write also takes the user-row lock (held to commit).
      const upd = await tx.user.updateMany({
        where: { id: user.id, isActive: true, passwordHash: verifiedHash },
        data: { passwordHash, mustChangePassword: false, failedLoginAttempts: 0, lockedUntil: null },
      });
      if (upd.count !== 1) throw new ConflictException(PASSWORD_CHANGED_ELSEWHERE);
      // Stamp AFTER the row lock (later than anything a transaction we waited for committed).
      const stamp = new Date();
      await this.auth.stampSessionsInvalidBefore(user.id, stamp, tx);
      const revoked = await tx.userSession.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: stamp },
      });
      await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: stamp } });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'USER',
          entityId: user.id,
          actorId: user.id,
          oldValues: { name: user.name, role: user.role, email: user.email },
          newValues: { name: user.name, role: user.role, email: user.email },
          metadata: {
            event: PASSWORD_EVENT_CHANGED_BY_USER,
            clientId: user.clientId,
            forced: user.mustChangePassword === true,
            sessionsRevoked: true,
            revoked: revoked.count,
            sessionReissued: true,
          } as Prisma.InputJsonValue,
        },
      });
      // Re-issue the caller's fresh session INSIDE the transaction (final audit 2026-12-29): it commits
      // with the change, so a later admin transaction (which waits on our row lock) sees it and revokes it
      // — an admin "evict everything" right after a change can't leave this session alive. createdAt =
      // stamp + 1 ms (app clock) so it is past our own stamp. An assumed GIFSY session keeps its tenant.
      return this.auth.mintSession(fresh, {
        tx,
        createdAt: new Date(stamp.getTime() + 1),
        ...(assumed ? { clientIdOverride: caller.clientId, assumed: true } : {}),
      });
    });
    const committedAt = new Date();
    const { accessToken, refreshToken, sid } = issued;
    await this.sweep(user.id, { createdAtOrBefore: committedAt, keepSids: [sid] });
    this.logger.log(`User ${user.id} changed their password — every session revoked, a fresh one issued`);
    return {
      ok: true,
      accessToken,
      refreshToken,
      user: { id: user.id, name: user.name, role: user.role, email: user.email, mustChangePassword: false },
    };
  }

  /** Post-commit session sweep (best-effort, logged) — see {@link AuthService.sweepSessionsAfterCommit}. */
  private async sweep(userId: string, opts: Parameters<AuthService['sweepSessionsAfterCommit']>[1]): Promise<void> {
    try {
      await this.auth.sweepSessionsAfterCommit(userId, opts);
    } catch (e) {
      this.logger.error(`password change: post-commit session sweep failed for ${userId}: ${errMsg(e)}`);
    }
  }

  private assertPasswordRules(password: unknown): void {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      throw new BadRequestException(PASSWORD_MIN_MESSAGE);
    }
    if (password.length > MAX_PASSWORD_LENGTH) throw new BadRequestException(PASSWORD_MAX_MESSAGE);
  }
}
