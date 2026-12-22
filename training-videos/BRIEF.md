# Kwality POSM — training & showcase videos (owner request 2026-11-16)

Purpose: (a) TRAINING — each role sees exactly how to do their job in the app; (b) SHOWCASE — short
benefit callouts so the same videos sell the platform to Kwality senior management.

## Decisions already made by the owner (do not re-ask)
- Record on a LOCAL demo copy: same code as staging (`develop` @ 3d25466+), Kwality branding, a
  realistic demo dataset in a SEPARATE local database `posm_demo` (never touch `posm_dev`, staging or prod).
- Photos: GENERATED sample images (illustrative shop fronts / installed boards). No real photos.
- From the Bajaj set: NO title card; show the login only once per role (first video of that role),
  later videos start already signed in. Captions on screen; MP4 output.
- Built by several agents in parallel; Claude (orchestrator) reviews every video before the owner sees it.

## The videos (file names are final)
Output folder: `C:\Users\nikun\Downloads\Kwality training videos\`
| # | File | Role / device | Story |
|---|---|---|---|
| 1 | `1 - Field exec - Complete a recce.mp4` | VENDOR_FIELD, phone 390×844 | login → Recce to do (pick RS/beat) → open outlet (map/nearest) → capture element photos with camera (GPS-fenced) → element type + size → submit → appears in My Work as pending |
| 2 | `2 - ASM - Approve a recce.mp4` | ASM, desktop 1440×900 (or phone if ASM UI is mobile-first — check) | ASM dashboard → recce queue → open recce → photos/markup/sizes/distance → approve one; reject another with reason (rejection is FINAL for app recces) → funnel/records |
| 3 | `3 - Field exec - Installation.mp4` | VENDOR_FIELD, phone | Installation tab (no RS needed) → Nearby map with radius chips (1–50 km) + "Install" tab → ready-to-install outlet → install screen with the recce reference beside each capture → after-photo per element with camera; location already found in the background (GPS head start) so it attaches straight after the shutter → submit. Re-recorded 2026-12-21. |
| 4 | `4 - Auditor - Audit an installation.mp4` | AUDITOR, desktop | audit queue → install detail: before/after side-by-side, distance pill, similarity flag → approve one; reject one (goes to HO); change element type (goes to HO) |
| 5 | `5 - HO - Approvals.mp4` | CLIENT_ADMIN acting as HO, desktop | HO recce review (approve/reject) + install HO review (overrule an audit rejection → counts as Audited; uphold → final) + element-change approval + Auditor team page (`/admin/team`) + audit queue at `/audit` with "Assigned to" + filter; HO can still decide any item. Re-recorded 2026-12-21. |
| 6 | `6 - Admin - Setup and options.mp4` | CLIENT_ADMIN, desktop | menu (Masters · Operations · Costs · Reports), outlets (search/filter, bulk upload as BACKGROUND job with progress + report, bulk deactivate), users (roles incl. Auditor Admin), vendors, element types (catalogue with image/sizes), manual tasks, settings (geo-fence on/off, radius, GPS-accuracy cap), email reports. Re-recorded 2026-12-21. |
| 7 | `7 - Admin - Dashboard and analytics.mp4` | CLIENT_ADMIN, desktop | analytics: KPI tiles → drill-down sheet + Excel; execution funnel All/App/Manual; clustered outlet map (zoom, pin details); vendor scorecards; Recce report → PPT export, admin cost columns, .xlsx; analytics execution report Excel. Re-recorded 2026-12-21 (prep: `scripts/prep-rates.mjs` so costs show). |
| 8 | `8 - Auditor and Vendor HO - Dashboards.mp4` | AUDITOR then VENDOR_HO, desktop | auditor dashboard/queue stats; vendor HO: own-fleet-only dashboard, map, recce report & PPT for their outlets |
| 9 | `9 - Auditor Admin - Team, queues and payments.mp4` | AUDITOR_ADMIN, desktop (added 2026-12-09, multi-auditor) | Team snapshot → read-only queues → enter + submit a rate → payments preview/generate/history → report with cost columns. Prep: `scripts/v9-prep-auditor-admin.mjs` |

Verify every flow against the REAL app before scripting it (routes in `docs/ARCHITECTURE.md` §12 and
`platform/src/app/**`). If the app does something differently from the story above, follow the APP and
note it in your report — never fake a screen or state that the product does not have.

## Caption & callout style
- Captions: bottom bar, 1 short line (≤ 70 chars), plain English, present tense, what the user is doing
  ("Tap the outlet to start the recce"). Each caption stays ≥ 2.5 s; actions are slow enough to follow
  (type ~60 ms/char, pause 0.8–1.5 s after each click).
- Benefit callouts (selling points): top-right card, icon + ≤ 8-word headline + optional ≤ 12-word line,
  shown 3–4 s at the moment the feature is on screen. 2–5 per video, never covering what's being clicked.
  Must be TRUE of the product (verify in code). Approved list to draw from:
  - "GPS-verified at the outlet" — capture only inside the geo-fence (if enabled in settings; check)
  - "Camera-only, tamper-resistant photos" — no gallery uploads; exact duplicate photos blocked
  - "Before vs after, side by side" — auditor compares recce and install photos + distance
  - "Similar-photo alert" — near-identical before/after flagged for the auditor (never blocks)
  - "Two-level approval" — ASM then HO; HO can overrule an audit rejection
  - "Live outlet map" — every outlet's stage on one clustered map, 40,000+ outlets
  - "One-click PPT & Excel" — client-ready exports
  - "Bulk upload in the background" — 25,000 outlets per file with a progress bar and error report
  - "Vendor sees only their outlets" — strict data separation
  - "Nearby outlets by distance" — 1/2/5/10/25/50 km
  - "Element sizes captured on site" — dimensions/area for printing cost
  - "Full audit trail" — every decision timestamped with remarks (verify)
- Tone: confident, factual, no prices, no client names other than Kwality, no superlatives we can't prove.

## Technical conventions (shared kit in `training-videos/kit/`, built in phase 1)
- Playwright (from `platform/node_modules`), Chromium, `recordVideo` at the viewport size; caption +
  callout overlay injected via `page.addInitScript`/`evaluate` (fixed-position DOM, high z-index, pointer-
  events none); a visible cursor dot + click ripple; fake camera = `getUserMedia` override returning a
  canvas stream that draws the image chosen with `await cam.show('photo-name')`; geolocation via context
  `geolocation` + `permissions`.
- Phone videos: render the 390×844 viewport inside a clean phone frame on a 1920×1080 canvas (ffmpeg pad/
  overlay) so they look good on a laptop/projector. Desktop: 1440×900 recorded, scaled to 1920×1080.
- ffmpeg: `C:\Users\nikun\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.0.2-full_build\bin\ffmpeg.exe`
  → H.264 MP4 (yuv420p, crf 20, 30 fps, +faststart). Trim dead time at start (page loading).
- Demo stack: API on :4000 against `posm_demo`, web on :3000 — the ORCHESTRATOR starts/stops servers;
  agents never start servers themselves. Recording scripts must be re-runnable (each video resets/uses its
  own seeded records so videos don't depend on each other's run order).
- Logins: seed users at `@kwality.in`, password `Password123` (local fixtures only) — demo names should look
  real (e.g. "Rahul Patil — Field Executive, Mitra Marketing").
