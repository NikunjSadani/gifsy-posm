/**
 * Password rules + shared copy for the self-service screens (reset via email link, change password). They mirror
 * the API's `api/src/common/password.ts` (MIN_PASSWORD_LENGTH = 8, MAX_PASSWORD_LENGTH = 200) and the
 * admin user form (`lib/admin/validation.ts`). The API is the real enforcement — this only lets the
 * screen say what's wrong before a round trip.
 */

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

export const PASSWORD_MIN_MESSAGE = `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
export const PASSWORD_MAX_MESSAGE = `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
export const PASSWORD_MISMATCH_MESSAGE = "The two passwords don't match";
/** Same wording as the API's SAME_AS_CURRENT_PASSWORD. */
export const SAME_PASSWORD_MESSAGE = 'Your new password must be different from the current one.';

/**
 * Forgot-password confirmation — the SAME wording for every 200 (the API never says whether the email
 * exists). It echoes back what the user TYPED ("If <email> is registered…"), which confirms nothing.
 */
export function forgotPasswordConfirmation(email: string): string {
  return `If ${email} is registered, we've sent a reset link. It works for 24 hours.`;
}
/** Shown under the confirmation and on the invalid-link screen: requesting again invalidates older links. */
export const ONLY_NEWEST_LINK_MESSAGE = 'Only the most recent link works.';
export const FORGOT_PASSWORD_HELP = 'Check your spam folder too. Not received it? Ask your administrator.';
/** The API sends no new link while one issued < 5 min ago is still unused (generic 200 either way). */
export const FORGOT_RECENT_REQUEST_NOTE =
  "Asked a moment ago? We won't send another for 5 minutes — check the earlier email.";
/** Forgot 429 (5 per 15 min / 10 per 24 h per email). */
export const FORGOT_RATE_LIMITED_MESSAGE =
  'Too many reset requests for this email. Wait 15 minutes and try again, or use the newest email we sent.';
/** A request that outlived its 20 s client timeout (forgot / reset / change). */
export const REQUEST_TIMEOUT_MESSAGE = 'This is taking too long. Check your connection and try again.';
export const REQUEST_TIMEOUT_MS = 20_000;
/**
 * Change password past {@link REQUEST_TIMEOUT_MS}: the server action may still change the password, so the
 * page keeps waiting (button disabled, "Still working…") and only says this — never a resubmit.
 */
export const CHANGE_TAKING_LONG_MESSAGE = 'This is taking longer than usual…';
/** Voluntary + forced change success (the API signs out every other device). */
export const PASSWORD_CHANGED_MESSAGE = "Password changed. You've been signed out on your other devices.";
/** Added to ANY failure that follows a network error / timeout (the earlier try may have landed). */
export const MAYBE_ALREADY_CHANGED_HINT = 'Your password may already have been changed — try signing in with the new one.';
/** The API's wrong-current-password message (api/src/auth/password.service.ts WRONG_CURRENT_PASSWORD). */
export const WRONG_CURRENT_PASSWORD_PREFIX = 'Your current password is incorrect.';

/** sessionStorage keys (tab-scoped; never a query param). */
export const RESET_TOKEN_STORAGE_KEY = 'posm.reset-password.token';
export const FORGOT_EMAIL_STORAGE_KEY = 'posm.forgot-password.email';

/**
 * The reset token kept for a reload (reset-password page) expires from this tab after 30 minutes: stored
 * as `{ token, savedAt }`; older (or unreadable / an old plain-string value) → treated as missing + removed.
 */
export const RESET_TOKEN_MAX_AGE_MS = 30 * 60_000;

export function saveResetToken(token: string, now: number = Date.now()): void {
  sessionSet(RESET_TOKEN_STORAGE_KEY, JSON.stringify({ token, savedAt: now }));
}

export function loadResetToken(now: number = Date.now()): string | null {
  const raw = sessionGet(RESET_TOKEN_STORAGE_KEY);
  if (raw === null) return null;
  let parsed: { token?: unknown; savedAt?: unknown } | null = null;
  try {
    parsed = JSON.parse(raw) as { token?: unknown; savedAt?: unknown } | null;
  } catch {
    parsed = null;
  }
  const token = typeof parsed?.token === 'string' ? parsed.token : '';
  const savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : NaN;
  const age = now - savedAt;
  if (!token || !Number.isFinite(age) || age < 0 || age > RESET_TOKEN_MAX_AGE_MS) {
    sessionRemove(RESET_TOKEN_STORAGE_KEY);
    return null;
  }
  return token;
}

export function clearResetToken(): void {
  sessionRemove(RESET_TOKEN_STORAGE_KEY);
}

/** Did this fetch fail because of `AbortSignal.timeout` (TimeoutError) rather than the network? */
export function isTimeoutError(e: unknown): boolean {
  return e instanceof DOMException ? e.name === 'TimeoutError' : (e as { name?: string } | null)?.name === 'TimeoutError';
}

/** `AbortSignal.timeout(ms)` where supported (undefined otherwise — the request then simply has no timeout). */
export function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

/** Read / write / clear a sessionStorage value; storage blocked → a no-op / null. */
export function sessionGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
export function sessionSet(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}
export function sessionRemove(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* storage blocked */
  }
}

/** Shown on the login page after `/auth/login?reset=1` (a successful reset via the emailed link). */
export const PASSWORD_RESET_DONE_MESSAGE = 'Password changed. Sign in with your new password.';

/** The API's one message for an unusable reset link (used when the link is missing from the URL too). */
export const RESET_LINK_INVALID_MESSAGE = 'This reset link is invalid or has expired. Request a new one.';

/** Forced change-password screen: the title + button pair (one wording, used together). */
export const FORCED_CHANGE_TITLE = 'Set your own password';
export const FORCED_CHANGE_BUTTON = 'Set my password';

/** Forced change-password screen: why the user is here. */
export const FORCED_CHANGE_EXPLANATION =
  'Your password was set by an administrator. Choose your own password to continue.';

/** The 403 code the API returns on every other route while a password change is pending. */
export const PASSWORD_CHANGE_REQUIRED_CODE = 'PASSWORD_CHANGE_REQUIRED';

/** Where a user with a pending (forced) password change is sent. */
export const FORCED_CHANGE_PASSWORD_URL = '/auth/change-password?required=1';

/**
 * The reset token from the emailed link's URL FRAGMENT (`/auth/reset-password#token=…` — a fragment
 * never reaches server logs or Referer headers). '' when absent / empty.
 */
export function tokenFromHash(hash: string): string {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  return (new URLSearchParams(raw).get('token') ?? '').trim();
}

/**
 * The first problem with a new password + its confirmation, or null when it can be submitted.
 * Length first (so the user fixes the password itself before retyping the confirmation).
 */
export function newPasswordProblem(password: string, confirm: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return PASSWORD_MIN_MESSAGE;
  if (password.length > MAX_PASSWORD_LENGTH) return PASSWORD_MAX_MESSAGE;
  if (password !== confirm) return PASSWORD_MISMATCH_MESSAGE;
  return null;
}
