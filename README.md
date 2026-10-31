# gifsy-posm — POSM Field-Execution Platform

A multi-tenant platform for field execution of **POSM** (point-of-sale material — the UI calls each
item an **"Element"**): field reps survey outlets, head office approves, reps install, and auditors
verify — all from a phone, with geo-tagged photo evidence and anti-fraud checks.

- **API** — `api/` — NestJS 11 + Prisma 7 over PostgreSQL. Owns all data and business logic; serves `/v1/*`.
- **Frontend** — `platform/` — Next.js 16 PWA. A thin tenant-branded client that proxies `/api/*` → the API's `/v1/*`.
- **Infra** — `terraform/` (Cloud Run + Cloud SQL + Secret Manager on GCP), `.github/workflows/` (CI/CD), `cloudflare/` (optional edge).

**Live:** the production tenant is **Kwality** (`clientId = kwality`) at **https://kwalityvisibility.gifsy.in**.
Client-facing material stays name-free; "Kwality" is an internal identifier.

> **Documentation map.** This README is the front door (orientation + how to run). The authoritative
> system reference is **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. Operations, environments and
> env-vars live under **[docs/](docs/README.md)**. Start at [docs/README.md](docs/README.md) for the full index.

---

## What it does — the pipeline in one picture

```
            field rep                 ASM            head office           field rep       auditor          head office
  ┌──────────────────────┐      ┌───────────┐     ┌──────────────┐      ┌──────────┐    ┌─────────┐      ┌──────────────────┐
  │  RECCE (survey)       │ ───▶ │ ASM       │ ──▶ │ HO recce     │ ───▶ │ INSTALL  │ ─▶ │ AUDIT   │ ─┬─▶ │ (approved)        │
  │  pick Elements, shoot │      │ approve   │     │ approve      │      │ before/  │    │ before/ │  │   └──────────────────┘
  │  geo-tagged photos    │      │ (APP only)│     │ UNLOCKS      │      │ after    │    │ after   │  │ reject
  └──────────────────────┘      └───────────┘     │ install      │      └──────────┘    └─────────┘  │   ┌──────────────────┐
            │ MANUAL recce (walk-in outlet)          └──────────────┘                                  └─▶ │ HO escalation     │
            └──────────────── skips ASM ─────────────────▶                                                 │ approve / uphold  │
                                                                                                           └──────────────────┘
```

- An **APP recce** is one survey per outlet from the outlet master. A **MANUAL recce** is for a
  walk-in / not-yet-in-master outlet; it **skips ASM** and goes straight to HO, and an outlet may have
  unlimited manual recces (but only one live APP recce).
- **Installation is unlocked only after HO approves the recce** (`status = APPROVED && hoReviewStatus = APPROVED`).
  ASM approval alone is not enough.
- There are **two independent HO stages**: HO recce review (gates installation) and HO escalation
  (only when an auditor *rejects* an installation). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the exact state machines.

**Roles:** `GIFSY_ADMIN` (platform operator), `CLIENT_ADMIN` (tenant admin), `ASM` (approves recces in
their territory), `AUDITOR` (audits installations), `VENDOR_HO` (vendor head office — read-only fleet
view), `VENDOR_FIELD` (the field rep who captures recces and installs).

---

## Repository layout

| Path | What |
|---|---|
| `api/` | NestJS API. Modules under `api/src/`, Prisma schema + migrations under `api/prisma/`. |
| `platform/` | Next.js PWA. App Router under `platform/src/app/`, shared libs under `platform/src/lib/`, Playwright suite under `platform/e2e/`. |
| `terraform/` | Infrastructure-as-code for staging + prod (Cloud Run, Cloud SQL DB/role, Secret Manager, IAM, WIF). |
| `.github/workflows/` | `test.yml` (gates), `deploy-staging.yml` (auto on `develop`), `deploy-prod.yml` (manual), `e2e-staging.yml`. |
| `cloudflare/` | Optional edge worker template (the live prod domain is fronted by the shared `*.gifsy.in` proxy). |
| `scripts/` | Local helpers — notably `start-db.mjs` (the bundled dev Postgres). |
| `docs/` | Project documentation — see [docs/README.md](docs/README.md). |

---

## Quickstart (local development)

**Prerequisites:** Node 22, npm. (A bundled Postgres ships in-repo, so you don't need your own.)

```bash
# 1. install
cd api && npm install
cd ../platform && npm install

# 2. API env — copy the example and set a dev JWT secret
cd ../api && cp .env.example .env
#   ⚠️ DB PORT: the bundled dev Postgres (step 3) and docker-compose both publish on host port 5433.
#   The committed .env.example still shows :5432 — edit DATABASE_URL to :5433 for local runs.

# 3. start the bundled dev Postgres (listens on 5433)
npm run db:start            # node ../scripts/start-db.mjs  (db:stop / db:status also exist)

# 4. apply migrations + seed demo data
npx prisma migrate deploy
node scripts/seed-verify.mjs    # seeds the Kwality demo tenant + one user per role

# 5. run the API (:4000)  — in one terminal
npm run start:dev

# 6. run the frontend (:3000) — in another terminal
cd ../platform && npm run dev
#   platform/.env.local sets NEXT_PUBLIC_API_URL, NEXT_PUBLIC_CLIENT_ID, and JWT_SECRET
#   — JWT_SECRET MUST equal the API's JWT_SECRET.
```

Open http://localhost:3000. **Login is email + password** (there is no OTP). The seed
(`api/scripts/seed-verify.mjs`) creates a demo tenant `kwality` whose users all share the password
**`Password123`** at `@kwality.in` — `admin@`, `asm@`, `auditor@`, `fielda@` / `fieldb@`
(field reps), `vendorho@`. These are **local/staging test fixtures only** — prod credentials are set
by the owner.

### Container parity (optional)

```bash
docker compose up --build   # api :4000, frontend :3000, postgres published on host :5433
```
Uses `STORAGE_DRIVER=local` (no GCS) and no MSG91. The frontend `JWT_SECRET` must equal the API's.

---

## Gates (run before every push)

A red suite **skips** the deploy (the deploy jobs are `needs: test`), so always run the full gates —
this is exactly what `.github/workflows/test.yml` runs.

```bash
# API
cd api && npm run typecheck && npm test && npm run build

# Frontend
cd platform && npm run typecheck && npm test && npm run lint && npm run build

# End-to-end (Playwright, against a running stack or staging)
cd platform && npm run e2e
```

---

## Deploy (summary — full procedure in [docs/plans/DEPLOY-RUNBOOK.md](docs/plans/DEPLOY-RUNBOOK.md))

| Env | Trigger | Services |
|---|---|---|
| **staging** | **auto** on push to `develop` (`deploy-staging.yml`) | `posm-api-staging`, `posm-frontend-staging`, `posm-frontend-e2e` |
| **production** | **manual** `workflow_dispatch` on `main` (`deploy-prod.yml`) | `posm-api-prod`, `posm-frontend-prod` |

Both build per-SHA images (`asia-south1-docker.pkg.dev/gifsy-posm/posm/{posm-api,posm-frontend}:<SHA>`),
run the migrate Cloud Run Job (`prisma migrate deploy`, `--wait`) **before** rolling the services, and
authenticate to GCP via Workload Identity Federation. **"Pushed" ≠ "deployed"** — always confirm the
serving image SHA from Cloud Run, never a branch HEAD:

```bash
gcloud run services describe posm-api-<env> --region asia-south1 --project gifsy-posm \
  --format='value(status.latestReadyRevisionName, spec.template.spec.containers[0].image)'
```

**Production is never automatic.** Each prod action (deploy, migration, secret change, DB restore)
needs the owner's explicit go.

---

## Where to go next

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — the authoritative system reference: data model, the
  recce/installation state machines, the module → route → role matrix, the tenancy/scoping contract, and
  the anti-fraud/integrity model.
- **[docs/README.md](docs/README.md)** — the documentation index (what's authoritative vs. historical).
- **[docs/plans/ENVIRONMENTS.md](docs/plans/ENVIRONMENTS.md)** — environment topology + how to tell what's serving.
