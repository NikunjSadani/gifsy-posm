# Training videos — recording kit

Scripts that produce the 9 role-wise training / showcase videos (MP4) for the Kwality POSM app by
driving a real browser through the app on a **LOCAL demo copy** and adding captions + callouts.

> ⚠️ **Local demo only.** Everything here talks to `localhost` (web :3000, api :4000, Postgres :5433,
> database `posm_demo`) with the local fixture password. Never point it at staging or production —
> the seed script DROPS and recreates `posm_demo`.

## What's here
| Path | Purpose |
|---|---|
| `BRIEF.md` | The spec: the 9 videos, roles, storyline, caption rules. |
| `kit/kit.mjs` (+ `kit/README.md`) | Recording kit — Playwright session, captions/callouts, ffmpeg finish to MP4. |
| `kit/frames.mjs` | Pull review frames from an MP4 (`node kit/frames.mjs <mp4> <outdir> <everySec>`). |
| `seed-demo.mjs` / `verify-demo.mjs` | (Re)build the demo database with realistic data, then sanity-check it. |
| `gen-photos.mjs`, `assets/` | Generated shop photos + Excel files used by the demo data and uploads. |
| `demo-fixtures.json` | Records the seed created (which outlets/recces each video uses). |
| `scripts/v1…v9-*.mjs` | One script per video. `prep-*.mjs` = data prep (see below). `probe-*.mjs` = small one-off investigation helpers. Video 9 (Auditor Admin) needs `scripts/v9-prep-auditor-admin.mjs` run first (and again before every take). |
| `out/` | Raw recordings, frames, intermediate files — **git-ignored** (≈ 850 MB). |

## What each video shows (current takes)
Output folder: `C:\Users\nikun\Downloads\Kwality training videos\`. Full storyline per video in `BRIEF.md`.

| # | File | Last recorded | What it shows now |
|---|---|---|---|
| 1 | `1 - Field exec - Complete a recce.mp4` | earlier | Field login → Recce to do → outlet → GPS-fenced camera capture, element type + size → submit → My Work. |
| 2 | `2 - ASM - Approve a recce.mp4` | earlier | ASM queue → recce detail → approve one, reject one (final for app recces) → funnel. |
| 3 | `3 - Field exec - Installation.mp4` | 2026-12-21 (≈1:41) | Installation tab (All RS) → Nearby map, radius chips 1–50 km, Install tab → outlet sheet + Directions → install screen with the recce reference beside each capture → camera; location is found in the background while framing (GPS head start), so it attaches straight after the shutter → submit → toast. |
| 4 | `4 - Auditor - Audit an installation.mp4` | 2026-12-09 | Auditor queue → before/after, distance, similarity flag → approve / reject / element change. |
| 5 | `5 - HO - Approvals.mp4` | 2026-12-21 (≈3:24) | HO recce review approve + reject (“Reject (send back to field)”) → HO review overrule (counts as Audited) + uphold (final) → element-change apply → **Auditor team** page (workload, speed, overruled) → audit queue at `/audit` with “Assigned to” + auditor filter → HO can still approve/reject any item (credited to them). |
| 6 | `6 - Admin - Setup and options.mp4` | 2026-12-21 (≈3:44) | Login → menu (Masters · Operations · Costs · Reports) → outlets search/filter/edit → background bulk upload with progress + error report → bulk deactivate → users, role list incl. **Auditor Admin** → vendors → element types → manual tasks → settings (geo-fence on/off, radius, GPS-accuracy cap) → email reports. |
| 7 | `7 - Admin - Dashboard and analytics.mp4` | 2026-12-21 (≈2:41) | KPI tiles → drill-down + Excel (“Your Excel file is downloading”) → funnel All/App/Manual → clustered map + pin card → vendor scorecards → Recce Report: photos, PPT export, admin **cost columns** (element cost, installation cost, payment status), .xlsx, approval audit trail → analytics Export to Excel (“Your Excel report is downloading”). |
| 8 | `8 - Auditor and Vendor HO - Dashboards.mp4` | 2026-12-09 | Auditor dashboard/queue stats; Vendor HO own-fleet dashboard, map, report + PPT. |
| 9 | `9 - Auditor Admin - Team, queues and payments.mp4` | 2026-12-09 | Team snapshot → read-only queues → rate entry/submit → payments preview/generate/history → report cost columns. |

### Data prep for the 2026-12-21 takes (3, 5, 6, 7)
Run in this order on a fresh seed (all local `posm_demo`, re-runnable):
1. `node training-videos/seed-demo.mjs` + `node training-videos/verify-demo.mjs`
2. `node training-videos/scripts/v9-prep-auditor-admin.mjs` — Auditor Admin + 2 more auditors, today's decisions, one HO overrule (Team page figures).
3. `node training-videos/scripts/prep-v3-v5-v6-v7.mjs` — makes the seeded assignments look like the real flow: element-change items stay with the proposing auditor (otherwise a false red “no auditor” banner shows on Analytics/Team) and `assignedAt` = submission + 10 min (so Team speed figures are not “0 h”).
4. `node training-videos/scripts/prep-rates.mjs` — Auditor Admin enters + submits Maharashtra element rates, HO approves them, so the admin cost columns carry figures (Apex · Dangler stays DRAFT for video 9).
5. Record: `v3-field-install.mjs` (consumes one ready recce; simulates a phone GPS that reports every second at the outlet), `v5-ho-approvals.mjs <take>` (take n consumes its own fixtures), `v6-admin-setup.mjs`, `v7-admin-analytics.mjs` (read-only).

## Re-record a video
1. Start the local demo stack (DB `npm --prefix api run db:start`, then the `posm-demo-api` /
   `posm-demo-web` launch configs — production builds pointed at `posm_demo`).
2. `node training-videos/seed-demo.mjs` then `node training-videos/verify-demo.mjs` (must print ALL CHECKS PASSED).
3. `node training-videos/scripts/v<N>-*.mjs` — writes the MP4 to the output folder named in `BRIEF.md`.
   Each take consumes fresh demo records; reseed if a script reports none left.
4. Review frames with `kit/frames.mjs` before sharing. Run ONE recording at a time (laptop load).

Paths in the scripts are absolute (`C:/Users/nikun/gifsy-posm/...`); adjust if the repo lives elsewhere.
