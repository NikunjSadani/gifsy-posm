import { SetMetadata } from '@nestjs/common';

export const ROLES_KEY = 'roles';

/**
 * Restrict an endpoint to specific roles.
 * Usage: @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
 */
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);

/** Allow endpoint without authentication (public route) */
export const Public = () => SetMetadata('isPublic', true);

export const ALLOW_PENDING_PASSWORD_CHANGE_KEY = 'allowPendingPasswordChange';

/**
 * Mark an AUTHENTICATED route as usable while the caller's password change is still pending
 * (`User.mustChangePassword`). Every other authenticated route answers 403 PASSWORD_CHANGE_REQUIRED
 * (PasswordChangeGuard). Owner plan: only auth/me, auth/change-password, auth/logout-all (auth/logout
 * and auth/refresh are @Public, so the gate never sees them). Do NOT add this to anything else.
 */
export const AllowPendingPasswordChange = () => SetMetadata(ALLOW_PENDING_PASSWORD_CHANGE_KEY, true);
