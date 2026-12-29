/**
 * Auth enforcement constants — the SINGLE SOURCE OF TRUTH for the platform-global
 * security parameters auth.service.ts enforces at runtime. Deployment-global (NOT
 * per-tenant), changed by editing this file / the deployment, never at runtime.
 */

/**
 * SHORT access-token lifetime — the JWT access-token `expiresIn`. Deliberately short
 * (60 minutes) so ordinary activity triggers a refresh roughly hourly; each refresh
 * slides the 7-day session row (SESSION_TTL_DAYS) and re-mints the access token, which
 * is what makes the rolling session non-inert. Env JWT_EXPIRES_IN may override.
 */
export const ACCESS_TTL = '60m';

/** Numeric minutes form of ACCESS_TTL. */
export const ACCESS_TTL_MINUTES = 60;

/** Minutes an issued login OTP remains valid before it expires. */
export const OTP_EXPIRY_MINUTES = 10;

/** Wrong-code attempts allowed against a single OTP before it is locked. */
export const OTP_MAX_ATTEMPTS = 3;

/** Rolling window (hours) over which per-phone OTP sends are counted for the anti-abuse cap. */
export const OTP_RESEND_WINDOW_HOURS = 1;

/** Max OTP sends permitted to a single phone within OTP_RESEND_WINDOW_HOURS. */
export const OTP_MAX_RESENDS_PER_WINDOW = 5;

/**
 * Sliding-session idle window (days). A session/refresh token stays valid for this many
 * days of INACTIVITY: every valid access (jwt.strategy guard) and every refresh
 * (auth.service.generateTokens) re-mints `UserSession.expiresAt = now + SESSION_TTL_DAYS`,
 * so an actively-used session never expires while an idle one lapses after 7 days.
 */
export const SESSION_TTL_DAYS = 7;

/** Lifetime (days) of a refresh token / session — points at the sliding-session window. */
export const REFRESH_TTL_DAYS = SESSION_TTL_DAYS;

/**
 * Forgot-password link lifetime (hours) — owner decision 2026-12-29 (docs/plans/FORGOT-PASSWORD-PLAN.md):
 * 24 h, single-use; a newer request invalidates every older unused link for that user.
 */
export const RESET_TOKEN_TTL_HOURS = 24;

/** Random bytes in a reset token (base64url-encoded in the link; only its SHA-256 is stored). */
export const RESET_TOKEN_BYTES = 32;

/**
 * CONSTANT response time (ms) of POST /auth/forgot-password (security audit 2026-12-29): EVERY request —
 * known, unknown, inactive, throttled-by-recent-link — returns at this floor, so timing doesn't reveal
 * whether an account exists. The DB work runs first; the email send is then raced against the floor
 * (`Promise.race([send, floor])`): a send still running at the floor is left to finish in the background
 * (its own `.catch` logs at ERROR). Set above a typical SMTP send (so on Cloud Run, which throttles CPU
 * after the response, the send normally completes inside the request).
 */
export const FORGOT_PASSWORD_MIN_RESPONSE_MS = 5_000;

/**
 * If an unused, unexpired link for the user was issued less than this long ago, a new forgot-password
 * request creates NO new link and sends NO email (generic 200, same timing) — stops an attacker from
 * flooding the inbox or churning links out from under the real user mid-recovery.
 */
export const RESET_LINK_REUSE_WINDOW_MS = 5 * 60_000;

/** Reset-token rows whose `expiresAt` is older than this are purged on each forgot-password request. */
export const RESET_TOKEN_PURGE_AFTER_MS = 7 * 24 * 60 * 60_000;
