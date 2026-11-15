import { createHash, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import { Logger } from '@nestjs/common';

/**
 * The ONE place the API decides "which client IP is this request from?".
 *
 * WHY: every browser request reaches the API through the Next frontend (browser → Cloud Run GFE →
 * Next → API). The API sees the FRONTEND as its peer, so `req.ip` is the same handful of Google
 * egress addresses for every user → each per-IP throttle bucket was effectively global. The API is
 * also publicly reachable (ingress = all), so trusting `X-Forwarded-For` (TRUST_PROXY_HOPS) would let
 * any direct caller spoof its IP.
 *
 * CONTRACT: the frontend derives the real client IP from what Cloud Run gave IT and forwards it as
 * {@link CLIENT_IP_HEADER}, together with {@link PROXY_SECRET_HEADER} = PROXY_SHARED_SECRET (a
 * Secret Manager value only the two services can read). The header IP is used ONLY when the secret
 * header matches (constant-time) AND the value is a syntactically valid IP; anything else — no
 * secret configured, missing/wrong secret, forged header, garbage value — falls back to `req.ip`,
 * exactly the pre-existing behaviour. A direct-to-API caller therefore cannot influence its bucket.
 *
 * FAIL-SAFE: PROXY_SHARED_SECRET unset → header is never trusted (main.ts logs one boot warning in
 * production). The app never fails to boot over it.
 */

/** Real client IP, as derived by the Next frontend. */
export const CLIENT_IP_HEADER = 'x-posm-client-ip';
/** Shared secret proving the request came from our frontend. Never logged (see logger.config.ts). */
export const PROXY_SECRET_HEADER = 'x-posm-proxy-secret';

type Req = {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
};

function header(req: Req, name: string): string | undefined {
  const raw = req.headers?.[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v : undefined;
}

/** Constant-time string equality (hash first so differing lengths don't short-circuit). */
function secretMatches(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** The configured shared secret, trimmed (a Windows-shell `\r` must not silently break the match). */
export function configuredProxySecret(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PROXY_SHARED_SECRET ?? '').trim();
}

// ── Wrong-secret warning ──────────────────────────────────────────────────────────────────────────
/** At most one "secret header present but wrong" warning per this interval, per API instance. */
export const SECRET_MISMATCH_WARN_INTERVAL_MS = 60_000;
const logger = new Logger('ClientIp');
let lastMismatchWarnAt: number | null = null;

/** Test hook: forget when the last mismatch warning fired. */
export function resetSecretMismatchWarningForTests(): void {
  lastMismatchWarnAt = null;
}

/**
 * A request carried {@link PROXY_SECRET_HEADER} but it did not match: almost always a rotated /
 * mismatched PROXY_SHARED_SECRET between the frontend and the API (every user silently collapses back
 * onto the shared frontend-IP buckets), occasionally a probe. Rate-limited so a misconfig can't flood
 * the logs. NEVER logs either secret value — only the peer address.
 */
function warnSecretMismatch(req: Req): void {
  const now = Date.now();
  if (lastMismatchWarnAt !== null && now - lastMismatchWarnAt < SECRET_MISMATCH_WARN_INTERVAL_MS) return;
  lastMismatchWarnAt = now;
  logger.warn(
    `${PROXY_SECRET_HEADER} presented but does not match PROXY_SHARED_SECRET (peer ${req.ip ?? 'unknown'}) — ` +
      'forwarded client IP ignored; per-IP rate limits fall back to the peer address. Check that the ' +
      'frontend and API share the same secret version. (Logged at most once a minute.)',
  );
}

// ── Bucket granularity ────────────────────────────────────────────────────────────────────────────
/** Expand an IPv6 literal (already validated by isIP) to its 8 16-bit groups; null if it can't. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // An embedded dotted-quad tail ("::ffff:1.2.3.4", "64:ff9b::1.2.3.4") → two hex groups.
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (isIP(tail) !== 4) return null;
    const o = tail.split('.').map(Number);
    s = `${s.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

/**
 * The per-IP rate-limit BUCKET for a client address:
 *  - IPv4 → unchanged.
 *  - IPv4-mapped IPv6 (`::ffff:a.b.c.d`, dotted or hex form — how a dual-stack socket reports an IPv4
 *    peer) → the plain IPv4 address, so one client can't have two buckets.
 *  - any other IPv6 → its /64 prefix (`2001:db8:1:2::/64`). A single subscriber/host is routinely
 *    handed a whole /64 (SLAAC privacy addresses rotate inside it), so keying on the full /128 would
 *    let one client mint ~2^64 fresh buckets. Trade-off: everyone sharing one /64 shares a bucket —
 *    the same as several devices behind one IPv4 NAT today.
 *  - anything else (e.g. 'unknown') → unchanged.
 */
export function ipBucket(ip: string): string {
  const v = isIP(ip);
  if (v === 4) return ip;
  if (v !== 6) return ip;
  const g = ipv6Groups(ip);
  if (!g) return ip;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}

/**
 * The client IP for this request: the frontend-forwarded IP when (and only when) it carries the
 * correct shared secret and a valid IP, else `req.ip`. Returns 'unknown' if neither is available.
 * (This is the raw address; per-IP rate-limit buckets go through {@link ipBucket}.)
 */
export function resolveClientIp(req: Req, secret: string = configuredProxySecret()): string {
  const fallback = req.ip ?? 'unknown';
  if (!secret) return fallback;
  const presented = header(req, PROXY_SECRET_HEADER);
  if (presented === undefined) return fallback;
  if (!secretMatches(presented.trim(), secret)) {
    warnSecretMismatch(req);
    return fallback;
  }
  const ip = header(req, CLIENT_IP_HEADER)?.trim().toLowerCase();
  if (!ip || ip.length > 45 || isIP(ip) === 0) return fallback;
  return ip;
}
