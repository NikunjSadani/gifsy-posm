import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { params, replaceMock, backMock, router, toastMock, actionMock, logoutMock, refreshMock } = vi.hoisted(() => {
  const replaceMock = vi.fn();
  const backMock = vi.fn();
  return {
    params: { current: new URLSearchParams() },
    replaceMock,
    backMock,
    router: { replace: replaceMock, back: backMock },
    toastMock: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
    actionMock: vi.fn(),
    logoutMock: vi.fn(),
    refreshMock: vi.fn(),
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => params.current }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('@/lib/change-password-action', () => ({ changePasswordAction: actionMock }));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn(), refreshSession: refreshMock }));
vi.mock('@/lib/auth-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth-client')>()),
  logout: logoutMock,
}));

import ChangePasswordPage from '../page';
import {
  FORCED_CHANGE_BUTTON,
  FORCED_CHANGE_EXPLANATION,
  FORCED_CHANGE_TITLE,
  CHANGE_TAKING_LONG_MESSAGE,
  MAYBE_ALREADY_CHANGED_HINT,
  PASSWORD_CHANGED_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  SAME_PASSWORD_MESSAGE,
} from '@/lib/password-rules';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const SIGN_IN_AGAIN = '/auth/login?next=%2Fauth%2Fchange-password';

let fetchMock: ReturnType<typeof vi.fn>;
/** Every /api/auth/me call answers with this user (a fresh Response each time). */
const meSays = (data: Record<string, unknown>) =>
  fetchMock.mockImplementation(async () => json(200, { success: true, data }));
const voluntaryMe = (role = 'VENDOR_FIELD') =>
  meSays({ id: 'u1', role, email: 'rep@kwality.in', mustChangePassword: false });
const forcedMe = (role = 'VENDOR_FIELD') => meSays({ id: 'u1', role, email: 'rep@kwality.in', mustChangePassword: true });

beforeEach(() => {
  fetchMock = vi.fn();
  voluntaryMe();
  vi.stubGlobal('fetch', fetchMock);
  params.current = new URLSearchParams();
  replaceMock.mockClear();
  backMock.mockClear();
  toastMock.success.mockClear();
  actionMock.mockReset();
  logoutMock.mockReset();
  refreshMock.mockReset();
  refreshMock.mockResolvedValue({ ok: false, reason: 'invalid' });
  localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'Rep', role: 'VENDOR_FIELD', phone: '' }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function fill(current: string, next: string, confirm = next, button: string | RegExp = 'Change password') {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(/^current password/i), current);
  await user.type(screen.getByLabelText(/^new password/i), next);
  await user.type(screen.getByLabelText(/^confirm/i), confirm);
  await user.click(screen.getByRole('button', { name: button }));
  return user;
}

describe('change password — mode settles from /api/auth/me before the form shows', () => {
  it('while /me is pending: a neutral loading state — no forced chrome, no form (even with ?required=1)', () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    params.current = new URLSearchParams('required=1');
    render(<ChangePasswordPage />);
    expect(screen.getByRole('status')).toHaveTextContent('Checking your account…');
    expect(screen.queryByText(FORCED_CHANGE_EXPLANATION)).toBeNull();
    expect(screen.queryByLabelText(/^current password/i)).toBeNull();
  });

  it('/me unreachable → a retry message with Log out; "Try again" loads the form', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<ChangePasswordPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't check your account/i);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Log out' }));
    expect(logoutMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText(/^current password/i)).toBeInTheDocument();
  });

  it('/me 401, refresh REJECTED and /me still 401 → "Sign in again" that returns here after sign-in', async () => {
    fetchMock.mockImplementation(async () => json(401, { success: false }));
    render(<ChangePasswordPage />);
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', SIGN_IN_AGAIN);
    expect(refreshMock).toHaveBeenCalledTimes(1); // one refresh…
    expect(fetchMock).toHaveBeenCalledTimes(2); // …and one /me retry (a lost race would have passed here)
  });

  it('/me 401 with a valid refresh cookie → refreshed once, /me retried → the form (no "session ended")', async () => {
    refreshMock.mockResolvedValue({ ok: true });
    fetchMock
      .mockResolvedValueOnce(json(401, { success: false }))
      .mockResolvedValue(json(200, { success: true, data: { id: 'u1', role: 'ASM', email: 'a@k.in', mustChangePassword: false } }));
    render(<ChangePasswordPage />);
    expect(await screen.findByLabelText(/^current password/i)).toBeInTheDocument();
    expect(screen.queryByText(/session has ended/i)).toBeNull();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/auth/me', '/api/auth/me']);
  });

  it('/me 401 and the refresh only UNAVAILABLE (busy / offline) → the retry message, never "session ended"', async () => {
    refreshMock.mockResolvedValue({ ok: false, reason: 'unavailable', status: 503, retryAfterSec: 0 });
    fetchMock.mockImplementation(async () => json(401, { success: false }));
    render(<ChangePasswordPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't check your account/i);
    expect(screen.queryByRole('link', { name: 'Sign in again' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1); // no /me retry without a session
  });

  it('voluntary: "Back" is offered while loading and when /me is unreachable', async () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    render(<ChangePasswordPage />);
    expect(screen.getByRole('link', { name: /back/i })).toHaveAttribute('href', '/field');
    cleanup();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ChangePasswordPage />);
    await screen.findByRole('alert');
    expect(screen.getByRole('link', { name: /back/i })).toHaveAttribute('href', '/field');
  });

  it('forced hint (?required=1 / stored flag): NO "Back" while loading or offline', async () => {
    params.current = new URLSearchParams('required=1');
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    render(<ChangePasswordPage />);
    expect(screen.queryByRole('link', { name: /back/i })).toBeNull();
    cleanup();
    params.current = new URLSearchParams();
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'VENDOR_FIELD', mustChangePassword: true }));
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ChangePasswordPage />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('link', { name: /back/i })).toBeNull();
  });
});

describe('change password — forced mode', () => {
  it('server says required → explains why, title + button pair, only Log out in the header, no Back link', async () => {
    forcedMe();
    render(<ChangePasswordPage />);
    expect(await screen.findByText(FORCED_CHANGE_EXPLANATION)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: FORCED_CHANGE_TITLE })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: FORCED_CHANGE_BUTTON })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /back/i })).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Log out' }));
    expect(logoutMock).toHaveBeenCalledTimes(1);
  });

  it('/me without the flag → falls back to ?required=1 / the stored flag', async () => {
    meSays({ id: 'u1', role: 'ASM' });
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'ASM', mustChangePassword: true }));
    render(<ChangePasswordPage />);
    expect(await screen.findByText(FORCED_CHANGE_EXPLANATION)).toBeInTheDocument();
  });

  it('the server overrides a stale local flag: not required → voluntary, stored flag cleared', async () => {
    params.current = new URLSearchParams('required=1');
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'ASM', mustChangePassword: true }));
    voluntaryMe('ASM');
    render(<ChangePasswordPage />);
    expect(await screen.findByRole('link', { name: /back/i })).toHaveAttribute('href', '/review');
    expect(screen.queryByText(FORCED_CHANGE_EXPLANATION)).toBeNull();
    expect(JSON.parse(localStorage.getItem('user')!).mustChangePassword).toBe(false);
  });

  it('stale forced tab: on focus / visibilitychange /me is re-checked; no longer required → role home', async () => {
    forcedMe();
    render(<ChangePasswordPage />);
    await screen.findByText(FORCED_CHANGE_EXPLANATION);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange')); // tab hidden → no check
    });
    voluntaryMe(); // changed in another tab meanwhile
    const callsBefore = fetchMock.mock.calls.length;
    visibility.mockReturnValue('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field'));
    expect(fetchMock.mock.calls.length).toBe(callsBefore + 1);
    visibility.mockRestore();
  });

  it('stale forced tab, still required on focus → stays on the forced screen', async () => {
    forcedMe();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    render(<ChangePasswordPage />);
    await screen.findByText(FORCED_CHANGE_EXPLANATION);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByText(FORCED_CHANGE_EXPLANATION)).toBeInTheDocument();
    visibility.mockRestore();
  });

  it('success → stored flag cleared, toast, role home', async () => {
    forcedMe();
    actionMock.mockResolvedValue({ ok: true });
    render(<ChangePasswordPage />);
    await fill('Admin-set-1', 'my-own-pass-1', undefined, FORCED_CHANGE_BUTTON);
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field'));
    expect(actionMock).toHaveBeenCalledWith('Admin-set-1', 'my-own-pass-1');
    expect(toastMock.success).toHaveBeenCalledWith(PASSWORD_CHANGED_MESSAGE);
    expect(PASSWORD_CHANGED_MESSAGE).toBe("Password changed. You've been signed out on your other devices.");
    expect(JSON.parse(localStorage.getItem('user')!).mustChangePassword).toBe(false);
  });
});

describe('change password — voluntary mode', () => {
  it('normal page with a Back link to the role home, no forced explanation', async () => {
    render(<ChangePasswordPage />);
    expect(await screen.findByRole('heading', { name: 'Change password' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back/i })).toHaveAttribute('href', '/field');
    expect(screen.queryByText(FORCED_CHANGE_EXPLANATION)).toBeNull();
  });

  it('password managers: a hidden username field carries the account email', async () => {
    const { container } = render(<ChangePasswordPage />);
    await screen.findByLabelText(/^current password/i);
    const username = container.querySelector('input[name="username"]') as HTMLInputElement;
    expect(username).toHaveAttribute('autocomplete', 'username');
    expect(username).toHaveAttribute('type', 'email');
    expect(username.value).toBe('rep@kwality.in');
    expect(username.readOnly).toBe(true);
    expect(username.hidden).toBe(true);
    expect(username.form).toBe(container.querySelector('form'));
  });

  it('wrong current password → the API error, linked to the current-password field', async () => {
    actionMock.mockResolvedValue({ ok: false, error: 'Your current password is incorrect.', wrongCurrentPassword: true });
    render(<ChangePasswordPage />);
    await fill('wrong-one-1', 'my-own-pass-1');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Your current password is incorrect.');
    expect(alert).not.toHaveTextContent(MAYBE_ALREADY_CHANGED_HINT);
    expect(screen.getByLabelText(/^current password/i)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText(/^current password/i).getAttribute('aria-describedby')).toContain(alert.id);
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Change password' })).toBeEnabled();
  });

  it('an ended session → the error plus "Sign in again" (returns here after sign-in)', async () => {
    actionMock.mockResolvedValue({ ok: false, error: 'Your session has ended.', sessionExpired: true });
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', SIGN_IN_AGAIN);
    expect(actionMock).toHaveBeenCalledTimes(1);
  });

  it('409 "changed elsewhere" → shown with "Sign in again"', async () => {
    actionMock.mockResolvedValue({
      ok: false,
      error: 'Your password was just changed elsewhere. Sign in again.',
      sessionExpired: true,
    });
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent('Your password was just changed elsewhere.');
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', SIGN_IN_AGAIN);
  });

  it('a retryable (rejected-refresh) answer is retried ONCE; the retry succeeding → success', async () => {
    actionMock
      .mockResolvedValueOnce({ ok: false, error: 'Your session has ended.', sessionExpired: true, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/field'));
    expect(actionMock).toHaveBeenCalledTimes(2);
  });

  it('retryable twice → only then the session-ended message', async () => {
    actionMock.mockResolvedValue({ ok: false, error: 'Your session has ended.', sessionExpired: true, retryable: true });
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toBeInTheDocument();
    expect(actionMock).toHaveBeenCalledTimes(2);
  });

  it('a thrown server action → a visible network error', async () => {
    actionMock.mockRejectedValue(new Error('transport'));
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/network error/i);
  });

  it('after a network error, a wrong-current-password retry adds "may already have been changed"', async () => {
    actionMock
      .mockResolvedValueOnce({ ok: false, error: 'Network error. Please check your connection and try again.', networkError: true })
      .mockResolvedValueOnce({ ok: false, error: 'Your current password is incorrect.', wrongCurrentPassword: true });
    render(<ChangePasswordPage />);
    const user = await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/network error/i);
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(MAYBE_ALREADY_CHANGED_HINT));
    expect(screen.getByRole('alert')).toHaveTextContent('Your current password is incorrect.');
  });

  it('the action running > 20 s → still disabled ("Still working…" + "taking longer than usual"), no resubmit, until it settles (fake timers)', async () => {
    let settle: (r: unknown) => void = () => {};
    actionMock.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChangePasswordPage />);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(await screen.findByLabelText(/^current password/i), 'current-pass-1');
    await user.type(screen.getByLabelText(/^new password/i), 'my-own-pass-1');
    await user.type(screen.getByLabelText(/^confirm/i), 'my-own-pass-1');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    // The status live region is already there (empty) before the 20 s mark, so the line gets announced.
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(region).toHaveTextContent('');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    const button = await screen.findByRole('button', { name: 'Still working…' });
    expect(button).toBeDisabled();
    expect(region).toHaveTextContent(CHANGE_TAKING_LONG_MESSAGE);
    expect(screen.queryByRole('alert')).toBeNull(); // not an error — it may still succeed
    expect(screen.queryByText(REQUEST_TIMEOUT_MESSAGE)).toBeNull();
    // No resubmit while in flight (Enter in a field / a click on the disabled button).
    await user.type(screen.getByLabelText(/^confirm/i), '{Enter}');
    await user.click(button);
    expect(actionMock).toHaveBeenCalledTimes(1);
    // Much later the action settles → its real outcome.
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      settle({ ok: false, error: 'Your current password is incorrect.', wrongCurrentPassword: true });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Your current password is incorrect.');
    expect(screen.queryByText(CHANGE_TAKING_LONG_MESSAGE)).toBeNull();
    expect(screen.getByRole('button', { name: 'Change password' })).toBeEnabled();
  });

  it.each([
    ['a session-ended answer', { ok: false, error: 'Your session has ended.', sessionExpired: true }],
    ['a 409 changed-elsewhere', { ok: false, error: 'Your password was just changed elsewhere. Sign in again.', sessionExpired: true }],
    ['a generic failure', { ok: false, error: 'Could not change your password. Please try again.' }],
  ])('after a network error, %s also carries "may already have been changed"', async (_l, second) => {
    actionMock.mockResolvedValueOnce({ ok: false, error: 'Network error.', networkError: true }).mockResolvedValueOnce(second);
    render(<ChangePasswordPage />);
    const user = await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/network error/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(MAYBE_ALREADY_CHANGED_HINT);
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(second.error));
    expect(screen.getByRole('alert')).toHaveTextContent(MAYBE_ALREADY_CHANGED_HINT);
  });

  it('after a THROWN action (transport failure), the next failure carries the hint too', async () => {
    actionMock
      .mockRejectedValueOnce(new Error('transport'))
      .mockResolvedValueOnce({ ok: false, error: 'Your session has ended.', sessionExpired: true });
    render(<ChangePasswordPage />);
    const user = await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/network error/i);
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(MAYBE_ALREADY_CHANGED_HINT));
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', SIGN_IN_AGAIN);
  });

  it('password managers: /me email wins over the stored user; the stored email is the fallback', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'VENDOR_FIELD', email: 'old@kwality.in' }));
    meSays({ id: 'u1', role: 'VENDOR_FIELD', email: 'server@kwality.in', mustChangePassword: false });
    const first = render(<ChangePasswordPage />);
    await screen.findByLabelText(/^current password/i);
    expect((first.container.querySelector('input[name="username"]') as HTMLInputElement).value).toBe('server@kwality.in');
    cleanup();
    meSays({ id: 'u1', role: 'VENDOR_FIELD', mustChangePassword: false });
    const second = render(<ChangePasswordPage />);
    await screen.findByLabelText(/^current password/i);
    expect((second.container.querySelector('input[name="username"]') as HTMLInputElement).value).toBe('old@kwality.in');
  });

  it('each show/hide toggle has its own accessible name', async () => {
    render(<ChangePasswordPage />);
    await screen.findByLabelText(/^current password/i);
    for (const [name, id] of [
      ['Show current password', 'current-password'],
      ['Show new password', 'new-password'],
      ['Show confirm new password', 'confirm-password'],
    ]) {
      const toggle = screen.getByRole('button', { name });
      expect(toggle).toHaveAttribute('aria-controls', id);
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
    }
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show current password' }));
    expect(screen.getByLabelText(/^current password/i)).toHaveAttribute('type', 'text');
    expect(screen.getByLabelText(/^new password/i)).toHaveAttribute('type', 'password');
  });

  it('role unknown (no stored user, /me without a role) → success never sends a signed-in user to /auth/login', async () => {
    localStorage.clear();
    meSays({ id: 'u1', mustChangePassword: false });
    actionMock.mockResolvedValue({ ok: true });
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    await vi.waitFor(() => expect(backMock).toHaveBeenCalledTimes(1));
    expect(replaceMock).not.toHaveBeenCalledWith('/auth/login');
    expect(await screen.findByText(PASSWORD_CHANGED_MESSAGE)).toBeInTheDocument();
  });

  it('same-as-current / too short / mismatch are caught before calling the server', async () => {
    render(<ChangePasswordPage />);
    await fill('same-pass-12', 'same-pass-12');
    expect(await screen.findByRole('alert')).toHaveTextContent(SAME_PASSWORD_MESSAGE);
    expect(screen.getByLabelText(/^new password/i)).toHaveAttribute('aria-invalid', 'true');
    cleanup();
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'short');
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 8/);
    cleanup();
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1', 'my-own-pass-2');
    expect(await screen.findByRole('alert')).toHaveTextContent(/don't match/);
    expect(screen.getByLabelText(/^confirm/i)).toHaveAttribute('aria-invalid', 'true');
    expect(actionMock).not.toHaveBeenCalled();
  });

  it('busy while saving (disabled, one call only)', async () => {
    actionMock.mockReturnValue(new Promise(() => {}));
    render(<ChangePasswordPage />);
    await fill('current-pass-1', 'my-own-pass-1');
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(actionMock).toHaveBeenCalledTimes(1);
  });
});
