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
vi.mock('@/lib/field/config', () => ({ CLIENT_ID: 'client-test-1' }));

import LoginPage from '../page';
import { safeNextPath } from '@/lib/safe-next';
import { loginAction } from '@/lib/field/login-action';
import userEvent from '@testing-library/user-event';
import { FORGOT_EMAIL_STORAGE_KEY, PASSWORD_RESET_DONE_MESSAGE } from '@/lib/password-rules';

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

describe('login page — forgot / reset password', () => {
  it('"Forgot password?" is a real link to /auth/forgot-password (no more "contact your administrator")', () => {
    params.current = new URLSearchParams('');
    render(<LoginPage />);
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/auth/forgot-password');
    expect(screen.queryByText(/contact your administrator/i)).toBeNull();
  });

  it('?reset=1 → the inline "Password changed" notice (no toast), and the param is stripped', async () => {
    params.current = new URLSearchParams('reset=1');
    render(<LoginPage />);
    // Announced: the live region exists EMPTY at mount and the text arrives afterwards.
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('');
    expect(await screen.findByText(PASSWORD_RESET_DONE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('status')).toBe(region); // same node, filled in place
    expect(region).toHaveTextContent(PASSWORD_RESET_DONE_MESSAGE);
    expect(PASSWORD_RESET_DONE_MESSAGE).toBe('Password changed. Sign in with your new password.');
    expect(toastMock).not.toHaveBeenCalled();
    expect(replaceMock).toHaveBeenCalledWith('/auth/login');
  });

  it('?reset=1 → the email field is focused (ready for the password manager to fill), also after the notice', async () => {
    params.current = new URLSearchParams('reset=1');
    render(<LoginPage />);
    expect(screen.getByLabelText('Email')).toHaveFocus();
    await screen.findByText(PASSWORD_RESET_DONE_MESSAGE);
    expect(screen.getByLabelText('Email')).toHaveFocus();
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'username');
  });

  it('"Forgot password?" hands the typed email to the forgot screen via sessionStorage (never the URL)', async () => {
    params.current = new URLSearchParams('');
    const user = userEvent.setup();
    render(<LoginPage />);
    await user.type(screen.getByLabelText('Email'), '  typed@kwality.in ');
    const link = screen.getByRole('link', { name: 'Forgot password?' });
    link.addEventListener('click', (e) => e.preventDefault()); // jsdom: no navigation
    await user.click(link);
    expect(sessionStorage.getItem(FORGOT_EMAIL_STORAGE_KEY)).toBe('typed@kwality.in');
    expect(link).toHaveAttribute('href', '/auth/forgot-password');
    expect(link.className).toContain('min-h-11'); // ≥ 44 px tap target
    sessionStorage.clear();
  });

  it('the show/hide toggle is a pressed-state toggle button', async () => {
    params.current = new URLSearchParams('');
    render(<LoginPage />);
    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'text');
  });

  it('no ?reset → no notice', () => {
    params.current = new URLSearchParams('');
    render(<LoginPage />);
    expect(screen.queryByText(PASSWORD_RESET_DONE_MESSAGE)).toBeNull();
  });
});

describe('login page — redirect after sign-in', () => {
  const signIn = async () => {
    params.current = new URLSearchParams('');
    const user = userEvent.setup();
    render(<LoginPage />);
    await user.type(screen.getByLabelText('Email'), 'rep@kwality.in');
    await user.type(screen.getByLabelText('Password'), 'some-pass-1');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
  };
  afterEach(() => localStorage.clear());

  it('mustChangePassword → the forced change-password screen, not the role home', async () => {
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: true },
    });
    await signIn();
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/change-password?required=1'));
    expect(JSON.parse(localStorage.getItem('user')!).mustChangePassword).toBe(true);
  });

  it('mustChangePassword false (or absent) → the role home as before', async () => {
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: false },
    });
    await signIn();
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field'));
    expect(replaceMock).not.toHaveBeenCalledWith('/auth/change-password?required=1');
  });

  const signInWith = async (qs: string) => {
    params.current = new URLSearchParams(qs);
    const user = userEvent.setup();
    render(<LoginPage />);
    await user.type(screen.getByLabelText('Email'), 'rep@kwality.in');
    await user.type(screen.getByLabelText('Password'), 'some-pass-1');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
  };

  it('?next=/auth/change-password (change-password "Sign in again") → back there after sign-in', async () => {
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: false },
    });
    await signInWith('next=%2Fauth%2Fchange-password');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/change-password'));
  });

  it('an unsafe ?next is ignored → the role home', async () => {
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: false },
    });
    await signInWith('next=https%3A%2F%2Fevil.example%2Fx');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field'));
  });

  const asRole = (role: string) =>
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'X', role, email: 'x@kwality.in', mustChangePassword: false },
    });

  it('?next inside the role\'s OWN portal is honoured (path + query kept)', async () => {
    asRole('VENDOR_FIELD');
    await signInWith('next=%2Ffield%2Foutlets%3Fx%3D1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field/outlets?x=1'));
  });

  it.each([
    ['VENDOR_FIELD', '/admin/users', '/field'],
    ['VENDOR_FIELD', '/vendor', '/field'],
    ['ASM', '/audit', '/review'],
    ['AUDITOR', '/auditor-admin', '/audit'],
    ['AUDITOR_ADMIN', '/audit/queue', '/auditor-admin'],
    ['VENDOR_HO', '/help', '/vendor'], // outside every portal → role home
  ])('%s with a cross-role / non-portal ?next=%s → ignored, role home %s', async (role, next, home) => {
    asRole(role);
    await signInWith(`next=${encodeURIComponent(next)}`);
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith(home));
    expect(replaceMock).not.toHaveBeenCalledWith(next);
  });

  it('CLIENT_ADMIN may return to /review (one of its own areas); change-password works for any role', async () => {
    asRole('CLIENT_ADMIN');
    await signInWith('next=%2Freview%2Fqueue');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/review/queue'));
    cleanup();
    replaceMock.mockClear();
    asRole('AUDITOR_ADMIN');
    await signInWith('next=%2Fauth%2Fchange-password');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/change-password'));
  });

  it('a forced change still wins over ?next', async () => {
    vi.mocked(loginAction).mockResolvedValue({
      ok: true,
      user: { id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: true },
    });
    await signInWith('next=%2Ffield%2Foutlets');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/change-password?required=1'));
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
