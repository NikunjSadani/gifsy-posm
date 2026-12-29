// Wiring test — the REAL AppModule's global guard chain (security audit 2026-12-29, item F).
//
// Nest runs APP_GUARD providers in REGISTRATION order. The forced change-password gate only works if it
// sits after JwtAuthGuard (it needs req.user) and before RolesGuard / the tenant + permission guards
// (so a user with a pending change can't reach anything else). Dropping or re-ordering any guard must
// fail this test, not slip through a green gate.
//
// It inspects the module metadata (no DB, no HTTP boot): exactly what Nest reads to build the chain.

import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AppModule } from './app.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PasswordChangeGuard } from './common/guards/password-change.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TenantGuard } from './common/guards/tenant.guard';
import { PermissionGuard } from './common/guards/permission.guard';

type Provider = { provide?: unknown; useClass?: unknown };

describe('AppModule global guard chain', () => {
  const providers: Provider[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) ?? [];
  const guards = providers.filter((p) => p && typeof p === 'object' && p.provide === APP_GUARD).map((p) => p.useClass);

  it('is exactly Throttler → JwtAuth → PasswordChange → Roles → Tenant → Permission (in that order)', () => {
    expect(guards).toEqual([ThrottlerGuard, JwtAuthGuard, PasswordChangeGuard, RolesGuard, TenantGuard, PermissionGuard]);
  });

  it('the forced change-password gate is registered once, right after JWT auth', () => {
    expect(guards.filter((g) => g === PasswordChangeGuard)).toHaveLength(1);
    expect(guards.indexOf(PasswordChangeGuard)).toBe(guards.indexOf(JwtAuthGuard) + 1);
  });

  it('no guard is registered via useValue/useFactory (which would escape this order check)', () => {
    const odd = providers.filter((p) => p && typeof p === 'object' && p.provide === APP_GUARD && !p.useClass);
    expect(odd).toHaveLength(0);
  });
});
