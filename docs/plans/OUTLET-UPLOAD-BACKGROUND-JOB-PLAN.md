# Outlet bulk upload / deactivate — background job + bulk save

**Status:** owner-approved 2026-11-14 ("background job"), building.
**Incident:** Kwality client could not upload more than ~1,000 outlets (staging, 2026-11-13 ~23:52–00:25 IST).
Logs: (1) one interactive `$transaction` with Prisma's default 5 s timeout, one `site.upsert` per row
→ 500 "timeout for this transaction was 5000 ms"; (2) Cloud Run "Memory limit of 512 MiB exceeded";
(3) Next.js proxy gives up at 30 s; (4) a ~17k-row 1.76 MB file → 400 (5,000-row cap).

## Measured (heavy sheets: all columns, 120-char addresses, styles, +5k blank formatted rows)
| Rows | Today | Bulk save (local) | Bulk save (est. Cloud Run) |
|---|---|---|---|
| 5k | 56 s, 689 MB | 1.3 s | ~3 s |
| 17k | 243 s, 1.9 GB | 2.6 s | ~6 s |
| 25k | 237 s, 2.7 GB | 3.6 s | ~8–10 s, < 400 MB |
Prisma `createMany` is too slow/heavy at 25k (6.7–11.5 s, ~780 MB): new rows via raw
`INSERT … SELECT FROM unnest(arrays)` (app-generated cuids), existing rows via set-based
`UPDATE … FROM (VALUES …)`, vendor + ASM resolved by ONE batched lookup each. Uncompressed rejection
report at 25k = 33 MB base64 (> Cloud Run 32 MiB response cap) → must write compressed (5.7 MB).

## Owner decisions
- Background job (not in-request), on top of the bulk save. Applies to outlet **bulk upload** AND
  **bulk deactivate** (same design, same failure).
- Limits: **25,000 rows** (enforced while streaming — stop early) and **8 MB** file (Next proxy body cap
  is 10 MB). API memory 512 MiB → **1 GiB**.

## Design
- `POST /v1/sites/bulk-upload` and `POST /v1/sites/bulk-deactivate` validate the file (≤ 8 MB, xlsx),
  store it (existing storage driver: GCS in envs, local driver in dev) under
  `bulk-jobs/<clientId>/<jobId>.xlsx`, create a `BulkJob` row, trigger the worker, return
  **202 `{ jobId }`** immediately.
- `BulkJob`: id, clientId, kind (`SITE_UPLOAD` | `SITE_DEACTIVATE`), status (`QUEUED` | `RUNNING` |
  `SUCCEEDED` | `FAILED`), fileKey, fileName, totalRows, processedRows, created, updated, skipped,
  errorCount, resultKey (report xlsx in storage), errorMessage, createdById, createdAt, startedAt,
  finishedAt. Additive migration.
- Worker = **Cloud Run Job** `posm-bulk-worker-<env>` (same image + same env/secrets/VPC/Cloud SQL as
  the migrate job), entry `node dist/bulk-worker.js` with the job id as an override env/arg. The API
  starts an execution via the Cloud Run Admin API (`jobs.run` with overrides) using its own service
  account. **Local/dev (no job name configured): run in-process** so development needs no Cloud.
- Worker: streaming read (ExcelJS WorkbookReader), all current validation unchanged (required fields,
  duplicates incl. case-insensitive codes, vendor/ASM resolution, reserved `MAN-` prefix), bulk save in
  ONE all-or-nothing transaction (raised timeout), progress updates every ~1,000 rows, compressed
  success/rejection report saved to storage, status + counts written. Same result semantics as today.
- One active job per tenant per kind (a second upload while one is running → 409 with a clear message).
  A job RUNNING for > 15 min is reported FAILED ("timed out — please retry").
- `GET /v1/bulk-jobs/:id` (status/progress/counts), `GET /v1/bulk-jobs/:id/result` (report download),
  `GET /v1/bulk-jobs?kind=` (recent jobs). Tenant-scoped; roles GIFSY_ADMIN, CLIENT_ADMIN.
- Frontend: after upload, a progress card (polls ~2 s: queued → "Processing 8,000 of 17,000 rows" →
  done with counts + "Download report", or failed with the message); a "Recent uploads" list on the
  outlets admin page so leaving and returning shows status. Same for bulk deactivate.
- Deploy: staging/prod workflows create/update the job; API service account needs permission to run
  that job (`roles/run.jobsExecutorWithOverrides` on the job) — granted in the workflow if the deployer
  can, otherwise a one-time owner command (documented in ENVIRONMENTS.md). API memory 1 GiB in both.

## Verification
Full gates; real-DB runtime: 1k/17k/25k heavy uploads through the real endpoint → job → worker →
DB counts + report; deactivate; 25,001 rows and > 8 MB rejected; second concurrent upload 409; tenant
isolation; dev in-process path. Independent audit (data integrity) + UI/UX lane. Staging verify incl.
the Cloud Run Job execution, then owner go for prod.
