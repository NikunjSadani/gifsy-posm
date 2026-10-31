# POSM Go-Live — Owner Checklist

> **📜 HISTORICAL — the go-live checklist (snapshot 2026-10-04, when staging + prod first went up).**
> Kept as the go-live record and owner-task reference. For the *current* serving state (which SHA is on
> each env) and topology, see **[ENVIRONMENTS.md](ENVIRONMENTS.md)**; for current behaviour see
> **[../ARCHITECTURE.md](../ARCHITECTURE.md)**. The raw `*.run.app` prod URL below has since been fronted
> by the live custom domain **`https://kwalityvisibility.gifsy.in`**.

## ✅✅ STATUS 2026-10-04: STAGING **and** PRODUCTION are DEPLOYED, SEEDED, and LOGIN-VERIFIED.
- Repo `NikunjSadani/gifsy-posm` (private). GCP project `gifsy-posm`. DB = shared `opshub-db` (public IP added, connector-gated) with per-env confined runtime roles.
- **Staging:** `https://posm-frontend-staging-vebsp775za-el.a.run.app` (auto-deploys on push to `develop`).
- **Prod:** `https://posm-frontend-prod-vebsp775za-el.a.run.app` (manual `workflow_dispatch` on `main`; admins `nikunj.sadani@gifsy.in`, `admin@kwality.com`).
- **Remaining (optional/owner):** custom domain/edge (D2) · on-device UAT per role · upgrade `opshub-db`→`db-g1-small` at true go-live · GitHub Actions spending limit + set default branch `main` · (optional) `production` env required-reviewer.

The historical owner-task detail below is kept for reference; most is now done (marked inline).

---

The build is complete and runtime-proven locally. Everything below is **owner-gated** — I can't do it
(it needs your accounts/decisions). I hand you exact commands; you run them. Once these clear, the deploy
itself is ~3–5 working days of my work. Order matters top-to-bottom.

Canonical detail: `DEPLOYMENT-PLAN.md` (§3 blockers, §5 decisions), `terraform/README.md` (apply flow),
`DEPLOY-CONTRACT.md` (names), `DEPLOY-ENV-VARS.md` (env inventory).

---

## Step 0 — Decisions (nothing can start until these are made)

- [x] **D1 — Production DB placement (THE #1 call). ✅ DECIDED 2026-10-03.**
  `posm_prod` = a dedicated database on the **shared `opshub-db` instance** (project `opshub-506704`).
  At go-live, **upgrade `opshub-db` from `db-f1-micro` → `db-g1-small`** (ZONAL, 1.7 GB — matches
  loyaltybase `gifsy-db`). POSM Cloud Run lives in its **own GCP project**, connecting **cross-project**
  to `opshub-db`. Lock DB users: POSM runtime user confined to `posm_prod` (no access to opshub's
  financial DBs); elevated user for migrations.
  - → Terraform: `create_sql_instance = false`, `sql_instance = opshub-db`, and a **cross-project**
    SQL data source + `cloudsql.client` grant to the POSM SA on `opshub-506704` (deploy-time TF
    adjustment — current scaffolding assumes same-project; note this in `terraform/README.md`).
  - ⚠️ The tier bump is a **restart** (brief downtime) and a **shared blast radius** (opshub + POSM
    together) — schedule it in a maintenance window.
- [ ] **D2 — Domain.** `posm.gifsy.in` vs a Kwality-facing domain. (Staging can be `uat-posm.gifsy.in`.)
- [ ] **D3 — Warm prod?** Cloud Run min instances `0` (cheaper, ~cold-start delay) vs `1` (warm, costs more).

## Step 1 — GitHub — ✅ DONE 2026-10-04

- [x] Private repo created + pushed: **`NikunjSadani/gifsy-posm`** (`main` + `develop`, both at `06a5c28`;
      full 87-commit history, verified no secrets/state/DB ever committed).
- [ ] **Set default branch** → `main` (prod baseline); `develop` is the active/staging branch.
- [ ] **Protect `main`** (Settings → Branches): require PR, no force-push, owner sole merger.
- [ ] ⚠️ Confirm **GitHub Actions billing / spending limit** is healthy and set a limit — your other repos
      hit a spending-limit block that silently fails deploys. Fix before the first CI deploy.

## Step 2 — GCP project — ✅ DONE 2026-10-04

- [x] Project **`gifsy-posm`** created, billing linked (`0119B4-025226-5E36F1`, the opshub account) + enabled.
- [x] Owner (project creator) + ADC valid, quota project set to `gifsy-posm`. Cross-project prereqs met
      (you are `roles/owner` on `opshub-506704`, which covers `cloudsql.admin` + `projectIamAdmin`).

## Step 3 — Bootstrap — ✅ DONE 2026-10-04

- [x] `PROJECT_ID=gifsy-posm STATE_BUCKET=gifsy-posm-tfstate ./scripts/bootstrap-gcp.sh` — core APIs
      enabled, state bucket `gs://gifsy-posm-tfstate` created + versioned. (SQL_INSTANCE omitted — opshub-db
      is cross-project; Terraform's data source handles it.) Cloud Run, Cloud SQL DB/user, GCS, Secret
      Manager, IAM, WIF, Artifact Registry are created by Terraform next — my job (needs explicit go).

## Step 4 — Secrets / inputs you must supply (I wire them; I never invent them)

- [x] **MSG91 SMTP** — ✅ REUSE the existing SHARED Gifsy credential (same as loyalty + opshub; POSM
      defaults `MSG91_SMTP_USER=emailer@notify.gifsy.in`). No NEW credential to obtain — at deploy, copy
      loyalty's live `MSG91_SMTP_PASS` value into `posm-<env>-msg91-smtp-pass` (+ `-smtp-user`). This is a
      secret-COPY with GCP access, not owner input. (Without it, scheduled emails + ASM reminders
      silently no-op via the DEV bypass; everything else works.)
- [ ] **First admin login** — pick the email + a strong password for the initial `CLIENT_ADMIN`.
      Used by the one-time DB seed below (Step 4b). You can change/add admins in the app afterwards.
- [ ] (DB password + JWT secret are auto-generated by Terraform — you don't supply these.)

## Step 4b — Seed the tenant + first admin (ONE-TIME, after the DB migrates)

A freshly-migrated DB is empty — nobody can log in. After the first deploy runs migrations, seed the
tenant Client (with the **stable** id the frontend was built with) + the first admin:

```bash
# run against the target DB (e.g. a one-off Cloud Run Job on the api image, or locally with the DB URL)
DATABASE_URL=<posm-<env>-database-url> \
  SEED_ADMIN_EMAIL=<your admin email> SEED_ADMIN_PASSWORD='<strong password>' \
  node scripts/seed-prod.mjs
```

Idempotent and prod-safe: creates only the `Client` (id `kwality`) + one `CLIENT_ADMIN`, no test data,
and never resets an existing admin. Everything else (vendors, sites, field users) loads via the admin
UI / bulk upload afterwards.

## Step 5 — Cloud SQL (per D1: shared `opshub-db`)

- [ ] **Upgrade `opshub-db`** (project `opshub-506704`) from `db-f1-micro` → `db-g1-small` in a
      maintenance window (restart; affects opshub + POSM together).
- [ ] `terraform apply` creates the `posm_<env>` **database** + the **elevated migration user**
      (`posm_migrate_<env>`) + the cross-project `cloudsql.client` grants. (Built — the two-user
      confinement is wired; see `terraform/README.md` "Two-user confinement".)
- [ ] **Run `terraform/sql/roles.sql` once per env** (as the migrate user, BEFORE the first migrate) to
      create the **confined runtime role** `posm_app_<env>` — a plain role that can touch `posm_<env>`
      only, NOT opshub's DBs. Exact command: DEPLOY-RUNBOOK §1 step 6b.
- [ ] **Know the shared-instance limit (not a task — an accepted residual).** The confined runtime
      role means a compromised *app* can't reach OpsHub's data. But POSM's elevated `posm_migrate_<env>`
      user (and OpsHub's own admin users) are `cloudsqlsuperuser` members and so retain cross-database
      reach that `REVOKE CONNECT` does NOT close — bidirectional, structural to a shared instance. It's
      contained operationally (the migrate credential is readable only by the short-lived migrate job
      SA; no app holds it), not by grants. Engine-level *guarantee* = separate instances (the option
      traded away for cost, DEPLOYMENT-PLAN §5.1). Revisit only if that guarantee becomes required.
- [ ] Bootstrap: `SQL_INSTANCE=opshub-db` (it already exists → the script just records it).

## Step 6 — DNS (after staging is up)

- [ ] Point the chosen domain(s) (D2) at the Cloud Run frontend / edge once I give you the target.

---

## Step 6b — Smoke-test after each deploy

```bash
SMOKE_EMAIL=<admin email> SMOKE_PASSWORD='<pw>' ./scripts/smoke-test.sh https://<frontend-url> https://<api-url>
```

One command, green/red: checks the frontend serves, the API is live/ready, login works through the
proxy (frontend → api → DB), and an authed read returns. Run it after staging and after prod.

## What happens after (my work — Wave B, ~3–5 days)

Terraform apply (staging first, then prod) → first CI deploy → migrate on a clean DB → **seed tenant +
admin (Step 4b)** → smoke-test → edge/domain → backups + PITR → rollback drill → **dual adversarial audit
of the deploy** → **on-device UAT per role with you** (the real "done" bar).

## Post-go-live fast-follow — right-size the shared DB on real data

Go-live sizing is **g1-small (1.7 GB)** on the shared `opshub-db`. That should hold opshub + POSM at
launch, but it's a deliberate "match loyaltybase, verify later" call — so once real traffic lands:

- [ ] Watch the shared instance's **memory under real report load** — specifically when *both* products'
      reporting runs concurrently, and when a bulk upload or a migration overlaps peak traffic. Those are
      the RAM spikers (concurrent sorts/aggregations + `maintenance_work_mem`), not user headcount.
- [ ] Alert on `database/memory/components.usage` ≥ **90%**; treat `components.cache + components.free`
      **< 10%** as the OOM-risk line.
- [ ] If it trends there, **bump to `db-custom-1-3840` (1 vCPU / 3.75 GB)** — the next rung (no interim
      RAM between 1.7 and 3.75 GB). It's a restart + shared blast radius, so do it in a window.
- Note: Cloud SQL does **not** auto-scale RAM (only storage), so this won't self-heal — it needs the
  manual bump above. Context + rationale in `DEPLOYMENT-PLAN.md` §5.1.

## One product note to confirm with the client before go-live

Mock-GPS **spoofing cannot be detected in a PWA** (already softened in the proposal wording). The geo-fence
checks *where*, not whether GPS was faked to the correct coords. Re-confirm Kwality accepts this for the
pay-per-install program.
