import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// jose's HMAC key check trips over jsdom's cross-realm Uint8Array, so stub signature verification:
// the token string 'valid-token' verifies, anything else fails (the header logic is under test here).
vi.mock('jose', async (orig) => ({
  ...(await orig<typeof import('jose')>()),
  jwtVerify: vi.fn(async (t: string) => {
    if (t === 'valid-token') return { payload: { sub: 'user-1', role: 'VENDOR_FIELD' } };
    throw new Error('invalid');
  }),
}));

import { proxy } from '@/proxy';

/**
 * proxy.ts forwards the REAL client IP (+ shared secret) to the API on /api/* and on its own
 * server-side silent refresh, and strips any client-supplied copies of those headers.
 * NextResponse.next({ request: { headers } }) exposes the overridden request headers as
 * `x-middleware-request-<name>` (listed in `x-middleware-override-headers`) — what Next applies to the
 * rewritten backend request.
 */

const JWT_SECRET = 'proxy-test-jwt-secret';
const SECRET = 'shared-proxy-secret';


function forwarded(res: Response, name: string): string | null {
  const list = (res.headers.get('x-middleware-override-headers') ?? '').split(',').map((s) => s.trim());
  return list.includes(name) ? res.headers.get(`x-middleware-request-${name}`) : null;
}

const SPOOF = { 'x-posm-client-ip': '6.6.6.6', 'x-posm-proxy-secret': 'attacker-guess' };

beforeEach(() => {
  vi.stubEnv('JWT_SECRET', JWT_SECRET);
  vi.stubEnv('PROXY_SHARED_SECRET', SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('proxy — /api/* rewrite', () => {
  it('authed /api request: strips spoofed headers and injects the derived right-most XFF IP + secret', async () => {
    const req = new NextRequest('https://posm.example.com/api/sites', {
      headers: { ...SPOOF, 'x-forwarded-for': '6.6.6.6, 203.0.113.7', cookie: 'token=valid-token' },
    });
    const res = await proxy(req);
    expect(forwarded(res, 'x-posm-client-ip')).toBe('203.0.113.7');
    expect(forwarded(res, 'x-posm-proxy-secret')).toBe(SECRET);
    expect(forwarded(res, 'authorization')).toMatch(/^Bearer /);
  });

  it('public /api/auth/login also carries the pair', async () => {
    const req = new NextRequest('https://posm.example.com/api/auth/login', {
      method: 'POST',
      headers: { ...SPOOF, 'x-forwarded-for': '203.0.113.9' },
    });
    const res = await proxy(req);
    expect(forwarded(res, 'x-posm-client-ip')).toBe('203.0.113.9');
    expect(forwarded(res, 'x-posm-proxy-secret')).toBe(SECRET);
  });

  it('no PROXY_SHARED_SECRET → spoofed headers stripped and NOTHING injected', async () => {
    vi.stubEnv('PROXY_SHARED_SECRET', '');
    const req = new NextRequest('https://posm.example.com/api/auth/login', {
      method: 'POST',
      headers: { ...SPOOF, 'x-forwarded-for': '203.0.113.9' },
    });
    const res = await proxy(req);
    expect(forwarded(res, 'x-posm-client-ip')).toBeNull();
    expect(forwarded(res, 'x-posm-proxy-secret')).toBeNull();
  });

  it('no usable XFF → spoofed headers stripped, nothing injected (API falls back to its peer IP)', async () => {
    const req = new NextRequest('https://posm.example.com/api/auth/login', { method: 'POST', headers: SPOOF });
    const res = await proxy(req);
    expect(forwarded(res, 'x-posm-client-ip')).toBeNull();
    expect(forwarded(res, 'x-posm-proxy-secret')).toBeNull();
  });

  it('page (non-/api) requests never get the secret, and spoofed copies are stripped', async () => {
    const req = new NextRequest('https://posm.example.com/auth/login', {
      headers: { ...SPOOF, 'x-forwarded-for': '203.0.113.9' },
    });
    const res = await proxy(req);
    expect(forwarded(res, 'x-posm-client-ip')).toBeNull();
    expect(forwarded(res, 'x-posm-proxy-secret')).toBeNull();
  });
});

describe('proxy — server-side silent refresh', () => {
  it('sends the derived client IP + secret to /v1/auth/refresh', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { accessToken: 'not-a-jwt' } }), { status: 200 }),
    );
    const req = new NextRequest('https://posm.example.com/field', {
      headers: { ...SPOOF, 'x-forwarded-for': '1.1.1.1, 203.0.113.42', cookie: 'refresh_token=rt-1' },
    });
    await proxy(req);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/v1\/auth\/refresh$/);
    const sent = init?.headers as Record<string, string>;
    expect(sent['x-posm-client-ip']).toBe('203.0.113.42');
    expect(sent['x-posm-proxy-secret']).toBe(SECRET);
  });
});
