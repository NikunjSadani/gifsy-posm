import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Same jose stub pattern as proxy-hardening.test.ts: the token string names the role it carries.
vi.mock('jose', async (orig) => ({
  ...(await orig<typeof import('jose')>()),
  jwtVerify: vi.fn(async (t: string) => {
    const roles: Record<string, string> = {
      'aa-token': 'AUDITOR_ADMIN',
      'aud-token': 'AUDITOR',
      'ho-token': 'CLIENT_ADMIN',
    };
    if (roles[t]) return { payload: { sub: `u-${t}`, role: roles[t] } };
    throw new Error('invalid');
  }),
}));

import { proxy, ROLE_ROUTES } from '@/proxy';

/**
 * Multi-auditor (docs/plans/MULTI-AUDITOR-PLAN.md §5): the AUDITOR_ADMIN area `/auditor-admin`.
 * `/auditor-admin` starts with the string `/audit`, so the page gate must match WHOLE path segments —
 * otherwise the `/audit` rule would bounce the Auditor Admin out of their own area (and an AUDITOR
 * would pass the `/audit` rule for it).
 */

beforeEach(() => vi.stubEnv('JWT_SECRET', 'proxy-test-jwt-secret'));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const req = (path: string, token: string) =>
  new NextRequest(`https://posm.example.com${path}`, { headers: { cookie: `token=${token}` } });
const isPassThrough = (res: Response) => res.headers.get('x-middleware-next') === '1';
const redirectedToLogin = (res: Response) => (res.headers.get('location') ?? '').includes('/auth/login');

describe('/auditor-admin page gate', () => {
  it('is its own route entry for AUDITOR_ADMIN', () => {
    expect(ROLE_ROUTES['/auditor-admin']).toEqual(['AUDITOR_ADMIN']);
  });

  it.each(['/auditor-admin', '/auditor-admin/team', '/auditor-admin/queues/abc', '/auditor-admin/reports'])(
    'an Auditor Admin opens %s',
    async (path) => {
      const res = await proxy(req(path, 'aa-token'));
      expect(isPassThrough(res)).toBe(true);
    },
  );

  it.each(['aud-token', 'ho-token'])('%s cannot open /auditor-admin', async (token) => {
    const res = await proxy(req('/auditor-admin/team', token));
    expect(redirectedToLogin(res)).toBe(true);
  });

  it('an Auditor Admin cannot open the auditor console or the HO admin portal', async () => {
    expect(redirectedToLogin(await proxy(req('/audit', 'aa-token')))).toBe(true);
    expect(redirectedToLogin(await proxy(req('/audit/installations', 'aa-token')))).toBe(true);
    expect(redirectedToLogin(await proxy(req('/admin/team', 'aa-token')))).toBe(true);
  });

  it('an auditor still opens /audit, and HO opens /audit and /admin/team', async () => {
    expect(isPassThrough(await proxy(req('/audit/installations', 'aud-token')))).toBe(true);
    expect(isPassThrough(await proxy(req('/audit/installations', 'ho-token')))).toBe(true);
    expect(isPassThrough(await proxy(req('/admin/team', 'ho-token')))).toBe(true);
  });

  it('segment matching does not open a look-alike prefix: /admin-x is not /admin', async () => {
    // A path that merely starts with a gated prefix string is not gated by it — it falls through to
    // the app (which 404s). It must never be mistaken for the gated area.
    const res = await proxy(req('/auditors', 'ho-token'));
    expect(isPassThrough(res)).toBe(true);
  });
});
