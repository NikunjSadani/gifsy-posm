'use server';

/**
 * Server actions that manage the httpOnly auth cookies (rolling sessions).
 *
 * The access token lives ONLY in an httpOnly `token` cookie (set at login). It is never
 * readable by JS, so operations that must CHANGE the active token — silent refresh and
 * logout — run here, server-side, where `cookies()` can be mutated.
 *
 * The loyalty multi-brand operator flow (assume/exit-tenant) is stripped from the chassis.
 */

import { cookies, headers } from 'next/headers';
import { clientIpFromHeaders } from '@/lib/client-ip';
import {
  ACCESS_COOKIE_MAX_AGE,
  REFRESH_MAX_AGE,
  clearRefreshBackoff,
  logoutViaBackend,
  refreshTokensViaBackend,
  sessionCookieOptions as cookieOptions,
} from '@/lib/auth-refresh';

/** Result of {@link refreshSession}. `reason` lets the client tell a dead session from a busy API. */
export type RefreshSessionResult =
  | { ok: true }
  | { ok: false; reason: 'invalid' }
  /** `status` = the refresh endpoint's HTTP status (null = network / timeout) — 429 gets its own copy. */
  | { ok: false; reason: 'unavailable'; status: number | null; retryAfterSec: number | null };

/**
 * Silently refresh an expired access token using the (single-use, rotating) httpOnly
 * refresh-token cookie. Called by SessionExpiryGuard on a 401 BEFORE bouncing to login, so a
 * normal session-expiry doesn't interrupt the user. On success the new access + refresh
 * cookies are set and `{ ok: true }` is returned; the caller retries the request.
 *
 * On failure the cookies are LEFT INTACT and the reason is reported:
 *  - `invalid`     — the backend rejected the token (dead session, OR already rotated by a concurrent
 *                    refresh in another tab — the backend 401s a just-rotated token rather than
 *                    returning the successor, so the client re-tries its request to find out);
 *  - `unavailable` — 429 / 5xx / network: the session is probably alive; the client waits and
 *                    retries instead of logging the user out.
 */
export async function refreshSession(): Promise<RefreshSessionResult> {
  const cookieStore = await cookies();
  const refreshToken = cookieStore.get('refresh_token')?.value;
  if (!refreshToken) return { ok: false, reason: 'invalid' };

  const refreshed = await refreshTokensViaBackend(refreshToken, clientIpFromHeaders(await headers()));
  if (refreshed.kind === 'invalid') return { ok: false, reason: 'invalid' };
  if (refreshed.kind === 'unavailable') {
    return { ok: false, reason: 'unavailable', status: refreshed.status, retryAfterSec: refreshed.retryAfterSec };
  }

  cookieStore.set('token', refreshed.accessToken, cookieOptions(ACCESS_COOKIE_MAX_AGE));
  if (refreshed.refreshToken) {
    cookieStore.set('refresh_token', refreshed.refreshToken, cookieOptions(REFRESH_MAX_AGE));
  }
  clearRefreshBackoff(cookieStore); // the endpoint answered — a stale backoff must not skip the next refresh
  return { ok: true };
}

/**
 * Log out THIS session: revoke it server-side (`POST /v1/auth/logout` with the refresh cookie, forwarding
 * the client IP + proxy secret like refresh — so a refresh token copied before logout is dead, not valid
 * for up to 7 days; the user's other devices stay signed in), then clear the auth cookies (httpOnly, so
 * only the server can) and the `refresh_backoff` marker. The cookies are ALWAYS cleared, even if the API
 * call fails or times out (3 s).
 *
 * The refresh token revoked is the one in the browser's cookie on THIS request: the proxy never refreshes
 * (rotates) on a Server Action POST, so it cannot be swapped for a successor before this runs.
 */
export async function logoutAction(): Promise<{ success: boolean }> {
  const cookieStore = await cookies();
  try {
    const refreshToken = cookieStore.get('refresh_token')?.value;
    if (refreshToken) await logoutViaBackend(refreshToken, clientIpFromHeaders(await headers()));
  } catch {
    /* best-effort revoke — never block clearing the cookies */
  } finally {
    cookieStore.delete('token');
    cookieStore.delete('refresh_token');
    clearRefreshBackoff(cookieStore);
  }
  return { success: true };
}
