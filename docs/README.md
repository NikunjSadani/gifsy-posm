# gifsy-posm — Documentation index

Two kinds of document live here. **Authoritative** docs describe the system as it is now and are kept
current. **Historical** docs are point-in-time build/cutover records — valuable for *why* a thing was
built, but they are snapshots and may describe earlier behaviour. Each historical doc carries a banner
pointing to the authoritative source for its topic.

## Authoritative (current — trust these)

| Doc | What it owns |
|---|---|
| [../README.md](../README.md) | Orientation + how to run locally + gates + deploy summary (the front door). |
| [ARCHITECTURE.md](ARCHITECTURE.md) | **The system reference** — data model, pipeline state machines, module→route→role matrix, tenancy/scoping, anti-fraud. |
| [plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md) | Environment topology (local/staging/prod), how a deploy flows, how to tell what's serving, serving-SHA log. |
| [plans/DEPLOY-RUNBOOK.md](plans/DEPLOY-RUNBOOK.md) | Operations: bootstrap, routine deploy, verify, rollback, hotfix, migration recovery, secret rotation, DB restore. |
| [plans/DEPLOY-ENV-VARS.md](plans/DEPLOY-ENV-VARS.md) | The single inventory of every runtime env var + Secret Manager secret, per service, per env. |
| [../terraform/README.md](../terraform/README.md) | Infrastructure-as-code: what each `apply` creates, the shared-DB model, bootstrap order, state. |
| [../platform/e2e/README.md](../platform/e2e/README.md) | The Playwright end-to-end suite: how to run it, env parameters, coverage. |

## Historical (point-in-time records — read for context, not current truth)

| Doc | Snapshot of | Current truth |
|---|---|---|
| [plans/POSM-BUILD-PLAN.md](plans/POSM-BUILD-PLAN.md) | The original Waves 0–4 build (2026-08). Predates email+password auth and the two HO stages. | [ARCHITECTURE.md](ARCHITECTURE.md) |
| [plans/AUTH-EMAIL-PASSWORD-PLAN.md](plans/AUTH-EMAIL-PASSWORD-PLAN.md) | The OTP→email+password rework (2026-10-01, shipped). | [ARCHITECTURE.md](ARCHITECTURE.md) §2 |
| [plans/OUTLET-EXECUTION-REPORT-PLAN.md](plans/OUTLET-EXECUTION-REPORT-PLAN.md) | The Outlet Execution Report + install-HO escalation (2026-09-30, shipped). | [ARCHITECTURE.md](ARCHITECTURE.md) §5–6 |
| [plans/MANUAL-RECCE-BUILD-PLAN.md](plans/MANUAL-RECCE-BUILD-PLAN.md) | The manual-recce build (shipped). | [ARCHITECTURE.md](ARCHITECTURE.md) §5 |
| [plans/MANUAL-RECCE-PROD-CUTOVER.md](plans/MANUAL-RECCE-PROD-CUTOVER.md) | The manual-recce prod cutover checklist (2026-10-13). | [plans/DEPLOY-RUNBOOK.md](plans/DEPLOY-RUNBOOK.md) |
| [plans/GO-LIVE-OWNER-CHECKLIST.md](plans/GO-LIVE-OWNER-CHECKLIST.md) | The go-live owner checklist (2026-10-04). | [plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md) |
| [plans/DEPLOYMENT-PLAN.md](plans/DEPLOYMENT-PLAN.md) | The original CI/CD + infra plan + the shared-DB decision rationale. | [plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md), [../terraform/README.md](../terraform/README.md) |
| [plans/DEPLOY-CONTRACT.md](plans/DEPLOY-CONTRACT.md) | The Wave-A naming contract used to coordinate the infra build. | [../terraform/README.md](../terraform/README.md), [plans/ENVIRONMENTS.md](plans/ENVIRONMENTS.md) |
