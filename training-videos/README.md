# Training videos — recording kit

Scripts that produce the 8 role-wise training / showcase videos (MP4) for the Kwality POSM app by
driving a real browser through the app on a **LOCAL demo copy** and adding captions + callouts.

> ⚠️ **Local demo only.** Everything here talks to `localhost` (web :3000, api :4000, Postgres :5433,
> database `posm_demo`) with the local fixture password. Never point it at staging or production —
> the seed script DROPS and recreates `posm_demo`.

## What's here
| Path | Purpose |
|---|---|
| `BRIEF.md` | The spec: the 8 videos, roles, storyline, caption rules. |
| `kit/kit.mjs` (+ `kit/README.md`) | Recording kit — Playwright session, captions/callouts, ffmpeg finish to MP4. |
| `kit/frames.mjs` | Pull review frames from an MP4 (`node kit/frames.mjs <mp4> <outdir> <everySec>`). |
| `seed-demo.mjs` / `verify-demo.mjs` | (Re)build the demo database with realistic data, then sanity-check it. |
| `gen-photos.mjs`, `assets/` | Generated shop photos + Excel files used by the demo data and uploads. |
| `demo-fixtures.json` | Records the seed created (which outlets/recces each video uses). |
| `scripts/v1…v9-*.mjs` | One script per video. `probe-*.mjs` = small one-off investigation helpers. Video 9 (Auditor Admin) needs `scripts/v9-prep-auditor-admin.mjs` run first (and again before every take). |
| `out/` | Raw recordings, frames, intermediate files — **git-ignored** (≈ 850 MB). |

## Re-record a video
1. Start the local demo stack (DB `npm --prefix api run db:start`, then the `posm-demo-api` /
   `posm-demo-web` launch configs — production builds pointed at `posm_demo`).
2. `node training-videos/seed-demo.mjs` then `node training-videos/verify-demo.mjs` (must print ALL CHECKS PASSED).
3. `node training-videos/scripts/v<N>-*.mjs` — writes the MP4 to the output folder named in `BRIEF.md`.
   Each take consumes fresh demo records; reseed if a script reports none left.
4. Review frames with `kit/frames.mjs` before sharing. Run ONE recording at a time (laptop load).

Paths in the scripts are absolute (`C:/Users/nikun/gifsy-posm/...`); adjust if the repo lives elsewhere.
