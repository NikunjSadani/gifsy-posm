'use client';

import { useEffect } from 'react';
import toast from 'react-hot-toast';
import { refreshSession, type RefreshSessionResult } from '@/lib/auth-actions';
import { unavailableMessage } from '@/lib/api-client';
import { updateStoredUser } from '@/lib/auth-client';
import { FORCED_CHANGE_PASSWORD_URL, PASSWORD_CHANGE_REQUIRED_CODE } from '@/lib/password-rules';

/**
 * Pure decision: should an API response trigger a re-login redirect?
 *
 * Deliberate scope:
 *  - ONLY 401 (authentication failed → token missing/expired/invalid). 403 (Forbidden
 *    = authenticated but not permitted) is intentionally NOT handled, so RBAC errors
 *    still surface in-page instead of bouncing the user out. (The one 403 that DOES navigate —
 *    `PASSWORD_CHANGE_REQUIRED` — is handled by {@link mayNeedPasswordChange}, never as a logout.)
 *  - ONLY same-origin `/api/*` calls, EXCLUDING `/api/auth/*` (the login flow itself
 *    legitimately returns 4xx on a bad OTP / expired OTP).
 *  - Never when already on an `/auth/*` page (avoids a redirect loop).
 */
export function shouldRedirectOnAuth(
  status: number,
  url: string,
  pathname: string,
): boolean {
  if (status !== 401) return false;
  if (!url.includes('/api/')) return false;
  if (url.includes('/api/auth/')) return false;
  if (pathname.startsWith('/auth/')) return false;
  return true;
}

/**
 * Pure decision: should a 403 surface a "no permission" notice (RBAC Option-X P6)?
 *
 * ONLY 403 (authenticated but forbidden) on a same-origin /api/* call, EXCLUDING
 * /api/auth/* (its 4xx are the login/OTP flow, not RBAC). 403 is NOT a redirect —
 * the page stays put and a clear toast is shown instead of a raw error. The toast
 * listener further scopes the notice to GIFSY_STAFF.
 */
export function shouldNotifyForbidden(status: number, url: string): boolean {
  if (status !== 403) return false;
  if (!url.includes('/api/')) return false;
  if (url.includes('/api/auth/')) return false;
  return true;
}

/**
 * Pure decision: could this response be the API's "change your password first" refusal (403
 * `PASSWORD_CHANGE_REQUIRED`, docs/plans/FORGOT-PASSWORD-PLAN.md)? Only a same-origin /api/* 403, and
 * never while already on an `/auth/*` page — the change-password screen itself (and login / reset) must
 * not bounce, so this can never loop. The body's `code` is checked separately
 * ({@link isPasswordChangeRequired}); every other 403 keeps its normal in-page handling.
 */
export function mayNeedPasswordChange(
  status: number,
  url: string,
  pathname: string,
  origin: string = typeof window !== 'undefined' ? window.location.origin : '',
): boolean {
  if (status !== 403) return false;
  if (!isSameOriginApi(url, origin)) return false;
  if (pathname.startsWith('/auth/')) return false;
  return true;
}

/**
 * Is `url` a call to THIS app's `/api/*` (resolved against the page origin)? A third-party URL that merely
 * contains "/api/" (e.g. `https://other.example/api/x`) must never trigger the forced-change navigation.
 */
export function isSameOriginApi(url: string, origin: string): boolean {
  if (!origin) return false;
  try {
    const u = new URL(url, origin);
    return u.origin === origin && u.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

/** Does this 403 carry `code: PASSWORD_CHANGE_REQUIRED`? Reads a CLONE, so the caller's body is untouched. */
export async function isPasswordChangeRequired(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { code?: unknown } | null;
    return body?.code === PASSWORD_CHANGE_REQUIRED_CODE;
  } catch {
    return false; // not JSON (or unreadable) → an ordinary 403
  }
}

/**
 * Build the "go change your password" redirect — fires AT MOST ONCE per page however many calls 403 at
 * once. Not a logout: the session and cookies stay; the stored user is only flagged so the
 * change-password screen opens in forced mode.
 */
export function createPasswordChangeRedirect(navigate: () => void): () => void {
  let redirecting = false;
  return () => {
    if (redirecting) return;
    redirecting = true;
    navigate();
  };
}

function goToForcedPasswordChange(): void {
  updateStoredUser({ mustChangePassword: true });
  // Intentional hard navigation: drops the refused page's in-memory state and its in-flight calls.
  window.location.assign(FORCED_CHANGE_PASSWORD_URL);
}

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return String(input);
}

export type RefreshResult = RefreshSessionResult;
export type RecoveryOutcome = 'ok' | 'invalid' | 'unavailable';
/** A recovery run's outcome; `status` is the refresh endpoint's last HTTP status when `unavailable`. */
export type RecoveryResult = { outcome: RecoveryOutcome; status: number | null };

/** Cap on how long the guard waits (per Retry-After) before its single refresh retry. */
export const MAX_REFRESH_RETRY_WAIT_MS = 5_000;
const DEFAULT_REFRESH_RETRY_WAIT_MS = 1_000;

/**
 * After a recovery run ends `unavailable`, further 401s on this page do NOT start another refresh for
 * this long (Retry-After, clamped to [10 s, 60 s]; unknown → 10 s) — a page firing many calls must not
 * hammer the refresh endpoint and keep extending its throttle.
 */
export const MIN_REFRESH_COOLDOWN_MS = 10_000;
export const MAX_REFRESH_COOLDOWN_MS = 60_000;

/** Page-level cooldown after an unavailable refresh: Retry-After seconds clamped to [10 s, 60 s]. */
export function cooldownMs(retryAfterSec: number | null | undefined): number {
  if (typeof retryAfterSec !== 'number' || !Number.isFinite(retryAfterSec)) return MIN_REFRESH_COOLDOWN_MS;
  return Math.min(MAX_REFRESH_COOLDOWN_MS, Math.max(MIN_REFRESH_COOLDOWN_MS, Math.round(retryAfterSec * 1000)));
}
/** Web Locks name serialising refreshes across tabs of this origin. */
export const REFRESH_LOCK_NAME = 'posm-session-refresh';

/** Wait before retrying a temporarily-unavailable refresh: Retry-After seconds, clamped to [0, 5 s]. */
export function retryDelayMs(retryAfterSec: number | null | undefined): number {
  if (typeof retryAfterSec !== 'number' || !Number.isFinite(retryAfterSec)) return DEFAULT_REFRESH_RETRY_WAIT_MS;
  return Math.min(MAX_REFRESH_RETRY_WAIT_MS, Math.max(0, Math.round(retryAfterSec * 1000)));
}

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `fn` holding a cross-tab Web Lock when the browser supports it, so two tabs whose access tokens
 * expire together refresh ONE AT A TIME: the second tab's server action is only sent after the first
 * tab's response has set the new cookies, so it presents the successor token (a valid refresh)
 * instead of the just-rotated one (which the backend 401s). No Web Locks → run directly.
 */
function withCrossTabLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && 'locks' in navigator && navigator.locks?.request) {
    // LockManager.request resolves to the callback's AWAITED result at runtime; this TS lib types it
    // as Promise<Promise<T>>, hence the cast.
    return navigator.locks.request(REFRESH_LOCK_NAME, () => fn()) as unknown as Promise<T>;
  }
  return fn();
}

/**
 * Build the SINGLE-FLIGHT session recovery: every concurrent caller in this page shares ONE run, so
 * the single-use refresh token is presented exactly once per page (a burst of 401s, prefetches or a
 * photo grid can't fan out N refreshes and burn the API's refresh limits). One run:
 * refresh → `ok` / `invalid` → done; `unavailable` (429/5xx/network) → wait Retry-After (≤5 s) and
 * refresh ONCE more → its outcome. A thrown server action (transport failure) counts as unavailable.
 * A run that ends `unavailable` starts a page-level COOLDOWN ({@link cooldownMs}): until it lapses every
 * call answers `unavailable` (with the last status) WITHOUT touching the refresh endpoint.
 */
export function createSessionRecovery(deps: {
  refresh: () => Promise<RefreshResult>;
  sleep?: (ms: number) => Promise<void>;
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  now?: () => number;
}): () => Promise<RecoveryResult> {
  const sleep = deps.sleep ?? sleepMs;
  const withLock = deps.withLock ?? withCrossTabLock;
  const now = deps.now ?? (() => Date.now());
  let inFlight: Promise<RecoveryResult> | null = null;
  let cooldownUntil = -Infinity;
  let cooldownStatus: number | null = null;

  type Attempt = { outcome: RecoveryOutcome; status: number | null; retryAfterSec: number | null };
  const attempt = async (): Promise<Attempt> => {
    try {
      const r = await deps.refresh();
      if (r.ok) return { outcome: 'ok', status: null, retryAfterSec: null };
      if (r.reason === 'unavailable') {
        return { outcome: 'unavailable', status: r.status ?? null, retryAfterSec: r.retryAfterSec };
      }
      return { outcome: 'invalid', status: null, retryAfterSec: null };
    } catch {
      return { outcome: 'unavailable', status: null, retryAfterSec: null };
    }
  };

  return () => {
    if (inFlight) return inFlight;
    if (now() < cooldownUntil) return Promise.resolve({ outcome: 'unavailable', status: cooldownStatus });
    inFlight = withLock(async () => {
      let last = await attempt();
      if (last.outcome === 'unavailable') {
        await sleep(retryDelayMs(last.retryAfterSec));
        last = await attempt();
      }
      if (last.outcome === 'unavailable') {
        cooldownUntil = now() + cooldownMs(last.retryAfterSec);
        cooldownStatus = last.status;
      }
      return { outcome: last.outcome, status: last.status };
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

/**
 * Build the /api-401 handler. Given the original 401 and a way to re-send the request:
 *  - recovery `ok`      → re-send; a non-401 answer is returned to the caller transparently;
 *  - recovery `invalid` → STILL re-send once: the backend 401s a refresh token that a concurrent
 *    refresh (another tab, or the proxy on a page navigation) has ALREADY rotated, and in that case the
 *    browser already holds the winner's fresh cookies — a non-401 retry proves the session is alive;
 *  - either still 401 → the session is dead → `redirectToLogin` (at most once per page);
 *  - recovery `unavailable` (429/5xx/network, even after the one delayed retry, or still inside the
 *    page-level cooldown) → `notifyBusy(status)` and return a synthesized 503 carrying the same friendly
 *    busy/offline message (NOT the original 401, whose body — e.g. "Invalid token" — would make the
 *    screen's own error card claim the session is bad while the user is in fact still signed in).
 *    No logout, no localStorage clearing; a 401 after the cooldown tries again.
 */
export function createUnauthorizedHandler(deps: {
  recover: () => Promise<RecoveryResult>;
  redirectToLogin: () => void;
  notifyBusy: (status: number | null) => void;
}): (retry: () => Promise<Response>, original: Response) => Promise<Response> {
  let redirecting = false;
  return async (retry, original) => {
    if (redirecting) return original;
    const { outcome, status } = await deps.recover();
    if (outcome === 'unavailable') {
      deps.notifyBusy(status);
      return busyResponse(status);
    }
    if (!redirecting) {
      // Re-sent with the browser's CURRENT cookie jar (unpatched, so a second 401 can't recurse).
      const again = await retry();
      if (again.status !== 401) return again;
    }
    if (!redirecting) {
      redirecting = true;
      deps.redirectToLogin();
    }
    return original;
  };
}

/**
 * What a caller sees while the session can't be renewed right now: a 503 in the API envelope with the
 * same friendly line as the toast, so the screen's own error card is honest ("busy / offline"), never
 * the original 401's "Invalid token".
 */
export function busyResponse(status: number | null): Response {
  const message = unavailableMessage(status);
  return new Response(JSON.stringify({ success: false, error: message, message }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

/** Dead session: clear the non-sensitive local state and hard-reload onto the login page. */
function redirectToLogin(): void {
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
  } catch {
    /* storage blocked — proceed to login anyway */
  }
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- intentional hard reload on a dead session: wipes all in-memory client state (patched fetch, caches, React tree) instead of a soft router push
  window.location.assign('/auth/login?expired=1');
}

/**
 * Busy API: one friendly toast (deduped by id), the user stays signed in. "Too many requests" only for
 * a 429; a 5xx / network outage gets the neutral busy-or-unreachable copy; with
 * `navigator.onLine === false` the offline line wins (see unavailableMessage).
 */
function notifyBusy(status: number | null): void {
  toast(unavailableMessage(status), { id: 'session-refresh-busy', duration: 6000 });
}

// Module-level: install the fetch patch once per app session.
let installed = false;

/**
 * SessionExpiryGuard — graceful recovery from an expired / invalid token.
 *
 * When an access token expires the proxy answers `/api/*` calls with 401. This patches
 * window.fetch to detect any qualifying 401 (see shouldRedirectOnAuth) and FIRST attempt
 * a silent refresh using the httpOnly refresh-token cookie (AF-6) — on success the
 * original request is retried transparently and the user never notices. A refresh that is
 * only temporarily unavailable (429/5xx/network) is retried once after Retry-After (≤5 s) and
 * then surfaces a friendly notice WITHOUT logging out ("too many requests" for a 429, else a neutral
 * busy-or-unreachable message), and starts a 10–60 s page-level cooldown during which further 401s
 * return as-is without another refresh. Only a rejected
 * refresh whose retry still 401s bounces the user to /auth/login. A 403 whose body says
 * `code: PASSWORD_CHANGE_REQUIRED` (an admin-set password not yet changed) sends the user to
 * `/auth/change-password?required=1` instead — once per page, no logout, never from an /auth/* page.
 * Mounted once, app-wide, in the root layout. See createSessionRecovery / createUnauthorizedHandler /
 * mayNeedPasswordChange.
 */
export default function SessionExpiryGuard() {
  useEffect(() => {
    if (installed || typeof window === 'undefined') return;
    installed = true;

    const originalFetch = window.fetch.bind(window);
    const onUnauthorized = createUnauthorizedHandler({
      recover: createSessionRecovery({ refresh: refreshSession }),
      redirectToLogin,
      notifyBusy,
    });
    const redirectToPasswordChange = createPasswordChangeRedirect(goToForcedPasswordChange);
    const patched: typeof window.fetch = async (input, init) => {
      const res = await originalFetch(input, init);
      try {
        // Forced password change: the API refuses every call with 403 PASSWORD_CHANGE_REQUIRED until the
        // user picks their own password → send them to the change-password screen (once per page; no
        // logout). The response is still returned unchanged to the caller.
        if (
          mayNeedPasswordChange(res.status, extractUrl(input), window.location.pathname) &&
          (await isPasswordChangeRequired(res))
        ) {
          redirectToPasswordChange();
          return res;
        }
        // RBAC Option-X P6: a forbidden (403) /api call surfaces a clear "no permission"
        // toast instead of a raw error. Fire-and-forget event; the listener (staff-scoped)
        // decides whether to show it. Never blocks or alters the response.
        if (shouldNotifyForbidden(res.status, extractUrl(input))) {
          window.dispatchEvent(new CustomEvent('api:forbidden', { detail: { url: extractUrl(input) } }));
        }
        if (shouldRedirectOnAuth(res.status, extractUrl(input), window.location.pathname)) {
          return await onUnauthorized(() => originalFetch(input, init), res);
        }
      } catch {
        /* the guard must NEVER break a fetch */
      }
      return res;
    };
    window.fetch = patched;
    // Intentionally not restored on unmount: the patch must persist for the whole app
    // session, and restoring could race with in-flight requests.
  }, []);

  return null;
}
