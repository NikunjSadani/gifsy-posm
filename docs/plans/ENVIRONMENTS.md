# gifsy-posm — Environments (authoritative topology)

The single source of truth for what each environment is, how code reaches it, and how to tell what is
serving. Infrastructure is **provisioned and live** (GCP project `gifsy-posm`, region `asia-south1`).
Operational procedures (bootstrap, rollback, rotation, restore) live in
[DEPLOY-RUNBOOK.md](DEPLOY-RUNBOOK.md); the full env-var inventory in [DEPLOY-ENV-VARS.md](DEPLOY-ENV-VARS.md);
the IaC usage in [../../terraform/README.md](../../terraform/README.md).

## 1. The three environments

| Concern | local | staging | production |
|---|---|---|---|
| Trigger | developer machine | **auto** on push to `develop` (`deploy-staging.yml`, `needs: test`) | **manual** `workflow_dispatch` on `main` (`deploy-prod.yml`, `needs: test`) |
| API | `nest start --watch` `:4000` | Cloud Run `posm-api-staging` | Cloud Run `posm-api-prod` |
| Frontend | `next dev` `:3000` | Cloud Run `posm-frontend-staging` | Cloud Run `posm-frontend-prod` |
| E2E frontend | — | Cloud Run `posm-frontend-e2e` (points at the same API; used by the post-deploy Playwright gate) | — |
| Migrate | `npx prisma migrate deploy` by hand | Cloud Run Job `posm-migrate-staging` | Cloud Run Job `posm-migrate-prod` |
| Bulk worker (outlet upload/deactivate) | in-process in the API (`BULK_WORKER_JOB` unset) | Cloud Run Job `posm-bulk-worker-staging` | Cloud Run Job `posm-bulk-worker-prod` |
| API memory | — | 1 GiB | 1 GiB |
| Region | — | `asia-south1` | `asia-south1` |
| URL (Cloud Run) | `http://localhost:3000` | `https://posm-frontend-staging-<hash>.asia-south1.run.app` (read it, §4) | `https://posm-frontend-prod-<hash>.asia-south1.run.app` |
| URL (edge) | — | raw `*.run.app` (no custom domain) | **`https://kwalityvisibility.gifsy.in`** (live, fronted by the shared `*.gifsy.in` Cloudflare proxy — outside this repo's terraform) |
| DB | bundled PG `posm_dev` on host `:5433` (`npm run db:start`) | `posm_staging` on shared `opshub-db`, runtime role `posm_app_staging` | `posm_prod` on shared `opshub-db`, runtime role `posm_app_prod` |
| Media | local disk (`STORAGE_DRIVER=local`) | GCS `posm-staging-files` (`STORAGE_DRIVER=gcs`) | GCS `gifsy-posm-prod-files` (`STORAGE_DRIVER=gcs`) |
| Login | email + password | email + password | email + password — all envs identical; **no OTP** |
| Email (reports) | MSG91 (dev bypass logs) | MSG91 | **real MSG91** |
| Secrets | `api/.env`, `platform/.env.local` (never committed) | Secret Manager `posm-staging-*` | Secret Manager `posm-prod-*` |
| Images | — | built per push: `…/posm/{posm-api,posm-frontend,posm-frontend-e2e}:<SHA>` | built per dispatch: `…/posm/{posm-api,posm-frontend}:<SHA>` |
| Min instances | — | 0 | 0 |
| Runtime SAs | — | `posm-{api,frontend,migrate}-staging@gifsy-posm.iam…` | `posm-{api,frontend,migrate}-prod@gifsy-posm.iam…` |

**Shared Cloud SQL.** Both staging and prod databases live on the **shared** instance `opshub-db`
(project `opshub-506704`, region `asia-south1`), reached cross-project through the Cloud SQL connector
socket (`/cloudsql/opshub-506704:asia-south1:opshub-db`). This repo's terraform creates only the
per-env database `posm_<env>` and its elevated user; it does **not** create the instance.

**Two-user DB confinement.** The migrate job connects as an elevated user (secret
`posm-<env>-migrate-database-url`) that can run DDL; the API connects as a plain `NOSUPERUSER` role
`posm_app_<env>` (created by `terraform/sql/roles.sql`, password in `posm-<env>-db-password`) with
CRUD-only rights on `posm_<env>`. The runtime role is a SQL role, **not** a Cloud SQL API user, so its
password is rotated by re-running `roles.sql`, not via `gcloud sql users`.

Secrets per env (`<env>` = `staging` | `prod`): `posm-<env>-database-url`,
`posm-<env>-migrate-database-url`, `posm-<env>-db-password`, `posm-<env>-jwt-secret`,
`posm-<env>-msg91-auth-key`, `posm-<env>-msg91-otp-template-id`, `posm-<env>-msg91-smtp-user`,
`posm-<env>-msg91-smtp-pass`. (The `msg91-*` four are placeholders set out-of-band; the rest are
terraform-generated.) Full inventory: [DEPLOY-ENV-VARS.md](DEPLOY-ENV-VARS.md).

Image registry: `asia-south1-docker.pkg.dev/gifsy-posm/posm/{posm-api,posm-frontend,posm-frontend-e2e}:<GIT_SHA>`.

**`JWT_SECRET` must be identical on the API and the frontend of the SAME environment** (the Next edge
proxy `platform/src/proxy.ts` verifies the access-token cookie with it) and **different between staging
and prod**. Both services read the one `posm-<env>-jwt-secret`.

## 2. How a deploy flows

```
 feature branch ──PR──▶ develop ──push──▶ [test.yml gates] ──green──▶ deploy-staging.yml (AUTO)
                           │                                              │  build 3 images (tag = GIT_SHA)
                           │                                              │  → run Job posm-migrate-staging (--wait)
                           │                                              │  → deploy Job posm-bulk-worker-staging (same image)
                           │                                              │  → deploy posm-api-staging, posm-frontend-staging, posm-frontend-e2e
                           │                                              │  → route traffic --to-latest, print serving SHA
                           │                                              ▼
                           │                                    e2e-staging.yml (on Deploy-Staging success)
                           │                                    → Playwright against posm-frontend-e2e
                           ▼
              owner-approved PR develop ──▶ main      (NEVER auto-merged)
                           │
                           └─ owner: Actions → deploy-prod.yml → Run workflow (ref: main)
                                    [test gate] → build SEPARATE prod images (tag = GIT_SHA)
                                    → run Job posm-migrate-prod (--wait)
                                    → deploy posm-api-prod, posm-frontend-prod → print serving SHA  ← verify (§4)
```

Rules that hold in every step:
- **A red suite blocks the deploy.** Deploy jobs are `needs: test`; a red `test` silently *skips* them, so
  "pushed" ≠ "deployed" — always confirm the serving image SHA (§4).
- **Gates** (what `test.yml` runs): `cd api && npx prisma generate && npx tsc --noEmit && npx jest --no-coverage && npx nest build`;
  `cd platform && npx tsc --noEmit && npx vitest run`.
- **Staging and prod build separate images per SHA** (the frontend bakes `NEXT_PUBLIC_API_URL`, which
  differs per env, so an image is never promoted between envs).
- **Migrations run BEFORE the services roll out**, so the new schema must be backward-compatible with the
  *currently serving* API for the brief overlap (see runbook "DB migration rollback").
- Concurrency: one deploy per env at a time (`cancel-in-progress: false`).
- **Prod is never automatic.** Each prod action (dispatch, migration, secret change, DB restore) needs the
  owner's explicit go; one approval does not extend to the next.

## 3. How migrations run

- Command: `npx prisma migrate deploy` (Prisma 7 CLI reads `api/prisma.config.ts`; connection from
  `DATABASE_URL`). Forward-only — `migrate deploy` never creates or reverses anything.
- Where: the Cloud Run **Job** `posm-migrate-<env>`, running the **same API image** as the services (so
  the migration set always matches the deploying code), reaching Cloud SQL through the connector socket.
  The deploy workflow points the Job at the new image, executes it and **waits**; a non-zero exit aborts
  the rollout before any service changes.
- By hand (e.g. re-run after a fix — see runbook):
  ```bash
  gcloud run jobs execute posm-migrate-<env> --region asia-south1 --project gifsy-posm --wait
  ```
- Local: `cd api && npx prisma migrate deploy` (run `npx prisma generate` first after any schema change).

## 3a. The bulk-upload worker job (`posm-bulk-worker-<env>`)

Outlet bulk upload / bulk deactivate run as background jobs
([OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md](OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md)). The API stores the file,
creates a `bulk_jobs` row and starts ONE execution of the Cloud Run Job `posm-bulk-worker-<env>` via the
Cloud Run Admin API (`jobs.run` with the env override `BULK_JOB_ID`), using its own service account's
metadata-server token. The API finds the job through `BULK_WORKER_JOB`
(`projects/gifsy-posm/locations/asia-south1/jobs/posm-bulk-worker-<env>`), set by the deploy workflows
on the API service (and mirrored in `terraform/locals.tf`). Unset (local/dev) → the job runs
in-process inside the API.

- **Created/updated by the deploy workflows** (step "Deploy bulk worker job", after the migration, before
  the API rolls): same image as the API, command `node dist/bulk-worker.js`, 1 task, **0 retries**,
  **15 min** task timeout, 1 GiB / 1 vCPU. Its service account, Cloud SQL connection, VPC, plain env and
  secret refs are **copied from the API service on every deploy** — the worker runs as the API SA with
  the CONFINED `posm_app_<env>` DB role (not the migrate job's elevated user).
- **IAM (one-time, owner) — a DEPLOY GATE.** The API SA needs `roles/run.jobsExecutorWithOverrides`
  (start an execution with the `BULK_JOB_ID` override). The deployer SA has `run.developer` only (no
  `setIamPolicy`), so it cannot grant this itself. The workflow step **"Verify the API may start the
  bulk worker (IAM gate)"** checks the job's and the project's IAM policy for that SA (also accepting
  `run.developer` / `run.admin` / owner / editor) and **fails the deploy BEFORE the API and frontend
  roll** if no grant exists — the old API + old frontend keep serving, consistently. Fix once per env,
  then re-run the workflow. **Preferred: a PROJECT-level grant** (works before the job exists):
  ```bash
  gcloud projects add-iam-policy-binding gifsy-posm \
    --member serviceAccount:posm-api-staging@gifsy-posm.iam.gserviceaccount.com \
    --role roles/run.jobsExecutorWithOverrides
  gcloud projects add-iam-policy-binding gifsy-posm \
    --member serviceAccount:posm-api-prod@gifsy-posm.iam.gserviceaccount.com \
    --role roles/run.jobsExecutorWithOverrides
  ```
  (Project-level lets each API SA run *any* job in the project — today that is also the migrate jobs;
  the job-level form below is the tighter alternative.) **If the gate logs "deployer cannot read the
  project IAM policy"**, it could only see the job policy — then use the job-level grant instead (the
  job exists after the first, gated, deploy attempt):
  ```bash
  gcloud run jobs add-iam-policy-binding posm-bulk-worker-staging --region asia-south1 --project gifsy-posm \
    --member serviceAccount:posm-api-staging@gifsy-posm.iam.gserviceaccount.com \
    --role roles/run.jobsExecutorWithOverrides
  gcloud run jobs add-iam-policy-binding posm-bulk-worker-prod --region asia-south1 --project gifsy-posm \
    --member serviceAccount:posm-api-prod@gifsy-posm.iam.gserviceaccount.com \
    --role roles/run.jobsExecutorWithOverrides
  ```
  If the binding is ever removed later, uploads fail fast with "Could not start the background upload.
  No changes were made" (job FAILED; nothing saved).
- **Storage retention:** the worker deletes each uploaded input file when its job finishes; the bucket
  lifecycle rule (`terraform/storage.tf`, prefix `bulk-jobs/`) deletes reports (and any orphaned input)
  after **30 days** — a report download after that is a 404. Needs a `terraform apply` per env.
- **Inspect:** `gcloud run jobs executions list --job posm-bulk-worker-<env> --region asia-south1
  --project gifsy-posm`; worker logs are the execution's logs (`bulk job <id>: succeeded|input-error|…`).
  A worker that crashes marks its job FAILED (best-effort). Backstop on every read: a job still QUEUED
  after **3 min** → FAILED "The upload could not be started — please retry."; RUNNING after **15 min**
  → FAILED "The upload timed out — please retry."

## 4. How to find what is actually serving

Never trust a branch HEAD or a green workflow — ask Cloud Run.

```bash
# Serving image (the tag IS the git SHA) + latest ready revision
gcloud run services describe posm-api-<env> --region asia-south1 --project gifsy-posm \
  --format='value(status.latestReadyRevisionName, spec.template.spec.containers[0].image)'
gcloud run services describe posm-frontend-<env> --region asia-south1 --project gifsy-posm \
  --format='value(status.latestReadyRevisionName, spec.template.spec.containers[0].image)'

# Which revision(s) actually receive traffic (a rollback pins traffic — latestReady may NOT be serving)
gcloud run services describe posm-api-<env> --region asia-south1 --project gifsy-posm \
  --format='yaml(status.traffic)'

# Service URL
gcloud run services describe posm-frontend-<env> --region asia-south1 --project gifsy-posm \
  --format='value(status.url)'
```

Cross-checks from the outside:
- API liveness/readiness: `GET <api-url>/health` and `GET <api-url>/health/ready` (readiness checks the
  DB). Unversioned (not under `/v1`).
- Frontend build id: `GET <frontend-or-edge-url>/version` — the frontend is built with `BUILD_ID=<GIT_SHA>`,
  so this equals the SHA in the image tag. (Prod: `GET https://kwalityvisibility.gifsy.in/version`.)

## 5. Login facts

- Login is **email + password**, the same across local / staging / prod. `POST /v1/auth/login` → bcrypt
  verify → the rolling session. There is **no OTP and no FIXED_OTP backdoor** in any environment.
- Passwords are **admin-managed** (create/edit, or the bulk upload's optional `password` column). A user
  with no password cannot sign in; there is no self-service reset.
- Brute force: lockout after repeated failures (`api/src/common/password.ts`); login errors are uniform
  (no account enumeration).
- `NEXT_PUBLIC_CLIENT_ID` (the tenant id) is sent with the login to scope it — it must equal the seeded
  `Client.id` (prod/staging seeded with `id = 'kwality'`).
- Sessions: httpOnly `token` cookie (~60 min, `JWT_EXPIRES_IN=60m`) + 7-day rolling `refresh_token`
  cookie, `Secure` under `NODE_ENV=production` — so staging/prod must be reached over **https**.
- MSG91 is retained for transactional **email** (reports/reminders), not login.
- The first prod admin is created deliberately by the owner, not seeded with known credentials. Local/
  staging demo users are seeded by `api/scripts/seed-verify.mjs` (test fixtures only).

## 6. Edge / domain

The **only public entry point is the frontend.** The browser calls same-origin `/api/*`; Next rewrites it
to `${NEXT_PUBLIC_API_URL}/v1/*` server-side and injects the Bearer token from the httpOnly cookie
(`platform/next.config.ts`, `platform/src/proxy.ts`). The edge only has to put a hostname in front of
`posm-frontend-<env>`; the API can stay on its `*.run.app` URL (`CORS_ORIGINS` lists the public frontend
origin(s)).

**Production is live at `https://kwalityvisibility.gifsy.in`**, fronted by the shared Gifsy `*.gifsy.in`
Cloudflare proxy (the same mechanism as the rest of the platform) — this lives outside this repo's
terraform, so `domain` is left empty in the tfvars and the `cloudflare/` worker here is only a reference
template. **Staging has no custom domain** — use its raw `*.run.app` URL (§4).

If a staging domain is ever added, verify on it: login sets the cookie on the public host and the
post-login redirect stays on the public host (not `*.run.app`); `GET /version` returns the expected SHA;
photo upload succeeds end-to-end (mind Cloud Run's 32 MiB HTTP/1 request ceiling and any edge limit); and,
if the API is made IAM-only, the frontend SA has `roles/run.invoker` on it.

## 7. Open owner decisions

1. Prod DB tier (bump `opshub-db` sizing at true scale) and DR posture (backups vs PITR vs standby).
2. Repo privacy + GitHub Actions spending limit — a billing block stops every deploy (it has before).
   ⚠️ The repo was made public to unblock Actions billing; **re-privatise and set an Actions spending
   limit** once deploying settles.
3. Prod min-instances (0 vs 1 for a warm prod).

## Status log (serving SHAs — keep current on every deploy/cutover)

- **2026-12-30 (staging)** — develop pushed with **forgot password + forced change-password**
  (`docs/plans/FORGOT-PASSWORD-PLAN.md`) and the vendor code/name trim fix (staging only; prod stays
  `ef05b65`). New migration `20261229062011_forgot_password_must_change` (User.mustChangePassword,
  User.emailResetAllowed, password_reset_tokens). New API env `APP_PUBLIC_URL` (staging =
  `https://posm-frontend-staging-vebsp775za-el.a.run.app`, set on `posm-api-staging`; prod =
  `https://kwalityvisibility.gifsy.in`, must be set before/at the prod release). Gates: api tsc 0, jest
  1914 passed (29 skipped), nest build 0; FE tsc 0, eslint 0, vitest 1436, next build 0. Runtime-verified on
  local posm_demo (forced change all 6 roles, reset link reload-safe + single-use, issued login not forced +
  no email, admin self-edit refused, admin reset forces change, browser `/api/auth/change-password` 404).

- **2026-12-22 (cutover)** — **prod cut over to `ef05b65`** (`main == prod == staging`). Vendor sort puts
  vendor-less outlets last + walk-in attach fills blank outlet details. Backups `opshub-db` ids
  `1797916028105` ("pre-deploy ef05b65 vendor sort + walk-in attach fill") and a later "pre-deploy ef05b65
  retry". First dispatch (run `50981277994`) never started — GitHub Actions billing/spending limit; owner
  fixed billing and dispatched run `51090227463` (gates + build/migrate/deploy all green). Verified:
  `posm-api-prod` `00018-6vf` + `posm-frontend-prod` `00017-c44` serve `ef05b65`@100%, migrate
  `posm-migrate-prod-rkd4b` succeeded (no new migration), api `/health` ok,
  `kwalityvisibility.gifsy.in/version` = `ef05b65`, no ERROR logs on the new API revision.

- **2026-12-21 (staging)** — develop pushed with the vendor-sort + walk-in-attach batch (staging only;
  prod stays `b2b8fb1`). Outlet report vendor sort A→Z and Z→A puts vendor-less outlets last (screen +
  xlsx); HO attaching a walk-in (MANUAL) recce to an existing outlet fills only that outlet's BLANK
  address / phone / pincode / beat from the walk-in, with one SITE UPDATE audit row. No migration.
  Gates: api tsc 0, jest 1725 passed (18 skipped), nest build 0; FE tsc 0, eslint 0, vitest 1276, next
  build 0. Runtime-verified on local posm_demo (36-page vendor sort both ways; attach filled
  phone+pincode, kept address, audit row exact). Also re-recorded training videos 3/5/6/7 (scripts only).

- **2026-12-11 (cutover)** — **prod cut over to `b2b8fb1`** (`main == prod == staging`; develop carries this
  doc-only log commit on top). GPS head start + `GET /v1/settings/capture/field` + install-page upload
  generation token. Backup `opshub-db` id `1796965364811` ("pre-deploy b2b8fb1 gps head start").
  `deploy-prod` run `48718348634` = success; `posm-migrate-prod-vqvlp` succeeded (no new migration).
  Verified: `posm-api-prod` `00017-8p6` + `posm-frontend-prod` `00016-d6g` serve `b2b8fb1`@100%, no
  ERROR logs on the new API revision, api `/health` ok, `kwalityvisibility.gifsy.in/version` = `b2b8fb1`,
  `/v1/settings/capture/field` → 401 signed out with `private, no-store`. Full role E2E ran locally
  2026-12-11 (recce → ASM → HO → install → auditor, plus out-of-fence refusal). Owner's real-phone outdoor
  check still to do before Kwality field work starts (prod has 0 outlets).

- **2026-12-10 (staging)** — **staging = develop = `b2b8fb1`** (GPS head start on recce/install capture +
  `GET /v1/settings/capture/field` + install-page upload generation token; ARCHITECTURE §12 "Field — photo
  geotag"); **prod still `65196ba`**. GitHub Test + Deploy-Staging green; no migration. Staging `/version` =
  `b2b8fb1`; `/v1/settings/capture/field` → 200 `{geoFenceEnabled:false, maxAccuracyMeters:100}` for a
  signed-in admin (`private, no-store`), 401 signed out. Local runtime check (simulated GPS + camera):
  watch starts on recce-screen open, location attached ~40 ms after the shutter, watch cleared on leave,
  field login 403 on the admin settings route. Awaiting the owner's outdoor phone check before prod.

- **2026-12-09 (cutover)** — **prod cut over to `65196ba`** (`main == prod == staging`; develop carries
  this doc-only log commit on top). Multi-auditor workload split + AUDITOR_ADMIN role
  (`MULTI-AUDITOR-PLAN.md`). Backup `opshub-db` id `1796813309118` ("pre-deploy 65196ba
  multi-auditor"). `deploy-prod` run `48286372154` = success (API + FE gates green). Migration
  `20261208120000_multi_auditor` applied by `posm-migrate-prod-4tqps` (succeeded). Verified:
  `posm-api-prod` `00016-8j8` + `posm-frontend-prod` `00015-85b` serve `65196ba`@100%, bulk worker on
  `65196ba`, clean boot (AuditAssignmentModule initialised, no errors), api `/health` ok,
  `kwalityvisibility.gifsy.in/version` = `65196ba`, `/v1/audit/team-stats` → 401 with
  `private, no-store`, `/auditor-admin` → login redirect. Prod had 0 outlets / 0 waiting installations, so
  the launch backfill moved nothing. No signed-in per-role check on prod (no prod auditor / Auditor Admin
  logins exist yet); the signed-in matrix was proven on staging (32/32, entry below).

- **2026-12-08 (staging)** — **staging = develop = `65196ba`** (multi-auditor split + AUDITOR_ADMIN,
  `docs/plans/MULTI-AUDITOR-PLAN.md`); **prod still `e531c11`**. GitHub Test + Deploy-Staging green;
  migration `20261208120000_multi_auditor` ran via `posm-migrate-staging` (additive; launch backfill
  logged). Staging `/version` = `65196ba`. Signed-in check `rt-staging-multi.cjs`: 32/32 PASS — 6 pending
  items split 2/2/2 across 3 active auditors, own-queue only, 409 "moved", Auditor Admin read-only
  (403 approve/reject/reclassify), payments preview/history = Auditor Admin only (auditor + HO 403 on
  preview), outlet report with costs, digest 403, team-stats 403 for auditors, foreign tenant header
  ignored. New staging TEST logins (owner OK): `auditoradmin.test@kwality.in` (AUDITOR_ADMIN) +
  `auditor2.test@kwality.in` (AUDITOR); creds only in git-ignored `.env.staging-test.local`; deactivate
  with the other test logins after the owner's tests.

- **2026-12-08 (cutover)** — **prod cut over to `e531c11`** (`main == develop == prod`). Batches since
  `dd2915d`: report toggle/sort/Beat-Address-Pincode/install popup, nearby 25/50 km + stage pins, My Work
  tints/collapse, sort every column + row paging, Recce/Installation Done By + photos-first order,
  case-insensitive outlet codes, element costs + rate approval + payment reports + user-activity tab
  (plan: `ELEMENT-COST-PAYMENTS-PLAN.md`), global `Cache-Control: private, no-store`. Pre-checks: read-only
  prod query found 0 case-only duplicate outlet codes (prod had 0 sites). Backup `opshub-db` id
  `1796705269281`. Terraform prod applied (5 add / 3 change / 0 destroy: proxy shared secret, api 1 GiB +
  `BULK_WORKER_JOB`, bucket lifecycle re-order — client photos never deleted). All pending migrations
  applied by `posm-migrate-prod-lpslh` (succeeded). `deploy-prod` run `47991163202` = success. Verified:
  `posm-api-prod` `00015-scf` + `posm-frontend-prod` `00014-wps` serve `e531c11`@100%, bulk worker +
  migrate job on `e531c11`, api `/health` ok, `kwalityvisibility.gifsy.in/version` = `e531c11`, new
  payments route answers 401 with `private, no-store`.

- **2026-11-09 (cutover)** — **prod cut over to `dd2915d`** (`main == develop == prod`). Funnel
  All/App/Manual toggle, ASM rejection final for the APP flow (manual unaffected), HO reject of an
  auditor element change = remarks + terminal, recce↔install distance pill, catalogue detail, PPT cap 20,
  lint clean + lint in CI, faster geo, full-report Excel (plan: `FUNNEL-RECCE-MODE-TOGGLE-PLAN.md`). No
  migrations (`posm-migrate-prod-r99vw` succeeded, no-op). Verified: `posm-api-prod` `00013-grh` +
  `posm-frontend-prod` `00012-zjj` serve `dd2915d`@100%, api `/health` ok,
  `kwalityvisibility.gifsy.in/version` = `dd2915d`. Pre-cutover backup `opshub-db` id `1794207772627`.
  Staging was `dd2915d` first (api `00064-54t`, fe `00064-5nl`). `deploy-prod` was dispatched by the
  owner from the GitHub UI (no `gh` CLI on the dev machine).
- **2026-11-07 (cutover)** — **prod cut over to `4dcb93c`** (`main == develop == prod`). The 56-column
  report overhaul + ASM Id fields + auditor element-change (plus the e2e-spec/workflow fixes). 2 additive
  migrations applied by `posm-migrate-prod-5s6gz` (succeeded) before services rolled. Verified:
  `posm-api-prod` `00012-c5x` + `posm-frontend-prod` `00011-wtv` serve `4dcb93c`@100%, api `/health` ok,
  `kwalityvisibility.gifsy.in/version` = `4dcb93c`. Pre-cutover DB backup taken. (⚠️ `e2e-staging` runs
  `main`'s specs via its `workflow_run` trigger — spec fixes must reach `main` to take effect.)
- **2026-11-07** — **staging → `67d1ba2`** (56-column report overhaul + ASM Id fields + auditor
  element-change). 2 additive migrations (`add_asmid_and_audit_reclassify`,
  `recceposm_original_element_name`) applied by `posm-migrate-staging-5t7zt` (succeeded) before the
  services rolled. All 3 svcs serve `67d1ba2`@100% (api `00061-k8z`, fe `00061-p92`, e2e `00048-fsl`),
  api `/health` ok. **Prod unchanged at `3a20459`** (cutover owner-gated).
- **2026-11-05 (cutover)** — **prod cut over to `3a20459`** (`main == develop == 3a20459`). FE-only fix:
  the field app's fixed bottom nav was hidden behind iOS Safari's toolbar on `/field/nearby` (`100vh`
  → `100dvh`/`min-h-dvh`). **No migrations** (migrate job was a no-op). Verified: `posm-api-prod`
  `00011-9sr` + `posm-frontend-prod` `00010-9ch` serve `3a20459` @100%, api `/health` ok,
  `kwalityvisibility.gifsy.in/version` = `3a20459`.
- **2026-10-31 (cutover)** — **prod cut over to `0841784`** (`main == develop == 0841784`). Promoted
  `caec0d8 → 0841784` (16 commits: distance-sort + batch #1 + batch #2 + the docs overhaul; runtime-
  identical to the staging-verified `1bb8863`). The 2 additive migrations (`20261029120000_element_type_config`,
  `20261030090000_recce_observed_outlet_name`) applied by `posm-migrate-prod-hwn82` (succeeded) before
  the services rolled. Verified: `posm-api-prod` `00010-p6c` + `posm-frontend-prod` `00009-mfj` serve
  `0841784` @100%, prod api `/health` ok, `kwalityvisibility.gifsy.in/version` = `0841784`. Pre-cutover
  on-demand DB backup taken on the shared `opshub-db`.
- **2026-10-31** — (pre-cutover) prod `caec0d8`; staging `1bb8863` on all three services
  (`posm-api-staging` `00056-w7n`, `posm-frontend-staging` `00056-92p`, `posm-frontend-e2e` `00043-8vt`).
- 2026-10-04: staging + production first deployed, seeded, login-verified (see GO-LIVE-OWNER-CHECKLIST).
- 2026-10-01: topology scaffolded (workstream E).
