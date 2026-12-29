/**
 * Next.js Edge Proxy (proxy.ts) — auth + minimal tenant tagging.
 *
 * Runs on every request before any page or API route.
 *
 * Step 0 — Real client IP (lib/client-ip.ts):
 *   Strips any client-supplied `x-posm-client-ip` / `x-posm-proxy-secret` on every request, and for
 *   `/api/*` injects the client IP (right-most X-Forwarded-For entry, appended by Cloud Run's GFE) +
 *   the PROXY_SHARED_SECRET so the API's per-IP flood backstops see the client, not this server
 *   (per-person limits are keyed on user / email / token; on prod the IP is a Cloudflare address).
 *   Also sent on the server-side silent refresh below. No secret configured → nothing injected.
 *   Also strips any client-supplied `Authorization`, `x-user-*` and `x-vendor-id` from EVERY request
 *   (public paths and pass-throughs included) — identity is only ever injected by Step 2.
 *
 * Step 1 — Tenant tag (minimal):
 *   Derives a best-effort tenant slug from the first hostname label and forwards it as
 *   `x-tenant-slug` so Server Components/API routes can read it. The loyalty DB-routing /
 *   branded-host resolution is intentionally stripped for the chassis — a later wave can
 *   re-introduce real per-tenant resolution behind this same header.
 *
 * Step 2 — Auth:
 *   Verifies the httpOnly `token` cookie (jose), role-gates PAGE routes, injects the backend
 *   `Authorization: Bearer` for `/api/*`, and silently refreshes an expired access token on a
 *   full-page navigation using the 7-day rolling refresh cookie. The `token` COOKIE lives as long as
 *   the refresh cookie (ACCESS_COOKIE_MAX_AGE) — the JWT inside still expires (~60m) and is verified
 *   with `exp` here and by the API, so the cookie's presence never means "logged in"; keeping it lets
 *   an expired-but-genuine token role-gate a page. A refresh that is only temporarily unavailable
 *   (429 / 5xx / network) therefore never logs the user out: cookies are kept and the page is let
 *   through (role-gated by the expired-but-genuine token; its /api calls 401 and SessionExpiryGuard
 *   retries the refresh). Only with NO genuine token (never logged in on this cookie scheme, or a
 *   forged one) is it sent to /auth/login?busy=429 (rate limited) or ?busy=1 (5xx/network). An
 *   unavailable refresh also sets a short httpOnly `refresh_backoff` cookie (Retry-After clamped to
 *   10–60 s, default 30 s) during which navigations skip the refresh call; a prefetch never refreshes.
 *   Only a REJECTED refresh (400/401/403) goes to /auth/login?expired=1. The busy redirect carries
 *   `next` (the path being opened) for the login page's "Try again" link; a successful refresh clears
 *   `refresh_backoff`.
 *   A SERVER ACTION (POST + `next-action` header) is never refreshed, redirected or given a Set-Cookie:
 *   it gets the Bearer only with a valid token its role may use, else passes through with no auth —
 *   refreshSession / logoutAction own the session (so logout revokes the cookie's own refresh token).
 */

import { NextRequest, NextResponse } from 'next/server'
import { jwtVerify, type JWTPayload } from 'jose'
import {
  ACCESS_COOKIE_MAX_AGE,
  REFRESH_BACKOFF_COOKIE,
  REFRESH_MAX_AGE,
  clearRefreshBackoff,
  refreshTokensViaBackend,
  sessionCookieOptions,
} from '@/lib/auth-refresh'
import {
  clientIpFromHeaders,
  proxyIdentityHeaders,
  proxySharedSecret,
  stripProxyIdentityHeaders,
} from '@/lib/client-ip'
import { ROLE_ROUTES, roleMayOpen } from '@/lib/role-routes'

// Refuse to run in production without a real JWT_SECRET — never fall back to a weak default.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable must be set in production')
}
// NOT fatal: without the shared secret we just don't forward the client IP (the API then keys its
// per-IP flood backstops on this server's address, as before). Warn once at module load.
if (process.env.NODE_ENV === 'production' && !proxySharedSecret()) {
  console.warn(
    '[proxy] PROXY_SHARED_SECRET is not set — the real client IP is NOT forwarded to the API; ' +
      'its per-IP flood backstops will be shared by all users.',
  )
}

/**
 * Public paths — matched EXACTLY or as a path-segment prefix (`p` or `p/…`), never as a bare string
 * prefix: `/api/auth/logout` must not also make `/api/auth/logout-all` public (that one needs the
 * Bearer this proxy injects).
 */
const PUBLIC_PATHS = [
  '/auth/login',
  '/api/auth/login', // email+password login (replaced send-otp/verify-otp, 2026-10-01)
  // single-session logout — authenticated by the REFRESH token in the body (server action → API
  // directly; also reachable here with an expired access token). Never gets a Bearer injected.
  '/api/auth/logout',
  // Self-service password reset (docs/plans/FORGOT-PASSWORD-PLAN.md): the request-a-link page + call and
  // the page the emailed link opens + its confirm call. Signed-out by definition; the API rate-limits
  // both calls. NOT `/auth/change-password` — it needs a session (any role: it is under no ROLE_ROUTES
  // prefix, so every authenticated role passes the gate; signed out → login with `?next=`). Its API call
  // `/api/auth/change-password` is never reachable from the browser (BROWSER_BLOCKED_API_PATHS → 404).
  '/auth/forgot-password',
  '/api/auth/forgot-password',
  '/auth/reset-password',
  '/api/auth/reset-password',
  '/version', // build-id probe for the online-only UpdateNudge — exposes only an opaque token
  '/_next',
  '/favicon.ico',
]

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

/**
 * Short-lived httpOnly marker set after the silent refresh came back `unavailable` (429/5xx/network):
 * while present, page navigations SKIP the refresh call (treated as still unavailable) so a burst of
 * navigations/prefetches doesn't hammer a busy refresh endpoint and keep extending its throttle.
 * Value = the refresh status that set it (`429`, or `0` for anything else) so the busy notice is worded
 * right. Never authorises anything — it only suppresses a refresh attempt. Cleared (same attributes,
 * maxAge 0) on a successful refresh here, and by login / refreshSession / logoutAction. The name lives in
 * lib/auth-refresh.ts so the server actions can clear it without importing this module.
 */
export { REFRESH_BACKOFF_COOKIE }
const BACKOFF_DEFAULT_SEC = 30
const BACKOFF_MIN_SEC = 10
const BACKOFF_MAX_SEC = 60

/**
 * Identity headers the proxy itself derives from the verified JWT. A client must never be able to send
 * them: they are stripped from EVERY inbound request (public paths and pass-throughs included) before
 * anything else. Any `x-user-*` header is stripped, not just the ones injected today.
 */
const INJECTED_IDENTITY_HEADERS = ['x-vendor-id']
function stripClientIdentityHeaders(headers: Headers): void {
  const names: string[] = []
  headers.forEach((_v, name) => {
    const n = name.toLowerCase()
    if (n.startsWith('x-user-') || INJECTED_IDENTITY_HEADERS.includes(n)) names.push(n)
  })
  for (const n of names) headers.delete(n)
}

/**
 * Is this a prefetch (no user is waiting on it)? A prefetch must never trigger a server-side refresh.
 * Detected from the headers that SURVIVE to the proxy: `purpose: prefetch` / `sec-purpose: prefetch…`
 * (browser-native prefetch / speculation rules) and `x-middleware-prefetch` (pages-router prefetch).
 * ⚠️ Next 16 STRIPS its App Router flight headers (`next-router-prefetch`, `rsc`,
 * `next-router-segment-prefetch`) from `request.headers` in the proxy unless `skipProxyUrlNormalize` is
 * set (node_modules/next/dist/server/web/adapter.js, FLIGHT_HEADERS) — so a `<Link>` prefetch is NOT
 * visible here by default; `next-router-prefetch` is still checked so it works if that flag is ever on.
 * The {@link REFRESH_BACKOFF_COOKIE} bounds `<Link>` prefetches while the refresh endpoint is busy.
 */
function isPrefetchRequest(headers: Headers): boolean {
  if (headers.has('next-router-prefetch') || headers.has('x-middleware-prefetch')) return true
  if ((headers.get('purpose') ?? '').toLowerCase() === 'prefetch') return true
  return (headers.get('sec-purpose') ?? '').toLowerCase().includes('prefetch')
}

/**
 * Is this a Server Action call? Next 16 posts actions to the page URL with the `next-action` header
 * (ACTION_HEADER in next/dist/client/components/app-router-headers.js). Unlike the App Router flight
 * headers it is NOT in FLIGHT_HEADERS, so the proxy adapter does not strip it and it is visible here.
 * Only a POST counts (a GET carrying the header is treated as an ordinary request).
 */
function isServerActionRequest(request: NextRequest): boolean {
  return request.method === 'POST' && request.headers.has('next-action')
}

/**
 * The busy-notice login URL: `?busy=429` for a rate limit, `?busy=1` otherwise (neutral copy), plus
 * `next` = the path + query being opened, so the login page can offer "Try again" (it re-validates
 * `next` as a same-origin relative path — lib/safe-next.ts).
 */
function busyLoginUrl(status: number | null, request: NextRequest): URL {
  const url = new URL('/auth/login', request.url)
  url.searchParams.set('busy', status === 429 ? '429' : '1')
  url.searchParams.set('next', `${request.nextUrl.pathname}${request.nextUrl.search}`)
  return url
}
// NOTE: `/api/media/view` is deliberately NOT public. The backend MediaController.view is
// role-gated and reads the caller from a JWT (`@CurrentUser`) — there is no signed-token public
// variant in this app — so an in-app `<img src="/api/media/view?key=…">` must flow through the
// edge auth gate below, which injects the cookie→Bearer the backend requires. Listing it here
// (a leftover from a chassis that had tokenized public views) made every in-app photo 401.

/**
 * PAGE-route → allowed roles (`ROLE_ROUTES`) + the whole-segment matcher live in lib/role-routes.ts, so
 * the login page's post-login `next` check uses the very same map. Re-exported here for existing callers.
 */
export { ROLE_ROUTES }

/**
 * Paths that must never be called from the browser. `/api/auth/change-password` answers with a fresh
 * access + refresh token pair in its JSON BODY (docs/plans/FORGOT-PASSWORD-PLAN.md); only the
 * `changePasswordAction` server action may call it, and it calls the API URL directly (never through
 * this `/api` rewrite) so it can turn those tokens into httpOnly cookies. A direct browser call would put
 * the tokens within reach of page JavaScript → 404 here, before any auth injection.
 */
const BROWSER_BLOCKED_API_PATHS = ['/api/auth/change-password']

/** Signed-out visits to these pages go to login with `?next=<path>` so sign-in comes straight back. */
const LOGIN_RETURNS_TO = ['/auth/change-password']

/** The login page for a signed-out page visit (`extra` e.g. `expired=1`), with `next` when the page wants it. */
function loginUrlFor(request: NextRequest, extra?: Record<string, string>): URL {
  const url = new URL('/auth/login', request.url)
  for (const [k, v] of Object.entries(extra ?? {})) url.searchParams.set(k, v)
  // Pathname only (no query): `?required=1` is re-derived from the server after sign-in anyway.
  if (LOGIN_RETURNS_TO.includes(request.nextUrl.pathname)) url.searchParams.set('next', request.nextUrl.pathname)
  return url
}

function tenantSlugFromHost(hostname: string): string {
  // First label of the host, minus any port. `posm.example.com` → `posm`; bare host → ''.
  const label = hostname.split(':')[0].split('.')[0]
  return /^[a-z0-9-]+$/i.test(label) ? label.toLowerCase() : ''
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  const headers = new Headers(request.headers)
  headers.set('x-pathname', pathname)

  // ── Step 0: real client IP for the API's rate limits (lib/client-ip.ts) ─────
  // A browser must never be able to set these itself → strip inbound copies on EVERY request, then
  // (for /api/* only — the rewrite to the backend) inject our own derived IP + the shared secret.
  stripProxyIdentityHeaders(headers)
  // Identity is ONLY ever derived here from the verified cookie: drop any client-supplied x-user-* /
  // x-vendor-id and Authorization on EVERY request (public paths and pass-throughs included). The
  // access token is read ONLY from the httpOnly `token` cookie; Step 2 injects our own Bearer.
  stripClientIdentityHeaders(headers)
  headers.delete('authorization')
  const clientIp = clientIpFromHeaders(request.headers)
  if (pathname.startsWith('/api/')) {
    for (const [k, v] of Object.entries(proxyIdentityHeaders(clientIp))) headers.set(k, v)
  }

  // ── Step 1: minimal tenant tag ─────────────────────────────────────────────
  const slug = tenantSlugFromHost(request.nextUrl.hostname)
  headers.set('x-tenant-slug', slug)

  // Token-returning endpoints are server-action-only (see BROWSER_BLOCKED_API_PATHS) → 404, never forwarded.
  if (BROWSER_BLOCKED_API_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 })
  }

  if (isPublicPath(pathname)) {
    return NextResponse.next({ request: { headers } })
  }

  // Actions post to PAGE urls; an /api/* path keeps its normal 401 contract below.
  const isServerAction = isServerActionRequest(request) && !pathname.startsWith('/api/')

  if (pathname === '/' && !isServerAction) {
    return NextResponse.redirect(new URL('/auth/login', request.url))
  }

  // ── Step 2: Auth ───────────────────────────────────────────────────────────

  const token = request.cookies.get('token')?.value
  const isApi = pathname.startsWith('/api/')
  const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? '')

  let payload: JWTPayload | null = null
  // A GENUINE (signature-verified) token whose only fault is `exp`. jose verifies the signature before
  // the claims and attaches the payload to ERR_JWT_EXPIRED, so this is never a forged identity. Used
  // ONLY to role-gate a page navigation while the refresh endpoint is temporarily unavailable.
  let expiredPayload: JWTPayload | null = null
  if (token) {
    try {
      payload = (await jwtVerify(token, secret)).payload
    } catch (e) {
      payload = null
      expiredPayload = expiredButGenuinePayload(e)
    }
  }

  // Server Action POST (refreshSession, logoutAction, …): NEVER refresh, NEVER redirect, never touch a
  // cookie. The action owns the session — a proxy refresh here would (a) double the refresh per guard
  // recovery, (b) rotate R1→R2 under logoutAction so it revokes the wrong token and the session survives
  // logout, and (c) a 307 answering the action POST makes the action fail. Forward with the Bearer only
  // for a valid token the route's role allows; otherwise pass through with no auth injected.
  if (isServerAction) {
    return forwardServerAction(request, headers, token, payload)
  }

  // Happy path — a valid, unexpired access token: role-gate + forward with injected auth.
  if (token && payload) {
    return forwardAuthed(request, headers, token, payload)
  }

  // /api/* with a missing/expired token: keep 401ing. The client SessionExpiryGuard owns
  // the XHR path — it silently refreshes on the 401 and retries transparently.
  if (isApi) {
    return NextResponse.json(
      { success: false, error: token ? 'Invalid token' : 'Unauthorized' },
      { status: 401 },
    )
  }

  // PAGE navigation / hard reload: the ~60m access JWT has expired (its cookie lives as long as the
  // 7d refresh cookie, so it is normally still sent). Silently refresh SERVER-SIDE so the user isn't
  // bounced hourly.
  const refreshToken = request.cookies.get('refresh_token')?.value
  if (refreshToken) {
    // A PREFETCH never refreshes (nobody is waiting on it; a burst of them would fan out refresh calls
    // and rotate the token under the real navigation). Genuine-but-expired token → role-gated
    // pass-through; otherwise a plain 204 (no redirect for the router to cache).
    if (isPrefetchRequest(request.headers)) {
      if (expiredPayload) return forwardPageWithoutAuth(request, headers, expiredPayload)
      return new NextResponse(null, { status: 204 })
    }
    // Inside the backoff window after an `unavailable` refresh: skip the call, behave as still
    // unavailable (the cookie value remembers whether it was a 429).
    const backoff = request.cookies.get(REFRESH_BACKOFF_COOKIE)?.value
    if (backoff !== undefined) {
      if (expiredPayload) return forwardPageWithoutAuth(request, headers, expiredPayload)
      return NextResponse.redirect(busyLoginUrl(backoff === '429' ? 429 : null, request))
    }
    const refreshed = await refreshTokensViaBackend(refreshToken, clientIp)
    if (refreshed.kind === 'unavailable') {
      // 429 / 5xx / network: we could not learn anything about the session, so do NOT log the user
      // out and do NOT touch the session cookies. With a genuine (merely expired) token, let the page
      // through (still role-gated; no Bearer injected — the token is expired). Its /api calls then 401
      // and SessionExpiryGuard retries the refresh with backoff. Without one, show a friendly "busy"
      // notice on the login page instead of "session expired". Either way set the short backoff
      // marker so the next navigations don't call refresh again straight away.
      const res = expiredPayload
        ? forwardPageWithoutAuth(request, headers, expiredPayload)
        : NextResponse.redirect(busyLoginUrl(refreshed.status, request))
      const sec = refreshed.retryAfterSec ?? BACKOFF_DEFAULT_SEC
      res.cookies.set(REFRESH_BACKOFF_COOKIE, refreshed.status === 429 ? '429' : '0', {
        ...sessionCookieOptions(Math.min(BACKOFF_MAX_SEC, Math.max(BACKOFF_MIN_SEC, Math.ceil(sec)))),
      })
      return res
    }
    if (refreshed.kind === 'ok') {
      let newPayload: JWTPayload | null = null
      try {
        newPayload = (await jwtVerify(refreshed.accessToken, secret)).payload
      } catch {
        newPayload = null
      }
      if (newPayload) {
        const res = forwardAuthed(request, headers, refreshed.accessToken, newPayload)
        res.cookies.set('token', refreshed.accessToken, sessionCookieOptions(ACCESS_COOKIE_MAX_AGE))
        if (refreshed.refreshToken) {
          res.cookies.set('refresh_token', refreshed.refreshToken, sessionCookieOptions(REFRESH_MAX_AGE))
        }
        clearRefreshBackoff(res.cookies)
        return res
      }
    }
    // The backend REJECTED the refresh token (401/403) → normally a dead session. Do NOT delete the
    // cookies: the same 401 is what a token ALREADY ROTATED by a concurrent request gets (e.g. two
    // tabs reloading together), and the browser may already hold the winner's fresh cookies. That
    // case is not detectable here (this request only carries its own snapshot of the cookies), so
    // bounce to login with ?expired=1; a re-navigation with the fresh cookies works.
    return NextResponse.redirect(loginUrlFor(request, { expired: '1' }))
  }

  // No refresh token → never established a session (or fully logged out) → plain login (with `next`
  // for the pages in LOGIN_RETURNS_TO).
  return NextResponse.redirect(loginUrlFor(request))
}

/**
 * Role-gate a verified identity and forward the request to the backend with injected auth
 * headers. Returns a role-failure redirect to /auth/login, or the next() passthrough carrying
 * the Bearer + identity headers. `headers` has already had any inbound authorization stripped.
 */
function forwardAuthed(
  request: NextRequest,
  headers: Headers,
  token: string,
  payload: JWTPayload,
): NextResponse {
  const { pathname } = request.nextUrl
  const role = payload.role as string

  // ROLE_ROUTES lists only PAGE prefixes — an /api/* path never matches one, so a
  // wrong-role match here is always a page request → redirect to login.
  if (!roleMayOpen(pathname, role)) return NextResponse.redirect(new URL('/auth/login', request.url))

  headers.set('authorization', `Bearer ${token}`)
  headers.set('x-user-id', payload.sub as string) // JWT user id is the `sub` claim
  headers.set('x-user-role', role)
  // Always overwrite-or-delete: a non-vendor user must never carry an x-vendor-id (Step 0 already
  // stripped any inbound copy; this keeps the invariant local).
  if (typeof payload.vendorId === 'string' && payload.vendorId) headers.set('x-vendor-id', payload.vendorId)
  else headers.delete('x-vendor-id')

  return NextResponse.next({ request: { headers } })
}

/**
 * Server Action pass-through — never a redirect, never a refresh, never a Set-Cookie. A valid token whose
 * role may open this route → forwarded with the Bearer + identity (exactly as {@link forwardAuthed}).
 * Anything else (no / expired / forged token, or a role the route doesn't allow) → forwarded with NO
 * Authorization / x-user-* (Step 0 already stripped inbound copies), so nothing is authorised by it.
 */
function forwardServerAction(
  request: NextRequest,
  headers: Headers,
  token: string | undefined,
  payload: JWTPayload | null,
): NextResponse {
  if (token && payload && roleMayOpen(request.nextUrl.pathname, payload.role as string)) {
    return forwardAuthed(request, headers, token, payload)
  }
  return NextResponse.next({ request: { headers } })
}

/** The payload of a token that FAILED ONLY on `exp` (jose ERR_JWT_EXPIRED, signature already OK). */
function expiredButGenuinePayload(e: unknown): JWTPayload | null {
  if (!e || typeof e !== 'object') return null
  const { code, payload } = e as { code?: unknown; payload?: unknown }
  if (code !== 'ERR_JWT_EXPIRED' || !payload || typeof payload !== 'object') return null
  const p = payload as JWTPayload
  return typeof p.sub === 'string' && typeof p.role === 'string' ? p : null
}

/**
 * PAGE pass-through while the refresh endpoint is temporarily unavailable: role-gate with the
 * expired-but-genuine identity, but inject NO Authorization / x-user-* (the token is expired; the
 * page's own /api calls go through the normal 401 → SessionExpiryGuard path).
 */
function forwardPageWithoutAuth(request: NextRequest, headers: Headers, payload: JWTPayload): NextResponse {
  const { pathname } = request.nextUrl
  if (!roleMayOpen(pathname, payload.role as string)) {
    return NextResponse.redirect(new URL('/auth/login', request.url))
  }
  return NextResponse.next({ request: { headers } })
}

export const config = {
  matcher: [
    // Static/brand assets are excluded so they serve WITHOUT the auth gate: `icons/` (install +
    // maskable icons, apple-touch), `manifest.webmanifest` (browsers fetch it with no
    // credentials), and the `kwality-walls-logo` brand mark — the login/header logo must render
    // for UNAUTHENTICATED visitors too (otherwise the middleware 307-redirects the image request
    // and it breaks on the login screen, and next/image optimisation 400s on the redirect).
    '/((?!_next/static|_next/image|favicon\\.ico|manifest\\.webmanifest|kwality-walls-logo\\.|logos/|favicons/|icons/|images/).*)',
  ],
}
