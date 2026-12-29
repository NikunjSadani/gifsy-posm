/* ─── Client-side auth helpers ───────────────────────────────────────────────
   The access token lives ONLY in an httpOnly `token` cookie — it is NOT readable by JS
   and is NOT mirrored to localStorage, so a stored-XSS has no bearer token to steal. The
   edge proxy reads that cookie and injects `Authorization: Bearer` for the backend on every
   `/api/*` call; same-origin fetches send the cookie automatically, so client code never
   needs to attach a token.

   localStorage holds only NON-sensitive display state: the `user` object (id/name/role/phone)
   for client-side routing. Mutating the auth cookies (logout) happens via the server action
   in lib/auth-actions.ts.
   Client-only.
─────────────────────────────────────────────────────────────────────────────── */

import { logoutAction } from './auth-actions';
import { isInRoleArea } from './role-routes';
import { safeNextPath } from './safe-next';

const USER_KEY = 'user';
const CHANGE_PASSWORD_PATH = '/auth/change-password';

/**
 * @deprecated The access token is an httpOnly cookie and is intentionally NOT readable from
 * JS. Always returns null. Use `isAuthenticated()` for a presence check and let same-origin
 * fetches carry the cookie automatically. Kept only so legacy call sites compile.
 */
export function getToken(): string | null {
  return null;
}

export interface StoredUser {
  id: string;
  name: string;
  role: string;
  phone: string;
  /** The sign-in email (login response). Used as the hidden username for password managers. */
  email?: string;
  /** A Gifsy operator working inside a tenant (assume-tenant). Absent = platform view for GIFSY_ADMIN. */
  assumed?: boolean;
  /**
   * An admin set this user's password → they must choose their own before using the app. Display/routing
   * hint only: the API enforces it (403 `PASSWORD_CHANGE_REQUIRED` on every other route).
   */
  mustChangePassword?: boolean;
}

export function getStoredUser(): StoredUser | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(USER_KEY);
  } catch {
    return null; // storage blocked
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredUser;
  } catch {
    return null;
  }
}

/**
 * Merge `patch` into the stored (non-sensitive) user. No stored user → nothing is created (the login page
 * owns creating it). Storage blocked → silently a no-op: the stored user is only a routing hint, the
 * httpOnly cookie + API stay the source of truth.
 */
export function updateStoredUser(patch: Partial<StoredUser>): void {
  if (typeof window === 'undefined') return;
  const current = getStoredUser();
  if (!current) return;
  try {
    localStorage.setItem(USER_KEY, JSON.stringify({ ...current, ...patch }));
  } catch {
    /* storage blocked — routing hint only */
  }
}

/**
 * Client-side "is there a session?" check. Based on the NON-sensitive stored user (the real
 * credential is the httpOnly cookie + backend verification). A guard that passes here but has
 * no valid cookie still gets a 401 from the backend → SessionExpiryGuard bounces it to login.
 */
export function isAuthenticated(): boolean {
  return !!getStoredUser();
}

/**
 * Which backend roles each portal admits. Used by the role-aware route guard so a role can't
 * load another portal. Keep in sync with the backend UserRole enum + proxy ROLE_ROUTES.
 *
 * POSM roles: GIFSY_ADMIN, CLIENT_ADMIN, ASM, AUDITOR, AUDITOR_ADMIN, VENDOR_HO, VENDOR_FIELD.
 */
export const PORTAL_ROLES: Record<'admin' | 'review' | 'audit' | 'auditorAdmin' | 'vendor' | 'field', string[]> = {
  admin: ['GIFSY_ADMIN', 'CLIENT_ADMIN'],
  review: ['ASM', 'CLIENT_ADMIN', 'GIFSY_ADMIN'],
  audit: ['AUDITOR', 'CLIENT_ADMIN', 'GIFSY_ADMIN'],
  // The auditing-agency lead (multi-auditor plan §5): team snapshot, read-only queues, rates, payments.
  auditorAdmin: ['AUDITOR_ADMIN'],
  vendor: ['VENDOR_HO'],
  field: ['VENDOR_FIELD'],
};

/** The home route for a role — where the guard sends a user who lands on a portal they can't use. */
export function getRoleHome(role?: string | null): string {
  if (!role) return '/auth/login';
  if (PORTAL_ROLES.admin.includes(role)) return '/admin/analytics';
  if (PORTAL_ROLES.review.includes(role)) return '/review';
  if (PORTAL_ROLES.audit.includes(role)) return '/audit';
  if (PORTAL_ROLES.auditorAdmin.includes(role)) return '/auditor-admin';
  if (PORTAL_ROLES.vendor.includes(role)) return '/vendor';
  if (PORTAL_ROLES.field.includes(role)) return '/field';
  return '/auth/login';
}

/**
 * Where to go right after sign-in, given the login page's `?next=`. `next` is honoured only when it is a
 * safe same-origin path (lib/safe-next.ts) AND either the change-password screen (any role — its "Sign in
 * again" returns there) or inside one of the signed-in role's OWN portal areas (lib/role-routes.ts, the
 * same map the proxy gates with). Anything else — another role's portal, a path outside every portal —
 * goes to the role home, so a crafted link can't land a user on a page the proxy would bounce.
 */
export function postLoginPath(next: string | null | undefined, role?: string | null): string {
  const home = getRoleHome(role);
  const safe = safeNextPath(next);
  if (!safe) return home;
  const pathname = new URL(safe, 'https://same-origin.invalid').pathname;
  if (pathname === CHANGE_PASSWORD_PATH) return safe;
  return isInRoleArea(pathname, role) ? safe : home;
}

/** Clear the session (httpOnly cookies server-side + local display state) and return to login. */
export async function logout(): Promise<void> {
  try {
    await logoutAction();
  } catch {
    /* even if the cookie-clear call fails, still clear local state + redirect */
  }
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(USER_KEY);
      localStorage.removeItem('token'); // legacy key — never a real token now, but never leave it behind
    } catch {
      /* storage blocked — still leave for the login page */
    }
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- intentional hard reload on logout: resets all in-memory client state so nothing from the old session survives
    window.location.href = '/auth/login';
  }
}
