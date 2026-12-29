import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * changePasswordAction: bearer from the httpOnly cookie, one refresh+retry on a 401, re-issued tokens
 * become cookies, every failure is a clear message.
 */

const { jar, setMock } = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  setMock: vi.fn(),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { value: jar.get(n) } : undefined),
    set: (n: string, v: string, o: unknown) => {
      setMock(n, v, o);
      jar.set(n, v);
    },
  }),
  headers: async () => new Headers(),
}));

import { changePasswordAction } from '@/lib/change-password-action';
import { TOO_MANY_REQUESTS_MESSAGE } from '@/lib/api-client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  jar.clear();
  jar.set('token', 'access-1');
  jar.set('refresh_token', 'refresh-1');
  setMock.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const callTo = (i: number) => ({
  url: String(fetchMock.mock.calls[i][0]),
  init: fetchMock.mock.calls[i][1] as RequestInit & { headers: Record<string, string> },
});

describe('changePasswordAction', () => {
  it('posts current + new with the cookie bearer → ok', async () => {
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    expect(await changePasswordAction('old-pass-1', 'new-pass-1')).toEqual({ ok: true });
    const { url, init } = callTo(0);
    expect(url).toMatch(/\/v1\/auth\/change-password$/);
    expect(init.headers.Authorization).toBe('Bearer access-1');
    expect(JSON.parse(String(init.body))).toEqual({ currentPassword: 'old-pass-1', newPassword: 'new-pass-1' });
    expect(setMock).not.toHaveBeenCalled(); // plain { ok } → cookies untouched
  });

  it('a re-issued session in the response REPLACES both httpOnly cookies (the old session is revoked)', async () => {
    expect(jar.get('token')).toBe('access-1');
    expect(jar.get('refresh_token')).toBe('refresh-1');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { accessToken: 'access-2', refreshToken: 'refresh-2' } }));
    expect(await changePasswordAction('old-pass-1', 'new-pass-1')).toEqual({ ok: true });
    expect(jar.get('token')).toBe('access-2');
    expect(jar.get('refresh_token')).toBe('refresh-2');
    expect(setMock.mock.calls.find(([n]) => n === 'token')?.[2]).toMatchObject({ httpOnly: true });
    expect(setMock.mock.calls.find(([n]) => n === 'refresh_token')?.[2]).toMatchObject({ httpOnly: true });
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing else used the old cookies after success
  });

  it('409 (changed elsewhere) → the API message + sessionExpired, not retryable', async () => {
    fetchMock.mockResolvedValue(json(409, { success: false, error: 'Your password was just changed elsewhere. Sign in again.' }));
    expect(await changePasswordAction('a', 'b')).toEqual({
      ok: false,
      error: 'Your password was just changed elsewhere. Sign in again.',
      sessionExpired: true,
    });
  });

  it('wrong current password → flagged wrongCurrentPassword (incl. the lockout variant)', async () => {
    fetchMock.mockResolvedValueOnce(json(400, { success: false, error: 'Your current password is incorrect.' }));
    expect(await changePasswordAction('bad', 'new-pass-1')).toEqual({
      ok: false,
      error: 'Your current password is incorrect.',
      wrongCurrentPassword: true,
    });
    fetchMock.mockResolvedValueOnce(
      json(400, { success: false, error: 'Your current password is incorrect. Too many wrong attempts — locked.' }),
    );
    expect(await changePasswordAction('bad', 'new-pass-1')).toMatchObject({ wrongCurrentPassword: true });
  });

  it('400 → the API message verbatim', async () => {
    fetchMock.mockResolvedValue(json(400, { success: false, error: 'Current password is incorrect.' }));
    expect(await changePasswordAction('bad', 'new-pass-1')).toEqual({ ok: false, error: 'Current password is incorrect.' });
  });

  it('429 → the rate-limit message', async () => {
    fetchMock.mockResolvedValue(json(429, { success: false, error: 'ThrottlerException' }));
    expect(await changePasswordAction('a', 'b')).toEqual({ ok: false, error: TOO_MANY_REQUESTS_MESSAGE });
  });

  it('401 (expired access token) → refresh once, set the new cookies, retry with the new bearer', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { success: false, error: 'Unauthorized' }))
      .mockResolvedValueOnce(json(200, { success: true, data: { accessToken: 'access-R', refreshToken: 'refresh-R' } }))
      .mockResolvedValueOnce(json(200, { success: true, data: { ok: true } }));
    expect(await changePasswordAction('old-pass-1', 'new-pass-1')).toEqual({ ok: true });
    expect(callTo(1).url).toMatch(/\/v1\/auth\/refresh$/);
    expect(callTo(2).init.headers.Authorization).toBe('Bearer access-R');
    expect(jar.get('token')).toBe('access-R');
  });

  it('401 and the refresh is rejected → sessionExpired + retryable (maybe a lost refresh race)', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(401, {}));
    const r = await changePasswordAction('a', 'b');
    expect(r).toMatchObject({ ok: false, sessionExpired: true, retryable: true });
  });

  it('401 again AFTER a successful refresh → sessionExpired, not retryable', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, {}))
      .mockResolvedValueOnce(json(200, { success: true, data: { accessToken: 'access-R', refreshToken: 'refresh-R' } }))
      .mockResolvedValueOnce(json(401, {}));
    const r = await changePasswordAction('a', 'b');
    expect(r).toMatchObject({ ok: false, sessionExpired: true });
    expect(r).not.toHaveProperty('retryable');
  });

  it('401 with no refresh cookie → sessionExpired, no refresh call', async () => {
    jar.delete('refresh_token');
    fetchMock.mockResolvedValueOnce(json(401, {}));
    expect(await changePasswordAction('a', 'b')).toMatchObject({ ok: false, sessionExpired: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a network failure → a clear network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    expect(await changePasswordAction('a', 'b')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/network error/i),
      networkError: true,
    });
  });
});
