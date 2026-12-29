import { createHash } from 'crypto';
import { SetMetadata, type ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import { normalizeEmail } from '../password';
import { BoundedThrottlerStorage } from './bounded-throttler-storage';
import { ipBucket, resolveClientIp } from './client-ip';

/**
 * Throttle BUCKET identity (rate-limit key) — who a request is counted against.
 *
 * WHY: the global throttle used to key on `req.ip`. Field reps on one mobile carrier sit behind
 * carrier-grade NAT (many phones → one public IP), so they all shared ONE 60/min bucket and the
 * Nearby map's page-draining burst 429'd everyone (staging logs 2026-11-15).
 *
 * POLICY (owner decision 2026-11-15, "A now"): limits are PER PERSON; per-IP limits are only a high
 * FLOOD BACKSTOP. Prod is served through the shared Gifsy Cloudflare proxy, so the "client IP" the API
 * derives there is a Cloudflare egress address shared by many reps (staging, on raw run.app, sees real
 * IPs). A per-IP limit low enough to matter per person would therefore block genuine reps who merely
 * share an address — so no per-person fairness may depend on the IP. (A later shared-proxy header plan
 * will restore real client IPs on prod; until then the IP is a Cloudflare address.)
 *  - authenticated → per USER ({@link THROTTLE_USER_LIMIT}/min per route; media view 1,200/min);
 *  - login → per normalised EMAIL ({@link LOGIN_THROTTLE_LIMIT}/min) + the account lockout in
 *    AuthService; per-IP login backstop {@link THROTTLE_LIMITS}.loginIp;
 *  - refresh → per refresh-TOKEN hash ({@link REFRESH_THROTTLE_LIMIT}/min); per-IP backstop
 *    {@link THROTTLE_LIMITS}.refreshIp;
 *  - anonymous (no/invalid token) → per client IP, backstop {@link THROTTLE_LIMITS}.anonIp.
 *
 * RULE: a request carrying a VALID access token (HS256 signature verified with JWT_SECRET, not
 * expired) is counted per USER (`u:<sub>`, limit {@link THROTTLE_USER_LIMIT}/min). Anything else —
 * no token, a malformed/forged/expired token — is counted per client IP (`ip:<client ip>`, the
 * anonymous flood backstop {@link THROTTLE_IP_LIMIT}/min).
 *
 * SPOOFING: the ThrottlerGuard runs BEFORE JwtAuthGuard, so this verifies the token itself. The
 * signature check is the whole point — an UNVERIFIED `sub` would let an attacker mint a fresh bucket
 * per request by forging tokens with random subs. A forged token fails verification → IP bucket. The
 * only way to get a user bucket is a token signed with our secret, i.e. a real login; one user = one
 * bucket however many tokens they hold (all share `sub`). The verified claims are used ONLY as the
 * bucket key — never for authorization (JwtAuthGuard + the session check still decide access; a
 * revoked-but-unexpired token still gets its owner's bucket, then 401s at JwtAuthGuard).
 * The verify is a pure HMAC (no DB hit), cached per request on the req object.
 *
 * CLIENT IP: "per client IP" means the REAL client — see client-ip.ts (frontend-forwarded IP behind a
 * shared secret, else `req.ip`).
 *
 * SCOPE — PER ROUTE, NOT PER USER TOTAL: @nestjs/throttler's default storage key is
 * sha256(<controller class>-<handler>-<throttler name>-<tracker>), so every limit here applies to ONE
 * route handler. A user gets 300/min on EACH endpoint (e.g. 300 on GET /sites AND 300 on
 * GET /media/view), and an IP gets the anonymous backstop on each anonymous endpoint. This is deliberate: one screen
 * legitimately fans out to several endpoints, and photo-heavy screens (review/audit grids, the field
 * outlet detail) render every thumbnail as its own GET /media/view — a single per-user total would
 * let a photo grid starve the next save and false-429 a busy rep or ASM. The per-route bucket still
 * bounds any single endpoint per user; a holder of a valid token is a real, revocable account.
 */

/** Authenticated (verified-token) requests per minute, per user. */
export const THROTTLE_USER_LIMIT = 300;
export const THROTTLE_TTL_MS = 60_000;

// ── Per-IP flood backstops (env-configurable) ─────────────────────────────────────────────────────
/** Default anonymous per-IP backstop (requests/min per route per client IP). */
export const DEFAULT_ANON_IP_LIMIT = 600;
/** Default per-IP login backstop (login attempts/min per client IP, across all emails). */
export const DEFAULT_LOGIN_IP_LIMIT = 1000;
/** Default per-IP refresh backstop (refresh attempts/min per client IP, across all tokens). */
export const DEFAULT_REFRESH_IP_LIMIT = 3000;

/** A positive integer from `env[name]`, else `fallback` (unset / blank / garbage / < 1 → fallback). */
export function envLimit(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/**
 * Login attempts per minute per normalised EMAIL. Defaults to a STRICT 10/min. A test-only environment
 * (staging, no real users) may relax it via AUTH_LOGIN_THROTTLE_LIMIT so the burst-heavy E2E smoke
 * suite (many role logins from one runner) can run green; PROD leaves it unset → stays 10.
 * ⚠️ NEVER set this on a real-user env.
 */
export const DEFAULT_LOGIN_THROTTLE_LIMIT = 10;
/** Parsed like every other limit ({@link envLimit}: floored; ≤0 / fractional-below-1 / NaN / ±Infinity → default). */
export function readLoginThrottleLimit(env: NodeJS.ProcessEnv = process.env): number {
  return envLimit('AUTH_LOGIN_THROTTLE_LIMIT', DEFAULT_LOGIN_THROTTLE_LIMIT, env);
}
export const LOGIN_THROTTLE_LIMIT = readLoginThrottleLimit();

/** The per-IP flood backstops. */
export type ThrottleBackstops = {
  anonIp: number;
  loginIp: number;
  refreshIp: number;
  /** Forgot / reset per-IP backstop; optional so existing callers/tests keep compiling (default from env). */
  passwordResetIp?: number;
  /** Forgot-only per-IP limit (default {@link FORGOT_IP_LIMIT}); optional like passwordResetIp. */
  forgotIp?: number;
  /** Daily per-email forgot cap (default {@link FORGOT_PASSWORD_EMAIL_DAY_LIMIT}); tests pass small values. */
  forgotEmailDay?: number;
};

/**
 * Read the per-IP flood backstops from env (all per minute, per client IP):
 *  - `THROTTLE_ANON_IP_LIMIT`  (default {@link DEFAULT_ANON_IP_LIMIT})   — anonymous requests, per route;
 *  - `AUTH_LOGIN_IP_LIMIT`     (default {@link DEFAULT_LOGIN_IP_LIMIT})  — login, across all emails.
 *    Never below 10× the per-email limit, so the staging E2E relaxation (AUTH_LOGIN_THROTTLE_LIMIT)
 *    still scales it up exactly as before;
 *  - `AUTH_REFRESH_IP_LIMIT`   (default {@link DEFAULT_REFRESH_IP_LIMIT}) — refresh, across all tokens.
 * These are FLOOD protection only — never per-person fairness (on prod the IP is a Cloudflare address).
 */
export function readThrottleBackstops(
  env: NodeJS.ProcessEnv = process.env,
  loginPerEmail: number = LOGIN_THROTTLE_LIMIT,
): ThrottleBackstops {
  return {
    anonIp: envLimit('THROTTLE_ANON_IP_LIMIT', DEFAULT_ANON_IP_LIMIT, env),
    loginIp: Math.max(envLimit('AUTH_LOGIN_IP_LIMIT', DEFAULT_LOGIN_IP_LIMIT, env), loginPerEmail * 10),
    refreshIp: envLimit('AUTH_REFRESH_IP_LIMIT', DEFAULT_REFRESH_IP_LIMIT, env),
  };
}

/** The backstops in force for this process (read once at module load, like LOGIN_THROTTLE_LIMIT). */
export const THROTTLE_LIMITS: ThrottleBackstops = readThrottleBackstops();
/** Anonymous / unverifiable requests per minute, per client IP — the anonymous flood backstop. */
export const THROTTLE_IP_LIMIT = THROTTLE_LIMITS.anonIp;

export type ThrottleIdentity = { kind: 'user'; key: string } | { kind: 'ip'; key: string };

const CACHE = Symbol('throttleIdentity');
const verifier = new JwtService();

type Req = {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  body?: unknown;
  [CACHE]?: ThrottleIdentity;
};

function bearerToken(req: Req): string | null {
  const raw = req.headers?.authorization;
  const h = Array.isArray(raw) ? raw[0] : raw;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

/**
 * The request's client IP bucket key. The IP comes from {@link resolveClientIp}: the real client IP
 * forwarded by our Next frontend (only with the valid shared secret), else `req.ip` (direct callers).
 * It is then bucketed by {@link ipBucket}: IPv4 as-is (incl. IPv4-mapped IPv6), other IPv6 on the /64.
 * EVERY per-IP key (anonymous backstop, login + refresh backstops, the malformed no-email /
 * no-token buckets) is built from this, so all of them share that granularity. No per-person key uses it.
 */
export function ipKey(req: Req): string {
  return `ip:${ipBucket(resolveClientIp(req))}`;
}

/**
 * Resolve (and cache on the request) the throttle identity. `secret` defaults to JWT_SECRET; with no
 * secret configured nothing can verify, so every request falls back to the IP bucket (fail-closed).
 */
export function resolveThrottleIdentity(req: Req, secret = process.env.JWT_SECRET): ThrottleIdentity {
  const cached = req[CACHE];
  if (cached) return cached;
  let identity: ThrottleIdentity = { kind: 'ip', key: ipKey(req) };
  const token = bearerToken(req);
  if (token && secret) {
    try {
      const payload = verifier.verify<{ sub?: unknown }>(token, { secret, algorithms: ['HS256'] });
      if (typeof payload?.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 128) {
        identity = { kind: 'user', key: `u:${payload.sub}` };
      }
    } catch {
      // forged / malformed / expired → stay on the IP bucket
    }
  }
  req[CACHE] = identity;
  return identity;
}

/** ThrottlerModule `getTracker`: the bucket key for a request. */
export function throttleTracker(req: Record<string, any>): string {
  return resolveThrottleIdentity(req as Req).key;
}

/**
 * ThrottlerModule default `limit` resolver: per-user ceiling for a verified user, else the anonymous
 * per-IP backstop (`anonIp`, default {@link THROTTLE_IP_LIMIT}).
 */
export function throttleLimit(context: ExecutionContext, anonIp: number = THROTTLE_IP_LIMIT): number {
  const req = context.switchToHttp().getRequest<Req>();
  return resolveThrottleIdentity(req).kind === 'user' ? THROTTLE_USER_LIMIT : anonIp;
}

// ── Media view ────────────────────────────────────────────────────────────────────────────────────
/**
 * GET /media/view per-user limit. Every thumbnail on a photo grid (recce report, review/audit lists,
 * field outlet detail) is its own request, so a reviewer paging/scrolling a 50-row × several-photo
 * report can legitimately pass the generic 300/min. 1,200/min = 20 images/s sustained for a minute.
 * Anonymous callers get the anonymous per-IP backstop {@link THROTTLE_IP_LIMIT} (they 401 at
 * JwtAuthGuard anyway).
 */
export const MEDIA_VIEW_USER_LIMIT = 1200;

/** `@Throttle` limit resolver for /media/view: the media ceiling for a verified user, else per-IP. */
export function mediaViewLimit(context: ExecutionContext): number {
  const req = context.switchToHttp().getRequest<Req>();
  return resolveThrottleIdentity(req).kind === 'user' ? MEDIA_VIEW_USER_LIMIT : THROTTLE_IP_LIMIT;
}

// ── Login ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * Login is keyed PER PERSON: the SUBMITTED email, normalised (trimmed, lower-cased) — NO IP in the key,
 * so reps sharing an address (carrier NAT, or on prod the Cloudflare egress IP every rep arrives on)
 * never throttle each other. Brute force against ONE account is bounded at {@link LOGIN_THROTTLE_LIMIT}
 * /min from ANY number of IPs, and the account lockout in AuthService (5 wrong passwords → 15-minute
 * lock, uniform 401) bounds it further. TRADE-OFFS (honest): (1) the email is attacker-controlled, so
 * anyone can burn a victim's per-email bucket for a minute (the lockout is already a stronger version of
 * that DoS); (2) one address can try many DIFFERENT accounts — only the high per-IP login backstop
 * ({@link LOGIN_IP_CEILING_KEY} throttler, {@link LOGIN_IP_CEILING_LIMIT}/min) bounds that, and it is
 * flood protection, not per-person fairness. The key is email only (not tenant), so the same email in
 * two tenants shares one bucket. Only a SYNTACTICALLY PLAUSIBLE email (a string that, after
 * {@link normalizeEmail}, is ≤254 chars with exactly one '@', non-empty on both sides, no whitespace)
 * gets a per-email key; anything else (missing, non-string, blank, overlong, junk) is malformed and is
 * bucketed per IP (`ip:<ip>|login:`) rather than minting a bucket or landing in one global bucket.
 * (The throttle storage is bounded regardless — see bounded-throttler-storage.ts.)
 */
export function loginTracker(req: Record<string, any>): string {
  const body = (req as Req).body as { email?: unknown } | undefined;
  const email = plausibleLoginEmail(body?.email);
  return email ? `login:${email}` : `${ipKey(req as Req)}|login:`;
}

const PLAUSIBLE_EMAIL = /^[^\s@]+@[^\s@]+$/;
/** The normalised email if `raw` is a plausible email address, else null. */
export function plausibleLoginEmail(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 1024) return null;
  const email = normalizeEmail(raw);
  return email.length <= 254 && PLAUSIBLE_EMAIL.test(email) ? email : null;
}

/**
 * Total login attempts per minute per client IP, across all emails — a FLOOD BACKSTOP only
 * (`AUTH_LOGIN_IP_LIMIT`, default {@link DEFAULT_LOGIN_IP_LIMIT}; never below 10× the per-email limit).
 */
export const LOGIN_IP_CEILING_LIMIT = THROTTLE_LIMITS.loginIp;

/** Name of the per-IP login ceiling throttler (applies ONLY to routes marked {@link LOGIN_ROUTE}). */
export const LOGIN_IP_CEILING_KEY = 'loginIp';
/** Route metadata key marking the login handler for the {@link LOGIN_IP_CEILING_KEY} throttler. */
export const LOGIN_ROUTE = 'throttle:loginRoute';

/** Marks a handler as the login route (opts it into the per-IP login ceiling throttler). */
export const LoginRoute = () => SetMetadata(LOGIN_ROUTE, true);

/** Is this the login route (carries the {@link LOGIN_ROUTE} metadata)? */
export function isLoginRoute(context: ExecutionContext): boolean {
  return Reflect.getMetadata(LOGIN_ROUTE, context.getHandler()) === true;
}

// ── Refresh ───────────────────────────────────────────────────────────────────────────────────────
/**
 * `/auth/refresh` is anonymous (the access token has expired — that's why it's called). It is keyed
 * PER TOKEN: a SHA-256 of the submitted refresh token (the raw token is never part of the key, never
 * logged) — NO IP in the key, so sessions sharing an address (on prod: every rep behind the Cloudflare
 * egress IPs) never share a bucket. A missing / non-string token is malformed and is bucketed per IP
 * (`ip:<ip>|rt:none`), so it is still bounded and never one global bucket.
 *
 * WHAT ACTUALLY BOUNDS IT (be honest): refresh tokens ROTATE on every successful refresh, so a
 * legitimate session presents a NEW token (→ a fresh per-token bucket) each time. The per-token bucket
 * is therefore WEAK: it only bounds hammering with ONE token (a retry loop, or replay of a stale/rotated
 * token); it does not bound a session over time, and random strings mint a fresh bucket each. The only
 * other bound is the per-IP refresh backstop ({@link REFRESH_IP_CEILING_KEY},
 * {@link REFRESH_IP_CEILING_LIMIT}/min per client IP — IPv6 per /64), which is FLOOD protection only
 * (on prod the IP is a Cloudflare address shared by many reps). Refresh tokens are high-entropy random
 * values, so the backstop bounds DB load (one indexed lookup per attempt), not guessability.
 */
export function refreshTracker(req: Record<string, any>): string {
  const body = (req as Req).body as { refreshToken?: unknown } | undefined;
  const token = typeof body?.refreshToken === 'string' && body.refreshToken.length > 0
    ? body.refreshToken.slice(0, 4096)
    : null;
  if (!token) return `${ipKey(req as Req)}|rt:none`;
  return `rt:${createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32)}`;
}

/**
 * Refresh attempts per minute per refresh token. NOT a per-session bound over time — the token rotates
 * on each success; see {@link refreshTracker}.
 */
export const REFRESH_THROTTLE_LIMIT = 30;
/**
 * Total refresh attempts per minute per client IP, across all tokens — a FLOOD BACKSTOP only
 * (`AUTH_REFRESH_IP_LIMIT`, default {@link DEFAULT_REFRESH_IP_LIMIT}).
 */
export const REFRESH_IP_CEILING_LIMIT = THROTTLE_LIMITS.refreshIp;

/** Name of the per-IP refresh ceiling throttler (applies ONLY to routes marked {@link REFRESH_ROUTE}). */
export const REFRESH_IP_CEILING_KEY = 'refreshIp';
/** Route metadata key marking the refresh handler for the {@link REFRESH_IP_CEILING_KEY} throttler. */
export const REFRESH_ROUTE = 'throttle:refreshRoute';

/** Marks a handler as the refresh route (opts it into the per-IP refresh ceiling throttler). */
export const RefreshRoute = () => SetMetadata(REFRESH_ROUTE, true);

/** Is this the refresh route (carries the {@link REFRESH_ROUTE} metadata)? */
export function isRefreshRoute(context: ExecutionContext): boolean {
  return Reflect.getMetadata(REFRESH_ROUTE, context.getHandler()) === true;
}

// ── Forgot / reset password (docs/plans/FORGOT-PASSWORD-PLAN.md) ──────────────────────────────────
/**
 * POST /auth/forgot-password is anonymous and sends an email, so it is bounded PER PERSON on the
 * TENANT + normalised submitted EMAIL (`forgot:<clientId>|<email>`; final audit 2026-12-29 — the same
 * email in another tenant is another person and never shares the bucket) — {@link FORGOT_PASSWORD_EMAIL_LIMIT}
 * requests per {@link FORGOT_PASSWORD_EMAIL_TTL_MS} (15 min) and {@link FORGOT_PASSWORD_EMAIL_DAY_LIMIT} per
 * 24 h — so nobody can flood one mailbox, from any number of addresses. Same email rules as login
 * ({@link plausibleLoginEmail}); a plausible tenant id is 1–128 chars with no whitespace. A missing /
 * implausible email or tenant is bucketed per client IP (`ip:<ip>|forgot:`), never one global bucket.
 * Plus the per-IP limits ({@link FORGOT_IP_KEY}, {@link PASSWORD_RESET_IP_CEILING_KEY}).
 *
 * REPEATS ARE NOT COUNTED (final audit 2026-12-29, "recovery blocking"): a request for a key that already
 * had a COUNTED request in the last {@link FORGOT_REPEAT_WINDOW_MS} (5 min — the same window as the DB
 * "one link per 5 min" rule) can never issue a link, so it skips both per-email buckets
 * ({@link isRepeatForgotRequest}) and the handler does no link work for it. Only a request that could
 * issue a link is counted. The marker is set for EVERY counted request that passes the limits — known and
 * unknown emails alike — so throttling stays identical for both (no enumeration). Without this an
 * attacker spamming a victim's address would burn the 5/15 min + 10/24 h buckets and lock the real user
 * out of recovery for a day. Throttling is identical for known and unknown emails.
 */
export function forgotPasswordTracker(req: Record<string, any>): string {
  const body = (req as Req).body as { email?: unknown; clientId?: unknown } | undefined;
  const email = plausibleLoginEmail(body?.email);
  const clientId = plausibleClientId(body?.clientId);
  return email && clientId ? `forgot:${clientId}|${email}` : `${ipKey(req as Req)}|forgot:`;
}

/** A tenant id that may key a bucket: a 1–128-char string without whitespace, else null. */
export function plausibleClientId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && !/\s/.test(raw) ? raw : null;
}

/** A forgot request within this long of the last COUNTED one for the same tenant + email is a repeat. */
export const FORGOT_REPEAT_WINDOW_MS = 5 * 60_000;
/** Cap on remembered forgot keys (oldest dropped first) — attacker-chosen emails can't grow memory unbounded. */
export const FORGOT_REPEAT_MAX_KEYS = 100_000;

/**
 * Process-wide "last counted forgot request" marker per `forgot:<clientId>|<email>` key (in memory, per
 * Cloud Run instance — like the throttle buckets; the DB rule still holds across instances). `now` is a
 * monotonic clock that tests may replace; `clear()` resets it (tests).
 */
export const forgotRepeatMarker = {
  now: (): number => globalThis.performance.now(),
  seen: new Map<string, number>(),
  clear(): void {
    this.seen.clear();
  },
};

const REPEAT = Symbol('forgotRepeat');
type ReqWithRepeat = Req & { [REPEAT]?: boolean };

/**
 * Is this forgot-password request a REPEAT (a counted request for the same tenant + email < 5 min ago)?
 * Read-only and cached on the request, so every throttler and the handler see the same answer. Requests
 * without a per-person key (malformed email / tenant → per-IP bucket) are never repeats.
 */
export function isRepeatForgotRequest(req: Record<string, any>): boolean {
  const r = req as ReqWithRepeat;
  if (r[REPEAT] !== undefined) return r[REPEAT]!;
  const key = forgotPasswordTracker(req);
  const last = key.startsWith('forgot:') ? forgotRepeatMarker.seen.get(key) : undefined;
  const repeat = last !== undefined && forgotRepeatMarker.now() - last < FORGOT_REPEAT_WINDOW_MS;
  r[REPEAT] = repeat;
  return repeat;
}

/**
 * Record a COUNTED forgot request (call it from the handler, i.e. only after the request passed every
 * limit — a 429'd request is not recorded, so the next one is counted too and the cap cannot be bypassed).
 */
export function markForgotRequestCounted(req: Record<string, any>): void {
  const key = forgotPasswordTracker(req);
  if (!key.startsWith('forgot:')) return;
  const { seen } = forgotRepeatMarker;
  const now = forgotRepeatMarker.now();
  seen.delete(key); // re-insert → insertion order = recency
  seen.set(key, now);
  // Over the cap → drop the least-recently-counted keys (Map order). Dropping one only means its next
  // request is counted again — never a bypass of the limits.
  while (seen.size > FORGOT_REPEAT_MAX_KEYS) {
    const oldest = seen.keys().next();
    if (oldest.done) break;
    seen.delete(oldest.value);
  }
}

/** Name of the 15-minute per-email forgot throttler (the forgot route skips the `default` throttler). */
export const FORGOT_EMAIL_KEY = 'forgotEmail';
/** Forgot-password requests per email per window (owner plan: per email, not one shared bucket). */
export const FORGOT_PASSWORD_EMAIL_LIMIT = 5;
/** The per-email forgot-password window: 15 minutes. */
export const FORGOT_PASSWORD_EMAIL_TTL_MS = 15 * 60_000;

/**
 * DAILY per-email cap on forgot-password (security audit 2026-12-29, inbox flooding): at most
 * {@link FORGOT_PASSWORD_EMAIL_DAY_LIMIT} requests per {@link FORGOT_PASSWORD_EMAIL_DAY_TTL_MS} (24 h) per
 * normalised email, ON TOP OF the 5 / 15 min window. Same tracker ({@link forgotPasswordTracker}), its
 * own named throttler ({@link FORGOT_EMAIL_DAY_KEY}) that applies ONLY to the forgot route.
 */
export const FORGOT_PASSWORD_EMAIL_DAY_LIMIT = 10;
export const FORGOT_PASSWORD_EMAIL_DAY_TTL_MS = 24 * 60 * 60_000;
/** Name of the daily per-email forgot throttler. */
export const FORGOT_EMAIL_DAY_KEY = 'forgotEmailDay';

/**
 * Forgot-ONLY per-IP limit (requests/min per client IP, across all emails) — default
 * {@link DEFAULT_FORGOT_IP_LIMIT}, env `AUTH_FORGOT_IP_LIMIT`. Tighter than the shared forgot/reset
 * backstop ({@link PASSWORD_RESET_IP_CEILING_KEY}), which stays as is. ⚠️ On prod the client IP is a
 * shared Cloudflare egress address until the shared-proxy header plan lands, so many reps asking at once
 * from one egress IP share this bucket (owner-accepted: forgot-password is rare).
 */
export const DEFAULT_FORGOT_IP_LIMIT = 20;
export const FORGOT_IP_LIMIT = envLimit('AUTH_FORGOT_IP_LIMIT', DEFAULT_FORGOT_IP_LIMIT);
/** Name of the forgot-only per-IP throttler. */
export const FORGOT_IP_KEY = 'forgotIp';
/** Route metadata key marking the forgot-password handler (opts it into the two forgot-only throttlers). */
export const FORGOT_PASSWORD_ROUTE = 'throttle:forgotPasswordRoute';
/** Marks the forgot-password handler. */
export const ForgotPasswordRoute = () => SetMetadata(FORGOT_PASSWORD_ROUTE, true);
/** Is this the forgot-password route? */
export function isForgotPasswordRoute(context: ExecutionContext): boolean {
  return Reflect.getMetadata(FORGOT_PASSWORD_ROUTE, context.getHandler()) === true;
}

/**
 * POST /auth/reset-password (confirm) is anonymous; keyed PER TOKEN on a SHA-256 of the submitted reset
 * token (never the raw token) — {@link RESET_PASSWORD_TOKEN_LIMIT}/min — so hammering one link is
 * bounded; a missing token is bucketed per IP. Tokens are 32 random bytes, so guessing is not the threat:
 * the per-IP backstop only bounds DB lookups.
 */
export function resetPasswordTracker(req: Record<string, any>): string {
  const body = (req as Req).body as { token?: unknown } | undefined;
  const token = typeof body?.token === 'string' && body.token.length > 0 ? body.token.slice(0, 4096) : null;
  if (!token) return `${ipKey(req as Req)}|prt:none`;
  return `prt:${createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32)}`;
}
/** Reset-confirm attempts per minute per reset token. */
export const RESET_PASSWORD_TOKEN_LIMIT = 10;

/**
 * POST /auth/change-password (authenticated) — per USER, {@link CHANGE_PASSWORD_USER_LIMIT}/min. The
 * current-password check also feeds the account lockout (5 wrong → 15 min), so this only bounds load.
 */
export const CHANGE_PASSWORD_USER_LIMIT = 10;

/** Default per-IP backstop for the forgot + reset routes (requests/min per client IP, per route). */
export const DEFAULT_PASSWORD_RESET_IP_LIMIT = 300;
/**
 * Forgot / reset attempts per minute per client IP, across all emails / tokens — a FLOOD BACKSTOP only
 * (`AUTH_PASSWORD_RESET_IP_LIMIT`, default {@link DEFAULT_PASSWORD_RESET_IP_LIMIT}); on prod the IP is a
 * shared Cloudflare address, so it is deliberately high.
 */
export const PASSWORD_RESET_IP_CEILING_LIMIT = envLimit('AUTH_PASSWORD_RESET_IP_LIMIT', DEFAULT_PASSWORD_RESET_IP_LIMIT);
/** Name of the per-IP forgot/reset ceiling throttler (applies ONLY to routes marked {@link PASSWORD_RESET_ROUTE}). */
export const PASSWORD_RESET_IP_CEILING_KEY = 'passwordResetIp';
/** Route metadata key marking the forgot / reset handlers for the {@link PASSWORD_RESET_IP_CEILING_KEY} throttler. */
export const PASSWORD_RESET_ROUTE = 'throttle:passwordResetRoute';
/** Marks a handler as a forgot / reset route (opts it into the per-IP password-reset ceiling throttler). */
export const PasswordResetRoute = () => SetMetadata(PASSWORD_RESET_ROUTE, true);
/** Is this a forgot / reset route (carries the {@link PASSWORD_RESET_ROUTE} metadata)? */
export function isPasswordResetRoute(context: ExecutionContext): boolean {
  return Reflect.getMetadata(PASSWORD_RESET_ROUTE, context.getHandler()) === true;
}

/** The friendly 429 message every client sees (instead of "ThrottlerException: Too Many Requests"). */
export const THROTTLE_MESSAGE = 'Too many requests — please wait a minute and try again.';

/** Rate limiting is skipped ONLY on an explicit non-prod runtime (local dev + CI). FAIL-CLOSED. */
export function throttleSkippedForEnv(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

let shared: BoundedThrottlerStorage | null = null;
/**
 * The process-wide throttle storage (lazily created; ONE instance, one sweep interval). Recreated only
 * if the previous one was shut down (app close — only relevant to tests that rebuild an app).
 */
export function sharedThrottlerStorage(): BoundedThrottlerStorage {
  if (!shared || shared.isShutDown) shared = new BoundedThrottlerStorage();
  return shared;
}

/**
 * The ThrottlerModule options. Seven named throttlers (all limits are PER ROUTE — see the header):
 *  - `default` — every route: per user (verified token) 300/min, else per client IP at the anonymous
 *    backstop (default 600/min). Route-level `@Throttle({ default: … })` overrides still apply
 *    (login per email, refresh per token, media view, reports send-now, reset per token,
 *    change-password per user). The forgot route SKIPS `default` (its per-email limit is `forgotEmail`).
 *  - `loginIp` — ONLY the login route: the per-IP login flood backstop.
 *  - `refreshIp` — ONLY the refresh route: the per-IP refresh flood backstop.
 *  - `passwordResetIp` — ONLY the forgot / reset routes: their per-IP flood backstop.
 *  - `forgotEmail` — ONLY the forgot route: 5 per tenant + normalised email per 15 min (the forgot route
 *    skips `default`); repeats within 5 min of a counted request are not counted.
 *  - `forgotEmailDay` — ONLY the forgot route: 10 per tenant + normalised email per 24 h (same repeat rule).
 *  - `forgotIp` — ONLY the forgot route: 20/min per client IP.
 * All buckets live IN MEMORY per Cloud Run instance (BoundedThrottlerStorage), so with N instances the
 * effective ceiling is up to N× each limit, and a restart/scale-in forgets them.
 * `backstops` defaults to the env-derived {@link THROTTLE_LIMITS}; tests pass small values to prove
 * the backstops trip without firing thousands of requests.
 * `storage` is the BOUNDED in-memory storage (never the stock one — its keys are never deleted and it
 * arms a timer per hit; see bounded-throttler-storage.ts). It defaults to the ONE process-wide
 * {@link sharedThrottlerStorage} (so repeated calls never create extra stores / sweep intervals);
 * tests inject their own.
 */
export function buildThrottlerOptions(
  backstops: ThrottleBackstops = THROTTLE_LIMITS,
  storage: BoundedThrottlerStorage = sharedThrottlerStorage(),
): ThrottlerModuleOptions & { storage: BoundedThrottlerStorage } {
  return {
    storage,
    throttlers: [
      { name: 'default', ttl: THROTTLE_TTL_MS, limit: (ctx) => throttleLimit(ctx, backstops.anonIp) },
      {
        name: LOGIN_IP_CEILING_KEY,
        ttl: THROTTLE_TTL_MS,
        limit: backstops.loginIp,
        getTracker: (req) => ipKey(req as Req),
        // A per-throttler skipIf REPLACES the module-level one, so the env skip is repeated here.
        skipIf: (ctx) => throttleSkippedForEnv() || !isLoginRoute(ctx),
      },
      {
        name: REFRESH_IP_CEILING_KEY,
        ttl: THROTTLE_TTL_MS,
        limit: backstops.refreshIp,
        getTracker: (req) => ipKey(req as Req),
        skipIf: (ctx) => throttleSkippedForEnv() || !isRefreshRoute(ctx),
      },
      {
        name: PASSWORD_RESET_IP_CEILING_KEY,
        ttl: THROTTLE_TTL_MS,
        limit: backstops.passwordResetIp ?? PASSWORD_RESET_IP_CEILING_LIMIT,
        getTracker: (req) => ipKey(req as Req),
        skipIf: (ctx) => throttleSkippedForEnv() || !isPasswordResetRoute(ctx),
      },
      {
        // Per tenant + email, 5 / 15 min. Repeats (< 5 min after a counted request) are not counted.
        name: FORGOT_EMAIL_KEY,
        ttl: FORGOT_PASSWORD_EMAIL_TTL_MS,
        limit: FORGOT_PASSWORD_EMAIL_LIMIT,
        getTracker: forgotPasswordTracker,
        skipIf: (ctx) => throttleSkippedForEnv() || !isForgotPasswordRoute(ctx) || isRepeatForgotRequest(ctx.switchToHttp().getRequest()),
      },
      {
        name: FORGOT_EMAIL_DAY_KEY,
        ttl: FORGOT_PASSWORD_EMAIL_DAY_TTL_MS,
        limit: backstops.forgotEmailDay ?? FORGOT_PASSWORD_EMAIL_DAY_LIMIT,
        getTracker: forgotPasswordTracker,
        skipIf: (ctx) => throttleSkippedForEnv() || !isForgotPasswordRoute(ctx) || isRepeatForgotRequest(ctx.switchToHttp().getRequest()),
      },
      {
        name: FORGOT_IP_KEY,
        ttl: THROTTLE_TTL_MS,
        limit: backstops.forgotIp ?? FORGOT_IP_LIMIT,
        getTracker: (req) => ipKey(req as Req),
        skipIf: (ctx) => throttleSkippedForEnv() || !isForgotPasswordRoute(ctx),
      },
    ],
    getTracker: throttleTracker,
    errorMessage: THROTTLE_MESSAGE,
    skipIf: () => throttleSkippedForEnv(),
  };
}
