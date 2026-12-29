# gifsy-posm — Architecture (authoritative reference)

This is the single source of truth for how the system works. If code and this document disagree, the
code wins and this document is wrong — fix it in the same pass (working agreement #7). Line references
are hints, not guarantees; grep the named symbol if a line has moved.

Scope and history live elsewhere: see [README.md](../README.md) for orientation, [docs/README.md](README.md)
for the documentation index, and `docs/plans/*` for point-in-time build/cutover records.

---

## 1. System overview

A multi-tenant platform for field execution of **POSM** (point-of-sale material; the UI calls each item
an **"Element"** — the code and database still say `posm`/`PosmType`, deliberately, so do not "fix" that
mismatch).

- **API** (`api/`) — NestJS 11 + Prisma 7 over PostgreSQL. Owns the database and all business logic.
  Global route prefix **`/v1`** (`api/src/main.ts`).
- **Frontend** (`platform/`) — Next.js 16 (App Router) PWA. A thin, per-tenant-branded client; it holds
  no business logic. The browser calls same-origin `/api/*`, which Next rewrites server-side to
  `${NEXT_PUBLIC_API_URL}/v1/*` (`platform/next.config.ts`).
- **Database** — PostgreSQL `posm_<env>` on the **shared** Cloud SQL instance `opshub-db`
  (project `opshub-506704`, region `asia-south1`), reached cross-project via the Cloud SQL connector.
- **Media** — recce/install photos stored in GCS (`STORAGE_DRIVER=gcs`; `local` disk for dev), streamed
  back watermarked and auth-gated through `GET /v1/media/view`.
- **Email** — MSG91 SMTP, for **transactional email only** (scheduled reports + reminders). It is **not**
  used for login; OTP was removed on 2026-10-01.
- **Tenancy** — one row in `Client` per tenant. The live tenant is **Kwality** (`clientId = kwality`),
  served at `https://kwalityvisibility.gifsy.in`.

---

## 2. Roles & authentication

### Roles (`UserRole`)
| Role | Who | Can |
|---|---|---|
| `GIFSY_ADMIN` | platform operator | everything; **bypasses every `@Roles` check** (`guards/roles.guard.ts`); platform-wide reads when un-assumed |
| `CLIENT_ADMIN` | tenant admin | full admin of their own tenant |
| `ASM` | area sales manager | approve/reject recces **in their territory** (`site.asmUserId = user.sub`) |
| `AUDITOR` | auditor | approve/reject/reclassify **only the installations assigned to them** (multi-auditor split — `docs/plans/MULTI-AUDITOR-PLAN.md`); enter/submit/upload element rates (§15). No payments, no reports. |
| `AUDITOR_ADMIN` | auditing-agency lead (1+ per tenant) | **view-only** on every auditor's queue (never audits or moves items); team performance snapshot; enter/submit/upload element rates; **the only role that previews + generates payment reports**; payment history/xlsx; the outlet-execution report **with cost columns**. No email digest, no HO analytics dashboards. |
| `VENDOR_HO` | vendor head office | read-only, **confined to their vendor fleet** |
| `VENDOR_FIELD` | field rep | capture recces + installations for their vendor fleet |

### Auth model
- **Login = email + password** (`POST /v1/auth/login`). Bcrypt verify (cost 10), minimum-8 passwords,
  **account lockout** after repeated failures (`MAX_LOGIN_ATTEMPTS`, `lockedUntil`), **uniform 401** for
  unknown-user / no-password / wrong-password (no account enumeration; a dummy-hash compare equalises
  timing). A user with a null `passwordHash` cannot sign in. See `api/src/auth/auth.service.ts`,
  `api/src/common/password.ts`.
- **Forgot password / change password** (owner-approved 2026-12-29, `docs/plans/FORGOT-PASSWORD-PLAN.md`;
  code in `api/src/auth/password.service.ts`):
  - `POST /v1/auth/forgot-password {email, clientId}` (public) always answers `200 {ok:true}` — the same
    for unknown, inactive, no-password emails and users who already have a fresh link — at a **CONSTANT
    5 s** (`FORGOT_PASSWORD_MIN_RESPONSE_MS`, security audit 2026-12-29). How: the floor timer starts on
    arrival; the DB work runs (similar in both branches — an opportunistic purge of token rows expired
    > 7 days, the user lookup, and for an eligible user a locked transaction); the email send is then
    raced against the floor (`Promise.race([send, floor])`) and the response returns at the floor. A send
    still running at the floor finishes in the BACKGROUND with its own `.catch` that logs at ERROR (never
    an unhandled rejection; on Cloud Run, CPU is throttled after the response, so such a slow send may
    stall — the floor sits well above a normal SMTP send). Only DB work slower than 5 s can stretch a
    response (logged as a warning). **Late / lost email** (final audit 2026-12-29): the send is capped at the
    5 s floor — the user always gets the answer at 5 s; a send slower than that keeps going in the
    background and, if it then fails, logs `forgot-password: the reset email could NOT be sent …` at ERROR
    (a WARN at the floor says it is still running). Nothing is retried and the user is not told; they
    can ask again after 5 minutes. Only an **active user with a password** whose `emailResetAllowed` is
    true (owner decision 8 — a login an admin issued with "Ask them to change password" unticked never
    gets one; same silent generic answer, timing and throttling as any other no-link case) — and, for
    `VENDOR_FIELD` / `VENDOR_HO`, only while their vendor is active (the login rule,
    `AuthService.vendorLoginBlock`) — gets an email (MSG91 SMTP, the email-report sender) with a link `<APP_PUBLIC_URL>/auth/reset-password#token=…` (token in the URL
    fragment, never sent to a server). The link origin comes ONLY from the `APP_PUBLIC_URL` env var, never
    the request Host; if it is missing (or plain http on production) no link is issued and an ERROR is
    logged. On **production without `MSG91_SMTP_PASS`** no link is issued either, and an ERROR is logged
    (boot is unchanged). The token is 32 random bytes; only its SHA-256 is stored (`PasswordResetToken`),
    with `sentToEmail` = the address it was mailed to. Links last **24 h** and work once. **Only one live
    link per user**: the issuing transaction locks the user row (`SELECT … FOR UPDATE`), and if an unused,
    unexpired link was issued in the last **5 minutes** no new link is created and no email is sent (stops
    inbox flooding and link churn mid-recovery); otherwise every older unused link is killed and one new
    link issued. A failed send is an ERROR log; the answer is still the generic one. Locally (not
    production) with no SMTP the link is printed as a WARN.
  - `POST /v1/auth/reset-password {token, password}` (public) → `200 {ok:true}`. A missing / used /
    expired link, an inactive user, a vendor login whose vendor is inactive, a user whose
    `emailResetAllowed` is false (checked up front and again in the guarded write), or a link whose `sentToEmail`
    is no longer the user's email gets one message: "This reset link is invalid or has expired. Request a
    new one." (`code:"RESET_LINK_INVALID"`). In one transaction it first locks the USER row
    (`SELECT … FOR UPDATE` — the same lock order as admin update / deactivate / forgot, so they can't
    deadlock), takes its kill-switch stamp after that lock, then claims the link (a guarded
    `usedAt IS NULL` update, so two concurrent confirms can't both win), sets the hash (guarded on active + the same email), clears the lockout and
    `mustChangePassword`, kills other unused links, and revokes **every** session (the logout-all kill
    switch); a post-commit sweep then revokes any session a concurrent refresh minted during the
    transaction — bounded by the commit instant, so a FRESH login made after the reset is never swept. It
    does not sign in — the app sends the user to the login page.
  - **Admin corrective actions kill outstanding links** (security audit 2026-12-29): an admin edit that
    changes the password, email, active state, role or vendor, and every deactivation (single or bulk),
    stamps `usedAt` on all of that user's unused links INSIDE the same transaction as the change (and the
    session eviction now runs inside that transaction too).
  - `POST /v1/auth/change-password {currentPassword, newPassword}` (any signed-in role) →
    `200 {ok:true, accessToken, refreshToken, user:{id,name,role,email,mustChangePassword:false}}` — the
    login shape plus `ok`; the FE writes the tokens as cookies. A wrong current password is a **400** "Your
    current password is incorrect." (never 401) and counts toward the lockout; new = current is a 400. The
    hash is replaced only if it is still the one just verified (`updateMany where {id, passwordHash}`); if
    an admin reset / another tab changed it in between → **409** "Your password was just changed
    elsewhere. Sign in again." (the other change is never undone). On success: new hash,
    `mustChangePassword` and lockout cleared, `sessionsInvalidBefore` moved FORWARD only (never backwards;
    the stamp is taken after the guarded write has locked the row), **every** session revoked — the
    caller's too — and a **fresh session re-issued** to the caller: minted from the verified user id
    INSIDE the change transaction (createdAt = stamp + 1 ms), so a refresh of the old session racing the
    change can't make it fail, a copied session cookie dies, and an admin eviction that was waiting on the
    row lock revokes the new session too (final audit 2026-12-29). A post-commit sweep (bounded by the
    commit instant, sparing the new session) catches a session a concurrent refresh minted meanwhile.
    An assumed GIFSY session is re-issued in the same tenant context.
  - **Login racing a reset / change** (final audit 2026-12-29): after a login mints its session it
    re-reads `passwordHash`; if the hash changed since it was verified, the new session is revoked and the
    caller gets the normal 401 "Invalid email or password." (no information leak).
  - **Forced change** — `User.mustChangePassword` is set to true whenever an ADMIN sets a password for
    SOMEONE ELSE (single create with a password, admin edit/reset, bulk upload of a NEW login with a
    password) and cleared when the user sets their own (change-password or the reset link). An admin
    can NOT set **their own** password via Edit User: `PATCH /users/:id` with `password` where `id` is
    the caller is a 400 "Use Change password to change your own password." with no other effect (final
    audit 2026-12-29 — Edit User has no current-password check); the Edit User dialog hides the password
    field on your own account. Bulk upload never touches an EXISTING login's password (see Users below). Existing users were not back-filled. **Per-user opt-out** (owner
    decision 7, 2026-12-29): the admin may switch the forced change off — `requirePasswordChange: false`
    on `POST /users` / on `PATCH /users/:id` together with `password`, or bulk column
    `require_password_change = no` for a NEW login; default on. A reset with it off still revokes every
    session and kills reset links, and writes `mustChangePassword = false`.
    The login response `user` and `GET /auth/me` carry `mustChangePassword`. **Server-enforced** by
    `PasswordChangeGuard` (`common/guards/password-change.guard.ts`, APP_GUARD right after JwtAuth):
    `JwtStrategy` copies the LIVE DB flag (from the row it already reads) onto `req.user`, and while it is
    true every authenticated route answers `403 {success:false, error:"Please change your password to
    continue.", code:"PASSWORD_CHANGE_REQUIRED"}` except `GET /auth/me`, `POST /auth/change-password`,
    `POST /auth/logout-all` (`@AllowPendingPasswordChange`); login / refresh / logout / forgot / reset are
    `@Public` and never gated. The flag is read from the DB on every request, so a change or an admin
    reset takes effect at once. The error envelope carries `code` only when an exception sets one.
  - Activity log: a reset via the link and a change-password each write a USER `UPDATE` audit row
    (actor = the user, `metadata.event` `password_reset_via_email` / `password_changed_by_user`) shown in
    Admin → Users → Activity as `PASSWORD_CHANGED_BY_USER`. Issuing a link writes a `SECURITY_EVENT`
    row (`password_reset_requested`, not in the feed). No "password changed" emails.
- **`clientId` scopes the login** — the frontend sends `NEXT_PUBLIC_CLIENT_ID`, which must equal the
  seeded `Client.id`.
- **Rolling 7-day session** — a short-lived access token (httpOnly `token` cookie, `JWT_EXPIRES_IN=60m`)
  plus a 7-day sliding refresh token (httpOnly `refresh_token` cookie). `POST /v1/auth/refresh` does
  **single-use rotation with reuse-detection**; `UserSession.refreshTokenHash` is unique. Cookies are
  `Secure` under `NODE_ENV=production` (so staging/prod must be reached over https). The access token is
  never readable by JavaScript; only a non-sensitive `user` object sits in `localStorage` for client
  routing.
- **Kill switch** — `POST /v1/auth/logout-all` stamps `User.sessionsInvalidBefore`; any token issued
  earlier is rejected. Deactivating a user, changing their role/vendor, resetting their password (admin
  or the email link) all evict live sessions; a self-service change-password evicts all and re-issues
  one fresh session to the caller (inside its transaction). **Every** stamper writes it monotonically —
  `invalidateAllSessions` (logout-all, admin update / deactivate / bulk deactivate, reset-password),
  change-password and refresh-token reuse detection all go through
  `AuthService.stampSessionsInvalidBefore` (set only if null or earlier — GREATEST semantics), so a
  slower writer can never move it backwards and resurrect sessions; the revoke of live rows happens
  regardless. Admin update / deactivate and reset-password lock the user row (`SELECT … FOR UPDATE`)
  INSIDE their transaction and only then take the stamp, so it is later than any transaction they
  waited for (final audit 2026-12-29).
- **Assume-tenant** — `POST /v1/auth/assume-tenant` lets a `GIFSY_ADMIN` operate inside one tenant's
  context. The assumed scope is **not persisted on the session**, so it reverts on the next refresh
  (~hourly).

### Guard chain
Wired as `APP_GUARD`s in `api/src/app.module.ts`, in order: **Throttler → JwtAuth → PasswordChange →
Roles → Tenant → Permission**. `@Public()` opts a route out of JWT. Notes:
- `TenantGuard` 403s if the token carries no `clientId`.
- **`@Roles(...)` is the authorization gate on every route** (the role floor on each controller; 56
  usages). A finer-grained RBAC layer exists — `PermissionGuard` + `@RequirePermission(p)`, which is
  **fail-closed by design** (it always enforces where a route carries `@RequirePermission`, and the old
  `RBAC_ENFORCEMENT` master switch has been removed) — but **no controller route currently carries
  `@RequirePermission`, so the permission guard is a no-op in practice** and `@Roles` does the real work.
  The `RBAC_ENFORCEMENT` env var is set to `false` for parity but has no effect.
- **Throttling** (`common/throttle/throttle-identity.ts`, wired via `ThrottlerModule.forRoot(buildThrottlerOptions())`).
  **Policy (owner, 2026-11-15): limits are PER PERSON; per-IP limits are only a high FLOOD BACKSTOP.**
  Prod is served through the shared Gifsy Cloudflare proxy, so the client IP the API derives there
  (the frontend-forwarded `x-posm-client-ip`, see `common/throttle/client-ip.ts`) is a Cloudflare
  egress address (172.68.x / 172.69.x / 162.158.x) shared by many reps; staging (raw run.app) sees
  real IPs. No genuine rep may be blocked because others share an address, so nothing per-person is
  keyed on the IP. (Restoring the real client IP on prod via a shared-proxy header is planned future
  work; the forwarded-IP mechanism stays as-is for it.) All limits are per route, per minute:

  | Traffic | Key | Limit | Env var |
  |---|---|---|---|
  | Authenticated (valid token) | user `u:<sub>` | 300 | — |
  | `GET /media/view` (valid token) | user | 1,200 | — |
  | `POST /auth/login` | normalised email `login:<email>` | 10 | `AUTH_LOGIN_THROTTLE_LIMIT` (staging E2E only) |
  | `POST /auth/login` backstop | client IP (all emails) | 1,000 (never < 10× per-email) | `AUTH_LOGIN_IP_LIMIT` |
  | `POST /auth/refresh` | SHA-256 of the refresh token `rt:<hash>` | 30 | — |
  | `POST /auth/refresh` backstop | client IP (all tokens) | 3,000 | `AUTH_REFRESH_IP_LIMIT` |
  | `POST /auth/logout` | SHA-256 of the refresh token (own per-route bucket) | 30 | — |
  | `POST /auth/logout` backstop | client IP (all tokens) | 3,000 | `AUTH_REFRESH_IP_LIMIT` |
  | `POST /auth/forgot-password` | tenant + normalised email `forgot:<clientId>\|<email>` (repeats not counted) | 5 per 15 min | — |
  | `POST /auth/forgot-password` daily | tenant + normalised email (repeats not counted) | 10 per 24 h | — |
  | `POST /auth/forgot-password` per IP (forgot only) | client IP (all emails) | 20 | `AUTH_FORGOT_IP_LIMIT` |
  | `POST /auth/reset-password` | SHA-256 of the reset token `prt:<hash>` | 10 | — |
  | `POST /auth/forgot-password` + `/reset-password` backstop | client IP (each route) | 300 | `AUTH_PASSWORD_RESET_IP_LIMIT` |
  | `POST /auth/change-password` | user | 10 (+ the account lockout) | — |
  | Anonymous (no / invalid token) | client IP | 600 | `THROTTLE_ANON_IP_LIMIT` |
  | `POST /reports/send-now` | user | 3 | — |

  - **Per user**: the ThrottlerGuard (which runs BEFORE JwtAuth) verifies the Bearer token's HS256
    signature + expiry itself (pure HMAC, no DB, cached per request). A forged / malformed / expired /
    `alg:none` token can't mint a fresh bucket (fails verification → anonymous IP bucket); all of one
    user's tokens share `u:<sub>`. The verified claim is the bucket key ONLY — authorization stays
    with JwtAuth + the session check.
  - **Login**: per normalised email from any number of IPs, plus the **account lockout** in
    `AuthService.login` (5 consecutive wrong passwords → locked 15 min, atomic increment; a locked
    account gets the same uniform 401 as any failure; success or an admin password reset clears it).
    Honest trade-offs: anyone can burn a victim's per-email bucket for a minute (the lockout is already
    a stronger form of that DoS); spraying many accounts from one address is bounded only by the
    1,000/min backstop; the key is email-only, so the same email in two tenants shares a bucket.
  - **Refresh**: tokens ROTATE on every success, so the per-token bucket is weak (it only stops
    hammering with one token); the per-IP backstop is just flood protection (bounds DB lookups, not
    guessability — tokens are high-entropy). A login whose email is missing or not a plausible address
    (after normalisation: ≤254 chars, exactly one `@`, no whitespace) / a refresh with no token is
    malformed and is bucketed per IP, never in one global bucket. `AUTH_LOGIN_THROTTLE_LIMIT` is parsed
    like the other limits (floored; ≤0 / `0.5` / NaN / Infinity → default 10).
  - **Storage** (`common/throttle/bounded-throttler-storage.ts`, passed as the module's `storage`):
    the stock `@nestjs/throttler` in-memory storage never deletes a key and arms a timer per hit — with
    attacker-chosen keys (emails, refresh-token hashes) that grew memory without bound. Ours keeps the
    same semantics (sliding window, block for `blockDuration`, reset after the block, seconds for
    Retry-After / X-RateLimit-Reset; pinned by a parity test against the stock storage) using per-hit
    timestamps — no timers — deletes a key once its window and block lapse (lazily + a 60 s `unref`'d
    sweep), and hard-caps keys at 200,000: at the cap it evicts the least-recently-used NON-blocked key
    and **never a still-blocked one** (else spraying new keys would clear an attacker's own block); if
    only blocked keys remain it admits the new key anyway (soft overflow — blocked keys are bounded by
    the identities actually throttled), with a rate-limited warning either way. Windows/blocks run on a
    monotonic clock (`performance.now()`), so wall-clock jumps can't extend or end a block. Parity with
    stock is per key; with many keys under one throttler name it is MORE correct than stock (stock's
    `resetBlockdRequest` clears every timer of that throttler name). One process-wide instance
    (`sharedThrottlerStorage()`). **Per instance only**: every bucket lives in the memory of ONE Cloud
    Run instance, so with N instances the effective ceiling is up to N× each limit (incl. forgot-password's
    5/15 min, 10/24 h and 20/min), and a restart / scale-in forgets them. The forgot-password "one live
    link, none re-sent within 5 min" rule is in the DB, so it holds across instances.
  - **Forgot-password per email — recovery can't be blocked by spam** (final audit 2026-12-29): the two
    per-email buckets are the named throttlers `forgotEmail` (5 / 15 min) and `forgotEmailDay`
    (10 / 24 h) — the forgot route skips `default` — keyed on **tenant + normalised email**. A request for
    a key that had a COUNTED request less than 5 minutes ago is a **repeat**: it can never issue a link
    (same window as the DB "one link per 5 min" rule), so it skips both buckets and the handler does no
    link work (`isRepeatForgotRequest` / `markForgotRequestCounted`; marker in memory per instance, capped
    at 100,000 keys). Only a request that passed every limit is recorded as counted (a 429 is not), and
    the marker is set for known and unknown emails alike — throttling is identical for both (no
    enumeration). A 429 still carries the usual throttler body; the forgot page must not phrase it as
    "a minute" (the per-email windows are 15 min / 24 h).
  - **Forgot-password per IP** (20/min, forgot only) is tighter than the shared forgot/reset backstop
    (300/min, unchanged). ⚠️ On prod the client IP is a Cloudflare egress address until the shared-proxy
    header lands, so many reps asking for links from one egress IP within a minute share those 20.
  - **Anonymous routes** (the only `@Public` API routes): `GET /` (hello), `GET /health`,
    `GET /health/ready`, `POST /v1/auth/login`, `POST /v1/auth/refresh`, `POST /v1/auth/logout`
    (authenticated by the refresh token in the body), `POST /v1/auth/forgot-password`,
    `POST /v1/auth/reset-password`. Every other route requires a
    token; an expired/invalid-token call is counted on the anonymous backstop and then 401s.
  - The 429 body is the friendly
    "Too many requests — please wait a minute and try again." (the platform api-client also maps any
    429 to a friendly line). Not skipped in production (fail-closed), only on NODE_ENV dev/test.

---

## 3. Tenancy & scoping contract (the invariant every service applies)

Reads and writes are confined through helpers in `api/src/common/tenant-scope.ts`:

- `tenantScope(user)` — `user.clientId`, or `undefined` (platform-wide) **only** for an un-assumed
  `GIFSY_ADMIN`.
- `platformWide(user)` — true **only** for an un-assumed `GIFSY_ADMIN`. Used to **refuse writes** that
  need a tenant context (e.g. `POST /v1/sites`, user/site create & bulk ops) when there is none.
- `vendorScope(user)` — the `vendorId` a `VENDOR_FIELD`/`VENDOR_HO` is pinned to; `null` for non-vendor
  roles. **Fail-closed contract:** a vendor role with no `vendorId` must match *nothing*, never widen to
  the whole tenant.
- `ASM` is additionally pinned to their territory (`site.asmUserId = user.sub`).

Every list/detail/export funnels through these (e.g. `sites.service.ts scopedWhere`, `analytics
resolveScope`), and **export streams carry the same `where`** so a download can never exceed the
on-screen scope.

---

## 4. Data model (`api/prisma/schema.prisma`)

PostgreSQL, Prisma 7. The connection URL is **not** in the `datasource` block — it comes from
`api/prisma.config.ts` + the pg adapter via `DATABASE_URL`. Domain tables are `@@map`-ed to snake_case;
columns stay camelCase.

### Chassis
- **Client** — a tenant. `slug @unique`. `features` / `branding` / `settings` are `Json`; the per-tenant
  capture/geo-fence config (`settings.posmCapture`) and email-report config (`settings.emailReports`)
  live inside `settings`.
- **User** — every human login. `email?`, `passwordHash?` (null ⇒ login disabled), `failedLoginAttempts`,
  `lockedUntil?`, `phone?` (optional contact, **not** a login id), `role`, `vendorId?` (set for vendor
  roles), `promoterCode?`, `isActive`, `sessionsInvalidBefore?`, `mustChangePassword` (true after an
  admin sets the password, unless the admin chose "no change required"; the API then allows only the
  change-password screen; exposed read-only on the admin users list/detail), `emailResetAllowed`
  (default true; set = `requirePasswordChange` on every admin-set password for someone else, so a login
  issued with "no change required" never gets a forgot-password email; never changed by the user's own
  password change; read-only on the users list/detail — "No email reset" pill). **Uniques (all per-tenant, NULLs
  distinct):** `@@unique([clientId, email])`, `@@unique([clientId, phone])`, `@@unique([clientId, promoterCode])`.
- **UserSession** — rolling session. `refreshTokenHash @unique`, `rotatedFromId`, `expiresAt`,
  `revokedAt`, `lastSeenAt`.
- **PasswordResetToken** (`password_reset_tokens`) — a forgot-password link. `userId`, `tokenHash @unique`
  (SHA-256 of the emailed token — the token itself is never stored), `sentToEmail` (the address it was
  mailed to; a confirm is refused once it differs from the user's email), `expiresAt` (24 h), `usedAt?`
  (set when used, or when a newer link / a password change / an admin corrective action / deactivation
  kills it). FK to `users` is `ON DELETE CASCADE`; rows expired > 7 days are purged on each
  forgot-password request.
- **AuditLog** — immutable append-only trail (`action`, `entityType`/`entityId`, `oldValues`/`newValues`/
  `metadata`, ip/userAgent).
- *(OTP removed 2026-10-01 — the former `OtpCode` model and `OtpPurpose`/`OtpChannel` enums are gone.)*

### Masters
- **Vendor** — `@@unique([clientId, code])`, `isActive`.
- **Site** — the **Outlet master** (`code` = Outlet ID). Authoritative geo `lat`/`lng` (Decimal).
  `rsCode`/`rsName`, and the Outlet-Execution-Report fields `region`/`state`/`cluster`/`beatName`/
  `channel`/`address`/`pincode` (all nullable). **`gsbAllowed Boolean @default(false)`** — the per-outlet
  GSB allow-list. `vendorId?` (servicing fleet), `asmUserId?` (approving ASM), `status` (ACTIVE/INACTIVE).
  `@@unique([clientId, code])` **plus** a raw functional unique index `sites_clientId_code_ci_key` ON
  `("clientId", lower("code"))` (migration `20261109120000_site_code_ci_unique`; Prisma can't model it).
  **Outlet ID uniqueness + matching is CASE-INSENSITIVE and TRIMMED** (`k1` / ` K1 ` = `K1`); the stored
  code keeps the casing it was entered with. Every code→Site resolution (manual-recce create/attach,
  `GET /sites/lookup`, HO `approveManual` collision/attach, admin create/update, outlet bulk upload +
  bulk deactivate, the Recce PPT export) goes through `findSitesByOutletCodes` in
  `api/src/common/outlet-code.ts`: a parameterised `$queryRaw` exact functional match `lower("code") IN
  (lower($n), …)` (tenant-pinned → uses the index; **never** Prisma `mode: 'insensitive'`, which is
  ILIKE — `_`/`%` wildcards, `\` escapes, a trailing `\` errors, no index use). It returns ids; each
  caller ANDs `id IN (…)` onto its existing scoped Prisma where (tenant/vendor/ASM/exclude-self).
  A P2002 on a Site code write → 409 "An outlet with this Outlet ID already exists." The reserved
  provisional prefix `MAN-` is refused case-/space-insensitively on every user write
  (`isReservedOutletCode`); an admin update may re-send a provisional code only byte-identical.
- **PosmType** — the Element-type master. `code`, `name`, `defaultDimensions?`, `imageKey?`, `isActive`,
  and the **element-type config**: `isGsb Boolean @default(false)` (the GSB-gated element; replaced the
  old hardcoded `code==='GSB'`), `measurement ElementMeasurement @default(DIMENSION)`, `maxAreaSqFt?`.
  `@@unique([clientId, code])`.

### Pipeline
- **Recce** — one survey submission. `submittedById`, `status` (default SUBMITTED), **`recceMode` (APP |
  MANUAL, default APP)**, `version`, `observedOutletName?` (as-observed; never written back to the
  master). Capture geo (`captureLat/Lng/Accuracy`, `distanceMeters`, `geoFenceOk?` where null =
  unverifiable). ASM fields (`approvedById?`, `reviewedAt?`, `rejectionReasonCode?`/`rejectionReason?`),
  **recce-HO fields** (`hoReviewStatus` default NONE, `hoReviewedById?`, `hoReviewedAt?`,
  `hoRejectionReasonCode?`/`hoRejectionReason?`), and `lastRemindedAt?`. **Uniqueness:** a raw **partial
  unique index `recces_app_one_per_site WHERE recceMode = 'APP'`** — at most one live APP recce per
  outlet; MANUAL recces are unlimited.
- **ReccePosm** — a planned Element (max 2 per recce). `slotNo`, `posmTypeId`, `dimensions` (null for UNIT
  elements), `photo`, `markup?` (on-image annotation), `qualityFlags?`. `@@unique([recceId, slotNo])`.
- **Installation** — one per recce. **`recceId @unique`** (one install per recce). `submittedById`,
  `status` (SUBMITTED | AUDIT_APPROVED | AUDIT_REJECTED), `version`, auditor fields, **install-HO fields**
  (`hoReviewStatus`, `hoReviewedById?`, `hoReviewedAt?`, `hoRejectionReason?` — note install has **no**
  rejection reason *code*, unlike recce), **`vendorId?`** (the INSTALLING vendor, frozen at submit from
  the submitter's vendor; FK RESTRICT, indexed; back-filled best-effort by migration
  `20261205120000_element_costs_payments` — payments attribution, §15), and **`isDirect Boolean @default(false)`** (dormant
  "direct installation" flag).
- **InstallPosm** — the installed-Element photo. **`reccePosmId @unique`** (1:1 to its recce Element).
  `captureLat/Lng`, `geoFenceOk?`, `distanceFromRecce?`, `beforeAfterDiffOk?`, `qualityFlags?`
  (`beforeAfterDiffOk=false` = near-identical similarity FLAG; measured distance in
  `qualityFlags.beforeAfterHamming`).
- **ImageHash** — tenant-wide content-hash dedupe. `ownerKind` (`RECCE` | `INSTALL` | `MANUAL`), `ownerId`,
  `hash` (SHA-256). **`@@unique([clientId, hash])`** — any exact-byte reuse within a tenant collides at
  the database (closes the read-then-write race).

### Ad-hoc survey module (distinct from the pipeline)
- **ManualTask** / **ManualTaskSubmission** — an admin-built ad-hoc form (`formSchema` reuses the capture
  engine) assigned to a fleet (or all), filled by field reps, reviewed by admins. `@@unique([taskId,
  submittedById])` (one live submission per task+submitter). **This is NOT the manual recce** — see §11.

### Idempotency ledgers
- **EmailDigestLog** — `@@unique([clientId, digestType, forDate])`, guards once-per-day digests.
- **AsmReminderLog** — `@@unique([clientId, asmUserId, periodKey])`, guards the per-ASM pending-recce
  reminder (an IST-hour bucket); `Recce.lastRemindedAt` is the separate across-tick throttle.

### Background jobs
- **BulkJob** (`bulk_jobs`) — one outlet bulk upload / deactivate: `kind` SITE_UPLOAD|SITE_DEACTIVATE,
  `status` QUEUED → RUNNING → SUCCEEDED|FAILED, file/report storage keys, counts (`created`, `updated`
  [deactivate: deactivated], `skipped` [deactivate: already inactive], `errorCount`), `processedRows`,
  `createdById`. Raw partial unique index `bulk_jobs_one_active_per_tenant` (clientId) WHERE status
  IN (QUEUED, RUNNING) = ONE active outlet job per tenant across both kinds (§10).

### Element costs + payments (migration `20261205120000_element_costs_payments`, additive; §15)
- **ElementRate** (`element_rates`) — one rate per `(clientId, vendorId, stateKey, posmTypeId)` (UNIQUE).
  `stateKey` = `common/state-key.ts` normalisation, `stateLabel` = as first entered, `unit` SQFT|PIECE,
  `draftPaise` (auditor's working amount) vs `approvedPaise` + `approvedUnit` (the amount IN FORCE and
  the unit it was approved in — set only on approve; null = never approved),
  `approvedVersion` (0 = never), `status` DRAFT|SUBMITTED|APPROVED, submitted/approved/updated actor stamps.
- **ElementRateEvent** (`element_rate_events`) — immutable history: `action` (CREATED, EDITED, SUBMITTED,
  APPROVED, SENT_BACK, UNLOCKED, UPLOADED), `fromPaise`/`toPaise`, `reason`, `actorId`.
- **PaymentReport** (`payment_reports`) — FINAL; `@@unique([clientId, number])`, `code` PR-0001…,
  `vendorIds[]` (empty = all), `lineCount`, `totalPaise`, `heldCount`, `heldItems` (JSON snapshot of the
  held list), `generatedById/At`.
- **PaymentReportLine** (`payment_report_lines`) — one PAID installed element. **`installPosmId @unique`
  = never paid twice.** Frozen snapshot: qty Decimal(12,2), unit, ratePaise, amountPaise, rateId,
  rateVersion, stateLabel, slotNo, outlet code/name, vendor code/name (the INSTALLING vendor), element
  code/name, `vendorNote` (set when the outlet's vendor was paid because the installer had none).
- Money is integer **paise** (BigInt) everywhere; APIs return paise as JSON numbers (`…Paise`).
- FKs are RESTRICT: a site/installation with a paid element can't be hard-deleted (the app only
  soft-deletes; `api/scripts/cleanup-e2e-fixtures.mjs` deletes payment lines/reports + rates first).

### Enums
`ElementRateUnit` (SQFT, PIECE) · `ElementRateStatus` (DRAFT, SUBMITTED, APPROVED) · `ElementRateAction`
(CREATED, EDITED, SUBMITTED, APPROVED, SENT_BACK, UNLOCKED, UPLOADED) ·
`UserRole` (GIFSY_ADMIN, CLIENT_ADMIN, ASM, AUDITOR, AUDITOR_ADMIN, VENDOR_HO, VENDOR_FIELD) · `AuditAction` (CREATE,
UPDATE, DELETE, LOGIN, LOGOUT, APPROVE, REJECT, EXPORT, IMPORT) · `SiteStatus` (ACTIVE, INACTIVE) ·
`ElementMeasurement` (DIMENSION, UNIT) · `RecceStatus` (SUBMITTED, APPROVED, REJECTED) · `RecceMode`
(APP, MANUAL) · `InstallationStatus` (SUBMITTED, AUDIT_APPROVED, AUDIT_REJECTED) · `HoReviewStatus`
(NONE, PENDING, APPROVED, REJECTED — shared by both HO stages) · `RejectReasonCode` (BLURRY, WRONG_SITE,
POSM_NOT_VISIBLE, GEO_MISMATCH, DUPLICATE_PHOTO, WRONG_POSM, DIMENSIONS_MISMATCH, OTHER) ·
`ManualTaskState` (OPEN, CLOSED) · `ManualSubmissionStatus` (SUBMITTED, APPROVED, REJECTED).

---

## 5. Pipeline state machines (the most rot-prone facts — keep exact)

A recce carries **two orthogonal axes**: `status ∈ {SUBMITTED, APPROVED, REJECTED}` and `hoReviewStatus
∈ {NONE, PENDING, APPROVED, REJECTED}`.

### Recce — APP path
1. `POST /v1/recce` → `status=SUBMITTED, recceMode=APP, hoReviewStatus=NONE`.
2. **ASM** (queue = SUBMITTED + APP + hoReviewStatus NONE): approve → `status=APPROVED, approvedById set,
   hoReviewStatus=PENDING`; reject → `status=REJECTED` + reason code, `hoReviewStatus` left `NONE`.
   **An ASM rejection is TERMINAL for the APP flow only** (owner D6 final, 2026-11-07): the marker `APP +
   REJECTED + hoReviewStatus NONE` (ASM-only — an HO reject always sets `hoReviewStatus=REJECTED`) closes
   the outlet's APP flow (`api/src/common/asm-rejected.ts`). 409 "Rejected by ASM — this is final; no
   further app recces at this outlet." on: resubmit of that ASM-rejected APP recce, and a new APP recce at
   the outlet. **MANUAL recces are fully unaffected** ("manual is outside the app flow"): manual create
   (incl. resolving to that outlet by Outlet ID), manual resubmit, HO attach of a walk-in and HO approve
   never consult the rule. The outlet leaves the field "Recce to do" (app) list (`GET /sites?pendingRecce=
   true`, rows AND total). `asmRejectedFinal` has two meanings: on **SITE** payloads (`GET /sites` rows —
   one batched lookup per page — `GET /sites/:id`, `GET /sites/lookup`, and the top-level flag of `GET
   /recce/for-site/:siteId`) = "the APP flow at this outlet is closed by an ASM rejection"; on **RECCE**
   payloads (recce detail/list, `for-site`'s `recce`) = true ONLY for the ASM-rejected APP recce itself (a
   manual recce at that outlet → false). `for-site` never offers the ASM-rejected APP recce but still
   returns an HO-rejected MANUAL recce at that outlet.
3. **HO recce review** (queue = any hoReviewStatus PENDING): approve → `hoReviewStatus=APPROVED` (and
   `status=APPROVED`) — **this unlocks installation**; reject → `status=REJECTED, hoReviewStatus=REJECTED`.

Drill-down funnel badge (`common/drilldown-record.ts`): a SUBMITTED recce with `hoReviewStatus=PENDING`
(MANUAL, or an HO-rejected re-capture) is rung `HO_REVIEW_PENDING` → "HO approval pending" (only a
SUBMITTED + NONE recce reads "ASM approval pending"); on the geo map it stays in the `RECCED` bucket.

### Recce — MANUAL path (walk-in / off-master)
1. `POST /v1/recce/manual` → `status=SUBMITTED, recceMode=MANUAL, hoReviewStatus=PENDING` — **skips ASM
   entirely.** The outlet is resolved-or-created: attach to an existing outlet by Outlet ID (matched
   case-insensitively + trimmed — `k1` attaches to `K1`), create a new one with `code = outletId`, or
   mint a provisional `MAN-<uuid>` code. The platform never shows that uuid: every screen renders it via
   `<OutletCode>` / `displayOutletCode` (`platform/src/lib/provisional-code.ts`) as an amber
   "Provisional" pill ("Outlet ID pending"; raw code kept in the tooltip). A field "Log a manual recce"
   link is NOT offered for a provisional outlet (it would mint a second walk-in for the same shop).
   Server-built output matches (`api/src/common/provisional-code.ts`): the report/Excel Outlet Code cell
   is `reportOutletCode` → "Provisional — Outlet ID pending · ref <8 chars>" (an INACTIVE orphan left
   by an HO attach reads "Provisional walk-in (inactive) · ref …"); the row's raw `outletCode` stays
   the key for selection/PPT; a report Outlet-code search for "provisional" matches `MAN-%`; the ASM
   reminder email uses `displayOutletCode`; the photo watermark stamps "PROVISIONAL OUTLET". The PPT
   deck never prints a code.
2. **HO recce review** `approveManual`: Outlet ID is mandatory (unless the attached outlet already has a
   real code), checked for collisions case-insensitively (409 naming the clash, or attach-to-existing
   when requested; re-confirming the outlet's own code in another case is not a rename); on
   approve sets both `status=APPROVED` and `hoReviewStatus=APPROVED`. **Attach-to-existing** (only from
   a provisional walk-in, onto an ACTIVE same-fleet or fleet-less outlet) also copies the walk-in's
   captured details — `WALK_IN_FILL_FIELDS` = address / phone / pincode / beatName, trimmed — onto the
   target **only where the target's field is null/blank; never overwriting a set value** (owner decision
   2026-12-21). Same transaction as the attach; each write is guarded on the blank value seen (a
   concurrent fill matches 0 rows and is kept); the fields actually written get ONE `SITE` `UPDATE`
   AuditLog row (old → new, reason "blank details filled from manual-recce walk-in on attach"); nothing
   to fill → no write, no row. Code/name/lat/lng/vendor/status are never copied. (The FIELD-side
   manual create that resolves to an existing outlet by Outlet ID still never writes the master.)

### Recce — resubmit (both modes)
`POST /v1/recce/:id/resubmit` (only an **HO-rejected** recce, APP or MANUAL — the ASM-rejected APP recce
is terminal, see above; the status-guarded write excludes the ASM-reject marker): the Element **count** is pinned (type
and dimensions are editable and re-validated); sets `status=SUBMITTED, hoReviewStatus=PENDING, version++`,
clears the ASM reject reason + the HO fields, but **keeps the ASM approval (`approvedById`, `reviewedAt`)**
(owner D5) — so once HO re-approves, the recce counts as ASM-approved again (under App, HO ⊆ ASM). **A
resubmitted recce — APP or MANUAL — goes straight to the HO queue; it does not return to ASM** (every ASM
lane — queue, bulk approve, approve/reject guard, reminders, "pending ASM" counts — pins
`hoReviewStatus=NONE`, so a SUBMITTED recce carrying `approvedById` never appears there).

### Installation
Axes: `status ∈ {SUBMITTED, AUDIT_APPROVED, AUDIT_REJECTED}` and `hoReviewStatus ∈ {NONE, PENDING,
APPROVED, REJECTED}`.
1. `POST /v1/installation` → `status=SUBMITTED`. **Install gate:** the chosen recce must be
   `status=APPROVED && hoReviewStatus=APPROVED` and not already installed. `recceId` is optional (defaults
   to the outlet's single APP recce; required when an outlet has multiple installable manual recces).
2. **Auditor:** approve → `AUDIT_APPROVED`; reject → `AUDIT_REJECTED` **and** `hoReviewStatus=PENDING`
   (escalate). The auditor's `AUDIT_REJECTED` is never rewritten.
3. **HO escalation** (only after AUDIT_REJECTED): approve → `hoReviewStatus=APPROVED` (overrides the
   reject; `status` stays `AUDIT_REJECTED`); reject → `hoReviewStatus=REJECTED` (upholds; terminal).
   "Audit Status" and "HO Approval Status" are reported as two independent facts.
   **Outcome rule** (owner 2026-11-15, `api/src/common/install-outcome.ts`): an installation counts as
   **audited** if `status=AUDIT_APPROVED` or (`AUDIT_REJECTED` + `hoReviewStatus=APPROVED`, an HO
   overrule), and as **rejected** if `AUDIT_REJECTED` without that overrule (HO pending included). Every
   metric (dashboard waterfall/tiles incl. App/Manual, approval rate, rejected count, turnaround — which
   ends at `hoReviewedAt` for an overrule — vendor scorecards, ASM funnel, drill-downs + xlsx), the
   drill-down badge and the geo map use this one helper; the raw status is never rewritten. The Prisma
   forms are `AND`-wrapped so they can be spread into a scope safely. Drill-down rows carry `statusTone`
   (the FE colours by it, so "Audit rejected → HO approved" shows as approved). Install badges: Audit
   pending · Audited · "Audit rejected — HO review pending" · "Audit rejected" (legacy, no HO review) ·
   Install rejected (HO upheld). The outlet execution report keeps separate Audit and HO columns; an
   overruled audit shows "Rejected (overruled by HO)" (neutral) with remark "Audit (overruled by HO): …".
4. **Auditor element change (reclassify)** — a third axis `reclassifyStatus ∈ {NONE, PENDING, APPROVED,
   REJECTED}`. While SUBMITTED the auditor may propose a new element type per slot (staged on
   `InstallPosm.proposedPosmTypeId`) → `reclassifyStatus=PENDING`, status stays SUBMITTED, the audit
   approve/reject is locked (409) and the row sits in the **install-HO queue** (kind `RECLASSIFY`).
   - HO **apply** → commits the type to `ReccePosm` (UNIT dims cleared), `reclassifyStatus=APPROVED`,
     status stays SUBMITTED → back in the audit queue for a final audit.
   - HO **reject — FINAL** (owner decision 2026-11-07): HO **remarks are required** (`reason`, trimmed,
     1–500 chars; blank → 400). One status-guarded transaction (`where reclassifyStatus=PENDING AND
     status=SUBMITTED`, lost race → 409) clears the staged proposal (no type change) and sets
     `reclassifyStatus=REJECTED`, `status=AUDIT_REJECTED`, `hoReviewStatus=REJECTED`, `hoReviewedById/At`,
     `hoRejectionReason=<remarks>` — the **same terminal end state as an HO-upheld audit rejection**. It
     deliberately does NOT write `auditedById/auditedAt/rejectionReasonCode/rejectionReason` (the auditor
     never settled the audit), so the report's Audit Approval Date/By stay blank, Audit Status reads
     "Rejected", Remarks reads `Install HO: <remarks>`, and the funnel/drill-downs read "Install
     rejected". It leaves every queue and every further transition 409s (audit approve/reject/propose
     need SUBMITTED; HO approve/reject need `hoReviewStatus=PENDING`); no re-install (one installation
     per recce). Marker for UIs: `reclassifyRejectedFinal` (`common/reclassify-rejected.ts`: reclassify
     REJECTED + AUDIT_REJECTED + HO REJECTED + no auditor reason code).

The auditor + install-HO detail reads also return `fenceRadiusMeters` (the tenant's
`posmCapture.geoFence.radiusMeters`, default 100 — the same source as the install capture fence); the
consoles colour each element's recce↔install distance pill by it (≤R green, ≤2R amber, >2R red).

---

## 6. Module → route → role matrix (`api/src/`)

All routes are under `/v1`. "Floor" = the `@Roles` on the controller; `GIFSY_ADMIN` passes every check.

### `auth`
| Route | Roles | Notes |
|---|---|---|
| `POST /auth/login` | public (throttled 10/min per email; 1,000/min per-IP flood backstop) | email+password → tokens; uniform 401; lockout |
| `POST /auth/refresh` | public (throttled 30/min per token; 3,000/min per-IP flood backstop) | single-use rotation + reuse-detection + kill-switch |
| `POST /auth/logout` | public — authenticated by the refresh token in the body, works with an expired access token (throttled 30/min per token; 3,000/min per-IP flood backstop) | revokes ONLY that session (other devices stay signed in); always 204 — idempotent, never reveals whether the token existed |
| `GET /auth/me` | authenticated (allowed while a password change is pending) | minimal identity (`id, name, role, email, clientId, vendorId, assumed`) + `mustChangePassword` |
| `POST /auth/logout-all` | authenticated (allowed while a change is pending) | revoke all sessions |
| `POST /auth/forgot-password` | public (5 per 15 min + 10 per 24 h per tenant + email, repeats within 5 min not counted; 20/min per IP; 300/min per-IP backstop) | `{email, clientId}` → always `200 {ok:true}` at a constant 5 s; emails a 24 h single-use link to an active user with a password and `emailResetAllowed` (vendor logins: only while the vendor is active; none if one was issued < 5 min ago) |
| `POST /auth/reset-password` | public (10/min per token; 300/min per-IP backstop) | `{token, password}` → `200 {ok:true}`; invalid/used/expired/email-changed/vendor-inactive → 400 generic; revokes all sessions; no sign-in |
| `POST /auth/change-password` | any role (allowed while a change is pending; 10/min per user + lockout) | `{currentPassword, newPassword}` → `200 {ok:true, accessToken, refreshToken, user}`; wrong current → 400; changed concurrently → 409; revokes every session and re-issues a fresh one |
| `POST /auth/assume-tenant` | GIFSY_ADMIN | operator context switch (not persisted) |

### `sites` — Outlet master (fail-closed `scopedWhere`)
| Route | Roles | Notes |
|---|---|---|
| `GET /sites` | all read roles | scoped list; non-admins pinned to ACTIVE; `pendingRecce` + rs/beat filters. **Nearby:** `near=<lat>,<lng>` (+ `radiusKm` 0.1–25, default 2; `radiusKm` without `near` → 400) returns the outlets within the radius, nearest first, each with `distanceMeters` + work flags `recceToDo` (= the pendingRecce rule) / `readyToInstall` (caller's own ASM+HO-approved, uninstalled recce) / `hasRejectedRecce` / `asmRejectedFinal`; capped at **500** with `total` + `truncated`; outlets without coordinates excluded; `page`/`limit` ignored. Same `where` as the list (shared `listWhere`: tenant, vendor fleet pin, ASM pin, ACTIVE, every filter) + a lat/lng bounding box (index `sites_clientId_lat_lng_idx`), exact haversine in the API, then one batched recce read for the flags |
| `GET /sites/bulk-upload/template`, `POST /sites/bulk-upload` | admin | **background job** (§10): `.xlsx` only (`.xls` → 400 "save as .xlsx"), 8 MB / 25,000-row cap → 400; **202 `{ jobId }`**; 409 (+`data.jobId`) while one runs. New outlet **requires rs_code + beat**; blank-preserve updates; `gsb_allowed` Yes/No; a case-variant of an existing code UPDATES that outlet (stored code kept); in-file case-variants = duplicate row |
| `GET/POST /sites/bulk-deactivate(/template)` | admin | **background job**, same contract; set-based soft-delete with the same status change + per-site `DEACTIVATE` audit as `performDeactivate` |

### `bulk-jobs` — background outlet bulk upload / deactivate (admin; tenant-scoped, cross-tenant id → 404)
| Route | Notes |
|---|---|
| `GET /bulk-jobs/:id` | `{ id, kind, status, fileName, totalRows, processedRows, created, updated, skipped, errorCount, hasResult, errorMessage, createdAt, startedAt, finishedAt, createdByName }`; a job QUEUED > 3 min ("could not be started") or RUNNING > 15 min ("timed out") is persisted + returned FAILED |
| `GET /bulk-jobs/:id/result` | the compressed report `.xlsx` (sheets `Errors` + `Imported`/`Deactivated`; the success sheets are `code, name, beat_name, address, pincode, action` — on `Imported` the values AS SAVED, read back from the UPDATE so a blank cell shows the kept stored value); reports are kept **30 days** (bucket lifecycle on `bulk-jobs/`), then 404 |
| `GET /bulk-jobs?kind=SITE_UPLOAD\|SITE_DEACTIVATE&limit=10` | `{ jobs }`, newest first (limit 1–50) |
| `POST /sites`, `PATCH /sites/:id`, `POST /sites/:id/deactivate` | admin | create/update/soft-delete (un-assumed GIFSY_ADMIN refused); code trimmed, case-insensitive clash → 409 |
| `GET /sites/filter-options/{rs-codes,beats}` | admin + VENDOR_FIELD | dependent dropdowns |
| `GET /sites/lookup?outletId=` | admin + VENDOR_FIELD | case-insensitive, trimmed Outlet-ID resolution (manual-recce prefill) |
| `GET /sites/:id` | admin + VENDOR_FIELD | scoped single (vendor-pinned) |

### Other masters
- **`vendors`** (admin): list / get / create / update / deactivate.
- **`posm-types`** (admin writes): CRUD; `GET` list + `GET :id` widened to all read roles incl.
  VENDOR_FIELD (the field picks an Element at recce; non-admins see ACTIVE only).
- **`users`** (admin): list / get / create / update / deactivate + bulk-upload(+template) +
  bulk-deactivate(+template). Invariants: vendor-linkage (vendor role ⇒ active vendorId; non-vendor ⇒
  none); last-active-admin + self-lockout guards; deactivate / role-or-vendor change / password reset
  **evict all sessions**; **bulk upsert keys on `(clientId, email)`** and an existing login updates only
  name/phone/promoter_code/asm_id — never role/vendor/isActive and never the password (a password cell on
  an existing login is ignored and counted in `passwordsIgnoredForExisting`); GIFSY_ADMIN emails reserved
  from upload.
  **Every password an admin sets for SOMEONE ELSE** (create with a password, edit with a password,
  bulk-upload of a NEW login with a password) also sets `mustChangePassword = true` — the user must choose
  their own at next sign-in (§2 Auth model) — **unless the admin opts out per user** (owner decision 7):
  `CreateUserDto.requirePasswordChange` / `UpdateUserDto.requirePasswordChange` (optional boolean,
  default `true`; on update it is applied ONLY with `password` in the same request — on its own it is
  ignored and never toggles the flag), and the optional bulk column `require_password_change`
  (`yes/no/true/false/1/0/y/n`, case-insensitive, trimmed; blank/absent = yes; anything else rejects the
  row "require_password_change must be yes or no"; it is in the template + rejection report and only
  affects NEW logins with a password). The same choice sets `emailResetAllowed` (owner decision 8: "no
  change required" ⇒ no forgot-password email for that login; an admin reset that sets it false kills the
  outstanding links in the same tx). List / detail payloads carry `mustChangePassword` and
  `emailResetAllowed` (read-only; never the hash/lockout fields). Activity: the CREATE/UPDATE row's
  `metadata.passwordChangeRequired` + `metadata.emailResetAllowed` (admin set/reset of someone else only)
  → summary "… with a password (no change required, no email reset)" / "reset the password of X (no
  change required, no email reset)" (older rows without `emailResetAllowed`: "(no change required)"). An admin can't edit their OWN password here: `password` on
  `PATCH /users/:id` for the caller's own id is a 400 "Use Change password to change your own password."
  (nothing else happens); the dialog hides the field on your own account. **Bulk upload passwords apply to NEW logins only** (owner decision 2026-12-29):
  a row whose email already exists never changes that user's password (no hash change, no
  `mustChangePassword`, no session eviction, no reset-link kill) — name / phone / promoter_code / asm_id
  still update — and the upload result reports `passwordsIgnoredForExisting` (how many existing users
  kept their password; reset one with Edit user). Admin edits that change password / email / active /
  role / vendor and every deactivation kill the user's outstanding reset links in the same transaction.
  **User activity log** (plan §6b, 2026-12-05): `GET /users/activity?page&limit&action&targetUserId&
  actorId&from&to` (admin; tenant-scoped via `AuditLog.metadata.clientId`, legacy logout-all rows by
  tenant user ids; un-assumed GIFSY platform-wide) → `{ items: [{ id, at, action, actions[], actorId,
  actorName, actorRole, targetUserId, targetName, targetEmail, summary, changes[{field,label,from,to}],
  sensitive, source }], total, page, limit, truncated }`, newest first, derived in
  `users/user-activity.ts` from USER CREATE / UPDATE / DELETE / IMPORT rows + SESSION
  `logout_all_sessions`. Actions: USER_CREATED, ROLE_CHANGED, VENDOR_CHANGED, PASSWORD_RESET,
  USER_ACTIVATED, USER_DEACTIVATED, DETAILS_CHANGED, BULK_UPLOAD, BULK_DEACTIVATE, SESSIONS_LOGGED_OUT,
  PASSWORD_CHANGED_BY_USER (the user set their own password — via the emailed link, or change-password;
  a link reset of an AUDITOR / AUDITOR_ADMIN / CLIENT_ADMIN / GIFSY_ADMIN account is `sensitive`).
  `sensitive` = role change into/out of AUDITOR, AUDITOR_ADMIN or CLIENT_ADMIN (or created in one), or a
  password reset of an AUDITOR / AUDITOR_ADMIN / CLIENT_ADMIN / GIFSY_ADMIN account (owner D-B). Legacy rows read honestly: a create
  without the flag → "password status not recorded"; an unflagged no-change update → "no recorded change
  (older entry)". The bulk upload writes its per-user rows INSIDE its transaction, and an UPDATE row only
  when a field actually changed (it never changes an existing user's password). `from`/`to` =
  `YYYY-MM-DD` IST days (inclusive). The action filter + paging run over the derived items of at most
  the 20,000 newest matching rows (`truncated`). Every user write records non-secret flags in
  `metadata` — `passwordSet` / `passwordReset` / `sessionsRevoked` / `source: 'BULK_UPLOAD'` — never a
  password or hash; the bulk upload writes one row per created / changed user besides its batch
  row (bulk uploads before 2026-12-29 could also reset existing users' passwords — flagged `passwordReset`). Password resets before 2026-12-05 were not flagged, so they don't appear.

### Pipeline
- **`recce`** (floor VENDOR_FIELD): `POST /recce` (APP), `POST /recce/manual`, `GET /recce`,
  `GET /recce/for-site/:siteId`, `GET /recce/:id`, `POST /recce/:id/resubmit`.
- **`approval`** — ASM console (floor ASM + admins; ASM scoped to `site.asmUserId`): `GET /approval/recces`
  (APP-only queue), `GET /approval/waterfall`, `GET /approval/records(.xlsx)`, `GET /approval/recces/:id`,
  `POST /approval/recces/bulk-approve`, `POST /approval/recces/:id/{approve,reject}`.
- **`recce-ho-review`** — HO recce review (floor CLIENT_ADMIN + GIFSY_ADMIN; AUDITOR excluded):
  `GET /recce-ho-review/recces?mode=all|app|manual`, `GET …/:id`, `POST …/:id/{approve,reject}`.
- **`installation`** (floor VENDOR_FIELD): `POST /installation` (install gate),
  `GET /installation/installable?siteId=`, `GET /installation/:id`.
- **`audit-review`** — auditor console (floor AUDITOR + admins; tenant-scoped; per-image, no bulk):
  `GET /audit/installations?assignedAuditorId=<id>|unassigned`, `GET …/:id`, `POST …/:id/{approve,reject,reclassify}`.
  An AUDITOR lists only items assigned to them and can act only on those (otherwise 409 "This
  installation was moved to another auditor — refresh your queue."); CLIENT_ADMIN / GIFSY_ADMIN see and
  can act on all; AUDITOR_ADMIN reads list + detail only (403 on writes). Items carry
  `assignedAuditor {id,name}|null` + `assignedAt`.
- **`audit-assignment`** — the multi-auditor split engine (no routes; `docs/plans/MULTI-AUDITOR-PLAN.md`
  §4). Every SUBMITTED installation is assigned to one active AUDITOR: new work in turns
  (`AuditorRotation`), an auditor joining → all pending work rebalanced to equal counts (fewest moves),
  an auditor leaving → their pending items dealt among the rest, a re-check (HO approves a reclassify) →
  back to the proposing auditor. Per-tenant `pg_advisory_xact_lock`; every change is an AuditLog row
  (`metadata.event` INSTALLATION_ASSIGNED / INSTALLATION_REASSIGNED, `{from,to,reason}`). With 0 active
  auditors items stay unassigned and a red banner shows (never silent).
- **`team-stats`** — `GET /audit/team-stats?from&to` (AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN-assumed;
  IST days, ≤ 366): per auditor assigned / approved / rejected / element changes proposed / pending now /
  waiting on HO / avg hours to decide / oldest pending / overruled by HO (= rejections HO overturned only)
  / daily trend; plus `unassignedPending`.
- **`ho-review`** — HO escalation of audit-rejected installs (floor CLIENT_ADMIN + GIFSY_ADMIN):
  `GET /ho-review/installations`, `GET …/:id`, `POST …/:id/{approve,reject}`.

### Read / reporting / config
- **`analytics`** (floor CLIENT_ADMIN, GIFSY_ADMIN, VENDOR_HO, ASM; export drops ASM; `resolveScope`):
  `GET /analytics/{summary, vendor-scorecards, geo, records, drilldown, drilldown.xlsx, export}`.
- **Execution-funnel All / App / Manual toggle** (`recceMode=ALL|APP|MANUAL`, optional, default ALL,
  anything else → 400) on `GET /analytics/summary`, `/analytics/drilldown(.xlsx)`, `/approval/waterfall`,
  `/approval/records(.xlsx)`. Recce stages AND `{recceMode}`, install stages AND `{recce:{recceMode}}`, on
  top of the caller's scope (never widens it); ALL = byte-identical queries. The outlet universe
  (`totalSites` / `total-outlets` / `outlets`) ignores it. `summary` filters ONLY `waterfall` (KPIs,
  `byRecceMode`, `elementFunnels`, the analytics export stay unfiltered), echoes `recceMode`, and returns
  `waterfall.approved: null` under MANUAL (manual recces skip ASM); `/approval/waterfall` echoes the mode
  and likewise returns `approved: null` under MANUAL. Helper: `api/src/common/recce-mode-filter.ts`.
  Both drill-down Excels (`/analytics/drilldown.xlsx`, `/approval/records.xlsx`) are RECORD-STRICT for the
  status stages (`onlyRecceIds` = the matched recces / installations' recces) → Excel rows = list total.
- **`reports`** (floor admin): `GET/PUT /reports/config`, `GET /reports/preview`, `POST /reports/send-now`
  (throttled); digest "Recces rejected" = ASM rejections by `reviewedAt` + HO rejections by `hoReviewedAt`;
  Outlet Execution Report `GET /reports/outlet-execution(.xlsx/.pptx)` widened to VENDOR_HO
  (fleet-confined). ONE fixed 57-column layout (`CURATED_COLUMNS`; Beat Name / Address / Pincode from
  `Site.beatName/address/pincode` added 2026-11-18 after Name to be Printed / Outlet Status; 2026-11-23
  the 4 per-element Recce/Installation ID columns (internal row ids) were REMOVED and replaced by
  **Recce Done By** (after Recce Status) + **Installation Done By** (after Installation Status, blank
  when not installed) = the submitter's `User.promoterCode` via `Recce.submittedBy` /
  `Installation.submittedBy`, or `<name> (no employee ID)` when the user has none; both sortable, the
  sort-key select loads the same `{promoterCode,name}` as the display include). "Done By" = the
  ORIGINAL submitter: a re-captured (resubmitted) recce keeps `submittedById` (the re-capturer is only
  in the audit log). ⚠️ If an admin re-assigns an outlet to another vendor, that vendor's HO sees the
  previous vendor's employee codes on the outlet's older recces (scoping is by the outlet's CURRENT
  vendor — the same already applies to its photos). The SCREEN (not the
  xlsx) shows the 4 photo columns first (E1 recce, E1 install, E2 recce, E2 install, under a "Photos"
  group), then Outlet Code + Outlet Name opening "Outlet", then the rest (`platform/src/lib/reports/outlet-columns.ts`). Its `mode` (screen toggle **All | Recce | Installed**, default/omitted = `all`;
  unknown → 400) narrows the Site `where`: `all` = every outlet incl. a
  "Not started" row; `recce` = outlets with ≥1 recce (`recces.some`), recce rows only; `installed` =
  outlets with ≥1 installed recce, installed recce rows only (+ before/after PPT slide; `all`/`recce` =
  recce slide). The drill-down Excels call it with `all`/`installed`. **Paging is BY REPORT ROW**
  (owner 2026-11-23): 50 rows/page, `total` = row count, `totalOutlets` = distinct outlets (screen:
  "1,812 rows · 1,503 outlets"); an outlet's recces may straddle pages. Click-to-sort on **every column
  except the 4 photo columns** (`REPORT_SORT_KEYS` = `CURATED_COLUMNS` minus `PHOTO_COLUMN_KEYS`; else
  400) + `sortDir` asc|desc, exact across pages. Two paths: (1) default / OUTLET-LEVEL key
  (`OUTLET_SORT_KEYS` region/state/cluster/asmId/rsCode/rsName/outletCode/outletName/beatName/
  outletStatus/address/pincode/lat/lng/outletUploadDate/vendor) → a fixed Site `orderBy` (nullable
  `nulls: 'last'`; outletStatus = enum order, outletCode = raw code; `vendor` = related Vendor.name,
  which Prisma can't give `nulls`, so the same query also selects `vendorId` and `vendorlessLast`
  stably moves the vendor-less block to the END — vendor-less outlets LAST in both directions, applied
  identically to the screen order/cache and the .xlsx id snapshot) + `{ id: 'asc' }`, ONE light query
  of ids + mode-filtered `_count.recces` finds the page's outlets, which are loaded in full and sliced
  to the 50-row window; (2) any other column → a ROW SORT-KEY pass: id-cursor batches of 2,000 outlets
  with a minimal select (`rowSortSelect`: recce + installation scalars; posms only for `el1*/el2*`,
  approver names only for approval columns), rows enumerated by the real builder in sort-key mode and
  keyed off the BUILT cell (`cellSortValue`: dates by real IST date, numbers numerically, everything
  else by the shown label, natural + case-insensitive), blanks LAST both directions, tiebreak outlet
  code → site id → within-outlet row order; then only the page's outlets load in full. Measured
  (in-memory, laptop) ~0.3–0.8 s at 20k rows, ~0.7–2.5 s at 50k (element-date columns slowest) + DB
  time; memory = one light batch + ~150 B/row. **Page turns reuse the ordering:** the ORDERED row
  index (ids + row counts only — never row data/photos) is cached per API instance (`ReportOrderCache`:
  60 s TTL, LRU ≤ 50 entries and ≤ 300k ids total) keyed by caller role + user id + the fully-resolved
  scoped `where` (tenant, vendor fleet pin, every filter, mode) + sort, so entries never cross tenants,
  fleets or users. Consequence: between page turns the row ORDER/totals can be ≤ 60 s stale (row
  CONTENT is always loaded live; a row deleted meanwhile just drops off its page). The screen's
  **Refresh** (and error "Try again") sends `fresh=1` (DTO-whitelisted, only `1`) to bypass + replace
  the entry; the .xlsx never uses the cache (always fresh). Omitted sort = code asc, id asc, recces app-first then
  manual oldest-first. The .xlsx follows the same order (default: `id` cursor; outlet-level sort:
  ordered id snapshot + `id in` batches; per-row sort: the same key pass, then 1,000-row slices).
  .pptx ignores it (selection stays by outlet code). Hourly `@Cron` digest, idempotent
  via `EmailDigestLog`.
- **Recce Report cost columns** (2026-12-05, §15): for a CLIENT_ADMIN / GIFSY_ADMIN caller the
  report's `columns` (screen JSON) and the `.xlsx` gain 4 columns right after Remarks — `el1Cost`
  "Element 1 Cost", `el2Cost` "Element 2 Cost", `installCost` "Installation Cost", `paymentStatus`
  "Payment Status" (group `cost`, `COST_COLUMNS`) — filled per page / per export batch by
  `ElementCostService.costCellsForRecces` (one query for the rows' installed elements + one for the
  approved rates). **VENDOR_HO never receives them** (neither columns nor cells, JSON or xlsx); the
  analytics drill-down xlsx and the ASM approval-records xlsx never opt in (unchanged 57 columns). Gate =
  the reports controller passes `includeCosts: canSeeElementCosts(role)` and the service re-checks the
  role. Cost columns are **not sortable** (not in `REPORT_SORT_KEYS` → 400); the 60 s order cache key
  already includes role + user id. `COST_VIEWER_ROLES` = CLIENT_ADMIN, GIFSY_ADMIN only (owner
  2026-12-05: auditors have no Recce Report access).
- **`settings`** (floor admin): `GET/PUT /settings/capture` — per-tenant geo-fence config into
  `Client.settings.posmCapture`. Plus READ-ONLY `GET /settings/capture/field` (VENDOR_FIELD,
  VENDOR_HO, CLIENT_ADMIN, GIFSY_ADMIN) → ONLY `{ geoFenceEnabled, maxAccuracyMeters }` for the caller's
  JWT tenant (never the radius); un-assumed GIFSY_ADMIN → 400. Feeds the field GPS accept threshold.
- **`media`** (all authenticated): `POST /media/upload` (5 MB, magic-byte sniff, stores original bytes,
  returns instant quality flags), `GET /media/view` (tenant + vendor-fleet-confined; stored object
  untouched). **Renditions — generate once, keep:**
  - `?size=thumb` → a JPEG, longest side **400 px** (never upscaled; transparency flattened on white;
    EXIF orientation applied), evidence strip drawn at thumbnail scale and allowed to wrap to **2 lines**
    with a compact caption (India time to the minute, `27 Aug 2026 03:30 PM IST`) so nothing is clipped.
    No `size` → the full view (watermarked when the photo has provenance; caption time in India time
    with seconds, `27 Aug 2026 03:30:00 PM IST` — owner 2026-11-17, replaced the UTC ISO stamp;
    `formatIst` in `media.controller.ts`, fixed +05:30; the strip wraps to a 2nd line at a ` | ` when the
    caption doesn't fit, instead of clipping). Any other `size` → **HTTP 400**. List/grid/queue/report thumbnails in the
    platform request `size=thumb` via `platform/src/lib/media-thumb.ts` `thumbSrc()` (with one
    `useImageRetry` retry + a failed state); lightboxes / detail / before-after keep the full image and
    "open photo" callbacks pass the full URL.
  - Every rendition (thumb, and the watermarked full view) is written once through `StorageService` to
    `posm-media-derived/<clientId>/<sha256(key)[:32]>/<thumb400|full>-v3-<sha256(caption)[:16]>` and
    served from there afterwards (`MediaVariantService`). The **caption hash is in the key**, so a
    pre-submit photo that later gets its caption (or changed provenance) is regenerated — never a stale
    un-watermarked copy. `RENDER_VERSION` (`v3` — v2: EXIF + 2-line thumb caption; v3: full view may wrap to 2 lines) invalidates all
    renditions when rendering changes. A full view with no caption (pre-submit / catalogue image / PDF)
    is the original, never cached. The app does not clean up superseded renditions; a **bucket
    lifecycle rule deletes everything under `posm-media-derived/` 30 days after creation** (both
    buckets, applied 2026-11-17; `terraform/storage.tf`). It is a cache, so a deleted rendition is
    simply regenerated on its next view.
  - **Access on every request first:** `PosmMediaService.authorizeView` (key shape + tenant + vendor
    fleet) runs before any cached byte is served. Derived objects live OUTSIDE `posm-media/`, so they
    can't be requested as `key=` (404, same as unknown) nor submitted as a capture key. Refused key
    shapes: empty segments, segments made only of dots/spaces (`..`, `...`, `.. `), backslashes,
    control characters; the local-disk driver also refuses segments ending in `.`/space (Windows trims
    them → aliasing). `generateKey` now sanitizes the extension too. Vendor confinement checks EVERY
    row holding the key (recce + install), so re-using another vendor's key in your own recce does not
    grant access.
  - **Bounded generation:** first-time renders run through an in-process two-lane limiter (**2**
    concurrent per instance; **full views in a HIGH lane** ahead of queued thumbnails; FIFO within a
    lane) with single-flight de-dup per rendition (jimp is pure-JS: ~1.3–1.8 s to decode a 2–12 MP JPEG
    on the event loop). Per-render timeout **25 s** (slot freed; the job can't be cancelled and finishes
    in the background) and queue caps (**200** low / **50** high) → **HTTP 503 + `Retry-After: 5`**; the
    platform `<img>` retries once after 1.5 s, then shows a failed state.
  - **Decode-bomb guard (all jimp decode sites — view renditions, upload quality flags, perceptual
    diff, PPTX export):** width/height are read from the JPEG SOF / PNG IHDR / GIF / BMP header first;
    over **40 MP** or unreadable → never decoded (view: original served; quality check: all-false flags;
    PPTX: caption-only slide). jpeg-js also gets `maxResolutionInMP: 40`.
  - **Failures:** undecodable/refused (webp/corrupt/bomb) → original bytes + a warning log, not cached,
    and remembered for **10 min** (bounded 1,000-entry negative cache per rendition) so it isn't
    re-attempted on every view; a cache read/write failure never fails the request (logged).
  - **Indexed provenance lookup:** photo-key → owning ReccePosm/InstallPosm uses raw
    `"photo"->>'key' = $1` backed by expression indexes `recce_posms_photo_key_idx` /
    `install_posms_photo_key_idx` (migration `20261117120000_posm_photo_key_idx`; Prisma's JSON-path
    filter can't use an index).
  - The PPTX export reads ORIGINALS via `viewMedia` and downscales itself (unchanged, bar the decode
    guard; it does NOT apply EXIF orientation); the xlsx export only links to `/api/media/view?key=`.
- **`manual`** — the ad-hoc survey module (see §11).

### Element costs + payments (§15) — tenant-pinned; un-assumed GIFSY_ADMIN → 400 "Assume a tenant"
| Route | Roles | Notes |
|---|---|---|
| `GET /element-rates?vendorId&state&posmTypeId&status` | AUDITOR, AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN | `{ rates }` |
| `PUT /element-rates` `{vendorId, state, posmTypeId, amount}` | **AUDITOR + AUDITOR_ADMIN only** | create/edit DRAFT → `{ rate, warning }`; 409 if SUBMITTED/APPROVED |
| `POST /element-rates/:id/submit`, `POST /element-rates/submit {ids}` | **AUDITOR + AUDITOR_ADMIN only** | DRAFT → SUBMITTED |
| `POST /element-rates/:id/approve {expectedDraftPaise}`, `POST /element-rates/approve {items:[{id, expectedDraftPaise}]}` | CLIENT_ADMIN, GIFSY_ADMIN | SUBMITTED → APPROVED (approvedPaise + approvedUnit := draft, version+1); draft ≠ expected → 409 / failed item |
| `POST /element-rates/:id/send-back {reason}` | CLIENT_ADMIN, GIFSY_ADMIN | SUBMITTED → DRAFT |
| `POST /element-rates/:id/unlock {reason}` | CLIENT_ADMIN, GIFSY_ADMIN | APPROVED → DRAFT, approved amount stays in force |
| `GET /element-rates/:id/history` | AUDITOR, AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN | `{ rate, events }` |
| `GET /element-rates/vendors` | AUDITOR, AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN | `{ vendors: [{id, code, name, isActive}] }` by name: ACTIVE + inactive-with-a-rate (the auditor can't call admin-only `GET /vendors`; element types come from `GET /posm-types`, already AUDITOR-readable, active only) |
| `GET /element-rates/template.xlsx`, `POST /element-rates/upload` | **AUDITOR + AUDITOR_ADMIN only** | sync; ≤ 5 MB / 5,000 rows; error + success base64 files |
| `GET /payments/summary?vendorId` | AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN | vendor × element: unpaid / paid / held / not payable |
| `POST /payments/preview {vendorIds}` | **AUDITOR_ADMIN only** | no writes |
| `POST /payments/reports {vendorIds, confirmTotalPaise, confirmLineCount, fingerprint}` | **AUDITOR_ADMIN only** | FINAL; 409 on total / count / fingerprint mismatch or a concurrent run |
| `GET /payments/reports`, `GET /payments/reports/:id.xlsx` | AUDITOR_ADMIN, CLIENT_ADMIN, GIFSY_ADMIN | history; xlsx from the stored snapshot |
AUDITOR (since the multi-auditor change, 2026-12-08) / VENDOR_HO / VENDOR_FIELD / ASM → 403 on every
payments route; AUDITOR_ADMIN → 403 on rate approve / send-back / unlock. "**only**" routes are re-checked in the service
(GIFSY_ADMIN passes every `@Roles`, so without it an operator could both enter and approve a rate, or
generate a payment report).

---

## 7. Anti-fraud & integrity model

- **Geo-fence — fail-closed.** When the tenant fence is enabled and the site has a reference location, a
  fix that is outside the fence **or unverifiable** is a hard 403 (recce and install capture). The fence
  **defaults disabled** on malformed/empty settings (`common/posm-config.helper.ts`). Config lives in
  `Client.settings.posmCapture` (enforce flag, radius, GPS-accuracy cap).
- **Duplicate-photo.** `ImageHash @@unique([clientId, hash])` (SHA-256). On **installation** a reuse is a
  **hard block** (unique-violation → 409, incl. re-using the recce photo's exact bytes). On recce/manual it
  is an **advisory flag** only.
- **Photo-key claim (one photo, one submission).** At APP recce create, MANUAL recce create (incl.
  attach-to-existing-outlet), recce resubmit and installation submit, a photo KEY already held by a
  `recce_posms` row of a DIFFERENT recce, or by ANY `install_posms` row, is a **400** ("The photo for
  Element N is already attached to another submission — capture a new photo."), shown to the rep as
  the submit toast. A resubmit may keep its OWN recce's keys; an installation is always new, so even
  its own recce's photo key is refused. Complements the SHA-256 check (which catches re-UPLOADED
  bytes, not a re-used key). `PosmMediaService.findClaimedPhotoKeys` (indexed, tenant-pinned).
  Residual: two concurrent submits of the same key can both pass (no DB unique on the JSON key).
  Media-view vendor confinement additionally denies a vendor if ANY row holding a key is another
  vendor's (defence in depth for keys attached before this guard).
- **Before ≠ after** perceptual SIMILARITY FLAG on install (`beforeAfterDiffOk`): 16×16 aHash, Hamming
  **< 5** of 256 bits → flagged; the auditor/HO detail shows "Looks very similar to the recce photo" (an
  automatic hint, not proof). It **never blocks** a submit (owner 2026-11-15 — the old 32-bit hard block
  falsely rejected genuine same-spot photos 6–22 bits apart). Badge + auditor queue "to check" count share
  `beforeAfterSimilarity()` and only fire when a measured `beforeAfterHamming` exists. Photo reuse is
  hard-blocked only by the exact SHA-256 duplicate hash; capture is camera-only.
- **Watermark on view** — the stored object is the untouched original; `GET /v1/media/view` serves a
  watermarked rendition (generated once per photo + caption and cached under `posm-media-derived/`, see
  §6 `media`) and confines access to the viewer's tenant + fleet on every request.
- **GSB gate** — an Element with `isGsb=true` may be recced only where `Site.gsbAllowed=true`; enforced in
  the shared `recce.service prepare()` for APP create, MANUAL create, and resubmit. A provisional walk-in
  defaults `gsbAllowed=false`.
- **Element measurement / size cap** — `measurement=UNIT` elements are Element+photo only (square box, no
  W×H); `DIMENSION` elements carry W×H and an optional `maxAreaSqFt` cap enforced admin + recce + backend.
- **Accepted residuals:** crop/rotate can evade the perceptual hash; a PWA cannot attest that a GPS fix is
  not spoofed (the fence checks *where*, not spoofing). GPS-vs-IP cross-check was deliberately not built.

---

## 8. Concurrency & idempotency patterns

- **Status-guarded transitions.** Every state change is an `update where { id, status/hoReviewStatus }`;
  a Prisma `P2025` (no row matched the expected state) is remapped to **409**, so two concurrent approvals
  can't both win. The transition and its `AuditLog` row commit in one `$transaction`.
- **Idempotency ledgers.** `EmailDigestLog` (once-per-day digests) and `AsmReminderLog` (per-ASM-hour
  reminders) make the cron jobs safe to re-run.
- **Outlet bulk upload / deactivate** (background job, §10): invalid ROWS become report rows; the valid
  rows + the `IMPORT` audit row are saved in ONE all-or-nothing transaction (a DB failure saves nothing
  and fails the job). ONE active outlet job per tenant across both kinds (partial unique index → 409
  naming what is running + its `jobId`); the worker claims
  `QUEUED → RUNNING` status-guarded, so a duplicate execution is a no-op. (The **user** bulk upload is
  still synchronous: one `$transaction` with an `IMPORT` audit row.)
- **Export scoping** reuses the exact read `where`, so a download can never exceed the on-screen scope
  (fail-closed xlsx/pptx streams).

---

## 9. Configuration surfaces

- `Client.settings.posmCapture` — geo-fence config (read/write via `settings/capture`).
- `Client.settings.emailReports` — scheduled-report config (recipients, IST send hour, stale thresholds),
  managed from `/admin/reports`.
- `Client.features` / `Client.branding` — per-tenant feature flags + branding (tenant-themed FE).

---

## 10. Masters & ingestion

Site, Vendor, PosmType and User each have single-record CRUD and (Site + User) Excel bulk-upload /
bulk-deactivate. Rules that matter:
- **Blank-preserve updates** — a blank cell on an update row never clears an existing value.
- **New outlet requires `rs_code` + `beat`**; `gsb_allowed` parses Yes/No (blank ⇒ false).
- **User upsert keys on `(clientId, email)`**, email required; an existing login updates only
  name/phone/promoter_code/asm_id — its password cell is ignored (never changes the password) and
  counted in the result's `passwordsIgnoredForExisting`; passwords apply to NEW logins only. (An older
  plan described a phone-keyed upload — that is superseded.)
- Users: 5 MB / 5000-row caps, synchronous. Every import writes an `IMPORT` audit row.
- **Outlets: a background job** ([plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md](plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md);
  module `api/src/bulk-jobs/`). `POST /sites/bulk-upload|bulk-deactivate` validates (`.xlsx`, ≤ 8 MB,
  required columns, ≤ 25,000 rows via a streamed count), stores the file at
  `bulk-jobs/<clientId>/<jobId>.xlsx`, creates a `BulkJob` (QUEUED) and returns 202 `{ jobId }`. The
  worker — Cloud Run Job `posm-bulk-worker-<env>` (`node dist/bulk-worker.js`, started per job via the
  Cloud Run Admin API with `BULK_JOB_ID`; **in-process** when `BULK_WORKER_JOB` is unset, i.e. local) —
  streams the sheet (zip read from its central directory + Node zlib — NOT ExcelJS's unzipper-based
  WorkbookReader, which hung on staging after the last row of a 17k-row compressed sheet — with ExcelJS's
  XML tokeniser; blank rows skipped, stops at row 25,001; one log line per phase), resolves existing codes / vendors
  / ASMs with one batched query each, applies the same row rules and messages as before, and saves in
  ONE transaction: new outlets via `INSERT … SELECT FROM unnest(arrays)` with app-generated cuids
  (`common/cuid.ts`, Prisma's cuid-v1 format), existing ones via `UPDATE … FROM unnest(arrays)` where a
  blank cell travels as NULL and `COALESCE` keeps the stored value. Progress (`processedRows`) every
  1,000 rows; the report — built from what the save ACTUALLY did (e.g. an outlet deactivated by
  someone else meanwhile is "Already inactive") — is written compressed inside the save transaction.
  Report row numbers are the real sheet rows. `.xls` → 400 "save as .xlsx"; an encrypted/password
  workbook → 400. **Retention:** the input file is deleted when the job finishes; reports live under
  `bulk-jobs/` and are deleted after 30 days by the bucket lifecycle rule. API memory 1 GiB.
  Ops: [plans/ENVIRONMENTS.md §3a](plans/ENVIRONMENTS.md).

---

## 11. Manual recce vs the manual-task module (do not conflate)

- **Manual recce** = a second *recce* entry path for walk-in / off-master outlets. It flows through the
  normal pipeline (skipping ASM) via `POST /v1/recce/manual` and the `recce` + `recce-ho-review` modules.
- **Manual-task module** (`manual/`) = an entirely separate **ad-hoc survey** feature: an admin builds a
  form, assigns it to a fleet, field reps fill it, admins review it. It has its own `ManualTask` /
  `ManualTaskSubmission` tables and `/admin/manual` + `/field/tasks` screens. It is not part of the recce
  pipeline.

---

## 12. Frontend (`platform/`)

- **Proxy.** `platform/next.config.ts` rewrites `/api/:path*` → `${NEXT_PUBLIC_API_URL}/v1/:path*`
  (`beforeFiles`, so the backend always wins over any local route). Same-origin, so no CORS for the app.
- **Edge proxy** `platform/src/proxy.ts` (Next 16's renamed middleware) runs on every request: derives
  `x-tenant-slug` from the host, verifies the httpOnly `token` cookie (`jose`), **role-gates page routes**
  (`ROLE_ROUTES`), strips any inbound `Authorization`, `x-user-*` and `x-vendor-id` on EVERY request
  and injects the Bearer token + `x-user-*` (+ `x-vendor-id` for vendor users only) for `/api/*`, and
  **silently refreshes** an expired access token on full-page navigation using the 7-day refresh cookie
  (never on a prefetch; skipped while a short httpOnly `refresh_backoff` cookie from an `unavailable`
  refresh is live — Retry-After clamped to 10–60 s). ⚠️ Next 16 strips `next-router-prefetch` from
  `request.headers` in the proxy (unless `skipProxyUrlNormalize`), so `<Link>` prefetches are only
  bounded by that backoff; browser `purpose`/`sec-purpose: prefetch` is detected. Public paths (exact or
  `p/…`, never a bare prefix): `/auth/login`, `/api/auth/login`, `/api/auth/logout`, `/version`,
  `/_next`, `/favicon.ico`. A **Server Action** (`POST` + `next-action` header — not stripped by the
  proxy adapter) is NEVER refreshed, redirected or given a Set-Cookie: Bearer only for a valid token the
  route's role allows, else a no-auth pass-through — `refreshSession` / `logoutAction` own the session,
  so logout revokes the refresh token actually in the cookie (no proxy rotation under it).
- **Session on the FE** — cookie writes / refresh / logout are server actions
  (`lib/auth-actions.ts`, `lib/auth-refresh.ts`); `SessionExpiryGuard` (in the root layout) catches a
  `/api` 401, attempts a silent refresh, else bounces to `/auth/login`. The `token` COOKIE lives as
  long as the refresh cookie (`ACCESS_COOKIE_MAX_AGE` = 7 d); the JWT inside still expires (~60 m) and
  is verified with `exp` by the proxy and the API, so cookie presence never means "logged in". Keeping
  the expired JWT lets the proxy role-gate a page navigation and let it through when the silent
  refresh is only temporarily unavailable (408 / 429 / other non-auth 4xx / 5xx / network); only with no
  genuine token does it go to `/auth/login?busy=429` (rate limited) or `?busy=1` (neutral "busy or
  unreachable" copy), plus `&next=<path>` — the login page strips the params after its toast (no repeat
  on reload) and offers "Try again" to `next` only if it is a validated same-origin relative path
  (`lib/safe-next.ts`). With `navigator.onLine === false` the guard/login show "You're offline — check
  your connection and try again." instead. Only a rejected refresh (400/401/403) →
  `/auth/login?expired=1`. After an unavailable refresh the guard keeps a page-level 10–60 s cooldown in
  which further 401s are returned as-is without another refresh. `refresh_backoff` is cleared (same
  attributes, maxAge 0) on logout and on a successful login / refresh. **Logout** revokes THIS session
  server-side (`POST /v1/auth/logout` with the refresh cookie, 3 s timeout) and ALWAYS clears the
  cookies + `localStorage`, even if the API call fails. The API marks a logout-revoked session with
  `expiresAt === revokedAt`; replaying that token at `/auth/refresh` is a plain 401 + a low-severity
  `refresh_after_logout` audit entry — only a replayed ROTATED token triggers the reuse/theft response.
- **PWA** — installable (manifest + iOS home-screen), **online-only (no service worker)**; `output:
  "standalone"` for the Cloud Run image. `UpdateNudge` compares the baked `NEXT_PUBLIC_BUILD_ID` against
  live `/version` to flag a stale tab after a deploy.
- **No request storms.** Field list drains (`fetchAllSites` on `/field/sites`, `fetchAllMyRecces`) are
  RS-filtered / submitter-scoped and bounded at 25 pages × 200 (then a "narrow the filter" error);
  `fetchAllSites` requires `rsCode` at the type level so an unfiltered fleet drain can't be written — the
  Nearby map uses the server-side `near=` query instead.
- **Field — Installation (`/field/work`):** RS/Beat is OPTIONAL (owner 2026-11-15); with none saved it
  shows all the exec's own recces across every RS (`GET /v1/recce`, vendor + submitter scoped, 200/page).
  Rows carry `site.lat/lng` for the distance sort, so no outlet fetch. "Recce to do" keeps RS compulsory.
  Both screens share the per-device RS filter, so "Clear" on one clears the other.
- **Field — photo geotag (`lib/field/geo.ts`, owner 2026-12-10):** ONE shared, ref-counted high-accuracy
  `watchPosition` (`maximumAge` 20 s). The recce capture cards (`PosmCaptureCard`: APP recce, resubmit,
  manual recce) and the install capture screen PRE-WARM it while mounted, but only when location
  permission is already granted (Permissions API; otherwise the prompt stays on the camera tap; a
  permission change away from granted clears the watch, a re-grant restarts it); the watch stops when
  the last subscriber (incl. an in-flight capture) leaves. Freshness is independent of the position
  timestamp and of wall-clock changes: a fix's age is the monotonic time (`performance.now()`) since it
  was RECEIVED; the position timestamp is only passed through as `capturedAt`. The FIRST fix a watch
  delivers — also the first after the page was hidden ≥ 60 s (`GEO_RESUME_RESET_MS`; a shorter hide,
  e.g. the native-camera round-trip of every photo, does NOT reset it) or after a > 10 s gap with no fix
  counting visible time only — and every result of the one-shot nudge may be the device's cached position (e.g. the
  previous outlet), so it is never instant-accepted — only a fallback, and a live fix is always
  preferred over it — on the geofenced recce/install capture only: unfenced screens (sites/work
  nearest-first sort, `FieldInput` task GPS) pass `trustFirstFix`, which lets just their own captures
  accept such a fix at once. Fixes with non-finite lat/lng are ignored. `capture()` takes a fresh
  (received ≤ 10 s ago) LIVE fix at or under the accept threshold at once — threshold = min(50 m, the
  tenant's GPS-accuracy cap from `GET /settings/capture/field`, via `lib/field/capture-policy.ts`: one
  shared request, reused for 60 s); while that loads or if it fails there is NO instant accept. Else at
  5 s it takes the best fix received during the capture or a fresh pre-warm fix (a stale pre-warm fix
  is never used; a capture that keeps receiving fixes cannot time out); with no fix it waits up to 15 s,
  then "took too long" (or "could not get a fix" if the device reported it unavailable). On a
  permission-denied error a usable fix is resolved, else it rejects immediately; any other error
  resolves early only with a LIVE usable fix (or a trusted one on unfenced screens), otherwise it keeps
  waiting for the 5 s fallback / 15 s deadline. Ad-hoc task GPS (`FieldInput` GPS_POINT / CAMERA
  geotag) uses a fixed 20 m instant-accept and no pre-warm. The ±N m accuracy is never shown to the rep;
  the API's fence + accuracy cap stay the authority.
- **Field — Nearby (`GET /v1/sites?near=lat,lng&radiusKm=`, 0.1–50 km, default 2):** same scoping as the
  list (`listWhere`). Rows = 500 nearest ∪ 500 nearest recce-to-do ∪ all the caller's ready-to-install /
  HO-rejected outlets in the radius; returns pre-cap `counts {all, recceToDo, readyToInstall}`,
  `readyToInstallOutside` ("+N farther — see My Work"), `truncated`, `candidatesCapped` (DB reads ≤ 20,000
  rows; the box is halved ≤4× when hit). Index `sites(clientId, lat, lng)`. The ring is the loaded area;
  auto-fit only on first load, locate or radius change.
  - **Execution stage (All-tab pin colour):** every row carries `stage`, folded (`sites/nearby-stage.ts`,
    reusing `recceFunnelStage`) from the SAME batched, tenant-pinned recce read as the work flags — over
    ALL recces at the (already scoped) outlet ids, no extra query. Per recce: installation present →
    `INSTALLED`; ASM+HO approved (`status APPROVED && hoReviewStatus APPROVED`, the install gate) →
    `INSTALLATION_PENDING`; awaiting ASM (APP SUBMITTED) or HO (ASM-approved, or MANUAL/re-capture
    SUBMITTED+PENDING) → `IN_REVIEW`; rejected (HO-rejected re-capture, ASM-final, HO-rejected manual) →
    `RECCE_PENDING`. Outlet = OUTSTANDING WORK FIRST: any recce Installation pending → Installation
    pending; else any In review → In review; else any installation → Installed; else (no recce / only
    rejected) → Recce pending. So an installed outlet with a newer ASM+HO-approved, not-installed manual
    recce reads Installation pending (matching its "Start installation" action), and an old rejected
    recce never overrides progress. Any installation counts as Installed whatever its audit state
    (audit-rejected / rejection-upheld installs are the auditor's follow-up, not new field work). Colours (`platform/src/lib/field/nearby-pins.ts`): Recce
    pending amber `#f59e0b`, In review purple `#9333ea`, Installation pending green `#15803d`, Installed
    slate `#0f172a` (every pair ≥ ~40 ΔE under simulated protan/deutan/tritan). The All legend shows
    exactly those 4; the Recce-to-do / Install tabs keep their single category colour (`#d97706` /
    `#16a34a`). No "Selected" swatch — the open pin keeps its hue, enlarged + brand-red (`#E3000F`) outline + white
    halo (visible on all 4 stages, incl. the near-black Installed pin). A row without a known `stage`
    (older API) derives one from its flags (`readyToInstall` → Installation pending, else Recce pending),
    so every pin is a legend colour.
    No Inactive colour: field roles are pinned to ACTIVE outlets, so an inactive outlet never appears.
- **Admin / vendor-HO outlet map (`GET /v1/analytics/geo`):** compact `[siteId, lat, lng, stageIndex]`
  points + `stages[]`, cap 50,000 (`truncated` past it). Each outlet's stage comes from ONE SQL aggregate
  generated from the rule table in `analytics/geo-stage.ts` (parity-tested against `siteFunnelStage` →
  `funnelStageToGeo` with the install-outcome rule, over every combination). Details load on tap from
  `GET /v1/analytics/geo/site/:id` (same scope, 404 out of scope; `latestStatusLabel` for display). The FE
  clusters client-side with `supercluster` (donut bubbles by stage mix, radius 100 px, tap → zoom; pins at
  high zoom; only visible clusters render). Measured locally at 40k outlets: ~0.3 s, ~2 MB JSON.

### Route / screen map
- **Auth / shared:** `/` (→ `/auth/login`), `/auth/login`, `/help` (role-aware guides; admins get a role switcher).
- **Field PWA** (`/field/*`, VENDOR_FIELD + VENDOR_HO): `/field` (→ sites), `/field/sites`
  ("Recce to do", with inline RS + Beat filter), `/field/work` ("Installation" — rep's recces by status),
  `/field/recce/[siteId]` (recce capture), `/field/install/[recceId]` + `/field/install/select/[siteId]`
  (install capture + picker), `/field/catalogue` (reference Element photos), `/field/nearby` (map of the
  fleet's outlets AROUND the rep — ONE `GET /sites?near=` request per location/radius feeds the All /
  Recce to do / Install tabs via the row flags; All-tab pins + legend coloured by the row's execution
  `stage` (Recce pending / In review / Installation pending / Installed); radius chips 1/2/5/10/25/50 km (API max 50), default 2, remembered per
  device in localStorage; dashed ring at the selected radius; debounced refetch on locate / radius
  change / a move ≥ max(200 m, 25% of the covered radius) via watchPosition — the covered radius is
  the requested ring, or for a truncated / candidate-capped load the distance of its `limit`-th nearest
  row (`nearbyRefetchThresholdMeters`), so a rep can't drive off a dense 50 km load's real coverage onto
  an empty map; the six chips grow from a 44 px floor with 2 px gaps (fit 280 px at 360 px wide) and
  scroll sideways rather than clip; stale responses dropped; "Showing
  the N nearest of M" when capped; location required — denied/unsupported shows a prompt, no request),
  `/field/manual` (manual recce), `/field/tasks` + `/field/tasks/[id]`
  (ad-hoc tasks), `/field/filter` (legacy → sites).
- **ASM review** (`/review/*`, ASM + admins): `/review` (dashboard + funnel drill-down),
  `/review/recces` (approval queue, bulk-approve), `/review/recces/[id]` (detail, approve/reject).
- **Auditor** (`/audit/*`, AUDITOR + admins): `/audit` (dashboard), `/audit/installations` (own
  queue), `/audit/installations/[id]` (before/after, approve/reject), `/audit/rates`. No payments
  (`/audit/payments` only redirects to `/audit`).
- **Auditor Admin** (`/auditor-admin/*`, AUDITOR_ADMIN): **Team** (performance snapshot + no-auditor
  banner), **Queues** (every auditor's queue, read-only, "Assigned to" filter), **Rates**, **Payments**
  (preview + generate), **Reports** (outlet-execution report with costs).
- **HO additions:** `/admin/team` ("Auditor team" — same snapshot), "Assigned to" column + filter on the
  audit queue, the no-auditor banner on `/admin/analytics`.
- **Vendor HO** (`/vendor/*`, VENDOR_HO): `/vendor` (fleet dashboard), `/vendor/execution-report`
  (fleet-scoped report).
- **Admin** (`/admin/*`, CLIENT_ADMIN + GIFSY_ADMIN): `/admin` (→ analytics), `/admin/analytics`,
  `/admin/vendors`, `/admin/sites`, `/admin/posm-types`, `/admin/users` (tabs **Users** + **Activity** —
  the user-activity log, `components/users/user-activity-tab.tsx`), `/admin/settings`,
  `/admin/reports`, `/admin/execution-report`, `/admin/ho-review(/[id])` (install escalation),
  `/admin/recce-ho-review(/[id])` (recce HO review), `/admin/manual` + `/admin/manual/new` +
  `/admin/manual/[id]` + `/admin/manual/submissions/[id]` (ad-hoc tasks).

---

## 13. Environments & deploy (cross-reference, not duplicated here)

Three environments (local, staging, production) on GCP project `gifsy-posm`, region `asia-south1`:
- **staging** auto-deploys on push to `develop`; **production** is a manual `workflow_dispatch` on `main`.
- Per-SHA images in Artifact Registry repo `posm`; migrations run via the `posm-migrate-<env>` Cloud Run
  Job (`prisma migrate deploy`, `--wait`) **before** services roll; deploy auth via Workload Identity
  Federation.
- **Hand-written indexes Prisma can't model — never let a generated migration drop them:**
  `sites_clientId_code_ci_key` (functional unique on `("clientId", lower("code"))`, migration
  `20261109120000_site_code_ci_unique`) and `recces_app_one_per_site` (partial unique `WHERE
  "recceMode" = 'APP'`, migration `20261009163819_add_manual_recce`). They are absent from
  `schema.prisma`, so `prisma migrate dev` / `migrate diff` may emit `DROP INDEX` for them — any such
  statement in a newly generated migration MUST be edited out before it is committed. Same for the
  expression indexes `recce_posms_photo_key_idx` / `install_posms_photo_key_idx` on `(("photo"->>'key'))`
  (migration `20261117120000_posm_photo_key_idx`; the media-view provenance lookup).
- **Derived media renditions** live under `posm-media-derived/<clientId>/…` (see §6 `media`). Any future
  original-media deletion, retention job or bucket lifecycle rule for `posm-media/` MUST also cover
  `posm-media-derived/` — otherwise watermarked/thumbnail copies of deleted photos would survive
  (the 30-day `posm-media-derived/` lifecycle rule bounds that to ≤ 30 days).
- ⚠️ **Live buckets ≠ terraform:** the `bulk-jobs/` 30-day delete rule in `terraform/storage.tf` is NOT
  on either live bucket (terraform apply still pending as of 2026-11-17). The `posm-media-derived/`
  rule was applied directly with gcloud, matching the code.
- **A red test suite skips the deploy**, so always confirm the serving image SHA from Cloud Run — never a
  branch HEAD.

Full topology, the "how to tell what's serving" commands, and a serving-SHA log:
[docs/plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md). Operations (bootstrap/rollback/rotation/restore):
[docs/plans/DEPLOY-RUNBOOK.md](plans/DEPLOY-RUNBOOK.md). Every env var + secret:
[docs/plans/DEPLOY-ENV-VARS.md](plans/DEPLOY-ENV-VARS.md). IaC: [terraform/README.md](../terraform/README.md).

---

## 14. Gates & working discipline

- **API gate:** `cd api && npm run typecheck && npm test && npm run build`.
- **Frontend gate:** `cd platform && npm run typecheck && npm test && npm run lint && npm run build`.
- **E2E:** `cd platform && npm run e2e` (Playwright; real-login-per-role; runs against a local stack or
  staging — see [platform/e2e/README.md](../platform/e2e/README.md)).
- The deploy pipeline runs the same gates (`.github/workflows/test.yml`); a red suite blocks the deploy.
- **Password DB integration test** (real Postgres; skipped in the normal gate):
  `api/src/auth/password-reset.db-it.spec.ts` proves the forgot-password user-row lock (requests wait
  while the row is held, then exactly one live link), concurrent confirms (one wins), session
  revocation, change-password's in-transaction re-issue (an admin eviction queued behind it revokes the
  new session), the monotonic stamp and the token FK cascade. LOCAL dev DB only (needs the `kwality`
  tenant — e.g. `posm_dev` on the bundled Postgres, `npm run db:start`, migrated + `prisma generate`d).
  From `api/`, with `DATABASE_URL` set (api/.env, or `$env:DATABASE_URL='postgresql://postgres@localhost:5433/posm_dev'`):
  `npx jest --no-coverage --maxWorkers=1 src/auth/password-reset.db-it.spec.ts --globals '{"PASSWORD_DB_IT":true}'`
  (or set `PASSWORD_DB_IT=1` instead of `--globals`). The HTTP-level gate test
  `api/src/auth/password-change-gate.http.spec.ts` (real JwtStrategy + guard chain over HTTP, mocked
  Prisma) runs in the normal suite.
- Money/auth/identity/destructive paths get a dual adversarial audit; user-facing changes get a UI/UX
  review lane (working agreement #5).

---

## 15. Element costs, rate approval & payment reports (2026-12-05)

Design + owner decisions: [plans/ELEMENT-COST-PAYMENTS-PLAN.md](plans/ELEMENT-COST-PAYMENTS-PLAN.md).
Modules `api/src/element-rates/` and `api/src/payments/`; shared helpers `common/state-key.ts`,
`common/money.ts`.

- **Rates** — per vendor × state × element type. State key = `lower(trim(collapse-spaces(strip
  zero-width(state))))` (zero-width = U+200B–U+200F incl. LRM/RLM, U+00AD soft hyphen, U+2060, U+FEFF; one helper for the rate AND the outlet
  side; state ≤ 100 chars). Unit follows the element type's `measurement` (DIMENSION → ₹/sq ft, UNIT →
  ₹/piece); amount > 0, ≤ 2 dp, ≤ ₹10,00,000, stored as paise. Inactive vendors / element types are
  refused (PUT 400, upload row error). State machine (status-guarded writes + an event row + a central
  `AuditLog` row `ELEMENT_RATE` per submit / approve / send-back / unlock, 409 on a lost race):
  DRAFT ─submit→ SUBMITTED ─approve→ APPROVED (locked); SUBMITTED ─send-back(reason)→ DRAFT;
  APPROVED ─unlock(reason)→ DRAFT with `approvedPaise` + **`approvedUnit`** KEPT in force until the next
  approval. **Approve sets `approvedPaise`, `approvedUnit` (= the draft unit) and `approvedVersion`
  together — costing only ever pairs `approvedPaise` with `approvedUnit`**, never the editable draft
  `unit`. **Approve-what-you-saw:** approve takes `{ expectedDraftPaise }` (bulk: `{ items: [{ id,
  expectedDraftPaise }] }`); a different current draft → 409 (bulk: a `failed` item). Submit / approve
  refuse a rate whose unit no longer matches the element's measurement. A PUT / upload whose state
  matches no outlet the vendor INSTALLED (same attribution as costing) or services saves but returns a
  typo `warning`.
- **Upload** (synchronous): `vendor_code, state, element_code, unit (optional check), rate`; rows become
  / overwrite DRAFTs (event UPLOADED); SUBMITTED / APPROVED rows are rejected "Locked — …"; unknown,
  inactive or **ambiguous** (codes colliding ignoring case) vendor/element, blank or > 100-char state, bad
  rate/unit, in-file duplicates → error rows. The 5,000-row cap counts real DATA rows (formatted-but-empty
  rows never count; error rows keep their real sheet row number); a hard cap refuses a sheet whose
  recorded extent exceeds 2,00,000 rows (file ≤ 5 MB). Draft create / edit also write a central
  `AuditLog` row (same transaction). All valid rows + an `IMPORT` audit row save
  in ONE transaction (a row locked mid-upload → 409, nothing saved). Reports are formula-injection safe.
- **Cost of an installed element** (`payments/element-cost.ts`, pure): qty = DIMENSION → area in sq ft
  from the FINAL `ReccePosm.dimensions` via `elementArea` (reports helper — EXACT integer maths with exact
  unit ratios: 1 ft = 12 in = 30.48 cm = 304.8 mm = 0.3048 m; half-up to 2 dp; shared with the report's
  "Total Dimm" display), UNIT → 1. An unknown or blank size unit is held SIZE_MISSING for costing ("Unknown
  size unit 'cms'") — the report display keeps treating it as feet. Rate = the APPROVED rate (amount +
  `approvedUnit`) for (attributed vendor, outlet state key, current element type). Amount =
  round-half-up(qty × rate) in paise; an amount that rounds to ₹0 is held AMOUNT_ZERO. **Payable** =
  audit-approved (`isInstallAudited`). Status order: PAID (payment line snapshot wins) → NOT_PAYABLE →
  NO_STATE → SIZE_MISSING → RATE_MISSING (no vendor, no approved rate, or approvedUnit ≠ the element's
  measurement) → AMOUNT_ZERO → UNPAID.
- **Vendor attribution (owner 2026-12-05) = the vendor who INSTALLED** (`attributedVendor` /
  `attributedVendorWhere` in `payments/element-cost.loader.ts`): (1) `Installation.vendorId` — frozen at
  submit from the submitter's vendor (`installation.service` create; legacy rows back-filled best-effort
  in the migration from the submitter's vendor AT MIGRATION TIME); else (2) the submitter's CURRENT
  vendor; else (3) the outlet's current vendor, flagged (`PaymentReportLine.vendorNote` "paid to outlet's
  vendor — installer has no vendor", Excel "Note", preview `fallbackLineCount`, held `detail`). Used for
  the rate lookup, summary, preview + generate vendor filter, line snapshot, held items, the state-typo
  warning and the report cost cells. An outlet re-assigned (or a rep moved to another vendor) after
  installing still pays the original installing vendor — unlike the report's "Vendor" column / HO fleet
  scoping, which follow the outlet's CURRENT vendor.
- **Payment report** — preview and generate run the same scan (unpaid install posms in scope, cursor
  batches of 5,000). Lines = payable + costable; Held = payable but RATE_MISSING / NO_STATE /
  SIZE_MISSING / AMOUNT_ZERO (listed with a reason); not-payable elements are only counted. Preview
  returns `fingerprint` = sha256 (hex) over the sorted `installPosmId|vendorId|amountPaise|rateId|
  rateVersion` lines (LF-joined), the previewed `installPosmIds` and a signed `previewToken` (HMAC with
  `PAYMENT_PREVIEW_SECRET` or else `JWT_SECRET`, binding tenant + auditor + vendor scope + issued-at +
  fingerprint; valid 30 min). **Generate pays EXACTLY the previewed elements (owner D-A):** it REQUIRES
  `installPosmIds`, `previewToken`, `fingerprint`, `confirmTotalPaise`, `confirmLineCount`, verifies the
  token, and in ONE transaction: `pg_advisory_xact_lock(hashtext('posm-payments:'||clientId))` →
  re-cost ONLY those ids → 409 (`data: { lineCount, totalPaise, problems: [{ installPosmId, outletCode,
  elementCode, reason }], problemCount }`) if any is gone / out of scope / already paid / not payable /
  not costable, or the fingerprint / total / count differs; work approved after the preview waits for
  the next report → next number (max+1,
  `@@unique([clientId, number])`) → report + lines (createMany ×1,000) + held snapshot + AuditLog
  `PAYMENT_REPORT`. A P2002 (lines' `installPosmId` or the number) → clean 409, nothing saved. The next
  report contains every payable element without a line. The xlsx (Summary / Lines / Held) is rebuilt ONLY
  from the stored lines + `heldItems`; every download writes an `EXPORT` AuditLog row (who, when, code).
- **Recce Report**: the 4 cost columns for admin callers only — see §6 `reports`.
- **Caching (all API responses):** `common/http/no-store.ts` middleware (main.ts) sets `Cache-Control:
  private, no-store` + `Pragma: no-cache` on EVERY response by default, so Cloudflare can never edge-cache
  an auth-gated JSON or file download (payment / rate / report / drill-down xlsx, pptx). A route may set
  another PRIVATE policy (`GET /media/view`: `private, max-age=300`).
