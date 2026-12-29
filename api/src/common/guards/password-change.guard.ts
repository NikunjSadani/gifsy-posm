import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_PENDING_PASSWORD_CHANGE_KEY } from '../decorators/roles.decorator';

/** The machine-readable code the FE keys on (403 body `code`). */
export const PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED';
export const PASSWORD_CHANGE_REQUIRED_MESSAGE = 'Please change your password to continue.';

/**
 * PasswordChangeGuard — the SERVER-SIDE forced-change gate (docs/plans/FORGOT-PASSWORD-PLAN.md).
 *
 * Runs right after JwtAuthGuard (app.module APP_GUARD order), so `req.user` is the validated identity.
 * JwtStrategy copies `User.mustChangePassword` from the DB row it already reads for the session check
 * onto `req.user.mustChangePassword` (only when true) — so the gate reads live DB state, never a stale
 * token claim, at no extra query.
 *
 * While it is true, every authenticated route answers 403 `{ success:false, error, code:
 * 'PASSWORD_CHANGE_REQUIRED' }` — except routes marked @AllowPendingPasswordChange (auth/me,
 * auth/change-password, auth/logout-all). @Public routes (login, refresh, logout, forgot/reset) are
 * never gated (there is no user on them).
 */
@Injectable()
export class PasswordChangeGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('isPublic', targets)) return true;
    const req = context.switchToHttp().getRequest<{ user?: { mustChangePassword?: boolean } }>();
    if (req.user?.mustChangePassword !== true) return true;
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD_CHANGE_KEY, targets)) return true;
    throw new ForbiddenException({ message: PASSWORD_CHANGE_REQUIRED_MESSAGE, code: PASSWORD_CHANGE_REQUIRED });
  }
}
