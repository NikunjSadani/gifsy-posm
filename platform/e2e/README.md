# POSM E2E regression harness (Playwright)

Browser-driven go-live regression smoke for the POSM app. Runs against a **already-running** stack
(it does not start servers), so the same suite works against local dev and a deployed env.

## Run

```bash
# from platform/ — stack must be up (API + frontend + DB)
npm run e2e            # headless, all specs
npm run e2e:ui         # Playwright UI mode (watch/debug)
npm run e2e:report     # open the last HTML report
```

### Point it at an environment

| env var | default | meaning |
|---|---|---|
| `E2E_BASE_URL` | `http://localhost:3000` | frontend base URL |
| `E2E_PASSWORD` | `Password123` | shared seed login password (local/staging only — never a prod secret) |
| `E2E_EMAIL_DOMAIN` | `kwality.in` | seed login email domain (`admin@<domain>`, …) |
| `E2E_CLIENT_ID` | `cmtcriffz0000fcihcsz6qzp8` | tenant `Client.id` sent with the direct API login (`apiToken`); set it to match the seeded tenant you point at (the local seed mints a fresh id per run) |
| `E2E_BUNDLED_CHROMIUM` | _(unset)_ | set to any value to use Playwright's bundled Chromium instead of system Chrome (see **Browser**) |

```bash
# Staging has no custom domain — use its Cloud Run URL (read the current one via
# `gcloud run services describe posm-frontend-staging …`; see docs/plans/ENVIRONMENTS.md §4):
E2E_BASE_URL=https://posm-frontend-staging-<hash>.asia-south1.run.app E2E_PASSWORD='<staging pw>' npm run e2e
```

## Browser

Uses the **system Chrome** (`channel: 'chrome'` in `playwright.config.ts`) to avoid depending on the
~195 MB bundled-Chromium download. To use bundled Chromium instead (e.g. on a CI runner with no system
Chrome channel), run `npx playwright install chromium` and set **`E2E_BUNDLED_CHROMIUM=1`** — the
config drops `channel: 'chrome'` when that var is set.

## What it covers

- **auth** — each of the **5 role entries** in `support/roles.ts` (`admin`, `asm`, `auditor`, `field`
  → `fielda@`, `vendorho`) logs in and lands on its portal; wrong password rejected; unauthenticated
  visit redirects to login. (The seed creates **6** users — the second field rep `fieldb@` exists for
  vendor-scoping fixtures but is not a role entry here.)
- **scoping** — cross-role route-gating (a role can't open another portal) — the security-critical checks.
- **admin** — masters overview counts; POSM Types list; create + deactivate a POSM type.
- **catalogue** — a field user sees the POSM catalogue (+ reachable from the bottom nav).
- **consoles** — ASM / auditor / vendor-HO / field portals render per role.
- **reports** — execution report grouped/frozen table renders; `.xlsx` export downloads.
- **password-*** — forgot / reset / change password (`docs/plans/FORGOT-PASSWORD-PLAN.md`):
  forced first-login change per role (ASM, VENDOR_FIELD, AUDITOR) incl. the API 403
  `PASSWORD_CHANGE_REQUIRED` gate and old-password/other-session revocation; admin reset re-arms the
  forced change; "Change password" reachable from every portal menu; voluntary change with a wrong
  current password; forgot-password generic message (identical for a known-but-DEACTIVATED email and
  an unknown one, UI + API — so no reset email is ever sent); invalid reset link. Creates throwaway
  `e2e-pw-…@<E2E_EMAIL_DOMAIN>` logins via the admin API and soft-deactivates them. Needs
  `E2E_API_URL` (+ `E2E_VENDOR_ID` off-local). The reset **happy path is `test.skip` by design** (no
  test-only API hook — it is covered by the API jest specs + manual local/staging runs).
- **pipeline** — the full capture flow end-to-end: field **recce** → ASM **approve** (real review console)
  → field **install** → auditor **audit** (real audit console) → `AUDIT_APPROVED`. Capture is driven
  through the backend API (the native camera input is the fragile bit); the two approval gates are
  driven through the real browser. Self-contained: creates its own dedicated site, uses distinct
  photos (passes the identical-photo guard) with a geo fix on the site (passes the geo-fence), then
  soft-deletes the site.

## Notes / prerequisites

- Needs the **seeded users** and the demo `STD` POSM type, from `api/scripts/seed-verify.mjs`. That
  seed creates **six** users — `admin@`, `asm@`, `auditor@`, `fielda@`, `fieldb@`, `vendorho@` (all
  sharing the password) — and `support/roles.ts` drives the suite off **five** of them (it uses
  `fielda@` for the `field` role; `fieldb@` backs vendor-scoping fixtures).
- **Serial by design** (`workers: 1`): specs share the tenant's seed data and a couple mutate it.
- A couple of specs leave timestamped, **soft-deleted** test rows each run (a deactivated `E2E-…` POSM
  type; a deactivated `E2E-PIPE-…` site with its recce/install) — there is no hard-delete API, and
  deactivated rows are hidden from the active views. Harmless; each run uses a fresh unique code.
