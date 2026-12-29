'use client';

/**
 * Forgot password — request an emailed reset link (docs/plans/FORGOT-PASSWORD-PLAN.md).
 *
 * POST /api/auth/forgot-password { email, clientId } (public). The API answers 200 with the SAME body
 * whether or not the email belongs to an account (no account discovery), and always takes ~5 s (constant
 * time), so the request has a 20 s timeout. After a 200 this screen shows the same confirmation, echoing
 * back only what the user typed ("If <email> is registered…" — confirms nothing). Only real failures are
 * errors: 429 (5 per 15 min / 10 per 24 h per email), a timeout, a network failure, or another non-2xx.
 *
 * The email is prefilled from the login page's email box when the user had typed one — handed over via
 * sessionStorage (never a query param, so it can't land in logs / history).
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AuthError, AuthShell } from '@/components/auth/auth-shell';
import { CLIENT_ID } from '@/lib/field/config';
import {
  FORGOT_EMAIL_STORAGE_KEY,
  FORGOT_PASSWORD_HELP,
  FORGOT_RATE_LIMITED_MESSAGE,
  FORGOT_RECENT_REQUEST_NOTE,
  ONLY_NEWEST_LINK_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  REQUEST_TIMEOUT_MS,
  forgotPasswordConfirmation,
  isTimeoutError,
  sessionGet,
  sessionRemove,
  timeoutSignal,
} from '@/lib/password-rules';

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ERROR_ID = 'forgot-error';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  // The email the confirmation is about (null = still on the form).
  const [sentTo, setSentTo] = useState<string | null>(null);
  // `seq` re-keys the alert so a repeated identical error is announced again.
  const [error, setErrorState] = useState<{ message: string; emailInvalid: boolean; seq: number } | null>(null);
  // Synchronous double-submit guard (state re-renders too late for a fast double tap).
  const submittingRef = useRef(false);
  // Monotonic: every error gets a new key, so an identical repeat is a new alert node (re-announced).
  const errorSeqRef = useRef(0);

  const setError = (message: string | null, emailInvalid = false) =>
    setErrorState(message === null ? null : { message, emailInvalid, seq: ++errorSeqRef.current });

  // Prefill from the login page (sessionStorage hand-over), once, after mount (storage is browser-only).
  useEffect(() => {
    const handed = sessionGet(FORGOT_EMAIL_STORAGE_KEY);
    sessionRemove(FORGOT_EMAIL_STORAGE_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of a browser-only value after hydration
    if (handed) setEmail((cur) => cur || handed);
  }, []);

  const trimmed = email.trim();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    if (!EMAIL_SHAPE.test(trimmed)) {
      setError('Enter the email address you sign in with.', true);
      return;
    }
    if (!CLIENT_ID) {
      setError('Password reset is not configured yet (missing client id). Please contact support.');
      return;
    }
    submittingRef.current = true;
    setLoading(true);
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmed, clientId: CLIENT_ID }),
        signal: timeoutSignal(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        setSentTo(trimmed);
        return;
      }
      if (res.status === 429) {
        setError(FORGOT_RATE_LIMITED_MESSAGE);
        return;
      }
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error || 'Could not send the reset link. Please try again.', res.status >= 400 && res.status < 500);
    } catch (err) {
      setError(isTimeoutError(err) ? REQUEST_TIMEOUT_MESSAGE : 'Network error. Please check your connection and try again.');
    } finally {
      setLoading(false);
      submittingRef.current = false;
    }
  };

  // Back on the form with the email kept (the remounted input's autoFocus puts the cursor in it).
  const chooseDifferentEmail = () => {
    setSentTo(null);
    setError(null);
  };

  if (sentTo !== null) {
    return (
      <AuthShell title="Check your email">
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
          <div role="status" className="space-y-2 text-sm text-gray-700 leading-relaxed">
            <p className="break-words">{forgotPasswordConfirmation(sentTo)}</p>
            <p>{ONLY_NEWEST_LINK_MESSAGE}</p>
            <p>{FORGOT_RECENT_REQUEST_NOTE}</p>
            <p>{FORGOT_PASSWORD_HELP}</p>
          </div>
          <Link
            href="/auth/login"
            className="mt-6 block w-full text-center bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg active:scale-95 transition-all"
          >
            Back to sign in
          </Link>
          <button
            type="button"
            onClick={chooseDifferentEmail}
            className="mt-3 block w-full min-h-11 text-center text-sm font-medium text-[var(--brand-primary)] hover:underline"
          >
            Use a different email
          </button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Forgot password" subtitle="We'll email you a link to set a new password">
      <form onSubmit={submit} noValidate className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
        <label htmlFor="email" className="block text-sm font-medium text-gray-700 mb-2">
          Email
        </label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@company.com"
          aria-invalid={error?.emailInvalid ? true : undefined}
          aria-describedby={error?.emailInvalid ? ERROR_ID : undefined}
          className="w-full rounded-xl border-2 border-gray-200 px-4 py-3 text-base text-gray-900 focus:outline-none focus:border-[var(--brand-primary)] transition-colors"
          autoFocus
        />

        {error && (
          <AuthError key={error.seq} id={ERROR_ID}>
            {error.message}
          </AuthError>
        )}

        <button
          type="submit"
          disabled={loading || trimmed.length === 0}
          aria-busy={loading}
          className="w-full mt-6 bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
        >
          {loading ? 'Sending…' : 'Send reset link'}
        </button>

        <p className="text-center text-sm mt-4">
          <Link
            href="/auth/login"
            className="inline-flex min-h-11 items-center px-2 font-medium text-[var(--brand-primary)] hover:underline"
          >
            Back to sign in
          </Link>
        </p>
      </form>
    </AuthShell>
  );
}
