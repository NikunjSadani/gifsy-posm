import { describe, expect, it, vi } from 'vitest';
import {
  cooldownMs,
  createSessionRecovery,
  createUnauthorizedHandler,
  MAX_REFRESH_COOLDOWN_MS,
  MIN_REFRESH_COOLDOWN_MS,
  retryDelayMs,
  type RefreshResult,
} from '../SessionExpiryGuard';
import { SERVICE_BUSY_MESSAGE, TOO_MANY_REQUESTS_MESSAGE, unavailableMessage } from '@/lib/api-client';

/**
 * SessionExpiryGuard's recovery logic on an /api 401:
 *  - INVALID session (refresh 401/403) → log out, unless the original request now succeeds (another
 *    tab / the proxy already rotated the token and the browser holds the fresh cookies);
 *  - TEMPORARILY UNAVAILABLE refresh (429/5xx/network) → wait Retry-After (capped 5 s), retry ONCE,
 *    then show a friendly notice — never log out, never clear localStorage;
 *  - concurrent 401s share ONE refresh (single-flight), serialised across tabs via Web Locks.
 */

const OK: RefreshResult = { ok: true };
const INVALID: RefreshResult = { ok: false, reason: 'invalid' };
const BUSY = (retryAfterSec: number | null = 0, status: number | null = 429): RefreshResult =>
  ({ ok: false, reason: 'unavailable', status, retryAfterSec });
const r = (status: number) => new Response(null, { status });
const noSleep = () => Promise.resolve();

function setup(results: RefreshResult[], retryStatuses: number[] = [], clock = { t: 0 }) {
  const refresh = vi.fn(async () => results.shift() ?? INVALID);
  const sleep = vi.fn(noSleep);
  const recover = createSessionRecovery({ refresh, sleep, withLock: (fn) => fn(), now: () => clock.t });
  const redirectToLogin = vi.fn();
  const notifyBusy = vi.fn();
  const onUnauthorized = createUnauthorizedHandler({ recover, redirectToLogin, notifyBusy });
  const retry = vi.fn(async () => r(retryStatuses.shift() ?? 200));
  return { refresh, sleep, redirectToLogin, notifyBusy, onUnauthorized, retry };
}

describe('retryDelayMs', () => {
  it('honours Retry-After, capped at 5 s; defaults to 1 s', () => {
    expect(retryDelayMs(2)).toBe(2000);
    expect(retryDelayMs(120)).toBe(5000);
    expect(retryDelayMs(null)).toBe(1000);
    expect(retryDelayMs(undefined)).toBe(1000);
    expect(retryDelayMs(-3)).toBe(0);
  });
});

describe('unauthorized handler', () => {
  it('refresh ok → the original request is retried and its response returned', async () => {
    const t = setup([OK], [200]);
    const res = await t.onUnauthorized(t.retry, r(401));
    expect(res.status).toBe(200);
    expect(t.redirectToLogin).not.toHaveBeenCalled();
  });

  it('refresh 429 then ok → waits Retry-After (capped), retries the refresh once, succeeds', async () => {
    const t = setup([BUSY(2), OK], [200]);
    const res = await t.onUnauthorized(t.retry, r(401));
    expect(t.sleep).toHaveBeenCalledWith(2000);
    expect(t.refresh).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(t.redirectToLogin).not.toHaveBeenCalled();
  });

  it('refresh 429 twice → friendly notice (with the 429 status), NO logout, a friendly 503 (not the raw 401) returned', async () => {
    const t = setup([BUSY(30), BUSY(30)]);
    const original = r(401);
    const res = await t.onUnauthorized(t.retry, original);
    expect(t.sleep).toHaveBeenCalledWith(5000);
    expect(t.refresh).toHaveBeenCalledTimes(2);
    expect(t.notifyBusy).toHaveBeenCalledTimes(1);
    expect(t.notifyBusy).toHaveBeenCalledWith(429);
    expect(t.redirectToLogin).not.toHaveBeenCalled();
    // The screen's own error card must not say "Invalid token" while the user is still signed in.
    expect(res).not.toBe(original);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/too many requests/i);
    expect(body.error).not.toMatch(/token/i);
  });

  it('a 5xx / network outage notifies with ITS status (so the copy is not "too many requests")', async () => {
    const t = setup([BUSY(null, 503), BUSY(null, null)]);
    const res = await t.onUnauthorized(t.retry, r(401));
    expect(t.notifyBusy).toHaveBeenCalledWith(null);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/busy or unreachable|offline/i);
  });

  it('refresh invalid but the original now succeeds (another tab already rotated) → success, no logout', async () => {
    const t = setup([INVALID], [200]);
    const res = await t.onUnauthorized(t.retry, r(401));
    expect(t.retry).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(t.redirectToLogin).not.toHaveBeenCalled();
  });

  it('refresh invalid and the retry still 401s → logged out (session truly dead)', async () => {
    const t = setup([INVALID], [401]);
    await t.onUnauthorized(t.retry, r(401));
    expect(t.redirectToLogin).toHaveBeenCalledTimes(1);
    expect(t.notifyBusy).not.toHaveBeenCalled();
  });

  it('refresh ok but the retry still 401s → logged out', async () => {
    const t = setup([OK], [401]);
    await t.onUnauthorized(t.retry, r(401));
    expect(t.redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('several concurrent 401s share ONE refresh and redirect at most once', async () => {
    let release!: (v: RefreshResult) => void;
    const refresh = vi.fn(() => new Promise<RefreshResult>((res) => (release = res)));
    const recover = createSessionRecovery({ refresh, sleep: noSleep, withLock: (fn) => fn() });
    const redirectToLogin = vi.fn();
    const onUnauthorized = createUnauthorizedHandler({ recover, redirectToLogin, notifyBusy: vi.fn() });
    const retry = vi.fn(async () => r(401));
    const all = Promise.all([1, 2, 3].map(() => onUnauthorized(retry, r(401))));
    await Promise.resolve();
    release(INVALID);
    await all;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('a later 401 (after the first recovery settled) starts a fresh refresh', async () => {
    const t = setup([OK, OK], [200, 200]);
    await t.onUnauthorized(t.retry, r(401));
    await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(2);
  });

  it('the refresh runs inside the cross-tab lock', async () => {
    const lockCalls = vi.fn();
    const withLock = <T,>(fn: () => Promise<T>): Promise<T> => {
      lockCalls();
      return fn();
    };
    const refresh = vi.fn(async () => OK);
    const recover = createSessionRecovery({ refresh, sleep: noSleep, withLock });
    expect((await recover()).outcome).toBe('ok');
    expect(lockCalls).toHaveBeenCalledTimes(1);
  });

  it('a thrown refresh (server action transport failure) is treated as unavailable, not a logout', async () => {
    const refresh = vi.fn(async (): Promise<RefreshResult> => {
      throw new Error('network');
    });
    const recover = createSessionRecovery({ refresh, sleep: noSleep, withLock: (fn) => fn() });
    expect(await recover()).toEqual({ outcome: 'unavailable', status: null });
  });
});

describe('page-level cooldown after an unavailable refresh', () => {
  it('cooldownMs: Retry-After clamped to [10 s, 60 s]; unknown → 10 s', () => {
    expect(cooldownMs(30)).toBe(30_000);
    expect(cooldownMs(2)).toBe(10_000);
    expect(cooldownMs(600)).toBe(60_000);
    expect(cooldownMs(null)).toBe(10_000);
    expect(MIN_REFRESH_COOLDOWN_MS).toBe(10_000);
    expect(MAX_REFRESH_COOLDOWN_MS).toBe(60_000);
  });

  it('401s during the cooldown do NOT start another refresh run — each gets the friendly busy 503', async () => {
    const clock = { t: 1_000 };
    const t = setup([BUSY(30), BUSY(30), OK], [200], clock);
    await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(2);

    clock.t += 29_000; // still inside the 30 s Retry-After cooldown
    const many = await Promise.all([1, 2, 3, 4, 5].map(() => t.onUnauthorized(t.retry, r(401))));
    expect(many.every((x) => x.status === 503)).toBe(true);
    expect(t.refresh).toHaveBeenCalledTimes(2); // no new refresh while cooling down
    expect(t.retry).not.toHaveBeenCalled();
    expect(t.redirectToLogin).not.toHaveBeenCalled();
    expect(t.notifyBusy).toHaveBeenLastCalledWith(429);

    clock.t += 2_000; // cooldown over → the next 401 refreshes again (and succeeds)
    const res = await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(3);
    expect(res.status).toBe(200);
  });

  it('the cooldown is at least 10 s even with Retry-After: 0, and at most 60 s', async () => {
    const clock = { t: 0 };
    const t = setup([BUSY(0), BUSY(0), BUSY(999), BUSY(999)], [], clock);
    await t.onUnauthorized(t.retry, r(401));
    clock.t = 9_999;
    await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(2);
    clock.t = 10_000;
    await t.onUnauthorized(t.retry, r(401)); // new run → 999 s → capped at 60 s
    expect(t.refresh).toHaveBeenCalledTimes(4);
    clock.t = 10_000 + 59_999;
    await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(4);
  });

  it('no cooldown after an ok or invalid outcome', async () => {
    const clock = { t: 0 };
    const t = setup([OK, OK], [200, 200], clock);
    await t.onUnauthorized(t.retry, r(401));
    await t.onUnauthorized(t.retry, r(401));
    expect(t.refresh).toHaveBeenCalledTimes(2);
  });
});

describe('unavailable copy', () => {
  it('429 → the specific "too many requests"; anything else → neutral busy/unreachable', () => {
    expect(unavailableMessage(429)).toBe(TOO_MANY_REQUESTS_MESSAGE);
    expect(SERVICE_BUSY_MESSAGE).toBe('The service is busy or unreachable — please try again shortly.');
    for (const s of [503, 500, 408, null, undefined]) expect(unavailableMessage(s)).toBe(SERVICE_BUSY_MESSAGE);
  });

  it('navigator.onLine === false → the offline line instead of busy / too-many (any status)', () => {
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      for (const s of [429, 503, null]) {
        expect(unavailableMessage(s)).toBe("You're offline — check your connection and try again.");
      }
    } finally {
      spy.mockRestore();
    }
    expect(unavailableMessage(null)).toBe(SERVICE_BUSY_MESSAGE); // back online → busy copy again
  });
});
