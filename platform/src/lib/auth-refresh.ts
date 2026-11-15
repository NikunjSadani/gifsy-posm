/**
 * Shared session-refresh primitives (AF-6 rolling sessions).
 *
 * These are the runtime-agnostic pieces of the refresh flow — no `next/headers`,
 * no `'use server'` — so BOTH callers can reuse them:
 *   - the `refreshSession` server action (lib/auth-actions.ts), fired by
 *     SessionExpiryGuard on an XHR 401, and
 *   - the edge proxy (proxy.ts), which silently refreshes on a FULL PAGE navigation
 *     when the ~60m access token has expired but the 7d refresh cookie is still valid.
 *
 * Cookie SETTING differs by caller (server action mutates `cookies()`; proxy mutates
 * `NextResponse.cookies`), but the backend call, the cookie lifetimes and the cookie
 * option shape are identical — factored here so the two paths can never drift.
 */

import { proxyIdentityHeaders } from '@/lib/client-ip';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

// The backend session/refresh idle window is a SLIDING 7 days (SESSION_TTL_DAYS=7). The
// refresh cookie must track that TTL — NOT outlive it (an over-long value masks the real
// session and strands users whose backend session has already lapsed).
export const REFRESH_MAX_AGE = 60 * 60 * 24 * 7;

/**
 * Access (`token`) cookie lifetime = the REFRESH cookie's, NOT the JWT's ~60m `exp`.
 *
 * WHY (audit 2026-11-15): when the cookie died with the JWT, a page navigation after expiry carried
 * no token at all, so a refresh that was only temporarily unavailable (429/5xx) could not role-gate
 * the page and sent the user to the login form to retype their password. Keeping the (expired) JWT
 * in the cookie lets the proxy role-gate on its signature-verified-but-expired identity and let the
 * page through while the refresh endpoint is busy.
 *
 * SAFE because the cookie's presence never means "logged in": the JWT inside still expires and is
 * verified with `exp` everywhere — the proxy's `jwtVerify` (an expired token is never injected as a
 * Bearer; `/api/*` 401s), and the API's JwtStrategy (`ignoreExpiration: false`). An expired JWT is
 * only ever used to ROLE-GATE a page navigation while the refresh is unavailable.
 */
export const ACCESS_COOKIE_MAX_AGE = REFRESH_MAX_AGE;

/**
 * Cookie options shared by every session-cookie write. The shape is accepted verbatim by
 * both `cookies().set(name, value, opts)` (server action) and
 * `NextResponse.cookies.set(name, value, opts)` (proxy).
 */
export const sessionCookieOptions = (maxAge: number) => ({
  httpOnly: true as const,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge,
  path: '/',
});

/**
 * Short-lived httpOnly marker the proxy sets after a silent refresh came back `unavailable` (see
 * proxy.ts); while present, page navigations skip the refresh call. Lives here (not in proxy.ts) so the
 * server actions can clear it without importing the proxy module.
 */
export const REFRESH_BACKOFF_COOKIE = 'refresh_backoff';

/**
 * Expire {@link REFRESH_BACKOFF_COOKIE} with the SAME attributes it is set with (httpOnly, sameSite, path,
 * secure) and `maxAge: 0` — on logout and on a successful login / refresh, so a stale backoff can't make
 * the next navigation skip a refresh it could now make. Works with both `cookies()` and
 * `NextResponse.cookies`.
 */
export function clearRefreshBackoff(store: {
  set: (name: string, value: string, opts: ReturnType<typeof sessionCookieOptions>) => unknown;
}): void {
  store.set(REFRESH_BACKOFF_COOKIE, '', sessionCookieOptions(0));
}

/**
 * Outcome of a refresh attempt. The split that matters is INVALID vs UNAVAILABLE:
 *  - `ok`          — new tokens minted; the caller sets the cookies.
 *  - `invalid`     — the backend REJECTED the refresh token (401/403, or 400 = malformed): the session is
 *                    dead (expired, revoked, logged-out-everywhere) — or this token was ALREADY rotated
 *                    by a concurrent refresh (the backend answers a just-rotated token with the same
 *                    401; see `AuthService.refreshToken` ROTATION_GRACE_MS). The caller decides whether
 *                    a sibling refresh may already have set fresh cookies.
 *  - `unavailable` — we could NOT get an answer about the session: 429 (rate limited), 408, any other
 *                    4xx, 5xx, a network error / timeout, or a 2xx with no token. The session may be
 *                    perfectly alive, so
 *                    the caller must NOT log the user out — keep the cookies and try again later.
 */
export type RefreshOutcome =
  | { kind: 'ok'; accessToken: string; refreshToken?: string }
  | { kind: 'invalid' }
  | { kind: 'unavailable'; status: number | null; retryAfterSec: number | null };

/** Refresh responses that mean the session is genuinely dead (see {@link refreshTokensViaBackend}). */
const SESSION_REJECTED_STATUSES = new Set([400, 401, 403]);

/**
 * Seconds to wait from a 429's Retry-After. @nestjs/throttler sends `Retry-After` for the default
 * throttler and `Retry-After-<name>` for named ones (e.g. the per-IP `refreshIp` ceiling) — take the
 * largest. Only the delta-seconds form is parsed; null when absent/unparseable.
 */
function retryAfterSeconds(headers: Headers): number | null {
  let best: number | null = null;
  headers.forEach((value, name) => {
    if (name !== 'retry-after' && !name.startsWith('retry-after-')) return;
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) best = best === null ? n : Math.max(best, n);
  });
  return best;
}

/**
 * Exchange a (single-use, rotating) refresh token for a fresh access + refresh pair via the backend,
 * classified as {@link RefreshOutcome}.
 *
 * On ANY non-`ok` outcome the caller MUST leave the existing cookies intact: an `unavailable` session
 * is probably still alive, and an `invalid` one may only mean a concurrent tab/request already rotated
 * the token (the browser then holds the successor). A genuinely dead session keeps answering `invalid`
 * and the caller bounces to login.
 */
export async function refreshTokensViaBackend(
  refreshToken: string,
  clientIp: string | null = null,
): Promise<RefreshOutcome> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1/auth/refresh`, {
      method: 'POST',
      // `clientIp` = the browser's IP as we see it (see lib/client-ip.ts), used ONLY for the API's
      // per-IP refresh FLOOD BACKSTOP — the per-person limit is keyed on the token, not the IP (on
      // prod the IP is a shared Cloudflare egress address).
      headers: { 'Content-Type': 'application/json', ...proxyIdentityHeaders(clientIp) },
      body: JSON.stringify({ refreshToken }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    return { kind: 'unavailable', status: null, retryAfterSec: null }; // network error / timeout
  }
  // ONLY these mean "the session is dead": 401/403 (the API's UnauthorizedException / vendor-gate
  // ForbiddenException) and 400 (the API's ValidationPipe rejecting a malformed refresh token). Every
  // other non-2xx (408, 429, 404 from a misrouted proxy, other 4xx, 5xx) is NOT an answer about the
  // session → unavailable, so the user stays signed in.
  if (SESSION_REJECTED_STATUSES.has(res.status)) return { kind: 'invalid' };
  if (!res.ok) {
    return { kind: 'unavailable', status: res.status, retryAfterSec: retryAfterSeconds(res.headers) };
  }
  const body = await res.json().catch(() => null);
  const accessToken: string | undefined = body?.data?.accessToken;
  const newRefresh: string | undefined = body?.data?.refreshToken;
  if (!accessToken) return { kind: 'unavailable', status: res.status, retryAfterSec: null };
  return { kind: 'ok', accessToken, refreshToken: newRefresh };
}

/** Logout must never hang the user — the cookies are cleared regardless of the API's answer. */
export const LOGOUT_TIMEOUT_MS = 3_000;

/**
 * Revoke THIS session server-side (`POST /v1/auth/logout` with the refresh token — the API revokes only
 * that session; other devices stay signed in). Authenticates by the refresh token, so it works after the
 * access token has expired. Best-effort: resolves `true` on a 2xx, `false` on anything else (non-2xx,
 * network error, {@link LOGOUT_TIMEOUT_MS} timeout) — never throws. The caller clears the cookies
 * either way.
 */
export async function logoutViaBackend(refreshToken: string, clientIp: string | null = null): Promise<boolean> {
  try {
    const res = await fetch(`${API_URL}/v1/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...proxyIdentityHeaders(clientIp) },
      body: JSON.stringify({ refreshToken }),
      signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
