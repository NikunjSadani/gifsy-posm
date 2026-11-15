import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * refreshSession (the server action SessionExpiryGuard calls on an XHR 401) reports WHY a refresh
 * failed, and never touches the cookies unless it succeeded — a 429/5xx must not log anyone out.
 */

let refreshCookie: string | undefined = 'rt-1';
const cookieStore = {
  get: vi.fn((name: string) => (name === 'refresh_token' && refreshCookie ? { value: refreshCookie } : undefined)),
  set: vi.fn(),
  delete: vi.fn(),
};
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => cookieStore,
}));

import { logoutAction, refreshSession } from '@/lib/auth-actions';
import { loginAction } from '@/lib/field/login-action';

/** `refresh_backoff` expired with the SAME attributes the proxy sets it with (httpOnly, lax, path /). */
const BACKOFF_CLEARED = [
  'refresh_backoff',
  '',
  expect.objectContaining({ maxAge: 0, path: '/', httpOnly: true, sameSite: 'lax' }),
] as const;

beforeEach(() => {
  refreshCookie = 'rt-1';
  cookieStore.set.mockClear();
  cookieStore.delete.mockClear();
});
afterEach(() => vi.restoreAllMocks());

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe('refreshSession', () => {
  it('success → ok, and rotates both cookies', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res(200, { data: { accessToken: 'a.b.c', refreshToken: 'rt-2' } }));
    expect(await refreshSession()).toEqual({ ok: true });
    // the access cookie lives as long as the refresh cookie (7d); the JWT inside still expires
    expect(cookieStore.set).toHaveBeenCalledWith('token', 'a.b.c', expect.objectContaining({ maxAge: 60 * 60 * 24 * 7, httpOnly: true }));
    expect(cookieStore.set).toHaveBeenCalledWith('refresh_token', 'rt-2', expect.objectContaining({ maxAge: 60 * 60 * 24 * 7 }));
  });

  it('success clears the refresh_backoff marker (same attributes, maxAge 0)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res(200, { data: { accessToken: 'a.b.c', refreshToken: 'rt-2' } }));
    await refreshSession();
    expect(cookieStore.set).toHaveBeenCalledWith(...BACKOFF_CLEARED);
  });

  it('401 → { ok:false, reason:"invalid" }, cookies untouched', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res(401, {}));
    expect(await refreshSession()).toEqual({ ok: false, reason: 'invalid' });
    expect(cookieStore.set).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });

  it('429 → { ok:false, reason:"unavailable", retryAfterSec }, cookies untouched', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res(429, {}, { 'retry-after': '3' }));
    expect(await refreshSession()).toEqual({ ok: false, reason: 'unavailable', status: 429, retryAfterSec: 3 });
    expect(cookieStore.set).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });

  it('503 / network error → unavailable (status carried so the UI can word it)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(res(503, {}));
    expect(await refreshSession()).toEqual({ ok: false, reason: 'unavailable', status: 503, retryAfterSec: null });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await refreshSession()).toEqual({ ok: false, reason: 'unavailable', status: null, retryAfterSec: null });
  });

  it('no refresh cookie → invalid, without calling the API', async () => {
    refreshCookie = undefined;
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await refreshSession()).toEqual({ ok: false, reason: 'invalid' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('logoutAction (server-side single-session logout)', () => {
  it('revokes the session at the API with the refresh cookie, then clears both cookies', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    expect(await logoutAction()).toEqual({ success: true });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/v1\/auth\/logout$/);
    expect(JSON.parse(String(init.body))).toEqual({ refreshToken: 'rt-1' });
    expect(cookieStore.delete).toHaveBeenCalledWith('token');
    expect(cookieStore.delete).toHaveBeenCalledWith('refresh_token');
  });

  it('clears the refresh_backoff marker too (same attributes, maxAge 0) — even when the API call fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    await logoutAction();
    expect(cookieStore.set).toHaveBeenCalledWith(...BACKOFF_CLEARED);
  });

  it.each([
    ['a 5xx', () => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }))],
    ['a network error / timeout', () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))],
  ])('ALWAYS clears the cookies even on %s from the API', async (_label, mock) => {
    mock();
    await expect(logoutAction()).resolves.toEqual({ success: true });
    expect(cookieStore.delete).toHaveBeenCalledWith('token');
    expect(cookieStore.delete).toHaveBeenCalledWith('refresh_token');
  });

  it('no refresh cookie → no API call, cookies still cleared', async () => {
    refreshCookie = undefined;
    const spy = vi.spyOn(globalThis, 'fetch');
    await logoutAction();
    expect(spy).not.toHaveBeenCalled();
    expect(cookieStore.delete).toHaveBeenCalledWith('token');
  });
});

describe('loginAction', () => {
  it('a successful login clears the refresh_backoff marker (same attributes, maxAge 0)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      res(200, { data: { accessToken: 'a.b.c', refreshToken: 'rt-9', user: { id: 'u', name: 'n', role: 'ASM', email: 'e' } } }),
    );
    expect((await loginAction('e@k.in', 'pw', 'kwality')).ok).toBe(true);
    expect(cookieStore.set).toHaveBeenCalledWith(...BACKOFF_CLEARED);
  });

  it('a failed login leaves the marker alone', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res(401, { error: 'bad' }));
    await loginAction('e@k.in', 'pw', 'kwality');
    expect(cookieStore.set).not.toHaveBeenCalled();
  });
});
