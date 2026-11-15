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
export type ThrottleBackstops = { anonIp: number; loginIp: number; refreshIp: number };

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
 * The ThrottlerModule options. Three named throttlers (all limits are PER ROUTE — see the header):
 *  - `default` — every route: per user (verified token) 300/min, else per client IP at the anonymous
 *    backstop (default 600/min). Route-level `@Throttle({ default: … })` overrides still apply
 *    (login per email, refresh per token, media view, reports send-now).
 *  - `loginIp` — ONLY the login route: the per-IP login flood backstop.
 *  - `refreshIp` — ONLY the refresh route: the per-IP refresh flood backstop.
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
    ],
    getTracker: throttleTracker,
    errorMessage: THROTTLE_MESSAGE,
    skipIf: () => throttleSkippedForEnv(),
  };
}
