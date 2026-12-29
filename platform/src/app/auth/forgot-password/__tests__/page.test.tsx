import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/lib/field/config', () => ({ CLIENT_ID: 'client-test-1' }));

import ForgotPasswordPage from '../page';
import {
  FORGOT_EMAIL_STORAGE_KEY,
  FORGOT_PASSWORD_HELP,
  FORGOT_RATE_LIMITED_MESSAGE,
  ONLY_NEWEST_LINK_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  forgotPasswordConfirmation,
} from '@/lib/password-rules';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

async function submitEmail(email: string) {
  const user = userEvent.setup();
  render(<ForgotPasswordPage />);
  await user.type(screen.getByLabelText('Email'), email);
  await user.click(screen.getByRole('button', { name: 'Send reset link' }));
  return user;
}

describe('forgot password page', () => {
  it('posts { email, clientId } to the public API and shows the generic confirmation for the TYPED email', async () => {
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    await submitEmail('  rep@kwality.in ');
    expect(await screen.findByText(forgotPasswordConfirmation('rep@kwality.in'))).toBeInTheDocument();
    expect(screen.getByText(ONLY_NEWEST_LINK_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText(FORGOT_PASSWORD_HELP)).toBeInTheDocument();
    // Honest about the API's 5-minute "one live link" rule (a repeat within 5 min sends nothing).
    expect(screen.getByRole('status')).toHaveTextContent(
      "Asked a moment ago? We won't send another for 5 minutes — check the earlier email.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/forgot-password');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ email: 'rep@kwality.in', clientId: 'client-test-1' });
    expect(init.signal).toBeInstanceOf(AbortSignal); // 20 s timeout (the API answers in ~5 s, constant time)
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/auth/login');
  });

  it('the confirmation copy never confirms the account exists; it says 24 h, newest link, spam, admin', () => {
    expect(forgotPasswordConfirmation('a@b.co')).toBe("If a@b.co is registered, we've sent a reset link. It works for 24 hours.");
    expect(ONLY_NEWEST_LINK_MESSAGE).toBe('Only the most recent link works.');
    expect(FORGOT_PASSWORD_HELP).toBe('Check your spam folder too. Not received it? Ask your administrator.');
  });

  it('"Use a different email" → back to the form with the email kept', async () => {
    fetchMock.mockResolvedValue(json(200, { success: true, data: { ok: true } }));
    const user = await submitEmail('rep@kwality.in');
    await user.click(await screen.findByRole('button', { name: 'Use a different email' }));
    expect(screen.getByLabelText('Email')).toHaveValue('rep@kwality.in');
    expect(screen.getByLabelText('Email')).toHaveFocus();
  });

  it('prefills the email handed over from the login page via sessionStorage (and consumes it)', async () => {
    sessionStorage.setItem(FORGOT_EMAIL_STORAGE_KEY, 'typed@kwality.in');
    render(<ForgotPasswordPage />);
    await vi.waitFor(() => expect(screen.getByLabelText('Email')).toHaveValue('typed@kwality.in'));
    expect(sessionStorage.getItem(FORGOT_EMAIL_STORAGE_KEY)).toBeNull();
  });

  it('429 → the per-email rate-limit message, form kept (no confirmation)', async () => {
    fetchMock.mockResolvedValue(json(429, { success: false, error: 'ThrottlerException: Too Many Requests' }));
    await submitEmail('rep@kwality.in');
    expect(await screen.findByRole('alert')).toHaveTextContent(FORGOT_RATE_LIMITED_MESSAGE);
    expect(FORGOT_RATE_LIMITED_MESSAGE).toBe(
      'Too many reset requests for this email. Wait 15 minutes and try again, or use the newest email we sent.',
    );
    expect(screen.queryByText(ONLY_NEWEST_LINK_MESSAGE)).toBeNull();
    expect(screen.getByRole('button', { name: 'Send reset link' })).toBeEnabled();
  });

  it('a timeout → "This is taking too long…"', async () => {
    fetchMock.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'));
    await submitEmail('rep@kwality.in');
    expect(await screen.findByRole('alert')).toHaveTextContent(REQUEST_TIMEOUT_MESSAGE);
  });

  it('network failure → a visible network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await submitEmail('rep@kwality.in');
    expect(await screen.findByRole('alert')).toHaveTextContent(/network error/i);
    expect(screen.queryByText(ONLY_NEWEST_LINK_MESSAGE)).toBeNull();
  });

  it('another non-2xx → the API error is shown and linked to the field', async () => {
    fetchMock.mockResolvedValue(json(400, { success: false, error: 'email must be an email' }));
    await submitEmail('rep@kwality.in');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('email must be an email');
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-describedby', alert.id);
  });

  it('a 5xx without a body → a generic, honest error', async () => {
    fetchMock.mockResolvedValue(new Response('oops', { status: 502 }));
    await submitEmail('rep@kwality.in');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not send the reset link. Please try again.');
  });

  it('a malformed email is caught before any request; a repeat is re-announced (new alert node)', async () => {
    const user = await submitEmail('not-an-email');
    const first = await screen.findByRole('alert');
    expect(first).toHaveTextContent('Enter the email address you sign in with.');
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).not.toBe(first));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submit is disabled while empty and while sending (no double submit)', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)));
    const user = userEvent.setup();
    render(<ForgotPasswordPage />);
    expect(screen.getByRole('button', { name: 'Send reset link' })).toBeDisabled();
    await user.type(screen.getByLabelText('Email'), 'rep@kwality.in');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    const busy = await screen.findByRole('button', { name: 'Sending…' });
    expect(busy).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(json(200, { success: true, data: { ok: true } }));
    expect(await screen.findByText(forgotPasswordConfirmation('rep@kwality.in'))).toBeInTheDocument();
  });

  it('has a back-to-sign-in link on the form', () => {
    render(<ForgotPasswordPage />);
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/auth/login');
  });
});
