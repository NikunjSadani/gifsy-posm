# gifsy-posm — Deploy & Operations Runbook

> **Authoritative and current (2026-10-31).** The stack is **live** (prod at
> `https://kwalityvisibility.gifsy.in`). This is the operations playbook: bootstrap, routine deploy,
> verify, rollback, hotfix, migration recovery, secret rotation, DB restore, incident. Names/topology
> live in [ENVIRONMENTS.md](ENVIRONMENTS.md); every env var + secret in
> [DEPLOY-ENV-VARS.md](DEPLOY-ENV-VARS.md); IaC in [../../terraform/README.md](../../terraform/README.md);
> the pipeline in `.github/workflows/`. Login is **email + password** — there is no OTP anywhere.

**Conventions.** Run commands in a shell with these set (Git Bash / Cloud Shell):
```bash
export PROJECT_ID=gifsy-posm
export REGION=asia-south1
export SQL_INSTANCE=opshub-db             # SHARED instance (see §8)
export SQL_INSTANCE_PROJECT=opshub-506704 # the OpsHub project that owns it (cross-project)
export ENV=staging                        # or prod — set deliberately before every env-specific command
```
**Approval rule.** Every prod-affecting action (prod dispatch, prod migration, prod secret change, prod
DB restore, prod `terraform apply`) needs the owner's **explicit** go. One approval does not extend to
the next. **Windows note:** secrets pasted from a Windows shell can pick up a trailing `\r` — always use
`printf %s` and byte-verify (§6).

---

## 1. First-time bootstrap (already done once per env — reference for a new env)

Staging and prod are provisioned and live; this is the recorded order for standing up a fresh
environment. Terraform details are in [../../terraform/README.md](../../terraform/README.md).

1. **State bucket + GitHub.** The GCS state bucket `gifsy-posm-tfstate` exists (by hand, versioned);
   `terraform init` with `prefix = posm/<env>`. The repo (`NikunjSadani/gifsy-posm`) has an Actions
   spending limit set and `main` protected (PR required; owner is the only merger).
2. **GCP project + APIs.** Project `gifsy-posm`; Terraform enables the required APIs when
   `manage_shared_resources = true` (staging). The shared Cloud SQL instance `opshub-db` in
   `opshub-506704` **already exists** — do NOT create it; at true scale, upgrade its tier in a
   maintenance window (shared blast radius with OpsHub) and confirm backups + PITR before prod data.
3. **`terraform apply` staging first** (`manage_shared_resources = true`): Artifact Registry `posm`,
   DB `posm_staging` + the elevated `posm_migrate_staging` user, bucket `posm-staging-files`, the 8
   secrets, the three runtime SAs, the deployer SA + WIF (locked to the repo), the Cloud Run services
   (incl. `posm-frontend-e2e`) and the migrate Job. Exact flags + bootstrap-image approach:
   terraform README.
4. **Provision the confined runtime role (ONE-TIME, per env, BEFORE the first migrate).** `posm_app_<env>`
   is created by SQL, not Terraform. Run `terraform/sql/roles.sql` once as the elevated migrate user
   (Cloud SQL Auth Proxy or Cloud SQL Studio):
   ```bash
   APP_PW="$(gcloud secrets versions access latest --secret=posm-${ENV}-db-password --project $PROJECT_ID)"
   psql "$(gcloud secrets versions access latest --secret=posm-${ENV}-migrate-database-url --project $PROJECT_ID)" \
     -v ON_ERROR_STOP=1 -v app_user="posm_app_${ENV}" -v app_pw="$APP_PW" -v db="posm_${ENV}" \
     -f terraform/sql/roles.sql
   ```
   Idempotent and re-runnable (also re-asserts grants after a password rotation). Its
   `ALTER DEFAULT PRIVILEGES` then auto-grants CRUD on the tables the first migrate creates.
5. **Populate owner-supplied secret values** — only the four `msg91-*` (§6 pattern); the rest are
   Terraform-generated. Prod reuses the shared Gifsy MSG91 SMTP credential.
6. **Wire GitHub ↔ GCP:** repo secrets `WIF_PROVIDER`, `DEPLOYER_SA` and repo var `GCP_PROJECT_ID`
   (names in the `.github/workflows/deploy-*.yml` headers). No long-lived JSON keys.
7. **First staging deploy:** push to `develop`. Gates → 3 images → migrate Job → services → `--to-latest`.
   Then verify (§3).
8. **Staging verification:** real login per role (email + password), role/tenant isolation, media
   upload → view, report, HO flow, bulk upload, an honest unhappy path. Evidence, not a claim.
9. **Prod:** new state (`prefix = posm/prod`, `manage_shared_resources = false`, `prod.tfvars` incl. the
   `media_bucket_name` override), owner-approved `apply`, repeat step 4, add real `msg91-*` values,
   first prod cutover (§2), create the first real admin deliberately (not seeded).
10. **Hardening:** uptime check on `/health/ready`, error-rate + latency alerts, backups/PITR confirmed,
    a rollback drill on staging (§4), then sign-off.

---

## 2. Routine deploy

### Staging (automatic on push to `develop`)
1. Run the gates locally first (a red suite silently skips the deploy — deploy jobs are `needs: test`):
   ```bash
   (cd api && npx prisma generate && npx tsc --noEmit && npx jest --no-coverage && npx nest build)
   (cd platform && npx tsc --noEmit && npx vitest run)
   ```
   Run each gate directly, not piped through `tail`/`head` (the pipe's exit code hides a failure).
2. Merge/push to `develop`. `deploy-staging.yml` runs automatically (builds the api, frontend and
   `posm-frontend-e2e` images, runs `posm-migrate-staging --wait`, rolls the services, routes
   `--to-latest`). `e2e-staging.yml` then runs Playwright against `posm-frontend-e2e`.
3. Verify (§3). "Pushed" ≠ "deployed".

### Production (manual, owner-gated)
1. Confirm staging is healthy on the SHA you intend to ship (§3).
2. **Back up first if the release carries a migration** (cheap; do it for every prod release):
   ```bash
   gcloud sql backups create --instance $SQL_INSTANCE --project $SQL_INSTANCE_PROJECT --description "pre-deploy <SHA>"
   ```
3. Owner-approved PR `develop → main`; owner merges (never auto-merged).
4. Run the prod workflow — GitHub → Actions → **Deploy - Production (main)** → *Run workflow* (branch
   `main`; it refuses any other ref), or:
   ```bash
   gh workflow run deploy-prod.yml --ref main
   gh run watch
   ```
   It builds fresh prod images, runs `posm-migrate-prod --wait`, rolls `posm-api-prod` +
   `posm-frontend-prod`, routes `--to-latest`, and asserts the serving SHA.
5. Verify (§3), then **record the serving SHA in the [ENVIRONMENTS.md](ENVIRONMENTS.md) status log**.

---

## 3. Verify a deploy

Never trust a branch HEAD or a green workflow — ask Cloud Run.

```bash
export ENV=<staging|prod>

# 1. Serving image + revision (tag = git SHA) — must equal the SHA you shipped
for S in posm-api-$ENV posm-frontend-$ENV; do
  echo "== $S"
  gcloud run services describe $S --region $REGION --project $PROJECT_ID \
    --format='value(status.latestReadyRevisionName, spec.template.spec.containers[0].image)'
  gcloud run services describe $S --region $REGION --project $PROJECT_ID --format='yaml(status.traffic)'
done
#    traffic must be 100% on the expected revision (a rollback leaves it pinned elsewhere — §4)

# 2. Migrate job's last execution succeeded
gcloud run jobs executions list --job posm-migrate-$ENV --region $REGION --project $PROJECT_ID --limit 3

# 3. Health (api) + build id (frontend)
API_URL=$(gcloud run services describe posm-api-$ENV --region $REGION --project $PROJECT_ID --format='value(status.url)')
FE_URL=$(gcloud run services describe posm-frontend-$ENV --region $REGION --project $PROJECT_ID --format='value(status.url)')
curl -fsS $API_URL/health ; echo
curl -fsS $API_URL/health/ready ; echo          # checks the DB
curl -fsS $FE_URL/version ; echo                # equals the git SHA (prod: https://kwalityvisibility.gifsy.in/version)

# 4. Config sanity
gcloud run services describe posm-api-$ENV --region $REGION --project $PROJECT_ID \
  --format='yaml(spec.template.spec.containers[0].env)' | grep -E 'STORAGE_DRIVER|GCS_BUCKET|NODE_ENV'
#    expect STORAGE_DRIVER=gcs, NODE_ENV=production,
#    GCS_BUCKET=posm-staging-files (staging) / gifsy-posm-prod-files (prod).

# 5. Recent errors
gcloud run services logs read posm-api-$ENV --region $REGION --project $PROJECT_ID --limit 50
```
Then a **boot smoke through the real UI**: log in with a seeded **email + password** per role, load an
admin page, view a photo (media via `/api/media/view`), and exercise any new behaviour in the release.

---

## 4. Rollback (code)

Cloud Run keeps old revisions, so a bad release is reverted by moving traffic — no rebuild.
**Roll back first, diagnose afterwards.** Prod rollback still needs the owner's go (unless it is an
active incident and the owner is unreachable — then do it and report immediately).

```bash
export ENV=prod
# 1. List revisions (newest first) and pick the last known-good one
gcloud run revisions list --service posm-api-$ENV --region $REGION --project $PROJECT_ID \
  --format='table(metadata.name, metadata.creationTimestamp, spec.containers[0].image)' --limit 10
gcloud run revisions list --service posm-frontend-$ENV --region $REGION --project $PROJECT_ID \
  --format='table(metadata.name, metadata.creationTimestamp, spec.containers[0].image)' --limit 10

# 2. Pin 100% traffic to the prior revision (frontend AND api if the release touched both)
gcloud run services update-traffic posm-api-$ENV      --region $REGION --project $PROJECT_ID --to-revisions=<PRIOR_API_REVISION>=100
gcloud run services update-traffic posm-frontend-$ENV --region $REGION --project $PROJECT_ID --to-revisions=<PRIOR_FE_REVISION>=100

# 3. Verify (§3) — the traffic block shows the prior revision; /version shows the prior SHA
```

Caveats — read before using:
- **Roll back api + frontend together** if the release changed the API contract; the frontend image
  bakes `NEXT_PUBLIC_API_URL` + `BUILD_ID` per SHA.
- **The database is NOT rolled back** (migrations are forward-only, §5). The previous revision runs
  against the *already-migrated* schema, so releases should be expand/contract: add columns/tables in
  release N, drop/rename only in a later release once N-1 is retired. A destructive migration can't be
  fixed by a code rollback alone — go to §5 / §5a.
- **Pinned traffic stays pinned.** After `--to-revisions`, a later deploy creates a new revision that
  may NOT receive traffic. The deploy workflows already run `update-traffic --to-latest` after each
  deploy to self-heal this; to return to "latest serves" by hand:
  ```bash
  gcloud run services update-traffic posm-api-$ENV --region $REGION --project $PROJECT_ID --to-latest
  ```
  (same for the frontend).
- To re-ship the rollback target as a proper release, redeploy that SHA through the pipeline later.

### 4a. Hotfix flow (prod broken, fix is small)
1. Branch from **`main`** (what prod serves): `git switch main && git pull && git switch -c hotfix/<name>`.
2. Fix + a regression test; run the full gates (§2).
3. PR `hotfix/<name> → main` (the `test.yml` gate runs on the PR); owner merges.
4. Back up the DB if a migration is involved (§2 prod step 2), then dispatch `deploy-prod.yml` on `main`.
5. Verify (§3).
6. **Back-merge** `main` into `develop` (or cherry-pick) the same day so staging keeps the fix and the
   branches don't diverge. A hotfix that skips staging is a deliberate, owner-approved exception —
   confirm it on staging after the back-merge deploys.
If the problem is just a bad release, prefer **rollback (§4)** and fix forward on `develop` normally.

---

## 5. Database migrations — forward-only; recovery

`prisma migrate deploy` only ever applies pending migrations forward; there is no automatic
down-migration. The migrate Job runs the API image against Cloud SQL through the connector socket
(`/cloudsql/opshub-506704:asia-south1:opshub-db`), **before** the services roll — a non-zero exit aborts
the rollout and the old revision keeps serving.

**Before any prod migration:** on-demand backup (§2) and confirm the migration is backward-compatible
with the currently serving API (expand/contract).

**If the migrate Job fails:**
```bash
gcloud run jobs executions list --job posm-migrate-$ENV --region $REGION --project $PROJECT_ID --limit 5
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="posm-migrate-'$ENV'"' \
  --project $PROJECT_ID --limit 50 --format='value(textPayload)' --freshness=1d
```
- **Failed before changing anything** (connection / permission / syntax): fix the cause (secret, grant,
  or a corrected migration on `develop`) and re-run the Job, or re-dispatch the deploy:
  ```bash
  gcloud run jobs execute posm-migrate-$ENV --region $REGION --project $PROJECT_ID --wait
  ```
- **Failed midway** (Prisma records the migration as failed in `_prisma_migrations`; later runs refuse):
  inspect the DB, repair by hand to a consistent state, then tell Prisma
  `npx prisma migrate resolve --rolled-back <name>` (you undid it) or `--applied <name>` (you completed
  it), then re-run `migrate deploy`. These need DB access — run them via the Cloud SQL Auth Proxy from
  an owner workstation with temporary access, or a one-off migrate-Job execution with overridden args.
  **Show the exact commands/SQL to the owner and wait for a go before touching prod.**
- **A migration shipped and is wrong:** fix **forward** — write a NEW migration that corrects/reverts
  it, gate it, deploy. Never edit or delete an already-applied migration file.
- **Data corrupted/lost:** restore (§5a).

### 5a. DB restore from backup

⚠️ **`opshub-db` is SHARED** — it holds POSM staging + prod **and OpsHub's own databases**. Backups and
PITR are **instance-level**: a `gcloud sql backups restore` onto the live instance **overwrites the
ENTIRE instance — every database on it, including OpsHub prod**. There is no per-database restore. Do
NOT restore in place for a POSM-only problem. The default procedure restores into a **new scratch
instance**, then moves just the `posm_<env>` database. All of this is in `opshub-506704`.

```bash
# 0. Identify the recovery point
gcloud sql backups list --instance $SQL_INSTANCE --project $SQL_INSTANCE_PROJECT
#    PITR (if enabled): pick a timestamp just BEFORE the bad event (UTC, RFC3339)

# 1. Clone the instance at that point into a scratch instance (does NOT touch the live one)
gcloud sql instances clone $SQL_INSTANCE posm-restore-$(date +%Y%m%d) \
  --point-in-time '2026-xx-xxTxx:xx:xx.000Z' --project $SQL_INSTANCE_PROJECT

# 2. Export just the POSM database from the scratch instance
gcloud sql export sql posm-restore-<date> gs://<SCRATCH_BUCKET>/posm_${ENV}_restore.sql.gz \
  --database=posm_$ENV --project $SQL_INSTANCE_PROJECT
#    (the scratch instance's service account needs write access to that bucket)

# 3. Import into a NEW database on the live instance and VALIDATE it first
gcloud sql databases create posm_${ENV}_r1 --instance $SQL_INSTANCE --project $SQL_INSTANCE_PROJECT
gcloud sql import sql $SQL_INSTANCE gs://<SCRATCH_BUCKET>/posm_${ENV}_restore.sql.gz \
  --database=posm_${ENV}_r1 --project $SQL_INSTANCE_PROJECT
#    inspect row counts / latest records / _prisma_migrations (via the Auth Proxy or a one-off job)

# 4. Cut over (owner-approved maintenance window)
```
Cut-over options (choose with the owner):
- **Rename swap (keeps the name `posm_prod`):** stop traffic (deny ingress or route to a maintenance
  revision), terminate connections, `ALTER DATABASE posm_prod RENAME TO posm_prod_old_<date>;
  ALTER DATABASE posm_prod_r1 RENAME TO posm_prod;`, resume, verify (§3). Keep `posm_prod_old_<date>`
  until satisfied, then drop it (owner's call — a permanent delete).
- **Repoint:** add a new `posm-prod-database-url` secret version pointing at `posm_prod_r1`, redeploy
  api (the migrate Job picks it up on its next run). Prefer the rename swap to keep the canonical name
  and avoid a `roles.sql` re-run against a new DB name.
- After either option: delete the scratch instance and bucket object when finished (cost + PII hygiene).
- **Media (GCS) is not covered by the SQL restore.** Prod bucket versioning is on (Terraform); restore
  media objects separately.
- A whole-instance restore is a last resort (instance-wide corruption) and needs **every** instance
  owner's agreement (POSM + OpsHub) because it rewinds all databases on `opshub-db`.

---

## 6. Secret rotation

Secrets live in Secret Manager as `posm-<env>-<name>` (full inventory:
[DEPLOY-ENV-VARS.md](DEPLOY-ENV-VARS.md)). Cloud Run resolves a secret version when an instance
**starts**, so after adding a version you must create a new revision (redeploy). Terraform creates the
secret objects + the generated values; later values are managed only here (never in git/tfvars).

```bash
# Add a new version — printf %s (no trailing newline); generate random values without a newline too
openssl rand -base64 48 | tr -d '\n' | gcloud secrets versions add posm-$ENV-jwt-secret --data-file=- --project $PROJECT_ID
printf %s "$VALUE"                   | gcloud secrets versions add posm-$ENV-<name>      --data-file=- --project $PROJECT_ID

# Byte-verify (a Windows shell can add a trailing \r — check the last bytes + the length)
gcloud secrets versions access latest --secret posm-$ENV-<name> --project $PROJECT_ID | xxd | tail -2

# Roll it out: force a new revision on every service that reads the secret
gcloud run services update posm-api-$ENV      --region $REGION --project $PROJECT_ID --update-env-vars ROTATED_AT=$(date +%s)
gcloud run services update posm-frontend-$ENV --region $REGION --project $PROJECT_ID --update-env-vars ROTATED_AT=$(date +%s)

# After verifying (§3), disable the old version (reversible), then later destroy it
gcloud secrets versions list    posm-$ENV-<name> --project $PROJECT_ID
gcloud secrets versions disable <OLD_VERSION> --secret posm-$ENV-<name> --project $PROJECT_ID
```
Per-secret specifics:
- **`jwt-secret`** — read by BOTH api and frontend; update **both back-to-back** or logins / `/api`
  calls fail during the mismatch window. **Rotating invalidates every active session** (users must log
  in again with email + password). Do it off-peak. Also the response to a suspected token/secret leak.
- **Runtime DB role password (`posm_app_<env>`) + `database-url`** — the runtime role is a **SQL role,
  NOT a Cloud SQL API user**, so do **NOT** use `gcloud sql users set-password`. Rotate by re-running
  `terraform/sql/roles.sql` with a new password (it `ALTER ROLE … PASSWORD`s and re-asserts grants),
  updating the `posm-<env>-db-password` and `posm-<env>-database-url` secret versions to match, then
  redeploying **api** (the migrate Job reads `migrate-database-url`, a different credential, so it is
  unaffected). The cleanest path: generate the new password, add it to `db-password` + `database-url`,
  run `roles.sql` (reads `db-password` as `app_pw`), then redeploy. Expect a brief error window between
  the role change and the api redeploy — do it in a quiet period.
- **Elevated migrate user (`posm_migrate_<env>`) + `migrate-database-url`** — this IS a Cloud SQL API
  user, so `gcloud sql users set-password posm_migrate_$ENV --instance $SQL_INSTANCE
  --project $SQL_INSTANCE_PROJECT --prompt-for-password`, then add the matching `migrate-database-url`
  version. Read only by the migrate Job (picked up on its next execution); the api is unaffected.
- **`msg91-*`** — add the version, redeploy **api**, then send a test report (§3 boot smoke) to confirm.
- Rotate **staging first** when practising; prod rotation needs the owner's go.

---

## 7. Incident checklist

**Declare + stabilise (first 10 minutes)**
- [ ] State the symptom and start time; note who is on it. Don't change several things at once.
- [ ] Was there a deploy / migration / secret change in the last hours? → §3 (serving SHA, traffic, last
      migrate execution). If yes and the cause is plausible: **roll back (§4)** now, diagnose after.
- [ ] Is it the platform? `gcloud run services describe …` (Ready?), the Cloud SQL instance state
      (`gcloud sql instances describe $SQL_INSTANCE --project $SQL_INSTANCE_PROJECT --format='value(state)'`),
      the GCP status page.
- [ ] Health: `/health` (process up) vs `/health/ready` (DB reachable). Ready failing ⇒ DB / connection /
      secret problem; liveness failing ⇒ crash loop → logs.
- [ ] Logs: `gcloud run services logs read posm-api-$ENV --region $REGION --limit 100` (and frontend).
      Look for: boot errors (missing/blank secret, a `\r` in a secret), DB auth/connection errors,
      5xx bursts.
- [ ] Login failing? It is **email + password** — check for a `jwt-secret` mismatch between api and
      frontend (a half-done rotation, §6), account lockout, or a DB/connection failure. Email delivery
      issues (reports) are separate — check MSG91 (balance / credentials / verified sender).
- [ ] Cold-start/latency only? min-instances = 0 makes the first request slow; consider min = 1 (owner
      decision).

**Security-specific**
- [ ] Suspected token/secret leak ⇒ rotate that secret (§6) and disable the old version; a `jwt-secret`
      rotation also kills every active session. Review API logs for activity during the exposure window.

**Data**
- [ ] Bad migration / data loss ⇒ stop further writes if needed, §5 / §5a; show the exact commands/SQL to
      the owner before touching prod data. Remember `opshub-db` is shared (§5a).

**Close out**
- [ ] Confirm recovery with a real-UI smoke (§3), not just a green health check.
- [ ] Write the timeline + root cause + the *general* rule learned (not just the one fix); update the
      [ENVIRONMENTS.md](ENVIRONMENTS.md) status log, and this runbook if a step was wrong or missing.
- [ ] Add a regression test / alert so it is caught earlier next time.
