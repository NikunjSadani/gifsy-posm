import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Same jose stub as proxy-hardening.test.ts: '<ROLE>-token' verifies as that role; 'expired-token' is
// genuine-but-expired; anything else is invalid.
vi.mock('jose', async (orig) => ({
  ...(await orig<typeof import('jose')>()),
  jwtVerify: vi.fn(async (t: string) => {
    const m = /^([A-Z_]+)-token$/.exec(t);
    if (m) return { payload: { sub: `user-${m[1]}`, role: m[1] } };
    if (t === 'expired-token') {
      throw Object.assign(new Error('expired'), { code: 'ERR_JWT_EXPIRED', payload: { sub: 'u', role: 'ASM' } });
    }
    throw new Error('invalid');
  }),
}));

import { proxy } from '@/proxy';

/** Forgot / reset password are public; change-password is any-authenticated-role (FORGOT-PASSWORD-PLAN.md). */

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

const ROLES = ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'ASM', 'AUDITOR', 'AUDITOR_ADMIN', 'VENDOR_HO', 'VENDOR_FIELD'];

describe('public password-reset paths', () => {
  it.each(['/auth/forgot-password', '/auth/reset-password', '/api/auth/forgot-password', '/api/auth/reset-password'])(
    '%s is reachable with NO session (no redirect, no 401) and never forwards a client Authorization',
    async (path) => {
      const res = await proxy(req(path, { authorization: 'Bearer forged' }));
      expect(isPassThrough(res)).toBe(true);
      expect(res.status).not.toBe(401);
      expect(forwarded(res, 'authorization')).toBeNull();
    },
  );

  it('matching is exact-or-segment, never a bare prefix', async () => {
    for (const path of ['/auth/forgot-passwordX', '/api/auth/reset-password-admin']) {
      const res = await proxy(req(path));
      expect(isPassThrough(res)).toBe(false);
    }
  });
});

describe('/auth/change-password — any authenticated role', () => {
  it.each(ROLES)('%s may open the page', async (role) => {
    const res = await proxy(req('/auth/change-password?required=1', { cookie: `token=${role}-token` }));
    expect(isPassThrough(res)).toBe(true);
    expect(location(res)).toBeNull();
  });

  it('with no session → the login page, returning here after sign-in (?next=, validated by safe-next)', async () => {
    const res = await proxy(req('/auth/change-password?required=1'));
    expect(location(res)).toBe('/auth/login?next=%2Fauth%2Fchange-password');
  });

  it('a REJECTED refresh → ?expired=1 and still ?next= back to change-password', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    const res = await proxy(req('/auth/change-password', { cookie: 'token=junk; refresh_token=dead' }));
    expect(location(res)).toBe('/auth/login?expired=1&next=%2Fauth%2Fchange-password');
  });

  it('other signed-out page visits get NO next (unchanged)', async () => {
    expect(location(await proxy(req('/field')))).toBe('/auth/login');
    expect(location(await proxy(req('/auth/change-passwordX')))).toBe('/auth/login');
  });
});

describe('/api/auth/change-password — server-action-only (it returns tokens in its JSON body)', () => {
  it.each(ROLES)('a browser call is 404 and never forwarded, even with a valid %s session', async (role) => {
    const res = await proxy(
      new NextRequest('https://posm.example.com/api/auth/change-password', {
        method: 'POST',
        headers: { cookie: `token=${role}-token` },
      }),
    );
    expect(res.status).toBe(404);
    expect(isPassThrough(res)).toBe(false);
    expect(forwarded(res, 'authorization')).toBeNull();
  });

  it('no session / sub-path → 404 too; a lookalike path is not blocked', async () => {
    expect((await proxy(req('/api/auth/change-password'))).status).toBe(404);
    expect((await proxy(req('/api/auth/change-password/x'))).status).toBe(404);
    expect((await proxy(req('/api/auth/change-password-x'))).status).toBe(401);
  });
});
