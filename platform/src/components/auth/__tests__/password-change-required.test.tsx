import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('@/lib/auth-actions', () => ({ refreshSession: vi.fn(), logoutAction: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: vi.fn() }));

import SessionExpiryGuard, {
  createPasswordChangeRedirect,
  isPasswordChangeRequired,
  isSameOriginApi,
  mayNeedPasswordChange,
  shouldRedirectOnAuth,
} from '../SessionExpiryGuard';
import { refreshSession } from '@/lib/auth-actions';

/** 403 PASSWORD_CHANGE_REQUIRED → /auth/change-password?required=1 (once, no logout, never from /auth/*). */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const REQUIRED = { success: false, code: 'PASSWORD_CHANGE_REQUIRED', error: 'Please change your password to continue.' };

describe('pure decisions', () => {
  it('mayNeedPasswordChange: only an /api 403, never from an /auth/* page', () => {
    expect(mayNeedPasswordChange(403, '/api/sites', '/admin/sites')).toBe(true);
    expect(mayNeedPasswordChange(403, '/api/auth/assume-tenant', '/admin')).toBe(true);
    expect(mayNeedPasswordChange(401, '/api/sites', '/admin')).toBe(false);
    expect(mayNeedPasswordChange(403, '/version', '/admin')).toBe(false);
    expect(mayNeedPasswordChange(403, '/api/sites', '/auth/change-password')).toBe(false);
    expect(mayNeedPasswordChange(403, '/api/sites', '/auth/login')).toBe(false);
  });

  it('mayNeedPasswordChange: only SAME-ORIGIN /api URLs (a third-party ".../api/..." never navigates)', () => {
    const o = 'https://app.example';
    expect(mayNeedPasswordChange(403, '/api/sites', '/admin', o)).toBe(true);
    expect(mayNeedPasswordChange(403, 'https://app.example/api/sites', '/admin', o)).toBe(true);
    expect(mayNeedPasswordChange(403, 'https://evil.example/api/sites', '/admin', o)).toBe(false);
    expect(mayNeedPasswordChange(403, '//evil.example/api/sites', '/admin', o)).toBe(false);
    expect(mayNeedPasswordChange(403, 'https://maps.example/v1/api/x', '/admin', o)).toBe(false);
    expect(mayNeedPasswordChange(403, '/x/api/sites', '/admin', o)).toBe(false);
    expect(isSameOriginApi('/api/a', '')).toBe(false);
  });

  it('isPasswordChangeRequired reads the code from a CLONE (the caller can still read the body)', async () => {
    const res = json(403, REQUIRED);
    expect(await isPasswordChangeRequired(res)).toBe(true);
    expect((await res.json()).error).toBe('Please change your password to continue.');
    expect(await isPasswordChangeRequired(json(403, { success: false, error: 'Forbidden' }))).toBe(false);
    expect(await isPasswordChangeRequired(new Response('not json', { status: 403 }))).toBe(false);
  });

  it('the redirect fires at most once per page', () => {
    const nav = vi.fn();
    const go = createPasswordChangeRedirect(nav);
    go();
    go();
    go();
    expect(nav).toHaveBeenCalledTimes(1);
  });

  it('the 401 rule is unchanged (a 403 never triggers the refresh/login path)', () => {
    expect(shouldRedirectOnAuth(401, '/api/sites', '/admin')).toBe(true);
    expect(shouldRedirectOnAuth(403, '/api/sites', '/admin')).toBe(false);
  });
});

describe('the installed fetch patch', () => {
  const realLocation = window.location;
  const assign = vi.fn();
  const upstream = vi.fn();
  let pathname = '/admin/sites';

  beforeEach(() => {
    assign.mockReset();
    upstream.mockReset();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...realLocation,
        origin: realLocation.origin,
        assign,
        get pathname() {
          return pathname;
        },
      },
    });
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'CLIENT_ADMIN' }));
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    localStorage.clear();
  });

  // The guard installs its patch ONCE per module (like the real app), so set fetch before the first render.
  // Its once-per-page redirect latch is shared too → the "does not navigate" cases run FIRST.
  beforeAll(() => {
    window.fetch = upstream as unknown as typeof window.fetch;
    render(<SessionExpiryGuard />);
  });

  it('a cross-origin 403 PASSWORD_CHANGE_REQUIRED does not navigate', async () => {
    upstream.mockResolvedValue(json(403, REQUIRED));
    await window.fetch('https://evil.example/api/sites');
    expect(assign).not.toHaveBeenCalled();
  });

  it('an ordinary 403 does not navigate', async () => {
    upstream.mockResolvedValue(json(403, { success: false, error: 'Forbidden resource' }));
    const res = await window.fetch('/api/sites');
    expect(res.status).toBe(403);
    expect(assign).not.toHaveBeenCalled();
  });

  it('on an /auth/* page (the change-password screen itself) it never navigates — no loop', async () => {
    pathname = '/auth/change-password';
    upstream.mockResolvedValue(json(403, REQUIRED));
    await window.fetch('/api/sites');
    expect(assign).not.toHaveBeenCalled();
    pathname = '/admin/sites';
  });

  it('a 403 PASSWORD_CHANGE_REQUIRED → hard navigation to the forced screen, response returned unchanged, no logout', async () => {
    upstream.mockResolvedValue(json(403, REQUIRED));
    const res = await window.fetch('/api/sites');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(assign).toHaveBeenCalledWith('/auth/change-password?required=1');
    expect(JSON.parse(localStorage.getItem('user')!).mustChangePassword).toBe(true); // flagged, not cleared
    expect(refreshSession).not.toHaveBeenCalled();
    // A burst of further 403s on the same page doesn't navigate again.
    await window.fetch('/api/vendors');
    expect(assign).toHaveBeenCalledTimes(1);
  });
});
