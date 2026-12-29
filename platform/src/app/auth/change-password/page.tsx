'use client';

/**
 * Change password — signed-in, ANY role (docs/plans/FORGOT-PASSWORD-PLAN.md). Two modes:
 *
 *  - FORCED: an admin set this user's password (`mustChangePassword`). Reached from the login page, or
 *    from SessionExpiryGuard when any API call answers 403 `PASSWORD_CHANGE_REQUIRED` (both use
 *    `?required=1`). Explains why, and offers no portal navigation except "Log out" — the API refuses
 *    everything else until the password is changed anyway.
 *  - VOLUNTARY: the "Change password" item in every portal's header; a normal page with a way back.
 *
 * The mode is settled by GET /api/auth/me (the server's `mustChangePassword`) BEFORE the form shows — a
 * neutral "Checking your account…" state meanwhile, so voluntary users never see a flash of the forced
 * screen and a stale local flag can never trap anyone here. /me failing (offline / API down) → a retry
 * message (Log out still available); /me 401 → ONE session refresh (`refreshSession`, via the guard's
 * single-flight recovery) + one retry of /me, and only a 401 after that → "Sign in again" (a refresh that is
 * merely unavailable → the retry message). On a forced screen, coming back to the tab (focus /
 * visibilitychange) re-checks /me: changed elsewhere meanwhile → leave for the role home. Voluntary mode
 * shows "Back" in every state (loading / offline judged from the URL + stored hints); forced never does.
 *
 * Submit → `changePasswordAction` (server action: it receives this device's re-issued session and sets it
 * as httpOnly cookies). The button stays disabled until the action SETTLES — it may still change the
 * password, so there is no resubmit while in flight; after 20 s it says "Still working…" plus "This is taking
 * longer than usual…". A `retryable` answer (rejected refresh — maybe a lost refresh race) is retried ONCE
 * before "Sign in again". After a network error, every later failure adds "may already have been
 * changed". On success the stored user's `mustChangePassword` is cleared and the user goes to their role
 * home with a toast. The hidden username for password managers is /me's `email` (fallback: stored user).
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import toast from 'react-hot-toast';
import { ArrowLeft, LogOut } from 'lucide-react';
import { AuthError, AuthShell } from '@/components/auth/auth-shell';
import { PasswordField } from '@/components/auth/password-field';
import { getRoleHome, logout, updateStoredUser, type StoredUser } from '@/lib/auth-client';
import { changePasswordAction, type ChangePasswordResult } from '@/lib/change-password-action';
import { refreshSession } from '@/lib/auth-actions';
import { createSessionRecovery, type RecoveryResult } from '@/components/auth/SessionExpiryGuard';
import {
  CHANGE_TAKING_LONG_MESSAGE,
  FORCED_CHANGE_BUTTON,
  FORCED_CHANGE_EXPLANATION,
  FORCED_CHANGE_TITLE,
  MAYBE_ALREADY_CHANGED_HINT,
  MIN_PASSWORD_LENGTH,
  PASSWORD_CHANGED_MESSAGE,
  PASSWORD_MISMATCH_MESSAGE,
  REQUEST_TIMEOUT_MS,
  SAME_PASSWORD_MESSAGE,
  newPasswordProblem,
} from '@/lib/password-rules';

// The stored user is localStorage-backed (not reactive). The RAW string is the snapshot (stable between
// renders, unlike a freshly parsed object); the server/hydration snapshot is undefined.
const noopSubscribe = () => () => {};
const readStoredUserRaw = (): string | null => {
  try {
    return localStorage.getItem('user');
  } catch {
    return null;
  }
};
const serverStoredUserRaw = (): string | null | undefined => undefined;

/** After "Sign in again", the login page returns here (validated by lib/safe-next.ts). */
const SIGN_IN_AGAIN_HREF = `/auth/login?next=${encodeURIComponent('/auth/change-password')}`;
const NETWORK_ERROR = 'Network error. Please check your connection and try again.';
const ERROR_ID = 'change-password-error';

type Me = { role?: string; email?: string; mustChangePassword?: boolean };
type MeResult = { kind: 'ok'; me: Me } | { kind: 'unauthorized' } | { kind: 'failed' };

async function fetchMe(): Promise<MeResult> {
  try {
    const res = await fetch('/api/auth/me');
    if (res.status === 401) return { kind: 'unauthorized' };
    if (!res.ok) return { kind: 'failed' };
    const body = (await res.json().catch(() => null)) as { data?: Me } | null;
    return body?.data ? { kind: 'ok', me: body.data } : { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * /me, recovering an expired ~60 min access token first: SessionExpiryGuard never handles `/api/auth/*`
 * (nor `/auth/*` pages), so a 401 here is refreshed by THIS page — one session recovery (the guard's own
 * single-flight, cross-tab-locked `refreshSession` run) and one retry of /me:
 *  - recovered, or refresh REJECTED (it may be a lost refresh race — the browser may already hold the
 *    winner's cookies) → retry /me; still 401 → really signed out;
 *  - refresh only temporarily unavailable (429 / 5xx / network) → 'failed' (the retry screen), never
 *    "session ended" while the refresh cookie may well be valid.
 */
async function fetchMeRecovering(recover: () => Promise<RecoveryResult>): Promise<MeResult> {
  const first = await fetchMe();
  if (first.kind !== 'unauthorized') return first;
  const { outcome } = await recover();
  if (outcome === 'unavailable') return { kind: 'failed' };
  return fetchMe();
}

type FormError = {
  message: string;
  field: 'current' | 'new' | 'confirm' | null;
  sessionExpired: boolean;
  seq: number;
};

function ChangePasswordInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const storedRaw = useSyncExternalStore<string | null | undefined>(
    noopSubscribe,
    readStoredUserRaw,
    serverStoredUserRaw,
  );
  const stored = useMemo<StoredUser | null>(() => {
    if (!storedRaw) return null;
    try {
      return JSON.parse(storedRaw) as StoredUser;
    } catch {
      return null;
    }
  }, [storedRaw]);

  // Server truth. 'loading' until /me answers; the form only renders once it has ('ready').
  const [status, setStatus] = useState<'loading' | 'ready' | 'offline' | 'signedOut'>('loading');
  const [me, setMe] = useState<Me | null>(null);

  const applyMe = useCallback((data: Me) => {
    setMe(data);
    if (typeof data.mustChangePassword === 'boolean') updateStoredUser({ mustChangePassword: data.mustChangePassword });
  }, []);

  // One recovery per page (single-flight + cooldown live inside it), as in SessionExpiryGuard.
  const [recover] = useState(() => createSessionRecovery({ refresh: refreshSession }));

  const loadMe = useCallback(async () => {
    setStatus('loading');
    const r = await fetchMeRecovering(recover);
    if (r.kind === 'ok') {
      applyMe(r.me);
      setStatus('ready');
    } else setStatus(r.kind === 'unauthorized' ? 'signedOut' : 'offline');
  }, [applyMe, recover]);

  useEffect(() => {
    let cancelled = false;
    void fetchMeRecovering(recover).then((r) => {
      if (cancelled) return;
      if (r.kind === 'ok') {
        applyMe(r.me);
        setStatus('ready');
      } else setStatus(r.kind === 'unauthorized' ? 'signedOut' : 'offline');
    });
    return () => {
      cancelled = true;
    };
  }, [applyMe, recover]);

  // The server's flag wins; only if /me didn't carry one fall back to the URL / stored hint.
  const forced =
    typeof me?.mustChangePassword === 'boolean'
      ? me.mustChangePassword
      : searchParams.get('required') === '1' || stored?.mustChangePassword === true;
  const role = me?.role ?? stored?.role ?? null;
  const knownRole = getRoleHome(role) !== '/auth/login';
  const homeHref = getRoleHome(role);
  const email = me?.email ?? stored?.email ?? '';

  // Stale forced tab: the password may have been changed in another tab / device meanwhile. Re-check
  // /me when the user comes back to this tab; no longer required → leave the forced screen.
  useEffect(() => {
    if (status !== 'ready' || !forced) return;
    let checking = false;
    const recheck = async () => {
      if (checking || document.visibilityState === 'hidden') return;
      checking = true;
      const r = await fetchMe();
      checking = false;
      if (r.kind !== 'ok' || r.me.mustChangePassword !== false) return;
      applyMe(r.me);
      const home = getRoleHome(r.me.role ?? role);
      if (home !== '/auth/login') router.replace(home);
    };
    const onVisibility = () => void recheck();
    window.addEventListener('focus', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [status, forced, role, router, applyMe]);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  // The action has been running for > 20 s: keep waiting (it may still change the password), just say so.
  const [slow, setSlow] = useState(false);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
    },
    [],
  );
  const [error, setErrorState] = useState<FormError | null>(null);
  const [changed, setChanged] = useState(false);
  const submittingRef = useRef(false);
  // A previous attempt failed in transit — it may have changed the password after all, so every later
  // failure carries MAYBE_ALREADY_CHANGED_HINT (until a success).
  const hadNetworkErrorRef = useRef(false);
  // Monotonic: every error gets a new key, so an identical repeat is a new alert node (re-announced).
  const errorSeqRef = useRef(0);

  const setError = (message: string | null, field: FormError['field'] = null, sessionExpired = false) =>
    setErrorState(message === null ? null : { message, field, sessionExpired, seq: ++errorSeqRef.current });

  const canSubmit = currentPassword.length > 0 && newPassword.length > 0 && confirm.length > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    const problem = newPasswordProblem(newPassword, confirm);
    if (problem) {
      setError(problem, problem === PASSWORD_MISMATCH_MESSAGE ? 'confirm' : 'new');
      return;
    }
    if (newPassword === currentPassword) {
      setError(SAME_PASSWORD_MESSAGE, 'new');
      return;
    }
    submittingRef.current = true;
    setLoading(true);
    setSlow(false);
    // NOT a timeout: the action's worst case (refresh + retries) can outlast 20 s and may still change the
    // password, so the button stays disabled until it settles; at 20 s only the wording changes.
    if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
    slowTimerRef.current = setTimeout(() => setSlow(true), REQUEST_TIMEOUT_MS);
    let navigating = false;
    try {
      let result: ChangePasswordResult = await changePasswordAction(currentPassword, newPassword);
      // A rejected refresh may be a lost refresh race → once more, with the browser's current cookies.
      if (!result.ok && result.retryable) result = await changePasswordAction(currentPassword, newPassword);
      if (!result.ok) {
        const message = hadNetworkErrorRef.current ? `${result.error} ${MAYBE_ALREADY_CHANGED_HINT}` : result.error;
        if (result.networkError) {
          hadNetworkErrorRef.current = true;
          setError(message);
          return;
        }
        setError(message, result.wrongCurrentPassword ? 'current' : null, result.sessionExpired === true);
        return;
      }
      hadNetworkErrorRef.current = false;
      updateStoredUser({ mustChangePassword: false });
      toast.success(PASSWORD_CHANGED_MESSAGE);
      navigating = true;
      if (knownRole) {
        router.replace(homeHref);
        return;
      }
      // Role unknown (storage blocked and /me had none): ask the server once more, never the login page.
      const r = await fetchMe();
      const home = r.kind === 'ok' ? getRoleHome(r.me.role) : '/auth/login';
      if (home !== '/auth/login') router.replace(home);
      else {
        setChanged(true);
        router.back();
      }
    } catch {
      // The browser → server-action leg failed (offline / transport): the action may still have run.
      const hint = hadNetworkErrorRef.current ? ` ${MAYBE_ALREADY_CHANGED_HINT}` : '';
      hadNetworkErrorRef.current = true;
      setError(`${NETWORK_ERROR}${hint}`);
    } finally {
      if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
      setSlow(false);
      if (!navigating) {
        setLoading(false);
        submittingRef.current = false;
      }
    }
  };

  const logoutButton = (
    <button
      type="button"
      onClick={() => logout()}
      className="flex min-h-11 items-center gap-1.5 text-white/90 hover:text-white text-xs font-medium bg-white/10 hover:bg-white/20 rounded-xl px-3 py-2 active:scale-95 transition-all"
    >
      <LogOut className="h-4 w-4" aria-hidden="true" />
      Log out
    </button>
  );

  // Voluntary only (a forced user has nowhere else to go): back to the role home. Also shown while /me is
  // loading / unreachable, judged then from the URL + stored hints (`forced` falls back to them).
  const backLink =
    !forced && knownRole ? (
      <Link
        href={homeHref}
        className="mb-4 inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-gray-500 transition-colors hover:text-gray-800"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Back
      </Link>
    ) : null;

  if (status === 'loading') {
    return (
      <AuthShell title="Password">
        {backLink}
        <p role="status" className="text-center text-sm text-gray-500">
          Checking your account…
        </p>
      </AuthShell>
    );
  }

  if (status === 'offline') {
    return (
      <AuthShell title="Password" headerAction={logoutButton}>
        {backLink}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
          <p role="alert" className="text-sm text-gray-700 leading-relaxed">
            We couldn&apos;t check your account. Check your connection and try again.
          </p>
          <button
            type="button"
            onClick={() => void loadMe()}
            className="w-full mt-6 bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg active:scale-95 transition-all"
          >
            Try again
          </button>
        </div>
      </AuthShell>
    );
  }

  if (status === 'signedOut') {
    return (
      <AuthShell title="Password">
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
          <p role="alert" className="text-sm text-gray-700 leading-relaxed">
            Your session has ended. Sign in again, then change your password.
          </p>
          <a
            href={SIGN_IN_AGAIN_HREF}
            className="mt-6 block w-full text-center bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg active:scale-95 transition-all"
          >
            Sign in again
          </a>
        </div>
      </AuthShell>
    );
  }

  if (changed) {
    return (
      <AuthShell title="Password changed">
        <p role="status" className="text-center text-sm text-gray-700">
          {PASSWORD_CHANGED_MESSAGE}
        </p>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={forced ? FORCED_CHANGE_TITLE : 'Change password'}
      subtitle={forced ? undefined : 'Enter your current password, then choose a new one'}
      headerAction={forced ? logoutButton : undefined}
    >
      {forced ? (
        <p
          role="status"
          className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          {FORCED_CHANGE_EXPLANATION}
        </p>
      ) : (
        backLink
      )}

      <form onSubmit={submit} noValidate className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 fade-in">
        {/* For password managers: which account this new password belongs to (not shown, not editable). */}
        <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
        <PasswordField
          id="current-password"
          label="Current password"
          value={currentPassword}
          onChange={setCurrentPassword}
          autoComplete="current-password"
          placeholder={forced ? 'The password you signed in with' : 'Your current password'}
          invalid={error?.field === 'current'}
          errorId={ERROR_ID}
          autoFocus
        />
        <PasswordField
          id="new-password"
          label="New password"
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          placeholder="New password"
          hint={`At least ${MIN_PASSWORD_LENGTH} characters, different from your current one.`}
          invalid={error?.field === 'new'}
          errorId={ERROR_ID}
          className="mt-4"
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
            {error.sessionExpired && (
              <>
                {' '}
                <a href={SIGN_IN_AGAIN_HREF} className="font-semibold underline">
                  Sign in again
                </a>
              </>
            )}
          </AuthError>
        )}

        {/* The live region exists for the whole submit and is filled at 20 s, so the line is announced. */}
        {loading && (
          <p role="status" className={slow ? 'mt-4 text-sm text-gray-600' : undefined}>
            {slow ? CHANGE_TAKING_LONG_MESSAGE : ''}
          </p>
        )}

        <button
          type="submit"
          disabled={loading || !canSubmit}
          aria-busy={loading}
          className="w-full mt-6 bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-4 rounded-2xl text-lg disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
        >
          {loading ? (slow ? 'Still working…' : 'Saving…') : forced ? FORCED_CHANGE_BUTTON : 'Change password'}
        </button>
      </form>
    </AuthShell>
  );
}

export default function ChangePasswordPage() {
  // useSearchParams requires a Suspense boundary in the App Router.
  return (
    <Suspense fallback={null}>
      <ChangePasswordInner />
    </Suspense>
  );
}
