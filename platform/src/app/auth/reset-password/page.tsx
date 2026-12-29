'use client';

/**
 * Reset password — the page the emailed link opens: `/auth/reset-password#token=…`
 * (docs/plans/FORGOT-PASSWORD-PLAN.md). The token is in the URL FRAGMENT, so it never reaches any
 * server log or Referer header; it can only be read client-side.
 *
 * POST /api/auth/reset-password { token, password } (public, 20 s timeout). Success revokes every session
 * and does NOT sign in, so the user is sent to `/auth/login?reset=1` ("Password changed. Sign in with your
 * new password."). A missing / used / expired link → one clear message + a link to request a new one.
 *
 * Token lifecycle:
 *  - read from the fragment after mount, then stripped from the address bar (history.replaceState) so it
 *    doesn't linger in the visible URL / history;
 *  - a token already read is never overwritten by a later empty read (React StrictMode runs the mount
 *    effect twice in dev — the second run sees the already-stripped hash);
 *  - kept in sessionStorage (this tab only, key scoped to this page) so a RELOAD after the strip still
 *    works; a new `#token=` (another emailed link opened in this tab) replaces it;
 *  - stored as `{ token, savedAt }` with a 30-minute max age (older → treated as missing);
 *  - cleared from sessionStorage on success, when the API says the link is invalid, on "Back to sign in"
 *    / "Request a new link", and when the page unmounts (in-app navigation away). A reload does NOT
 *    unmount (cleanup never runs), so it still finds the token.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AuthError, AuthShell } from '@/components/auth/auth-shell';
import { PasswordField } from '@/components/auth/password-field';
import { TOO_MANY_REQUESTS_MESSAGE } from '@/lib/api-client';
import {
  MIN_PASSWORD_LENGTH,
  ONLY_NEWEST_LINK_MESSAGE,
  PASSWORD_MISMATCH_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  REQUEST_TIMEOUT_MS,
  RESET_LINK_INVALID_MESSAGE,
  clearResetToken,
  isTimeoutError,
  loadResetToken,
  newPasswordProblem,
  saveResetToken,
  timeoutSignal,
  tokenFromHash,
} from '@/lib/password-rules';

/** The API's `code` on the generic unusable-link 400 (api/src/auth/password.service.ts). */
const RESET_LINK_INVALID_CODE = 'RESET_LINK_INVALID';
const ERROR_ID = 'reset-error';

/**
 * Is this API error about the LINK (→ the invalid-link screen) rather than the password rules? Keyed on
 * the API's `code`; the exact-message match only covers the DTO's empty-token validation 400 (no code).
 */
function isLinkError(code: string | undefined, message: string): boolean {
  return code === RESET_LINK_INVALID_CODE || message === RESET_LINK_INVALID_MESSAGE;
}

/** Strip the fragment from the address bar (keeps path + query + history state). */
function stripHash(): void {
  if (window.location.hash) {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }
}

/**
 * The token for this visit: the fragment's (stored for a reload), or — only when there is NO fragment at
 * all — the one stored earlier in this tab. A fragment without a usable token (`#token=`) clears the
 * stored one and yields '' (the invalid-link screen), so an old link can't be silently reused.
 */
function readToken(): string {
  const hash = window.location.hash;
  if (hash && hash !== '#') {
    const fromHash = tokenFromHash(hash);
    if (fromHash) saveResetToken(fromHash);
    else clearResetToken();
    return fromHash;
  }
  return loadResetToken() ?? ''; // > 30 min old → gone (the invalid-link screen)
}

type FieldError = { message: string; field: 'password' | 'confirm' | null; seq: number };

function ResetPasswordInner() {
  const router = useRouter();
  // undefined = not read yet (the fragment only exists in the browser — SSR/hydration render nothing).
  const [token, setToken] = useState<string | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setErrorState] = useState<FieldError | null>(null);
  const [apiSaysLinkInvalid, setApiSaysLinkInvalid] = useState(false);
  const submittingRef = useRef(false);
  // Monotonic: every error gets a new key, so an identical repeat is a new alert node (re-announced).
  const errorSeqRef = useRef(0);

  const setError = (message: string | null, field: FieldError['field'] = null) =>
    setErrorState(message === null ? null : { message, field, seq: ++errorSeqRef.current });

  // The token this mount has read — survives React StrictMode's simulated unmount/remount (refs persist),
  // whose cleanup below wipes the stored copy.
  const tokenRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    let read = readToken();
    stripHash();
    if (!read && tokenRef.current) {
      // StrictMode's second run: the first run already read (and stripped) the fragment, and its cleanup
      // removed the stored copy → keep the token read, and store it again so a reload still works.
      read = tokenRef.current;
      saveResetToken(read);
    }
    tokenRef.current = read;
    setToken(read); // one-time read of a browser-only value (the URL fragment) after hydration

    // Another emailed link opened in this same tab only changes the fragment (no remount) → take it.
    const onHashChange = () => {
      if (!window.location.hash) return;
      const next = readToken();
      stripHash();
      tokenRef.current = next;
      setToken(next);
      setApiSaysLinkInvalid(false);
      setErrorState(null);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      // Leaving the page in-app (unmount) → the token must not linger in this tab. A RELOAD never runs
      // this (the document just unloads), so the stored copy is still there for the reloaded page.
      clearResetToken();
    };
  }, []);

  // "Back to sign in" / "Request a new link": the user is done with this link → drop it from the tab now.
  const forgetToken = () => clearResetToken();

  const linkInvalid = apiSaysLinkInvalid || token === '';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    const problem = newPasswordProblem(password, confirm);
    if (problem) {
      setError(problem, problem === PASSWORD_MISMATCH_MESSAGE ? 'confirm' : 'password');
      return;
    }
    submittingRef.current = true;
    setLoading(true);
    let navigating = false;
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
        signal: timeoutSignal(REQUEST_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as { success?: boolean; error?: string; code?: string } | null;
      if (res.ok && body?.success !== false) {
        clearResetToken(); // single-use: it's spent now
        // Every session was revoked by the reset — drop any stale routing hint before signing in again.
        try {
          if (localStorage.getItem('user') !== null) localStorage.removeItem('user');
        } catch {
          /* storage blocked */
        }
        navigating = true;
        router.replace('/auth/login?reset=1');
        return;
      }
      if (res.status === 429) {
        setError(TOO_MANY_REQUESTS_MESSAGE);
        return;
      }
      const message = body?.error || 'Could not set your new password. Please try again.';
      if (isLinkError(body?.code, message)) {
        clearResetToken();
        setApiSaysLinkInvalid(true);
      } else setError(message, res.status === 400 ? 'password' : null);
    } catch (err) {
      setError(isTimeoutError(err) ? REQUEST_TIMEOUT_MESSAGE : 'Network error. Please check your connection and try again.');
    } finally {
      // Stay disabled while leaving for the login page (no second submit of a now-used link).
      if (!navigating) {
        setLoading(false);
        submittingRef.current = false;
      }
    }
  };

  if (token === undefined) return null; // fragment not read yet (first render / SSR)

  if (linkInvalid) {
    return (
      <AuthShell title="Link not valid">
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
          <div role="alert" className="space-y-2 text-sm text-gray-700 leading-relaxed">
            <p>{RESET_LINK_INVALID_MESSAGE}</p>
            <p>{ONLY_NEWEST_LINK_MESSAGE}</p>
          </div>
          <Link
            href="/auth/forgot-password"
            onClick={forgetToken}
            className="mt-6 block w-full text-center bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg active:scale-95 transition-all"
          >
            Request a new link
          </Link>
          <p className="text-center text-sm mt-4">
            <Link
              href="/auth/login"
              onClick={forgetToken}
              className="inline-flex min-h-11 items-center px-2 font-medium text-[var(--brand-primary)] hover:underline"
            >
              Back to sign in
            </Link>
          </p>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Set a new password" subtitle="Choose a new password for your account">
      <form onSubmit={submit} noValidate className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
        <PasswordField
          id="new-password"
          label="New password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          placeholder="New password"
          hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
          invalid={error?.field === 'password'}
          errorId={ERROR_ID}
          autoFocus
        />
        <PasswordField
          id="confirm-password"
          label="Confirm new password"
          value={confirm}
          onChange={setConfirm}
          autoComplete="new-password"
          placeholder="Type it again"
          invalid={error?.field === 'confirm'}
          errorId={ERROR_ID}
          className="mt-4"
        />

        {error && (
          <AuthError key={error.seq} id={ERROR_ID}>
            {error.message}
          </AuthError>
        )}

        <button
          type="submit"
          disabled={loading || password.length === 0 || confirm.length === 0}
          aria-busy={loading}
          className="w-full mt-6 bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
        >
          {loading ? 'Saving…' : 'Set new password'}
        </button>

        <p className="text-center text-sm mt-4">
          <Link
            href="/auth/login"
            onClick={forgetToken}
            className="inline-flex min-h-11 items-center px-2 font-medium text-[var(--brand-primary)] hover:underline"
          >
            Back to sign in
          </Link>
        </p>
      </form>
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return <ResetPasswordInner />;
}
