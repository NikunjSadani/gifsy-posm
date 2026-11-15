import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Client logout ALWAYS clears local state and leaves for /auth/login, even if the server action fails. */

const { logoutActionMock } = vi.hoisted(() => ({ logoutActionMock: vi.fn() }));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: logoutActionMock }));

import { logout } from '@/lib/auth-client';

const realLocation = window.location;
let hrefSet: string | null;

beforeEach(() => {
  hrefSet = null;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...realLocation,
      set href(v: string) {
        hrefSet = v;
      },
    },
  });
  localStorage.setItem('user', JSON.stringify({ id: 'u1' }));
  localStorage.setItem('token', 'legacy');
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  logoutActionMock.mockReset();
  localStorage.clear();
});

describe('logout()', () => {
  it.each([
    ['succeeds', () => logoutActionMock.mockResolvedValue({ success: true })],
    ['throws (server action transport failure)', () => logoutActionMock.mockRejectedValue(new Error('network'))],
  ])('when the server action %s → localStorage cleared + redirected to login', async (_l, arrange) => {
    arrange();
    await logout();
    expect(logoutActionMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('user')).toBeNull();
    expect(localStorage.getItem('token')).toBeNull();
    expect(hrefSet).toBe('/auth/login');
  });
});
