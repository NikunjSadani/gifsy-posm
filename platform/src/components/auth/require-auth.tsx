'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { getStoredUser, getRoleHome } from '@/lib/auth-client';

// The stored user lives in localStorage (not reactive), so there is nothing to subscribe to —
// the snapshot is simply re-read on render. The server/hydration snapshot is `undefined`
// ("not resolved yet"), which keeps SSR and the first client render identical (both render null).
const noopSubscribe = () => () => {};
/** null = no stored user; string = the stored user's role ('' when it has none). */
const readStoredRole = (): string | null => {
  const user = getStoredUser();
  return user ? (user.role ?? '') : null;
};
const serverStoredRole = (): string | null | undefined => undefined;

/**
 * Client-side route guard. Renders its children only when (a) a session token is present and
 * (b) — when `allowedRoles` is given — the logged-in user's role is admitted by this portal.
 * Otherwise it redirects: no token → /auth/login; wrong role → the user's OWN home (keeping the
 * session, so it's an authz bounce, not a logout). Wrap each portal layout's content with it and
 * pass that portal's roles (gap #41 — a role must not load another portal).
 *
 * Auth is an httpOnly `token` cookie (AF-6) — not JS-readable — so this guard checks the
 * NON-sensitive stored `user` for presence/role. The real enforcement is the edge proxy +
 * backend; a guard that passes here without a valid cookie still gets bounced on the first 401.
 */
export function RequireAuth({
  children,
  allowedRoles,
}: {
  children: React.ReactNode;
  allowedRoles?: string[];
}) {
  const router = useRouter();
  const storedRole = useSyncExternalStore<string | null | undefined>(
    noopSubscribe,
    readStoredRole,
    serverStoredRole,
  );

  // Stable dep so an inline array prop doesn't churn the effect.
  const rolesKey = allowedRoles ? allowedRoles.join(',') : '';

  // Derived during render: where (if anywhere) this user must be sent instead.
  const redirectTo: string | null =
    storedRole === undefined
      ? null // not resolved yet (SSR / hydration)
      : storedRole === null
        ? '/auth/login'
        : rolesKey && (!storedRole || !rolesKey.split(',').includes(storedRole))
          ? getRoleHome(storedRole)
          : null;
  const ready = storedRole !== undefined && redirectTo === null;

  // The effect only performs the navigation side effect; it sets no state.
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [router, redirectTo]);

  if (!ready) return null;
  return <>{children}</>;
}
