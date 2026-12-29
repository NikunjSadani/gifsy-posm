// HTTP-level test — the forced change-password gate end to end (final audit 2026-12-29, item 8).
//
// A real Nest app over real HTTP with the REAL JwtStrategy (passport-jwt, HS256 verify, session lookup),
// the REAL global guard chain in app.module order (JwtAuth → PasswordChange → Roles → Tenant →
// Permission), the REAL AuthController + AuthService (getMe) and the REAL error filter. Only Prisma is
// mocked (the session row + user flags the strategy reads) and PasswordService is stubbed. No supertest
// in this repo — `fetch` against `app.listen(0)`, like throttle-http.spec.ts.
//
// Proves: a user whose DB row says mustChangePassword gets 403 `{ code: 'PASSWORD_CHANGE_REQUIRED' }` on a
// normal route, but 200 on GET /auth/me (which reports the flag) — and the same user, once the flag is
// cleared, reaches the normal route. A forged `mustChangePassword: false` claim in the token is ignored.

import { Controller, Get, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { PasswordService } from './password.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PasswordChangeGuard, PASSWORD_CHANGE_REQUIRED } from '../common/guards/password-change.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { TenantGuard } from '../common/guards/tenant.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';

const SECRET = 'http-gate-test-secret';

/** A normal authenticated route (no decorators → JwtAuth applies, gate applies). */
@Controller('sites')
class SitesController {
  @Get()
  list() {
    return { ok: true, sites: [] };
  }
}

describe('forced change-password gate over HTTP (real JwtStrategy + guards)', () => {
  let app: INestApplication;
  let base: string;
  const flags = { mustChangePassword: true };
  const prisma = {
    userSession: {
      // The strategy's live-session lookup — the user flags come from HERE (DB state), not the token.
      findFirst: jest.fn(async () => ({
        id: 'sid-1',
        createdAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        user: { isActive: true, sessionsInvalidBefore: null, mustChangePassword: flags.mustChangePassword },
      })),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    user: {
      findUnique: jest.fn(async () => ({
        name: 'Rep', role: 'ASM', clientId: 'kwality', vendorId: null, email: 'rep@kwality.in',
        mustChangePassword: flags.mustChangePassword,
      })),
    },
  };
  const config = { get: (k: string) => ({ JWT_SECRET: SECRET, JWT_EXPIRES_IN: '60m' } as Record<string, string>)[k] };
  const token = (claims: Record<string, unknown> = {}) =>
    new JwtService().sign(
      { sub: 'u1', role: 'ASM', clientId: 'kwality', name: 'Rep', sid: 'sid-1', ...claims },
      { secret: SECRET, algorithm: 'HS256', expiresIn: 3600 },
    );
  const get = async (path: string, bearer = token()) => {
    const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${bearer}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [AuthController, SitesController],
      providers: [
        JwtStrategy,
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: JwtService, useValue: new JwtService() },
        { provide: PasswordService, useValue: { requestReset: jest.fn(), resetPassword: jest.fn(), changePassword: jest.fn() } },
        // The app.module order (ThrottlerGuard omitted — throttling is not under test here).
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: PasswordChangeGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: TenantGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    }).compile();
    app = mod.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    flags.mustChangePassword = true;
  });

  it('flagged user → 403 PASSWORD_CHANGE_REQUIRED on a normal route', async () => {
    const r = await get('/sites');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ success: false, code: PASSWORD_CHANGE_REQUIRED });
  });

  it('flagged user → 200 on GET /auth/me, which reports mustChangePassword (and the email)', async () => {
    const r = await get('/auth/me');
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain('"mustChangePassword":true');
    expect(JSON.stringify(r.body)).toContain('rep@kwality.in');
  });

  it('a forged `mustChangePassword:false` claim in the token is ignored — the DB flag still gates', async () => {
    const r = await get('/sites', token({ mustChangePassword: false }));
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: PASSWORD_CHANGE_REQUIRED });
  });

  it('once the DB flag is cleared the same token reaches the normal route', async () => {
    flags.mustChangePassword = false;
    const r = await get('/sites');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true });
  });

  it('no / bad token → 401 (the gate never turns an unauthenticated call into a 403)', async () => {
    const r = await get('/sites', 'not-a-jwt');
    expect(r.status).toBe(401);
  });
});
