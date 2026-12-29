import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { replaceMock, router } = vi.hoisted(() => {
  const replaceMock = vi.fn();
  return { replaceMock, router: { replace: replaceMock } };
});
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/image', () => ({ default: () => null }));

import ResetPasswordPage from '../page';
import {
  ONLY_NEWEST_LINK_MESSAGE,
  PASSWORD_MIN_MESSAGE,
  PASSWORD_MISMATCH_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  RESET_LINK_INVALID_MESSAGE,
  RESET_TOKEN_MAX_AGE_MS,
  RESET_TOKEN_STORAGE_KEY,
  loadResetToken,
  saveResetToken,
  tokenFromHash,
} from '@/lib/password-rules';
import { TOO_MANY_REQUESTS_MESSAGE } from '@/lib/api-client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  replaceMock.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const openLink = (hash: string) => window.history.replaceState(null, '', `/auth/reset-password${hash}`);

async function fillAndSubmit(pw: string, confirm: string) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(/^new password/i), pw);
  await user.type(screen.getByLabelText(/^confirm/i), confirm);
  await user.click(screen.getByRole('button', { name: 'Set new password' }));
  return user;
}

/** jsdom has no navigation: let the click's own handlers run, then stop next/link from navigating. */
function noNavigate(link: HTMLElement): HTMLElement {
  link.addEventListener('click', (e) => e.preventDefault());
  return link;
}

describe('tokenFromHash', () => {
  it('reads #token=… and treats absent / empty as ""', () => {
    expect(tokenFromHash('#token=abc_DEF-123')).toBe('abc_DEF-123');
    expect(tokenFromHash('#token=')).toBe('');
    expect(tokenFromHash('')).toBe('');
    expect(tokenFromHash('#other=1')).toBe('');
  });
});

describe('reset password page', () => {
  it('reads the token from the URL fragment, wipes it from the address bar, posts it, then → /auth/login?reset=1', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'ASM' }));
    openLink('#token=tok-123');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(<ResetPasswordPage />);
    await screen.findByLabelText(/^new password/i);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/auth/reset-password');

    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/login?reset=1'));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/reset-password');
    expect(JSON.parse(init.body)).toEqual({ token: 'tok-123', password: 'a-new-pass-1' });
    expect(localStorage.getItem('user')).toBeNull(); // every session was revoked
  });

  it.each([['no fragment', ''], ['an empty token', '#token=']])(
    '%s → the invalid-link state straight away, with a link to request a new one',
    async (_l, hash) => {
      openLink(hash);
      render(<ResetPasswordPage />);
      expect(await screen.findByRole('alert')).toHaveTextContent(RESET_LINK_INVALID_MESSAGE);
      expect(screen.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/auth/forgot-password');
      expect(screen.queryByLabelText(/^new password/i)).toBeNull();
    },
  );

  it('an expired / used link (API 400) → the invalid-link state', async () => {
    openLink('#token=old');
    fetchMock.mockResolvedValue(json(400, { success: false, error: RESET_LINK_INVALID_MESSAGE }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByRole('link', { name: 'Request a new link' })).toBeInTheDocument();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('a password-rule 400 stays on the form and shows the API message', async () => {
    openLink('#token=tok');
    fetchMock.mockResolvedValue(json(400, { success: false, error: 'Password must be at most 200 characters' }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent('Password must be at most 200 characters');
    expect(screen.getByLabelText(/^new password/i)).toBeInTheDocument();
  });

  it('too short / mismatched passwords are caught before any request', async () => {
    openLink('#token=tok');
    render(<ResetPasswordPage />);
    const user = await fillAndSubmit('short', 'short');
    expect(await screen.findByRole('alert')).toHaveTextContent(PASSWORD_MIN_MESSAGE);
    await user.clear(screen.getByLabelText(/^new password/i));
    await user.type(screen.getByLabelText(/^new password/i), 'long-enough-1');
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(await screen.findByText(PASSWORD_MISMATCH_MESSAGE)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('429 and network failures are shown', async () => {
    openLink('#token=tok');
    fetchMock.mockResolvedValueOnce(json(429, {})).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<ResetPasswordPage />);
    const user = await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_MANY_REQUESTS_MESSAGE);
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(await screen.findByText(/network error/i)).toBeInTheDocument();
  });

  it('show/hide toggles reveal the password', async () => {
    openLink('#token=tok');
    render(<ResetPasswordPage />);
    const input = await screen.findByLabelText(/^new password/i);
    expect(input).toHaveAttribute('type', 'password');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show new password' }));
    expect(input).toHaveAttribute('type', 'text');
    // Each toggle has its own accessible name.
    expect(screen.getByRole('button', { name: 'Show confirm new password' })).toHaveAttribute(
      'aria-controls',
      'confirm-password',
    );
    expect(screen.getByLabelText(/^confirm/i)).toHaveAttribute('type', 'password');
  });

  it('under React.StrictMode (double mount effect) a valid link still shows the form and posts its token', async () => {
    openLink('#token=strict-tok');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(
      <StrictMode>
        <ResetPasswordPage />
      </StrictMode>,
    );
    expect(await screen.findByLabelText(/^new password/i)).toBeInTheDocument();
    expect(screen.queryByText(RESET_LINK_INVALID_MESSAGE)).toBeNull();
    expect(window.location.hash).toBe('');
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/login?reset=1'));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).token).toBe('strict-tok');
  });

  it('a reload after the hash was stripped uses the token kept in sessionStorage; success clears it', async () => {
    openLink('');
    saveResetToken('kept-tok');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/login?reset=1'));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).token).toBe('kept-tok');
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('the token read from the hash is stored for a reload; a NEW hash token replaces an old stored one', async () => {
    saveResetToken('old-tok');
    openLink('#token=new-tok');
    render(<ResetPasswordPage />);
    await screen.findByLabelText(/^new password/i);
    expect(loadResetToken()).toBe('new-tok');
    const stored = JSON.parse(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)!);
    expect(stored).toEqual({ token: 'new-tok', savedAt: expect.any(Number) });
  });

  it('an empty #token= does NOT fall back to a stored token (and clears it)', async () => {
    saveResetToken('old-tok');
    openLink('#token=');
    render(<ResetPasswordPage />);
    expect(await screen.findByText(RESET_LINK_INVALID_MESSAGE)).toBeInTheDocument();
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('an invalid-link 400 (code RESET_LINK_INVALID) clears the stored token and says only the newest link works', async () => {
    openLink('#token=used');
    fetchMock.mockResolvedValue(json(400, { success: false, code: 'RESET_LINK_INVALID', error: 'whatever' }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByText(ONLY_NEWEST_LINK_MESSAGE)).toBeInTheDocument();
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('another emailed link opened in the same tab (hashchange) replaces the token', async () => {
    openLink('#token=first');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(<ResetPasswordPage />);
    await screen.findByLabelText(/^new password/i);
    act(() => {
      window.history.replaceState(null, '', '/auth/reset-password#token=second');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(window.location.hash).toBe('');
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).token).toBe('second');
  });

  it('sends a 20 s timeout signal; a timeout shows "taking too long"', async () => {
    openLink('#token=tok');
    fetchMock.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(REQUEST_TIMEOUT_MESSAGE);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('no stored user → success still works (nothing to clear, no crash)', async () => {
    openLink('#token=tok');
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/login?reset=1'));
  });

  it('a11y: both fields autocomplete new-password; errors are linked (aria-invalid + aria-describedby); toggle is aria-pressed', async () => {
    openLink('#token=tok');
    render(<ResetPasswordPage />);
    const pw = await screen.findByLabelText(/^new password/i);
    const confirm = screen.getByLabelText(/^confirm/i);
    expect(pw).toHaveAttribute('autocomplete', 'new-password');
    expect(confirm).toHaveAttribute('autocomplete', 'new-password');
    const user = await fillAndSubmit('a-new-pass-1', 'a-new-pass-2');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(PASSWORD_MISMATCH_MESSAGE);
    expect(confirm).toHaveAttribute('aria-invalid', 'true');
    expect(confirm.getAttribute('aria-describedby')).toContain(alert.id);
    expect(pw).not.toHaveAttribute('aria-invalid');
    // The same error again → a NEW alert node (re-announced), same text.
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).not.toBe(alert));
    expect(screen.getByRole('alert')).toHaveTextContent(PASSWORD_MISMATCH_MESSAGE);
    const toggle = screen.getByRole('button', { name: 'Show new password' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(pw).toHaveAttribute('type', 'text');
  });

  it('reload vs leave: while the page is open the token stays stored (a reload finds it); unmount clears it', async () => {
    openLink('#token=tok-live');
    const { unmount } = render(<ResetPasswordPage />);
    await screen.findByLabelText(/^new password/i);
    // A reload unloads the document WITHOUT running React cleanups → this is what the reloaded page sees.
    expect(loadResetToken()).toBe('tok-live');
    // (The reloaded page — a fresh mount with no fragment — using it is the "a reload after the hash was
    // stripped…" test above.) Leaving in-app (unmount) → gone from the tab.
    unmount();
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('StrictMode (double effect = mount/cleanup/mount) still leaves the token stored for a reload', async () => {
    openLink('#token=strict-keep');
    render(
      <StrictMode>
        <ResetPasswordPage />
      </StrictMode>,
    );
    await screen.findByLabelText(/^new password/i);
    expect(loadResetToken()).toBe('strict-keep');
  });

  it('"Back to sign in" on the form clears the stored token', async () => {
    openLink('#token=tok-back');
    render(<ResetPasswordPage />);
    await screen.findByLabelText(/^new password/i);
    expect(loadResetToken()).toBe('tok-back');
    await userEvent.setup().click(noNavigate(screen.getByRole('link', { name: 'Back to sign in' })));
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it.each(['Back to sign in', 'Request a new link'])('invalid-link screen: "%s" clears the stored token', async (name) => {
    openLink('');
    render(<ResetPasswordPage />);
    await screen.findByText(RESET_LINK_INVALID_MESSAGE);
    saveResetToken('late-tok'); // whatever might be stored by then
    await userEvent.setup().click(noNavigate(screen.getByRole('link', { name })));
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('a stored token older than 30 minutes is treated as missing (and removed); 29 minutes still works', async () => {
    openLink('');
    saveResetToken('stale-tok', Date.now() - RESET_TOKEN_MAX_AGE_MS - 60_000);
    render(<ResetPasswordPage />);
    expect(await screen.findByText(RESET_LINK_INVALID_MESSAGE)).toBeInTheDocument();
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
    cleanup();
    saveResetToken('fresh-tok', Date.now() - 29 * 60_000);
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith('/auth/login?reset=1'));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).token).toBe('fresh-tok');
  });

  it('an old plain-string stored value (pre-expiry format) is treated as missing', async () => {
    openLink('');
    sessionStorage.setItem(RESET_TOKEN_STORAGE_KEY, 'plain-tok');
    render(<ResetPasswordPage />);
    expect(await screen.findByText(RESET_LINK_INVALID_MESSAGE)).toBeInTheDocument();
    expect(sessionStorage.getItem(RESET_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('busy while saving (disabled, no double submit)', async () => {
    openLink('#token=tok');
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    render(<ResetPasswordPage />);
    await fillAndSubmit('a-new-pass-1', 'a-new-pass-1');
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
