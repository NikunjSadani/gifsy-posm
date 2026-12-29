// Unit tests — PasswordChangeGuard (forced change-password gate) + the error envelope `code`.
// Uses the REAL controller handlers' metadata, so the allow-list is pinned to the actual routes.
//
// Run: npx jest src/common/guards/password-change.guard.spec.ts

import { ArgumentsHost, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PasswordChangeGuard, PASSWORD_CHANGE_REQUIRED } from './password-change.guard';
import { AuthController } from '../../auth/auth.controller';
import { UsersController } from '../../users/users.controller';
import { AllExceptionsFilter } from '../filters/all-exceptions.filter';

const ctx = (cls: any, handler: (...a: any[]) => any, user: unknown) =>
  ({
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as any;

describe('PasswordChangeGuard', () => {
  const guard = new PasswordChangeGuard(new Reflector());
  const pending = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'c1', mustChangePassword: true };
  const normal = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'c1' };
  const A = AuthController.prototype;

  it.each([
    ['GET /auth/me', A.me],
    ['POST /auth/change-password', A.changePassword],
    ['POST /auth/logout-all', A.logoutAll],
    ['POST /auth/logout (@Public)', A.logout],
    ['POST /auth/refresh (@Public)', A.refresh],
    ['POST /auth/login (@Public)', A.login],
    ['POST /auth/forgot-password (@Public)', A.forgotPassword],
    ['POST /auth/reset-password (@Public)', A.resetPassword],
  ])('pending change: %s is ALLOWED', (_l, h) => {
    expect(guard.canActivate(ctx(AuthController, h, pending))).toBe(true);
  });

  it.each([
    ['POST /auth/assume-tenant', AuthController, A.assumeTenant],
    ['GET /users', UsersController, UsersController.prototype.list],
    ['GET /users/activity', UsersController, UsersController.prototype.activity],
  ])('pending change: %s is BLOCKED with 403 PASSWORD_CHANGE_REQUIRED', (_l, cls, h) => {
    let err: unknown;
    try {
      guard.canActivate(ctx(cls, h, pending));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: PASSWORD_CHANGE_REQUIRED,
      message: 'Please change your password to continue.',
    });
  });

  it('no pending change → every route passes (incl. the blocked ones)', () => {
    expect(guard.canActivate(ctx(UsersController, UsersController.prototype.list, normal))).toBe(true);
    expect(guard.canActivate(ctx(AuthController, A.assumeTenant, normal))).toBe(true);
  });

  it('only a literal true gates (a missing / false flag is not "pending")', () => {
    expect(guard.canActivate(ctx(UsersController, UsersController.prototype.list, { ...normal, mustChangePassword: false }))).toBe(true);
    expect(guard.canActivate(ctx(UsersController, UsersController.prototype.list, undefined))).toBe(true);
  });
});

describe('AllExceptionsFilter — error envelope code', () => {
  const run = (exception: unknown) => {
    const json = jest.fn();
    const res = { status: jest.fn(() => ({ json })) };
    const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
    new AllExceptionsFilter().catch(exception, host);
    return { status: (res.status.mock.calls[0] as unknown[])[0], body: json.mock.calls[0][0] };
  };

  it('a 403 PASSWORD_CHANGE_REQUIRED → { success:false, error, code }', () => {
    expect(run(new ForbiddenException({ message: 'Please change your password to continue.', code: PASSWORD_CHANGE_REQUIRED }))).toEqual({
      status: 403,
      body: { success: false, error: 'Please change your password to continue.', code: 'PASSWORD_CHANGE_REQUIRED' },
    });
  });

  it('an ordinary error keeps the exact old shape (no code key)', () => {
    const { body } = run(new ForbiddenException('Access denied.'));
    expect(body).toEqual({ success: false, error: 'Access denied.' });
    expect('code' in body).toBe(false);
  });
});
