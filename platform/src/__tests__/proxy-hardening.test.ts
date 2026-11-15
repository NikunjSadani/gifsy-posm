import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Same jose stub as proxy-refresh-unavailable.test.ts (jsdom's cross-realm Uint8Array trips jose):
//  'valid-token' / 'vendor-token' → verify; 'expired-token' → genuine but expired; else → invalid.
vi.mock('jose', async (orig) => ({
  ...(await orig<typeof import('jose')>()),
  jwtVerify: vi.fn(async (t: string) => {
    if (t === 'valid-token') return { payload: { sub: 'user-1', role: 'ASM' } };
    if (t === 'vendor-token') return { payload: { sub: 'user-2', role: 'VENDOR_HO', vendorId: 'v-1' } };
    if (t === 'expired-token') {
      throw Object.assign(new Error('"exp" claim timestamp check failed'), {
        code: 'ERR_JWT_EXPIRED',
        payload: { sub: 'user-1', role: 'VENDOR_FIELD' },
      });
    }
    throw new Error('invalid');
  }),
}));

import { proxy, REFRESH_BACKOFF_COOKIE } from '@/proxy';

/**
 * proxy.ts hardening (audit 2026-11-15):
 *  - Step 0 strips client-supplied identity headers (x-user-*, x-vendor-id) on EVERY request;
 *  - a prefetch never triggers a server-side refresh;
 *  - after an `unavailable` refresh a short httpOnly `refresh_backoff` cookie makes navigations within
 *    it skip the refresh call (so a busy refresh endpoint isn't hammered and its throttle extended);
 *  - `/api/auth/logout` is reachable with an expired token (exact match — NOT `/logout-all`).
 */

beforeEach(() => vi.stubEnv('JWT_SECRET', 'proxy-test-jwt-secret'));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(`https://posm.example.com${path}`, { headers });

const isPassThrough = (res: Response) => res.headers.get('x-middleware-next') === '1';
const location = (res: Response) => {
  const l = res.headers.get('location');
  return l ? new URL(l).pathname + new URL(l).search : null;
};
function forwarded(res: Response, name: string): string | null {
  const list = (res.headers.get('x-middleware-override-headers') ?? '').split(',').map((s) => s.trim());
  return list.includes(name) ? res.headers.get(`x-middleware-request-${name}`) : null;
}
const SPOOF = {
  'x-user-id': 'admin-1',
  'x-user-role': 'GIFSY_ADMIN',
  'x-user-client-id': 'other-tenant',
  'x-vendor-id': 'victim-vendor',
};
const IDENTITY = ['x-user-id', 'x-user-role', 'x-user-client-id', 'x-vendor-id'];

describe('Step 0 — inbound identity headers are stripped on EVERY request', () => {
  it.each([
    ['a public page', '/auth/login', {}],
    ['the public login API', '/api/auth/login', {}],
    ['/version', '/version', {}],
  ])('%s: spoofed x-user-* / x-vendor-id never reach the app or API', async (_l, path, extra) => {
    const res = await proxy(req(path, { ...SPOOF, ...extra }));
    expect(isPassThrough(res)).toBe(true);
    for (const h of IDENTITY) expect(forwarded(res, h)).toBeNull();
  });

  it('the expired-token page pass-through (refresh unavailable) forwards no identity headers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
    const res = await proxy(req('/field', { ...SPOOF, cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(isPassThrough(res)).toBe(true);
    for (const h of IDENTITY) expect(forwarded(res, h)).toBeNull();
  });

  it('an authed NON-vendor user: x-user-* are ours, and a spoofed x-vendor-id is removed', async () => {
    const res = await proxy(req('/api/sites', { ...SPOOF, cookie: 'token=valid-token' }));
    expect(forwarded(res, 'x-user-id')).toBe('user-1');
    expect(forwarded(res, 'x-user-role')).toBe('ASM');
    expect(forwarded(res, 'x-user-client-id')).toBeNull();
    expect(forwarded(res, 'x-vendor-id')).toBeNull();
  });

  it('an authed vendor user: x-vendor-id is overwritten with the token\'s own vendor', async () => {
    const res = await proxy(req('/api/sites', { ...SPOOF, cookie: 'token=vendor-token' }));
    expect(forwarded(res, 'x-vendor-id')).toBe('v-1');
    expect(forwarded(res, 'x-user-role')).toBe('VENDOR_HO');
  });
});

describe('prefetch never triggers a server-side refresh', () => {
  const PREFETCH_HEADERS: Record<string, string>[] = [
    { 'next-router-prefetch': '1' },
    { purpose: 'prefetch' },
    { 'sec-purpose': 'prefetch;prerender' },
    { 'x-middleware-prefetch': '1' },
  ];

  it.each(PREFETCH_HEADERS)('%o with an expired-but-genuine token → role-gated pass-through, no refresh call', async (h) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(req('/field', { ...h, cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(isPassThrough(res)).toBe(true);
    expect(forwarded(res, 'authorization')).toBeNull();
    expect(res.cookies.get('token')).toBeUndefined();
  });

  it('a prefetch is still role-gated (wrong portal → login redirect), still no refresh call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(req('/admin', { purpose: 'prefetch', cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(location(res)).toBe('/auth/login');
  });

  it('a prefetch with no genuine token → a plain 204 (no redirect, no refresh call)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(req('/field', { purpose: 'prefetch', cookie: 'refresh_token=rt-1' }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.status).toBe(204);
    expect(location(res)).toBeNull();
  });

  it('a normal (non-prefetch) navigation still refreshes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await proxy(req('/field', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('refresh_backoff cooldown cookie', () => {
  it('an unavailable refresh sets a short httpOnly backoff cookie (Retry-After clamped to 10–60 s)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '30' } }));
    const res = await proxy(req('/field', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    const c = res.cookies.get(REFRESH_BACKOFF_COOKIE);
    expect(c?.value).toBe('429');
    expect(c?.maxAge).toBe(30);
    expect(c?.httpOnly).toBe(true);
  });

  it.each([
    [2, 10],
    [600, 60],
  ])('Retry-After %i → backoff max-age %i', async (retryAfter, maxAge) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { status: 429, headers: { 'retry-after': String(retryAfter) } }),
    );
    const res = await proxy(req('/field', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(res.cookies.get(REFRESH_BACKOFF_COOKIE)?.maxAge).toBe(maxAge);
  });

  it('5xx / network (no Retry-After) → 30 s backoff, value "0" (not a 429)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const res = await proxy(req('/field', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(res.cookies.get(REFRESH_BACKOFF_COOKIE)?.value).toBe('0');
    expect(res.cookies.get(REFRESH_BACKOFF_COOKIE)?.maxAge).toBe(30);
  });

  it('within the backoff a navigation SKIPS the refresh call: genuine token → pass-through', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await proxy(req('/field', { cookie: `token=expired-token; refresh_token=rt-1; ${REFRESH_BACKOFF_COOKIE}=429` }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(isPassThrough(res)).toBe(true);
  });

  it('within the backoff with no genuine token → busy login notice carrying the remembered status', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    let res = await proxy(req('/field', { cookie: `refresh_token=rt-1; ${REFRESH_BACKOFF_COOKIE}=429` }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(location(res)).toBe('/auth/login?busy=429&next=%2Ffield');
    res = await proxy(req('/field', { cookie: `refresh_token=rt-1; ${REFRESH_BACKOFF_COOKIE}=0` }));
    expect(location(res)).toBe('/auth/login?busy=1&next=%2Ffield');
  });

  it('a REJECTED refresh (401) sets no backoff (only unavailability backs off)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    const res = await proxy(req('/field', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(res.cookies.get(REFRESH_BACKOFF_COOKIE)).toBeUndefined();
  });
});

describe('/api/auth/logout reachability', () => {
  it('reachable with an EXPIRED access token (the API authenticates it by the refresh token)', async () => {
    const res = await proxy(req('/api/auth/logout', { cookie: 'token=expired-token; refresh_token=rt-1' }));
    expect(isPassThrough(res)).toBe(true);
    expect(res.status).not.toBe(401);
  });

  it('public-path matching is EXACT: /api/auth/logout-all still needs (and gets) the Bearer', async () => {
    const res = await proxy(req('/api/auth/logout-all', { cookie: 'token=valid-token' }));
    expect(forwarded(res, 'authorization')).toBe('Bearer valid-token');
    const anon = await proxy(req('/api/auth/logout-all', { cookie: 'token=expired-token' }));
    expect(anon.status).toBe(401);
  });

  it('a public path never forwards a client-supplied Authorization', async () => {
    const res = await proxy(req('/api/auth/logout', { authorization: 'Bearer forged' }));
    expect(forwarded(res, 'authorization')).toBeNull();
  });
});
