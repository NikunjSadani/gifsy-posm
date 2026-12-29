# platform/ — agent guide (POSM frontend)

`platform/` is the **thin, tenant-branded Next.js 16 (App Router) PWA** for the POSM field-execution
platform. It holds **no business logic** — field reps survey outlets, HO approves, reps install,
auditors verify, all from a phone; every data call goes to the NestJS API (`../api`, `/v1/*`).

**Authoritative references** (they win if anything here disagrees): **[../README.md](../README.md)**
(orientation + how to run) and **[../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)** (data model,
state machines, module → route → role matrix, tenancy, anti-fraud; §12 is this frontend).

## Gates (run before every push)

A red suite skips the deploy, so run the full set and don't trust a piped exit code:

```bash
# platform/
npm run typecheck   # tsc --noEmit
npm test            # vitest run
npm run lint        # eslint
npm run build       # next build
npm run e2e         # Playwright (needs a running stack; see e2e/README.md)
# API gate (../api): npm run typecheck && npm test && npm run build
```

## Proxy + auth

- **Proxy:** the browser calls same-origin **`/api/*`**; `next.config.ts` rewrites it server-side to
  `${NEXT_PUBLIC_API_URL}/v1/*` (`rewrites.beforeFiles`, so the backend always wins; no CORS). Call
  `/api/...`, never a hardcoded `/v1`.
- **Auth = email + password** (no OTP; removed 2026-10-01). The access token lives in an **httpOnly
  `token` cookie, never readable by JS**, backed by a 7-day rolling `refresh_token` cookie.
- **`src/proxy.ts`** (Next 16's renamed middleware, exported as `proxy`) verifies the cookie with
  `jose`, **role-gates page routes** (`ROLE_ROUTES`), injects `Authorization: Bearer` + `x-user-*`
  for `/api/*`, and silently refreshes on navigation. `JWT_SECRET` must equal the API's.
- **Forgot / change password:** "Forgot password?" on login → `/auth/forgot-password` emails a
  single-use 24-hour link `/auth/reset-password#token=…` (token in the URL fragment, kept in tab-scoped
  sessionStorage for a reload — 30-min max age, cleared when the user leaves the page; only the newest
  link works; both pages and their `/api/auth/*` calls are public). `/auth/change-password` works for
  every signed-in role and is linked from every portal header (signed out → login with
  `?next=%2Fauth%2Fchange-password`); its API call is server-action-only (the proxy 404s a browser call to
  `/api/auth/change-password`). Login honours `?next=` only for change-password or the role's own portal. An admin-set password is a **forced** change (unless the admin unticks "Ask them to choose a new
  password…" / bulk `require_password_change = no`): login goes to
  `/auth/change-password?required=1`, and the API's 403 `PASSWORD_CHANGE_REQUIRED` on any other call is
  routed there by `SessionExpiryGuard`. Details in `CLAUDE.md` and `docs/plans/FORGOT-PASSWORD-PLAN.md`.
- **PWA is online-only (no service worker)**; `output: "standalone"`; `UpdateNudge` compares the
  baked `NEXT_PUBLIC_BUILD_ID` with the live `/version`.

## Role → portal map (`ROLE_ROUTES`)

Roles: `GIFSY_ADMIN`, `CLIENT_ADMIN`, `ASM`, `AUDITOR`, `AUDITOR_ADMIN`, `VENDOR_HO`, `VENDOR_FIELD`. Prefixes match whole path segments (`/audit` never
covers `/auditor-admin`). The proxy gates
**page** navigation; the API enforces roles on `/v1/*`.

| Prefix | Allowed roles |
|---|---|
| `/admin` | `GIFSY_ADMIN`, `CLIENT_ADMIN` |
| `/review` | `ASM`, `CLIENT_ADMIN`, `GIFSY_ADMIN` |
| `/audit` | `AUDITOR`, `CLIENT_ADMIN`, `GIFSY_ADMIN` |
| `/auditor-admin` | `AUDITOR_ADMIN` |
| `/vendor` | `VENDOR_HO` |
| `/field` | `VENDOR_FIELD` |

## Run locally

Start the API (`cd ../api && npm run start:dev`, :4000) then the frontend (`npm run dev`, :3000).
`platform/.env.local` sets `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_CLIENT_ID`, and `JWT_SECRET` (must
match the API's). **⚠️ DB port trap:** the bundled dev Postgres and `docker-compose.yml` both publish
on host **`:5433`**, but `api/.env.example` ships `:5432` — edit `DATABASE_URL` to `:5433` or every DB
call fails with `ECONNREFUSED`. Seed fixtures (`../api/scripts/seed-verify.mjs`, **local/staging
only**): tenant slug `kwality`, demo `PosmType` `STD`, logins `admin@`/`asm@`/`auditor@`/`fielda@`/
`fieldb@`/`vendorho@` at `@kwality.in`, all password `Password123`.

---

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
