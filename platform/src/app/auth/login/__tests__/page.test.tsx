import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

// The proxy sends a page navigation here with ?busy=429 (rate limited) or ?busy=1 (5xx / network) when
// the silent refresh was only TEMPORARILY unavailable — the session is still alive, so the notice must
// not say "expired", and only a 429 may say "too many requests".

const { params, toastMock, replaceMock, router } = vi.hoisted(() => {
  const replaceMock = vi.fn();
  return {
    params: { current: new URLSearchParams() },
    toastMock: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
    replaceMock,
    router: { replace: replaceMock }, // stable, like Next's real router instance
  };
});
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => params.current,
}));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/components/pwa/install-button', () => ({ InstallButton: () => null }));
vi.mock('@/lib/field/login-action', () => ({ loginAction: vi.fn() }));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn() }));

import LoginPage from '../page';
import { safeNextPath } from '@/lib/safe-next';

beforeEach(() => {
  toastMock.mockClear();
  replaceMock.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('login page notices', () => {
  it('?busy=1 (5xx / network) → a NEUTRAL busy-or-unreachable notice — not "too many", not "expired"', () => {
    params.current = new URLSearchParams('busy=1');
    render(<LoginPage />);
    expect(toastMock).toHaveBeenCalledTimes(1);
    const msg = String(toastMock.mock.calls[0][0]);
    expect(msg).toBe('The service is busy or unreachable — please try again shortly.');
    expect(msg).not.toMatch(/too many/i);
    expect(msg).not.toMatch(/expired/i);
  });

  it('?busy=429 → the specific "too many requests" notice', () => {
    params.current = new URLSearchParams('busy=429');
    render(<LoginPage />);
    const msg = String(toastMock.mock.calls[0][0]);
    expect(msg).toMatch(/too many requests/i);
    expect(msg).not.toMatch(/expired/i);
  });

  it('?expired=1 → the session-expired notice (unchanged)', () => {
    params.current = new URLSearchParams('expired=1');
    render(<LoginPage />);
    expect(String(toastMock.mock.calls[0][0])).toMatch(/session expired/i);
  });

  it('offline (navigator.onLine === false) + ?busy=… → the offline line, not the busy one', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    params.current = new URLSearchParams('busy=429');
    render(<LoginPage />);
    expect(String(toastMock.mock.calls[0][0])).toBe("You're offline — check your connection and try again.");
  });
});

describe('login page — params are stripped after the notice (no repeat on reload)', () => {
  it.each(['busy=1', 'busy=429&next=%2Ffield', 'expired=1'])('?%s → router.replace("/auth/login")', (qs) => {
    params.current = new URLSearchParams(qs);
    render(<LoginPage />);
    expect(replaceMock).toHaveBeenCalledWith('/auth/login');
  });

  it('a plain /auth/login (no notice params) does not replace', () => {
    params.current = new URLSearchParams('');
    render(<LoginPage />);
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('login page — busy "Try again" link', () => {
  it('?busy=1&next=/field/outlets?x=1 → a "Try again" link back to that same-origin path', () => {
    params.current = new URLSearchParams({ busy: '1', next: '/field/outlets?x=1' });
    render(<LoginPage />);
    expect(screen.getByRole('link', { name: /try again/i }).getAttribute('href')).toBe('/field/outlets?x=1');
  });

  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example',
    'javascript:alert(1)',
    'field',
    '/auth/login?busy=1',
  ])('an unsafe next (%s) renders NO link', (next) => {
    params.current = new URLSearchParams({ busy: '1', next });
    render(<LoginPage />);
    expect(screen.queryByRole('link', { name: /try again/i })).toBeNull();
  });

  it('?expired=1&next=… shows no "Try again" link (only for busy)', () => {
    params.current = new URLSearchParams({ expired: '1', next: '/field' });
    render(<LoginPage />);
    expect(screen.queryByRole('link', { name: /try again/i })).toBeNull();
  });
});

describe('safeNextPath', () => {
  it('accepts same-origin relative paths only', () => {
    expect(safeNextPath('/field')).toBe('/field');
    expect(safeNextPath('/admin/sites?page=2#top')).toBe('/admin/sites?page=2#top');
    for (const bad of [null, '', 'field', '//x.y', '/\\x.y', 'https://x.y/', 'javascript:1', '/a\nb', '/auth/login', '/auth/login?x=1']) {
      expect(safeNextPath(bad)).toBeNull();
    }
  });
});
