import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The server-side fetches to the API (login server action, refresh server action) forward the
 * browser's real IP (right-most X-Forwarded-For entry) + the shared secret.
 */

const requestHeaders = new Headers();
const cookieStore = {
  get: vi.fn((name: string) => (name === 'refresh_token' ? { value: 'rt-1' } : undefined)),
  set: vi.fn(),
  delete: vi.fn(),
};
vi.mock('next/headers', () => ({
  headers: async () => requestHeaders,
  cookies: async () => cookieStore,
}));

import { loginAction } from '@/lib/field/login-action';
import { refreshSession } from '@/lib/auth-actions';

const SECRET = 'shared-proxy-secret';

function sentHeaders(spy: { mock: { calls: unknown[][] } }): Record<string, string> {
  const init = spy.mock.calls[0][1] as RequestInit | undefined;
  return (init?.headers ?? {}) as Record<string, string>;
}

beforeEach(() => {
  vi.stubEnv('PROXY_SHARED_SECRET', SECRET);
  requestHeaders.set('x-forwarded-for', '6.6.6.6, 203.0.113.50');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  requestHeaders.delete('x-forwarded-for');
});

describe('loginAction', () => {
  it('sends the real client IP + secret to /v1/auth/login', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await loginAction('rep@k.in', 'pw', 'kwality');
    expect(String(spy.mock.calls[0][0])).toMatch(/\/v1\/auth\/login$/);
    const h = sentHeaders(spy);
    expect(h['x-posm-client-ip']).toBe('203.0.113.50');
    expect(h['x-posm-proxy-secret']).toBe(SECRET);
  });

  it('without PROXY_SHARED_SECRET sends neither header', async () => {
    vi.stubEnv('PROXY_SHARED_SECRET', '');
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await loginAction('rep@k.in', 'pw', 'kwality');
    const h = sentHeaders(spy);
    expect(h['x-posm-client-ip']).toBeUndefined();
    expect(h['x-posm-proxy-secret']).toBeUndefined();
  });
});

describe('refreshSession (auth-refresh server fetch)', () => {
  it('sends the real client IP + secret to /v1/auth/refresh', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await refreshSession();
    expect(String(spy.mock.calls[0][0])).toMatch(/\/v1\/auth\/refresh$/);
    const h = sentHeaders(spy);
    expect(h['x-posm-client-ip']).toBe('203.0.113.50');
    expect(h['x-posm-proxy-secret']).toBe(SECRET);
  });
});
