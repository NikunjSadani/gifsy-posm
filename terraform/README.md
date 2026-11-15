# gifsy-posm — Terraform (GCP)

> **Authoritative and current (2026-10-31).** Infrastructure-as-code for the POSM app on GCP project
> `gifsy-posm` (`asia-south1`). The stack is **applied and live** (staging + prod). This document is IaC
> usage only — what each `apply` creates and how to run it. Operations (deploy, rollback, rotation,
> restore) are in [../docs/plans/DEPLOY-RUNBOOK.md](../docs/plans/DEPLOY-RUNBOOK.md); every env var +
> secret in [../docs/plans/DEPLOY-ENV-VARS.md](../docs/plans/DEPLOY-ENV-VARS.md); topology in
> [../docs/plans/ENVIRONMENTS.md](../docs/plans/ENVIRONMENTS.md); the system reference in
> [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

**One `apply` manages ONE environment** (`staging` or `prod`) in its own state (GCS bucket
`gifsy-posm-tfstate`, prefix `posm/<env>`). Everything env-specific derives from `var.environment`, so
the same code serves both.

## What an apply creates

| Always (per env) | File |
|---|---|
| Cloud Run services `posm-api-<env>`, `posm-frontend-<env>` (min instances 0) | `cloud_run.tf` |
| Cloud Run **Job** `posm-migrate-<env>` (`npx prisma migrate deploy`, runs the api image) | `cloud_run.tf` |
| Cloud Run service `posm-frontend-e2e` — **only when `enable_e2e_frontend = true`** (staging); a disposable clone of the frontend built for the throwaway `e2e` tenant, used by the E2E smoke gate | `cloud_run.tf` |
| Database `posm_<env>` + the **elevated** migrate user `posm_migrate_<env>` on the chosen instance (the confined runtime role is NOT created here — see "Two-user confinement") | `cloud_sql.tf` |
| GCS media bucket `posm-<env>-files` (uniform access, public access prevented; prod has versioning) | `storage.tf` |
| Secret Manager — the **8** secrets `posm-<env>-{database-url, migrate-database-url, db-password, jwt-secret, msg91-auth-key, msg91-otp-template-id, msg91-smtp-pass, msg91-smtp-user}` | `secrets.tf` |
| The **three** runtime SAs `posm-{api,frontend,migrate}-<env>` + least-privilege IAM | `iam.tf` |

| Only when `manage_shared_resources = true` (do this in ONE state — staging, applied first) | File |
|---|---|
| Required Google APIs | `shared.tf` |
| Artifact Registry Docker repo `posm` (cleanup policies, dry-run by default) | `shared.tf` |
| Deployer SA `posm-deployer` (`run.developer`, AR writer on the repo) + (staging only) `cloudsql.client` and read on `db-password` so the E2E gate can seed via the Auth Proxy | `shared.tf`, `iam.tf` |
| WIF pool `github-pool` + provider `github`, locked to `var.github_repo` (`NikunjSadani/gifsy-posm`) | `shared.tf` |

### Service accounts (iam.tf) — least privilege
- **`posm-api-<env>`** — the api service. `roles/cloudsql.client` (on the instance's project),
  `secretAccessor` on **its 6 secrets** (`database-url`, `jwt-secret`, and the 4 `msg91-*`),
  `storage.objectAdmin` on **its own** media bucket, and `serviceAccountTokenCreator` on itself (V4
  signed URLs sign through the IAM `signBlob` API — no private key on Cloud Run).
- **`posm-frontend-<env>`** — the frontend service. Reads **only** `posm-<env>-jwt-secret`. No DB, no
  bucket. (Deliberately separate so the internet-facing Next server never holds the api's DB/storage
  rights; the `posm-frontend-e2e` service reuses this same SA.)
- **`posm-migrate-<env>`** — the migrate Job. `roles/cloudsql.client` + `secretAccessor` on **only**
  `posm-<env>-migrate-database-url`. So the api service can neither hold nor read the elevated DB user.

## Shared vs dedicated Cloud SQL

Controlled by `sql_instance` (name), `sql_instance_project` (owning project for a cross-project shared
instance), and `create_sql_instance` (bool).

* **Shared / pre-existing** (`create_sql_instance = false`) — **in use for both envs.** POSM prod *and*
  staging use the shared **`opshub-db`** instance, which lives in the **OpsHub project `opshub-506704`**
  (`sql_instance_project = "opshub-506704"`). Terraform reads it with a data source and creates only the
  database `posm_<env>` and the elevated migrate user on it — **it does NOT create the instance**. Blast
  radius is shared with OpsHub, and backups/PITR are instance-level: a restore of one rolls back the
  other, with no per-database restore (see the runbook §5a).
  * **Cross-project prerequisites** (the instance is in a different project): the Terraform principal
    needs, **on `opshub-506704`**, `roles/cloudsql.admin` (create the `posm_<env>` database + migrate
    user), `roles/resourcemanager.projectIamAdmin` (grant `cloudsql.client` to the POSM SAs — the
    binding is created there, not in `project_id`), and `cloudsql.instances.get`. `sql_instance_project`
    defaults to `project_id`, so same-project setups need none of this.
* **Dedicated** (`create_sql_instance = true`): Terraform creates a Postgres instance named
  `sql_instance` (backups + PITR on, deletion protection on, public IP reachable ONLY through the Cloud
  SQL connector — no authorized networks; optional private IP via `sql_private_network` +
  `vpc_network`/`vpc_subnetwork`). Governed by `sql_tier`, `sql_availability_type`,
  `sql_point_in_time_recovery`. Recommended for prod if a separate failure domain is wanted. **Not
  currently used** — both envs share `opshub-db`.

Either way the app connects through the Cloud SQL connector unix socket
`/cloudsql/<project>:<region>:<instance>` (there is **no VPC connector** — both tfvars leave
`vpc_network` null). The connection URLs are generated and stored in Secret Manager; `@localhost/` +
`?host=` is intentional — an empty host (`@/db`) breaks pg / the Prisma schema engine.

### Two-user confinement (DB-level isolation on the shared instance)

Because POSM prod + staging share `opshub-db` with OpsHub, the app's DB role must not reach OpsHub's
databases. A single Terraform user is not enough: every Cloud SQL API-created user (`google_sql_user`)
is a `cloudsqlsuperuser` member, and API-created databases are *owned* by `cloudsqlsuperuser` — such a
role can connect to **every** database on the instance regardless of any `REVOKE`. So POSM uses two
roles:

* **`db_migrate_user`** (`posm_migrate_<env>`) — the ELEVATED `google_sql_user` Terraform creates
  (`cloudsqlsuperuser`, needed for `prisma migrate` on PG15+). Used ONLY by the migrate Job, which runs
  as its own `posm-migrate-<env>` SA and reads ONLY `posm-<env>-migrate-database-url`.
* **`db_app_user`** (`posm_app_<env>`) — the CONFINED runtime role the api connects as. It is **not** a
  `google_sql_user`: it is created by `terraform/sql/roles.sql` as a plain `LOGIN`, `NOSUPERUSER`,
  non-`cloudsqlsuperuser` role, granted CRUD on `posm_<env>` only. Terraform owns its password
  (`random_password.runtime` → `posm-<env>-database-url` + `posm-<env>-db-password`); the **role is
  provisioned by running `roles.sql` once** as the migrate user, **BEFORE the first migrate** (so
  `ALTER DEFAULT PRIVILEGES` covers the tables the migration then creates). Exact command:
  [DEPLOY-RUNBOOK.md §1](../docs/plans/DEPLOY-RUNBOOK.md).

So the api SA reads only the confined `database-url`; the migrate SA reads only the elevated
`migrate-database-url` — a compromised api service never obtains the elevated credentials.

**What this does and does NOT isolate (the honest shared-instance limit):**
* ✅ **Covered — the realistic threat.** The internet-facing path (the app's runtime role) genuinely
  cannot reach OpsHub's data: `posm_app_<env>` is not a `cloudsqlsuperuser` member and has no CONNECT on
  other databases. A compromised app server or SQL injection running as that role is contained.
* ⚠️ **NOT closed by role grants — the elevated users.** Both POSM's `posm_migrate_<env>` and OpsHub's
  own API-created users are `cloudsqlsuperuser` members and can reach API-created databases **regardless
  of `REVOKE`**. This is bidirectional and is a structural property of a shared Cloud SQL instance, not
  a bug to fix in SQL. It is contained **operationally**: the migrate credential is readable only by the
  short-lived migrate Job's SA, which runs `prisma migrate deploy` and exits — no internet-facing
  workload ever holds it. The only engine-level *guarantee* of cross-product isolation is **separate
  instances** (the traded-away option); if that guarantee is ever required, split instances.

Gotchas
* DB **roles are instance-wide**, so names are DERIVED per env (`posm_app_<env>`, `posm_migrate_<env>`) —
  staging + prod never collide on the shared instance. Override via `db_app_user` / `db_migrate_user`
  only if you must.
* `roles/cloudsql.client` is project-level, granted (to the api + migrate SAs) in the *instance's*
  project; it lets them connect-through to any instance there — the enforced boundary is the confined
  runtime role above, not that grant.
* Database + migrate user have `deletion_policy = "ABANDON"`: `terraform destroy` never drops client data.

## Rotation-safe `ignore_changes` (why `terraform apply` won't clobber CI)

Each Cloud Run service and the migrate Job set `lifecycle { ignore_changes = [... image] }`, so Terraform
sets the image only on first create and then **ignores image drift** — a later `apply` never rolls back
what CI deployed. CI therefore deploys with `--image` only (and `gcloud run jobs update --image` for the
Job); it must **not** pass `--set-env-vars` / `--update-secrets`, which would drift from this config.
Owner-supplied `msg91-*` secret values are likewise protected: their placeholder version uses
`ignore_changes = [secret_data, enabled]`, so Terraform never overwrites a real value added out-of-band.

## Prerequisites

1. A GCP project with **billing enabled**; the Terraform identity needs Owner, or at least: Project IAM
   Admin, Service Usage Admin, Cloud Run Admin, Cloud SQL Admin, Secret Manager Admin, Storage Admin,
   Artifact Registry Admin, Workload Identity Pool Admin, Service Account Admin. (Cross-project: the
   extra roles on `opshub-506704` above.)
2. `terraform >= 1.5` and `gcloud auth application-default login` (ADC) for the apply.
3. The GCS state bucket `gifsy-posm-tfstate` (created by hand, versioned — see `backend.tf.example`).
4. Using the shared instance: it exists (`gcloud sql instances describe opshub-db --project opshub-506704`).
5. The GitHub repo `NikunjSadani/gifsy-posm` (needed for WIF).
6. MSG91 values (see "Owner must supply").

## Bootstrap order

1. **State bucket** (once, by hand) and `cp backend.tf.example backend.tf`; set bucket
   `gifsy-posm-tfstate` and `prefix = "posm/staging"`.
2. **Staging apply first** (`manage_shared_resources = true`) — creates the shared pieces. Bootstrap the
   Cloud Run image per `var.api_image`/`frontend_image` (the default public hello image) with
   `enable_health_probes = false`, since nothing is in Artifact Registry yet.
3. **Run `terraform/sql/roles.sql` once** as the migrate user to create the confined runtime role,
   BEFORE the first migrate ([DEPLOY-RUNBOOK.md §1](../docs/plans/DEPLOY-RUNBOOK.md)).
4. **Add the owner-supplied `msg91-*` secrets** (below).
5. **GitHub**: set repo secrets `WIF_PROVIDER`, `DEPLOYER_SA` and var `GCP_PROJECT_ID` from the outputs
   (`workload_identity_provider`, `deployer_service_account_email`). No JSON keys anywhere.
6. **First CI deploy to staging** pushes `posm-api` / `posm-frontend` / `posm-frontend-e2e` images, runs
   `posm-migrate-staging` and rolls the services (`--image` only).
7. Set `enable_health_probes = true` and **re-apply staging** so the `/health/ready` startup probe and
   `/health` liveness probe attach (image changes are ignored from then on).
8. **Prod**: new state (`prefix = "posm/prod"` — `terraform init -reconfigure`), `prod.tfvars`,
   `manage_shared_resources = false`; repeat 3–7 against prod. Prod cutover itself is a manual
   `workflow_dispatch`.

## Commands

```bash
cd terraform
cp backend.tf.example backend.tf                                     # bucket gifsy-posm-tfstate + prefix posm/staging
cp environments/staging.tfvars.example environments/staging.tfvars   # fill in
terraform init
terraform plan  -var-file=environments/staging.tfvars -out staging.plan
terraform apply staging.plan

# switch to prod: edit backend.tf prefix -> posm/prod
terraform init -reconfigure
terraform plan  -var-file=environments/prod.tfvars -out prod.plan
terraform apply prod.plan
```

Never commit `backend.tf`, `*.tfvars`, `*.plan`, `.terraform/` or any `*.tfstate` (the state holds the
generated DB passwords and JWT secret).

## Owner must supply

| What | Where |
|---|---|
| `project_id`, `environment`, `domain`, `sql_instance` (+ `sql_instance_project`, `create_sql_instance`), `msg91_smtp_host`, `reports_from_email` | tfvars (no defaults) |
| `github_repo` (`owner/name`) | tfvars, in the state with `manage_shared_resources = true` |
| MSG91 secret VALUES: `posm-<env>-{msg91-auth-key, msg91-otp-template-id, msg91-smtp-user, msg91-smtp-pass}` | out-of-band, **never in tfvars/git** |
| `media_bucket_name` **override for prod** — the derived `posm-prod-files` is globally taken, so prod sets `gifsy-posm-prod-files` | `prod.tfvars` |

```bash
# repeat per secret & env; printf (not echo) and no trailing CR/newline
printf '%s' "$VALUE" | gcloud secrets versions add posm-staging-msg91-auth-key --data-file=- --project "$PROJECT_ID"
```

`terraform output owner_supplied_secrets` lists the ones still holding a placeholder. Cloud Run reads
`latest`; after adding a version, a new revision (any CI deploy) picks it up. **Prod must not be served
while any `msg91-*` secret is still `REPLACE_ME_OUT_OF_BAND`.** `JWT_SECRET`, the two DB passwords and
both `DATABASE_URL`s are generated by Terraform.

## Interfaces for CI and the pipeline

* Images: `asia-south1-docker.pkg.dev/gifsy-posm/posm/{posm-api,posm-frontend,posm-frontend-e2e}:<GIT_SHA>`
  (outputs `api_image_repository`, `frontend_image_repository`; `posm-frontend-e2e` built in staging only).
* Terraform ignores each service's **traffic** split (`lifecycle.ignore_changes`), so a `terraform
  apply` never re-routes traffic or un-pins a rolled-back revision — traffic is owned by CI
  (`--to-latest`) and the rollback runbook (`--to-revisions`).
* Terraform ignores each service's / the Job's image after creation, so CI deploys with
  `gcloud run deploy <svc> --image ...` / `gcloud run jobs update posm-migrate-<env> --image <api image>`
  then `gcloud run jobs execute posm-migrate-<env> --wait`, and finally
  `gcloud run services update-traffic <svc> --to-latest` (self-heals traffic after a rollback). Do
  **not** pass `--set-env-vars` / `--update-secrets` from CI.
* Frontend `NEXT_PUBLIC_API_URL` build arg = output `api_url` (or the edge URL for the api).
* The api image must contain the Prisma CLI, `prisma.config.ts` and `prisma/migrations` (the Job runs
  `npx prisma migrate deploy` in it) and must listen on `process.env.PORT` (Cloud Run injects 8080).
* **Auth is email + password — no login-OTP env in any environment** (OTP removed 2026-10-01). MSG91 is
  used only for transactional email (reports + reminders); the `msg91-otp-template-id` secret is a legacy
  template id, still provisioned but not read by current login code.
* GCS V4 signed URLs on Cloud Run need no key: the api SA is granted `serviceAccountTokenCreator` on
  itself (IAM `signBlob`). Bucket CORS is not configured (media is served via signed URLs / the api).

## Known limits / things to decide

* Bucket names are globally unique; prod already overrides to `gifsy-posm-prod-files` (the derived name
  was taken). A further collision changes the contract, not just this repo.
* Cloud Run has no separate readiness probe: `/health/ready` is the startup probe, `/health` the liveness
  probe (api only; Next has no health route, so the frontend uses the default TCP probe).
* `allow_public_invoker = true` grants `allUsers` invoker (the app does its own JWT auth). If an org
  policy forbids it, see the note at the bottom of `iam.tf` (add `run.invoker` for the frontend SA on the
  api and teach the proxy to send an ID token — not implemented).
* No monitoring/alerting, VPC connector or Cloudflare routing here (the live prod domain
  `kwalityvisibility.gifsy.in` is fronted by the shared `*.gifsy.in` proxy, outside this terraform — so
  `domain` is left empty in the tfvars).
* Run `terraform init -backend=false && terraform validate` and `terraform fmt -check` before any change.
