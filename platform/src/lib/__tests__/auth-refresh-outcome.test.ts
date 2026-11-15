import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOGOUT_TIMEOUT_MS, logoutViaBackend, refreshTokensViaBackend } from '@/lib/auth-refresh';

/**
 * refreshTokensViaBackend distinguishes "the session is INVALID" (401/403 → log in again) from "the
 * refresh endpoint is TEMPORARILY UNAVAILABLE" (429 / 5xx / network / timeout → keep the session and
 * retry later). Treating a 429 as a dead session is what logged busy users out.
 */

afterEach(() => vi.restoreAllMocks());

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('refreshTokensViaBackend outcome', () => {
  it('2xx with tokens → ok', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { data: { accessToken: 'a', refreshToken: 'r' } }));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'ok', accessToken: 'a', refreshToken: 'r' });
  });

  it.each([401, 403, 400])('%i → invalid (session genuinely dead / rejected)', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(status, { error: 'Session expired' }));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'invalid' });
  });

  // Only 400 (the API's ValidationPipe on a malformed token) / 401 / 403 say "this session is dead".
  // Anything else is NOT an answer about the session → unavailable (keep the user signed in).
  it.each([404, 405, 408, 409, 413, 422])('%i → unavailable (not an answer about the session)', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(status, {}));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status, retryAfterSec: null });
  });

  it('429 → unavailable, carrying Retry-After seconds', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(429, { error: 'Too many' }, { 'retry-after': '7' }));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status: 429, retryAfterSec: 7 });
  });

  it('429 with only a named-throttler Retry-After-<name> header → that value', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(429, {}, { 'retry-after-refreship': '12' }));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status: 429, retryAfterSec: 12 });
  });

  it.each([500, 502, 503])('%i → unavailable (no Retry-After → null)', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(status, {}));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status, retryAfterSec: null });
  });

  it('network error / timeout → unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status: null, retryAfterSec: null });
  });

  it('2xx without an access token (malformed body) → unavailable, never "invalid"', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { data: {} }));
    expect(await refreshTokensViaBackend('rt')).toEqual({ kind: 'unavailable', status: 200, retryAfterSec: null });
  });
});

describe('logoutViaBackend', () => {
  it('POSTs the refresh token to /v1/auth/logout with a short timeout; 204 → true', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    expect(await logoutViaBackend('rt-9')).toBe(true);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/v1\/auth\/logout$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ refreshToken: 'rt-9' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(LOGOUT_TIMEOUT_MS).toBeLessThanOrEqual(3_000);
  });

  it('a non-2xx or a network error / timeout → false (never throws)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await logoutViaBackend('rt')).toBe(false);
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    expect(await logoutViaBackend('rt')).toBe(false);
  });
});
