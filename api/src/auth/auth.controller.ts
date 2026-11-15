import {
  Controller, Post, Body, HttpCode, HttpStatus, Get, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto, RefreshTokenDto, AssumeTenantDto } from './dto/auth.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Public, Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

import {
  LOGIN_THROTTLE_LIMIT, LoginRoute, loginTracker, THROTTLE_TTL_MS,
  REFRESH_THROTTLE_LIMIT, RefreshRoute, refreshTracker,
} from '../common/throttle/throttle-identity';

// Login rate-limit — keyed PER PERSON on the normalised submitted email (no IP in the key), STRICT
// 10/min by default (AUTH_LOGIN_THROTTLE_LIMIT may relax it on a test-only env — ⚠️ NEVER on a
// real-user env), plus a high per-IP FLOOD BACKSTOP across all emails (@LoginRoute → the `loginIp`
// throttler, AUTH_LOGIN_IP_LIMIT, default 1,000/min). See throttle-identity.ts.

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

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

  /** Verify token is valid and return current user info */
  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@CurrentUser() user: JwtPayload) {
    return this.authService.getMe(user);
  }

  /**
   * POST /v1/auth/logout-all — self-service "log out from all devices".
   * Revokes every non-revoked session for the authenticated user.
   */
  @UseGuards(JwtAuthGuard)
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
