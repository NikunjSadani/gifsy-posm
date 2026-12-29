# Forgot password + forced change-password — plan (owner-approved 2026-12-29)

Status: 🔵 building — ✅ API lane built + targeted tests green (2026-12-29; endpoints, gate, migration
`20261229062011_forgot_password_must_change`, docs); ✅ dual security-audit findings fixed in the API
(2026-12-29, see "Security-audit changes" below; migration edited in place — only ever applied to local
`posm_dev` + `posm_demo`); ✅ final-audit findings fixed in the API + the Edit User own-password FE change
(2026-12-29, see "Final-audit changes"); ⏳ frontend lane (change-password now returns tokens; bulk-upload summary shows
`passwordsIgnoredForExisting`), full gates, runtime check per role, staging (needs `APP_PUBLIC_URL` +
SMTP set). Owner decisions are final unless re-opened by the owner.

## Owner decisions

| # | Decision | Choice |
|---|---|---|
| 1 | How a user proves identity | **Email reset link** (MSG91 SMTP, same sender as email reports). No SMS (no DLT template). |
| 2 | Who can use it | **Everyone** (all 7 roles incl. GIFSY_ADMIN). Logins whose email has no mailbox simply never receive it; the screen tells them to ask their admin. |
| 3 | Link lifetime | **24 hours**, single-use; requesting a new link invalidates every older unused link for that user. |
| 4 | Change password | **Yes, and forced on first login**: any password set by an admin for someone else (single create, bulk upload of NEW users, admin edit/reset) marks the user `mustChangePassword` — unless the admin opts out per user (decision 7); until changed the user can only reach the change-password screen (server-enforced). A self-service reset via the email link clears the flag. Every portal gets a "Change password" menu item (current + new). |
| 5 | Notifications | **Activity log only** (Admin → Users → Activity). No "password changed" emails, no admin emails. |

| 6 | Bulk upload passwords (2026-12-29, after the audit) | **NEW users only.** A row whose email already exists ignores its password cell entirely (no hash change, no mustChangePassword, no eviction, no link kill); name/phone/promoter_code still update; the result carries `passwordsIgnoredForExisting`. |
| 7 | Per-user "require password change" (2026-12-29) | **Admin can switch the forced change off per user; default ON.** (E.g. ~40 field-exec logins with made-up emails + passwords we hand out ourselves.) API: optional boolean `requirePasswordChange` (default `true`) on `POST /v1/users` (only meaningful with a password) and on `PATCH /v1/users/:id` (applied ONLY with `password` in the same request — alone it is ignored; a reset with it `false` still revokes sessions + kills reset links, leaves `mustChangePassword=false`). Bulk: optional column `require_password_change` (`yes/no/true/false/1/0/y/n`, case-insensitive; blank/absent = yes; other values reject the row "require_password_change must be yes or no"; NEW logins with a password only). Users list/detail expose `mustChangePassword` (read-only). Activity summary says "(no change required)". An admin can no longer edit their OWN password in Edit User (final audit 2026-12-29 — see below). ✅ API built + targeted tests green; ⏳ frontend. |
| 8 | Reset email for admin-issued logins (2026-12-29) | **Logins issued with "Ask them to change password" UNTICKED never get a reset email.** `User.emailResetAllowed Boolean @default(true)` (same migration). Every admin-set password for SOMEONE ELSE (single create, admin reset, bulk NEW user) sets `emailResetAllowed = requirePasswordChange`; the user changing their own password (change-password / reset link) never changes it. Forgot-password for such a login → no link, no email, the same generic 200 at the same 5 s, same throttling/counting. Reset-password with an outstanding link → generic `RESET_LINK_INVALID` (also guarded inside the reset tx); an admin password reset that sets it false kills outstanding links in the same tx (every admin password change does). Read-only `emailResetAllowed` in the users list/detail; activity summary "(no change required, no email reset)"; Users list pill "No email reset". ✅ API + FE built, targeted tests + DB-IT green. |

Defaults (owner did not object): existing users are NOT back-filled to must-change (only passwords set from now on); reset email from the existing email-report sender.

## Security-audit changes (2026-12-29, decided by the orchestrator; supersede the text below where they differ)
- **Constant timing**: forgot-password returns at a constant **5 s** floor (was "at least 2.5 s"); the send is raced against the floor and, if still running, finishes in the background with an ERROR-logging `.catch`.
- **One live link**: the issuing transaction locks the user row; an unused, unexpired link issued < **5 min** ago ⇒ no new link, no email (generic 200).
- **Limits**: per email 5 / 15 min **and 10 / 24 h**; forgot-only **20/min per IP**; the shared 300/min forgot/reset backstop unchanged. Buckets are in-memory per Cloud Run instance.
- **Production without SMTP** ⇒ no link issued + ERROR log.
- **Link invalidation**: admin edits changing password / email / active / role / vendor and every deactivation kill unused links in the same transaction (session eviction moved into that transaction too). Each token stores `sentToEmail`; a confirm is refused once the user's email differs.
- **Change password**: guarded on the verified hash (409 "Your password was just changed elsewhere. Sign in again."), stamp moves forward only, **every** session revoked and a **fresh session re-issued** — response `{ok:true, accessToken, refreshToken, user}`.
- **Post-commit sweeps** are bounded by the commit instant (a fresh login after a reset survives) and spare the re-issued session / the caller's own refresh chain.
- ~~Admin editing their OWN password (Edit User): not forced, keeps their session.~~ Superseded by the final audit below.
- **Housekeeping**: reset-token FK `ON DELETE CASCADE`; rows expired > 7 days purged on each forgot request; `cleanup-e2e-fixtures.mjs` deletes tokens first.

## Final-audit changes (2026-12-29, decided by the orchestrator; supersede the text above where they differ)
- **Monotonic eviction everywhere**: every `sessionsInvalidBefore` writer (`invalidateAllSessions` — logout-all, admin update / deactivate / bulk deactivate, reset-password — plus change-password and refresh-token reuse detection) goes through `stampSessionsInvalidBefore` (GREATEST semantics). Admin update / deactivate lock the user row (`SELECT … FOR UPDATE`, after any tenant assignment lock) and only then take the stamp; change-password takes its stamp after its guarded write and mints the re-issued session INSIDE its transaction, so an admin eviction queued behind it revokes that session too.
- **Forgot buckets**: keyed on tenant + normalised email (`forgot:<clientId>|<email>`); the 15-min bucket is the named throttler `forgotEmail` (the forgot route skips `default`). A REPEAT — a counted request for the same key < 5 min ago — is not counted by either per-email bucket and does no link work (in-memory marker per instance, 100k-key cap; set for known and unknown emails alike, never for a 429'd request). The DB "one link per 5 min" rule stays. The API 429 body is the usual throttler body; the FE forgot copy must not say "a minute" (⏳ FE — not in this API pass).
- **Login racing a reset / change**: after minting, login re-reads the hash; changed → the new session is revoked and the normal 401 "Invalid email or password." is returned.
- **Lock order**: reset-password locks the USER row first, then claims the token (same order as admin update / deactivate / forgot).
- **Inactive vendor**: forgot issues no link and reset refuses (generic answers) for a `VENDOR_*` user whose vendor is inactive / missing or who has no vendorId — login's rule (`AuthService.vendorLoginBlock`).
- **Own password via Edit User refused**: `PATCH /v1/users/:id` with `password` where `id` is the caller → 400 "Use Change password to change your own password." and nothing else happens; the Edit User dialog hides the password field + tick box on your own account ("To change your own password, use Change password in the header."). `invalidateOtherSessions` / the kept-lineage sweep were removed (dead).
- **Index** `password_reset_tokens(expiresAt)` for the purge (migration edited in place; local `posm_dev` + `posm_demo` re-applied — their `mustChangePassword` values were reset to false and `emailResetAllowed` to true by the rollback; the migration also adds `users.emailResetAllowed`, decision 8).
- **`GET /auth/me`** also returns the login `email`.
- **Tests**: real-Postgres DB-IT (`src/auth/password-reset.db-it.spec.ts`, run command in its header + ARCHITECTURE §14) proves the row lock, concurrent confirms, the in-transaction re-issue vs an admin eviction and the monotonic stamp; an HTTP-level test (`src/auth/password-change-gate.http.spec.ts`) proves 403 `PASSWORD_CHANGE_REQUIRED` on a normal route and 200 on `/auth/me` through the real JwtStrategy + guards; the leaked handles that made Jest warn are fixed (the DB-IT's un-ended pg pool, a background send timer).

## Behaviour

### Request (`POST /v1/auth/forgot-password` `{ email, clientId }`, public)
- Always 200 with the same body whether or not the email exists / is active / has a password — no enumeration; CONSTANT response time (5 s floor; the send is raced against it — see "Security-audit changes").
- Inactive users get nothing.
- Rate limited per email and per IP/device (reuse the existing throttler conventions; keyed per email, not a single shared bucket).
- Creates a random token (≥32 bytes, URL-safe). Store only its **hash** (SHA-256) + userId + expiresAt (now + 24h) + usedAt null. Invalidate older unused tokens for that user.
- Email: subject + plain short body with the link `<app origin>/auth/reset-password#token=…` (token in the URL fragment so it never reaches server logs; decided 2026-12-29); the app origin must be the tenant's real domain (prod `kwalityvisibility.gifsy.in`), from config, never from the request Host header.
- Email-send failure: logged loudly + the request still returns the generic 200 (no enumeration), but it must be observable (ERROR log).

### Confirm (`POST /v1/auth/reset-password` `{ token, password }`, public)
- Token hash lookup; reject if missing / used / expired / user inactive → one generic error ("This reset link is invalid or has expired. Request a new one.").
- Password rules = existing `MIN_PASSWORD_LENGTH` etc.
- In ONE transaction: set the new hash, mark token used (guarded so two concurrent confirms can't both succeed), clear lockout counters, clear `mustChangePassword`, revoke ALL the user's sessions/refresh tokens (same mechanism as logout-all).
- Then sign the user in (issue the normal cookies) — or return success and the FE redirects to login; pick whichever fits the existing session code cleanly and say which.
- Audit/activity row: "password reset via email link" (actor = the user).

### Change password (authenticated, `POST /v1/auth/change-password` `{ currentPassword, newPassword }`)
- Verifies current password (counts toward lockout like login), new ≠ current, length rule.
- Sets hash (guarded on the verified hash → 409 if changed elsewhere), clears `mustChangePassword`, revokes ALL sessions and RE-ISSUES a fresh one to the caller (returned as `{ok, accessToken, refreshToken, user}`), activity row.

### Forced change
- `User.mustChangePassword Boolean @default(false)` (migration). Set true whenever an ADMIN sets a password for someone else: create with password, bulk upload of a NEW login with a password (existing logins' passwords are never changed by upload — decision 6), admin edit with a password. Not set when the user changes it themselves, nor when an admin edits their OWN password, nor when the admin opts out for that user (decision 7: `requirePasswordChange: false` / `require_password_change = no`).
- Login response / `GET /auth/me` exposes `mustChangePassword`.
- Server-enforced: while true, every authenticated API route except `auth/me`, `auth/change-password`, `auth/logout`, `auth/logout-all`, `auth/refresh` returns 403 `{ code: 'PASSWORD_CHANGE_REQUIRED' }`. FE: after login (and on that 403) route to `/auth/change-password`, which works for every role; the proxy must allow that page for any authenticated role.

### UI
- Login page: "Forgot password?" link → `/auth/forgot-password` (email field, generic confirmation copy incl. "Not received it? Ask your administrator.").
- `/auth/reset-password#token=` (reads the token from the fragment; new password + confirm, clear invalid/expired state with a link back to request a new one).
- `/auth/change-password` (current + new + confirm; forced mode explains why and hides navigation except log out).
- "Change password" item in every portal menu (admin, review/ASM, audit, auditor-admin, vendor, field).
- All these pages are public-or-auth exactly as needed in `src/proxy.ts` (public: forgot + reset; change-password: any authenticated role).

## Done means
Full API + FE gates; runtime check on local demo per role (real login → forced change → menu change; forgot → email captured/logged locally → reset → old sessions revoked; expired/used/invalid token; inactive user; enumeration-identical responses; rate limit); DUAL security audit + UI/UX audit; docs (`ARCHITECTURE.md` auth section, `platform/CLAUDE.md` + `AGENTS.md` auth bullets, this plan); staging push with a real reset email. Prod only with owner OK.
