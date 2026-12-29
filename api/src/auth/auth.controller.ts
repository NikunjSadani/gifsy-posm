import {
  Controller, Post, Body, HttpCode, HttpStatus, Get, UseGuards, Req,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { PasswordService } from './password.service';
import {
  LoginDto, RefreshTokenDto, AssumeTenantDto, ForgotPasswordDto, ResetPasswordDto, ChangePasswordDto,
} from './dto/auth.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AllowPendingPasswordChange, Public, Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

import {
  LOGIN_THROTTLE_LIMIT, LoginRoute, loginTracker, THROTTLE_TTL_MS,
  REFRESH_THROTTLE_LIMIT, RefreshRoute, refreshTracker,
  isRepeatForgotRequest, markForgotRequestCounted,
  RESET_PASSWORD_TOKEN_LIMIT, resetPasswordTracker, CHANGE_PASSWORD_USER_LIMIT, PasswordResetRoute,
  ForgotPasswordRoute,
} from '../common/throttle/throttle-identity';

// Login rate-limit — keyed PER PERSON on the normalised submitted email (no IP in the key), STRICT
// 10/min by default (AUTH_LOGIN_THROTTLE_LIMIT may relax it on a test-only env — ⚠️ NEVER on a
// real-user env), plus a high per-IP FLOOD BACKSTOP across all emails (@LoginRoute → the `loginIp`
// throttler, AUTH_LOGIN_IP_LIMIT, default 1,000/min). See throttle-identity.ts.

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly passwordService: PasswordService,
  ) {}

  /**
   * Email + password login → rolling-session tokens (replaced phone + OTP, 2026-10-01).
   * Rate-limited per email (default 10/min, env-overridable on a test env) as a brute-force bound,
   * with a high per-IP flood backstop across emails; the service also locks an account after repeated
   * failures (5 wrong passwords → 15 minutes, uniform 401).
   */
  @Public()
  @LoginRoute()
  @Throttle({ default: { limit: LOGIN_THROTTLE_LIMIT, ttl: THROTTLE_TTL_MS, getTracker: loginTracker } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto) {
    return this.authService.login(dto.clientId, dto.email, dto.password);
  }

  /**
   * Refresh access token. Two limits: per SHA-256 of the presented refresh token (no IP) 30/min, and a
   * high per-IP flood backstop across all tokens (@RefreshRoute → the `refreshIp` throttler,
   * AUTH_REFRESH_IP_LIMIT, default 3,000/min). Refresh tokens ROTATE on every success, so the per-token
   * bucket is weak (it only stops hammering with one token) and the backstop is just flood protection.
   * Reps behind one address never share a refresh bucket. See throttle-identity.ts.
   */
  @Public()
  @RefreshRoute()
  @Throttle({ default: { limit: REFRESH_THROTTLE_LIMIT, ttl: THROTTLE_TTL_MS, getTracker: refreshTracker } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.refreshToken(dto.refreshToken);
  }

  /**
   * POST /v1/auth/logout — single-session server-side logout. Revokes ONLY the session of the refresh
   * token in the body (other devices stay signed in). Anonymous (@Public — authenticates by the refresh
   * token, so it works with an expired access token). Always 204, whether or not the token existed or
   * was already revoked (idempotent, never leaks existence). Rate-limited exactly like refresh: per
   * refresh-token hash (30/min) + the per-IP flood backstop (@RefreshRoute → `refreshIp`); its buckets
   * are per route, so logging out never eats the refresh budget.
   */
  @Public()
  @RefreshRoute()
  @Throttle({ default: { limit: REFRESH_THROTTLE_LIMIT, ttl: THROTTLE_TTL_MS, getTracker: refreshTracker } })
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Body() dto: RefreshTokenDto): Promise<void> {
    await this.authService.logoutSession(dto.refreshToken);
  }

  /**
   * POST /v1/auth/forgot-password — email a single-use 24 h reset link. Public. ALWAYS 200 with the same
   * body (known / unknown / inactive / no-password email alike) at a CONSTANT response time (5 s), so it
   * can't be used to find accounts. Rate limited per tenant + normalised email (5 per 15 min AND 10 per
   * 24 h — the `forgotEmail` / `forgotEmailDay` throttlers; the `default` throttler is skipped here), per
   * client IP (20/min, forgot only) + the shared forgot/reset per-IP flood backstop. A REPEAT (a counted
   * request for the same tenant + email < 5 min ago) is not counted and does no link work — it can never
   * issue a link (see throttle-identity.ts `isRepeatForgotRequest`). A 429 has the usual throttler body.
   */
  @Public()
  @PasswordResetRoute()
  @ForgotPasswordRoute()
  @SkipThrottle({ default: true })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Record<string, any>) {
    const repeat = isRepeatForgotRequest(req);
    if (!repeat) markForgotRequestCounted(req);
    return this.passwordService.requestReset(dto.clientId, dto.email, { repeat });
  }

  /**
   * POST /v1/auth/reset-password — set a new password from the emailed link. Public. 200 `{ ok: true }`;
   * a missing / used / expired link (or inactive user) → 400 with one generic message. Revokes every
   * session; does not sign in (the FE sends the user to the login page). Rate limited per token + per IP.
   */
  @Public()
  @PasswordResetRoute()
  @Throttle({ default: { limit: RESET_PASSWORD_TOKEN_LIMIT, ttl: THROTTLE_TTL_MS, getTracker: resetPasswordTracker } })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.passwordService.resetPassword(dto.token, dto.password);
  }

  /**
   * POST /v1/auth/change-password — signed-in change (current + new), any role →
   * `{ ok: true, accessToken, refreshToken, user }` (the login shape + `ok`). Allowed while a change is
   * pending (this IS the forced screen's call). EVERY session — including the caller's — is revoked and a
   * FRESH session is issued to the caller (the FE writes the returned tokens as cookies), so a copied
   * session cookie dies with the change. Wrong current password → 400 (never 401); the password changed
   * concurrently elsewhere → 409. Per user 10/min + lockout.
   */
  @AllowPendingPasswordChange()
  @Throttle({ default: { limit: CHANGE_PASSWORD_USER_LIMIT, ttl: THROTTLE_TTL_MS } })
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  changePassword(@CurrentUser() user: JwtPayload, @Body() dto: ChangePasswordDto) {
    return this.passwordService.changePassword(user, dto.currentPassword, dto.newPassword);
  }

  /** Verify token is valid and return current user info (incl. `mustChangePassword`). */
  @UseGuards(JwtAuthGuard)
  @AllowPendingPasswordChange()
  @Get('me')
  me(@CurrentUser() user: JwtPayload) {
    return this.authService.getMe(user);
  }

  /**
   * POST /v1/auth/logout-all — self-service "log out from all devices".
   * Revokes every non-revoked session for the authenticated user.
   */
  @UseGuards(JwtAuthGuard)
  @AllowPendingPasswordChange()
  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  logoutAll(@CurrentUser() user: JwtPayload) {
    return this.authService.logoutAllSessions(user);
  }

  /**
   * POST /v1/auth/assume-tenant — GIFSY operator-context switcher.
   * @Roles is the coarse floor; the service re-asserts GIFSY_ADMIN + audit-logs.
   */
  @Roles('GIFSY_ADMIN')
  @Post('assume-tenant')
  @HttpCode(HttpStatus.OK)
  assumeTenant(@CurrentUser() user: JwtPayload, @Body() dto: AssumeTenantDto) {
    return this.authService.assumeTenant(user, dto.clientId);
  }
}
