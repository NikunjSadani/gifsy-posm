import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Stub signature verification (jose's HMAC key check trips over jsdom's cross-realm Uint8Array):
//  'valid-token'   → verifies
//  'expired-token' → signature OK but expired (jose throws ERR_JWT_EXPIRED carrying the payload)
//  anything else   → fails verification
vi.mock('jose', async (orig) => ({
  ...(await orig<typeof import('jose')>()),
  jwtVerify: vi.fn(async (t: string) => {
    if (t === 'valid-token') return { payload: { sub: 'user-1', role: 'VENDOR_FIELD' } };
    if (t === 'expired-token') {
      throw Object.assign(new Error('"exp" claim timestamp check failed'), {
        code: 'ERR_JWT_EXPIRED',
        payload: { sub: 'user-1', role: 'VENDOR_FIELD' },
      });
    }
    throw new Error('invalid');
  }),
}));

import { proxy } from '@/proxy';
import { ACCESS_COOKIE_MAX_AGE, REFRESH_MAX_AGE } from '@/lib/auth-refresh';

/**
 * proxy.ts on a PAGE navigation whose access token has expired: a refresh that is only TEMPORARILY
 * unavailable (429 / 5xx / network) must NOT bounce the user to login?expired=1 or touch the cookies.
 */

beforeEach(() => vi.stubEnv('JWT_SECRET', 'proxy-test-jwt-secret'));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const page = (path: string, cookie: string) =>
  new NextRequest(`https://posm.example.com${path}`, { headers: { cookie } });

const isPassThrough = (res: Response) => res.headers.get('x-middleware-next') === '1';
const location = (res: Response) => {
  const l = res.headers.get('location');
  return l ? new URL(l).pathname + new URL(l).search : null;
};
function forwarded(res: Response, name: string): string | null {
  const list = (res.headers.get('x-middleware-override-headers') ?? '').split(',').map((s) => s.trim());
  return list.includes(name) ? res.headers.get(`x-middleware-request-${name}`) : null;
}
const mock429 = () =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '30' } }));

describe('proxy — refresh temporarily unavailable', () => {
  it('429 with an expired-but-genuine token: lets the page through (role-gated), keeps cookies, no Bearer', async () => {
    mock429();
    const res = await proxy(page('/field', 'token=expired-token; refresh_token=rt-1'));
    expect(isPassThrough(res)).toBe(true);
    expect(location(res)).toBeNull();
    // session cookies neither rotated nor deleted (only the short refresh_backoff marker is set)
    expect(res.cookies.get('token')).toBeUndefined();
    expect(res.cookies.get('refresh_token')).toBeUndefined();
    expect(forwarded(res, 'authorization')).toBeNull(); // an expired token is never injected
  });

  it('429 with an expired token is still role-gated (wrong portal → login, not a pass-through)', async () => {
    mock429();
    const res = await proxy(page('/admin', 'token=expired-token; refresh_token=rt-1'));
    expect(isPassThrough(res)).toBe(false);
    expect(location(res)).toBe('/auth/login');
  });

  it('5xx and network errors behave the same as 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', { status: 503 }));
    expect(isPassThrough(await proxy(page('/field', 'token=expired-token; refresh_token=rt-1')))).toBe(true);
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(isPassThrough(await proxy(page('/field', 'token=expired-token; refresh_token=rt-1')))).toBe(true);
  });

  it('429 with NO usable access token → "busy" login notice (?busy=429), never ?expired=1, session cookies kept', async () => {
    mock429();
    for (const cookie of ['refresh_token=rt-1', 'token=forged; refresh_token=rt-1']) {
      const res = await proxy(page('/field', cookie));
      expect(location(res)).toBe('/auth/login?busy=429&next=%2Ffield');
      expect(res.cookies.get('token')).toBeUndefined();
      expect(res.cookies.get('refresh_token')).toBeUndefined();
    }
  });

  it('5xx with NO usable access token → ?busy=1 (neutral copy, not "too many requests")', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
    const res = await proxy(page('/field', 'refresh_token=rt-1'));
    expect(location(res)).toBe('/auth/login?busy=1&next=%2Ffield');
  });

  it('the busy redirect carries the requested path + query as `next` (for the login page "Try again" link)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
    const res = await proxy(page('/field/outlets?tab=done', 'refresh_token=rt-1'));
    const l = new URL(res.headers.get('location')!);
    expect(l.pathname).toBe('/auth/login');
    expect(l.searchParams.get('busy')).toBe('1');
    expect(l.searchParams.get('next')).toBe('/field/outlets?tab=done');
  });

  it('a long-lived cookie holding an EXPIRED JWT is never "logged in": /api 401s with no Bearer injected', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(page('/api/sites', 'token=expired-token; refresh_token=rt-1'));
    expect(res.status).toBe(401);
    expect(forwarded(res, 'authorization')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled(); // /api never refreshes in the proxy (SessionExpiryGuard owns it)
  });

  it('401 from refresh (session genuinely dead) still → /auth/login?expired=1', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    const res = await proxy(page('/field', 'token=expired-token; refresh_token=rt-1'));
    expect(location(res)).toBe('/auth/login?expired=1');
  });
});

/**
 * Server Actions (`POST` + `next-action` header — Next 16's ACTION_HEADER, which is NOT one of the
 * FLIGHT_HEADERS the proxy adapter strips, so it reaches here). The proxy must NEVER refresh and NEVER
 * redirect an action POST: refreshSession / logoutAction own the session. A proxy refresh would rotate
 * R1→R2 under logoutAction (which then revokes the wrong token) and double the refresh per recovery; a
 * 307 answering the action POST makes the action fail.
 */
describe('proxy — Server Action requests', () => {
  const action = (path: string, cookie: string, method = 'POST') =>
    new NextRequest(`https://posm.example.com${path}`, {
      method,
      headers: { cookie, 'next-action': '7f00c0ffee', 'content-type': 'text/plain;charset=UTF-8' },
    });
  const noSetCookie = (res: Response) => expect(res.headers.get('set-cookie')).toBeNull();

  it('expired token + refresh cookie → NO refresh call, NO redirect, NO Set-Cookie, no Bearer (pass-through)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(action('/field', 'token=expired-token; refresh_token=rt-1'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(isPassThrough(res)).toBe(true);
    expect(location(res)).toBeNull();
    noSetCookie(res);
    expect(forwarded(res, 'authorization')).toBeNull();
    expect(forwarded(res, 'x-user-id')).toBeNull();
  });

  it('no / forged token → still a pass-through without auth (never a login redirect)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const cookie of ['refresh_token=rt-1', 'token=forged; refresh_token=rt-1', '']) {
      const res = await proxy(action('/field', cookie));
      expect(isPassThrough(res)).toBe(true);
      expect(location(res)).toBeNull();
      noSetCookie(res);
      expect(forwarded(res, 'authorization')).toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('inside the refresh_backoff window → pass-through, not the ?busy redirect', async () => {
    const res = await proxy(action('/field', 'refresh_token=rt-1; refresh_backoff=429'));
    expect(isPassThrough(res)).toBe(true);
    expect(location(res)).toBeNull();
  });

  it('valid token → forwarded WITH the Bearer + identity', async () => {
    const res = await proxy(action('/field', 'token=valid-token; refresh_token=rt-1'));
    expect(isPassThrough(res)).toBe(true);
    expect(forwarded(res, 'authorization')).toBe('Bearer valid-token');
    expect(forwarded(res, 'x-user-id')).toBe('user-1');
  });

  it('valid token on a portal the role may not open → pass-through WITHOUT auth, not a redirect', async () => {
    const res = await proxy(action('/admin', 'token=valid-token; refresh_token=rt-1'));
    expect(isPassThrough(res)).toBe(true);
    expect(location(res)).toBeNull();
    expect(forwarded(res, 'authorization')).toBeNull();
  });

  it('a GET carrying next-action is NOT an action → normal navigation (silent refresh still runs)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: { accessToken: 'valid-token', refreshToken: 'rt-2' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const res = await proxy(action('/field', 'token=expired-token; refresh_token=rt-1', 'GET'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.cookies.get('refresh_token')?.value).toBe('rt-2');
  });

  it('a normal page navigation with an expired token still silently refreshes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: { accessToken: 'valid-token', refreshToken: 'rt-2' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const res = await proxy(page('/field', 'token=expired-token; refresh_token=rt-1'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isPassThrough(res)).toBe(true);
    expect(res.cookies.get('token')?.value).toBe('valid-token');
  });
});

describe('proxy — refresh_backoff is cleared on a successful refresh', () => {
  it('a successful silent refresh expires any refresh_backoff cookie (same attributes, maxAge 0)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: { accessToken: 'valid-token', refreshToken: 'rt-2' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const res = await proxy(page('/field', 'token=expired-token; refresh_token=rt-1'));
    const backoff = res.cookies.get('refresh_backoff');
    expect(backoff?.value).toBe('');
    expect(backoff?.maxAge).toBe(0);
    expect(backoff?.path).toBe('/');
    expect(backoff?.httpOnly).toBe(true);
    expect(backoff?.sameSite).toBe('lax');
  });
});

describe('proxy — access cookie lifetime = refresh cookie lifetime', () => {
  it('a successful silent refresh sets the token cookie for the REFRESH lifetime (not the JWT exp), so a later busy refresh can still let the page through', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: { accessToken: 'valid-token', refreshToken: 'rt-2' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const res = await proxy(page('/field', 'token=expired-token; refresh_token=rt-1'));
    expect(isPassThrough(res)).toBe(true);
    const tokenCookie = res.cookies.get('token');
    const refreshCookie = res.cookies.get('refresh_token');
    expect(tokenCookie?.value).toBe('valid-token');
    expect(tokenCookie?.maxAge).toBe(REFRESH_MAX_AGE);
    expect(ACCESS_COOKIE_MAX_AGE).toBe(REFRESH_MAX_AGE);
    expect(refreshCookie?.maxAge).toBe(REFRESH_MAX_AGE);
    expect(tokenCookie?.httpOnly).toBe(true);
  });
});
