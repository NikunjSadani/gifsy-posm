/**
 * PAGE-route → allowed roles, shared by the edge proxy (`src/proxy.ts`, which gates page navigation with
 * it) and the login page (which only honours a post-login `next` the signed-in role may open). POSM role
 * set: GIFSY_ADMIN, CLIENT_ADMIN, ASM, AUDITOR, AUDITOR_ADMIN, VENDOR_HO, VENDOR_FIELD. Prefixes match
 * WHOLE path segments (see {@link inArea}). Only PAGE navigation is gated here — API-route role
 * enforcement is the backend's job. Edge-safe (no browser / Node APIs).
 */
export const ROLE_ROUTES: Record<string, string[]> = {
  '/admin': ['GIFSY_ADMIN', 'CLIENT_ADMIN'], // masters, config, dashboards
  '/review': ['ASM', 'CLIENT_ADMIN', 'GIFSY_ADMIN'], // ASM recce-approval console
  '/audit': ['AUDITOR', 'CLIENT_ADMIN', 'GIFSY_ADMIN'], // auditor console
  '/auditor-admin': ['AUDITOR_ADMIN'], // auditing-agency lead: team snapshot, read-only queues, rates, payments, reports
  '/vendor': ['VENDOR_HO'], // vendor head-office console
  '/field': ['VENDOR_FIELD'], // vendor field recce/install app
};

/**
 * Is `pathname` inside the `prefix` area? WHOLE path segments only (`/audit` matches `/audit` and
 * `/audit/x`, never `/auditor-admin`) — a bare `startsWith` would let the `/audit` rule bounce the
 * Auditor Admin out of `/auditor-admin` (and wave an AUDITOR through the wrong rule).
 */
export function inArea(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Does `role` pass the {@link ROLE_ROUTES} page gate for `pathname`? (A path outside every area passes.) */
export function roleMayOpen(pathname: string, role: string): boolean {
  for (const [prefix, allowedRoles] of Object.entries(ROLE_ROUTES)) {
    if (inArea(pathname, prefix) && !allowedRoles.includes(role)) return false;
  }
  return true;
}

/** Is `pathname` inside one of `role`'s OWN portal areas (a ROLE_ROUTES prefix that admits it)? */
export function isInRoleArea(pathname: string, role: string | null | undefined): boolean {
  if (!role) return false;
  return Object.entries(ROLE_ROUTES).some(([prefix, roles]) => inArea(pathname, prefix) && roles.includes(role));
}
