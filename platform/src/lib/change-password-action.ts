'use server';

/**
 * Change-password server action (docs/plans/FORGOT-PASSWORD-PLAN.md) — the signed-in "current + new"
 * change, used by `/auth/change-password` for every role, both forced (an admin set the password) and
 * voluntary (the "Change password" menu item).
 *
 * WHY a server action and not a browser fetch to `/api/auth/change-password`: the API revokes the user's
 * other sessions and MAY answer with a fresh access + refresh pair for THIS device. Those must become
 * httpOnly cookies, which only server code can set (same reason as `loginAction`). Any tokens in the
 * response are written to the cookies; a plain `{ ok: true }` answer leaves the current cookies as they are.
 *
 * The bearer comes from the httpOnly `token` cookie. If the API answers 401 (the ~60 min access token has
 * expired while the user was typing), the refresh cookie is exchanged ONCE for a new pair and the change is
 * retried — the user never has to retype. A rejected refresh is reported `sessionExpired` + `retryable`
 * (it may be a lost refresh race; the page calls the action once more with the browser's current cookies
 * before declaring the session over). A 409 ("changed elsewhere") is `sessionExpired`.
 */

import { cookies, headers } from 'next/headers';
import { clientIpFromHeaders, proxyIdentityHeaders } from '@/lib/client-ip';
import { SERVICE_BUSY_MESSAGE, TOO_MANY_REQUESTS_MESSAGE } from '@/lib/api-client';
import {
  ACCESS_COOKIE_MAX_AGE,
  REFRESH_MAX_AGE,
  clearRefreshBackoff,
  refreshTokensViaBackend,
  sessionCookieOptions,
} from '@/lib/auth-refresh';
import { WRONG_CURRENT_PASSWORD_PREFIX } from '@/lib/password-rules';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export type ChangePasswordResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      /** The session is over (or was replaced) → show "Sign in again". */
      sessionExpired?: boolean;
      /**
       * The refresh cookie was REJECTED. That is also what a lost refresh race looks like (another tab /
       * the proxy rotated the refresh token a moment earlier — the browser already holds the winner's
       * fresh cookies, which this request did not carry). The page calls the action ONCE more (the new
       * request carries the browser's current cookies); only if that also fails is the session over.
       */
      retryable?: boolean;
      /** The API said the current password is wrong. */
      wrongCurrentPassword?: boolean;
      /** The call to the API failed / timed out — it MAY still have changed the password. */
      networkError?: boolean;
    };

// Not exported: a 'use server' module may only export async functions (types are erased, so they're fine).
const CHANGE_PASSWORD_GENERIC_ERROR = 'Could not change your password. Please try again.';
const CHANGE_PASSWORD_NETWORK_ERROR = 'Network error. Please check your connection and try again.';
const CHANGE_PASSWORD_SESSION_EXPIRED = 'Your session has ended. Sign in again, then change your password.';
const CHANGE_PASSWORD_RATE_LIMITED = TOO_MANY_REQUESTS_MESSAGE;
const CHANGE_PASSWORD_BUSY = SERVICE_BUSY_MESSAGE;
const CHANGE_PASSWORD_CHANGED_ELSEWHERE = 'Your password was just changed elsewhere. Sign in again.';

type ApiBody = {
  success?: boolean;
  error?: string;
  data?: { accessToken?: string; refreshToken?: string } | null;
} | null;

export async function changePasswordAction(
  currentPassword: string,
  newPassword: string,
): Promise<ChangePasswordResult> {
  const store = await cookies();
  const clientIp = clientIpFromHeaders(await headers());

  const call = async (token: string | undefined) => {
    const res = await fetch(`${API_URL}/v1/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...proxyIdentityHeaders(clientIp),
      },
      body: JSON.stringify({ currentPassword, newPassword }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await res.json().catch(() => null)) as ApiBody;
    return { res, body };
  };

  let res: Response;
  let body: ApiBody;
  try {
    ({ res, body } = await call(store.get('token')?.value));

    if (res.status === 401) {
      // Expired / missing access token → exchange the refresh cookie once, then retry with the new token.
      const refreshToken = store.get('refresh_token')?.value;
      if (!refreshToken) return { ok: false, error: CHANGE_PASSWORD_SESSION_EXPIRED, sessionExpired: true };
      const refreshed = await refreshTokensViaBackend(refreshToken, clientIp);
      if (refreshed.kind === 'invalid') {
        // Possibly a lost refresh race, not a dead session → the page retries once with fresh cookies.
        return { ok: false, error: CHANGE_PASSWORD_SESSION_EXPIRED, sessionExpired: true, retryable: true };
      }
      if (refreshed.kind === 'unavailable') {
        return { ok: false, error: refreshed.status === 429 ? CHANGE_PASSWORD_RATE_LIMITED : CHANGE_PASSWORD_BUSY };
      }
      store.set('token', refreshed.accessToken, sessionCookieOptions(ACCESS_COOKIE_MAX_AGE));
      if (refreshed.refreshToken) {
        store.set('refresh_token', refreshed.refreshToken, sessionCookieOptions(REFRESH_MAX_AGE));
      }
      clearRefreshBackoff(store);
      ({ res, body } = await call(refreshed.accessToken));
      if (res.status === 401) return { ok: false, error: CHANGE_PASSWORD_SESSION_EXPIRED, sessionExpired: true };
    }
  } catch {
    return { ok: false, error: CHANGE_PASSWORD_NETWORK_ERROR, networkError: true };
  }

  if (res.status === 429) return { ok: false, error: CHANGE_PASSWORD_RATE_LIMITED };
  // 409: the password was changed by another request a moment ago (this session was revoked with it).
  if (res.status === 409) {
    return { ok: false, error: body?.error || CHANGE_PASSWORD_CHANGED_ELSEWHERE, sessionExpired: true };
  }
  if (!res.ok || body?.success === false) {
    const error = body?.error || CHANGE_PASSWORD_GENERIC_ERROR;
    return error.startsWith(WRONG_CURRENT_PASSWORD_PREFIX)
      ? { ok: false, error, wrongCurrentPassword: true }
      : { ok: false, error };
  }

  // The API may re-issue this device's session (every other session is revoked) → keep the user signed in.
  const accessToken = body?.data?.accessToken;
  const refreshToken = body?.data?.refreshToken;
  if (accessToken) store.set('token', accessToken, sessionCookieOptions(ACCESS_COOKIE_MAX_AGE));
  if (refreshToken) store.set('refresh_token', refreshToken, sessionCookieOptions(REFRESH_MAX_AGE));
  if (accessToken || refreshToken) clearRefreshBackoff(store);

  return { ok: true };
}
