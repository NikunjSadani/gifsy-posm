'use server';

/**
 * Login server action — email + password (replaced phone + OTP, 2026-10-01). Establishes the
 * httpOnly session.
 *
 * The proxy treats `/api/auth/login` as a PUBLIC pass-through: it forwards the request to the
 * backend but does NOT set any cookie. So the token/refresh pair the backend returns must be
 * turned into httpOnly cookies HERE, server-side, so the access token is never exposed to client
 * JS (AF-6). The client login page calls this action, then stores only the non-sensitive `user`
 * object for client routing.
 */

import { cookies, headers } from 'next/headers';
import { clientIpFromHeaders, proxyIdentityHeaders } from '@/lib/client-ip';
import {
  ACCESS_COOKIE_MAX_AGE,
  REFRESH_MAX_AGE,
  clearRefreshBackoff,
  sessionCookieOptions,
} from '@/lib/auth-refresh';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export interface LoginUser {
  id: string;
  name: string;
  role: string;
  email: string;
  /** An admin set this password → the login page sends the user to the forced change-password screen. */
  mustChangePassword?: boolean;
}

export type LoginResult =
  | { ok: true; user: LoginUser }
  | { ok: false; error: string };

export async function loginAction(
  email: string,
  password: string,
  clientId: string,
): Promise<LoginResult> {
  let body: {
    success?: boolean;
    error?: string;
    data?: { accessToken?: string; refreshToken?: string; user?: LoginUser };
  } | null = null;

  try {
    // Forward the browser's REAL IP (+ the shared secret) so the API's login throttle keys on the
    // actual client, not this server's address (lib/client-ip.ts).
    const clientIp = clientIpFromHeaders(await headers());
    const res = await fetch(`${API_URL}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...proxyIdentityHeaders(clientIp) },
      body: JSON.stringify({ email, password, clientId }),
      signal: AbortSignal.timeout(12_000),
    });
    body = await res.json().catch(() => null);
    if (!res.ok) {
      return { ok: false, error: body?.error ?? 'Could not sign in. Please try again.' };
    }
  } catch {
    return { ok: false, error: 'Network error. Please check your connection and try again.' };
  }

  const accessToken = body?.data?.accessToken;
  const refreshToken = body?.data?.refreshToken;
  const user = body?.data?.user;
  if (!accessToken || !refreshToken || !user) {
    return { ok: false, error: 'Unexpected response from the server. Please try again.' };
  }

  const store = await cookies();
  store.set('token', accessToken, sessionCookieOptions(ACCESS_COOKIE_MAX_AGE)); // outlives the JWT on purpose — see ACCESS_COOKIE_MAX_AGE
  store.set('refresh_token', refreshToken, sessionCookieOptions(REFRESH_MAX_AGE));
  clearRefreshBackoff(store); // a fresh session must not inherit a stale refresh backoff

  return { ok: true, user };
}
