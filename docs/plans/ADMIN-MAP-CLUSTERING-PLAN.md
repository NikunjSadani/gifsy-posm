# Admin / vendor-HO "Outlet execution map" — clustering at 13k–50k outlets

**Status:** BUILT 2026-11-15 (owner go same day), uncommitted → staging after owner OK. Gates green; local
runtime at 40,069 outlets: API 0.3 s / 1.95 MB, vendor-HO fleet-only (20,066), drill-in card works; clusters
radius raised 60 → 100 px after bubbles overlapped. Owner decision folded in: HO-overruled installs count as
AUDITED everywhere (`api/src/common/install-outcome.ts`). Current design is in `docs/ARCHITECTURE.md`.

## Today (verified in code)
- Screens: `/admin/analytics` and `/vendor` render `GeoMap` (`platform/src/components/analytics/GeoMap.tsx` →
  `GeoMapInner`, react-leaflet 5 / leaflet 1.9), fed by `GET /v1/analytics/geo?stage=recce|install`
  (`api/src/analytics/analytics.service.ts:608-674`).
- One request, but the API loads up to **5,001 sites ordered by outlet code** (`take: GEO_CAP+1`,
  `orderBy: code`) with **all their recces and installs**, then folds each outlet's "furthest stage"
  (`siteFunnelStage`) in JS to colour the pin. Above 5,000 the map shows only the **first 5,000 codes
  alphabetically** + the notice "Showing the first 5,000 outlets — refine filters to see the rest".
- Kwality is ~13k outlets (→ 40k planned): the map is **unrepresentative** (whole towns can look empty), and
  lifting the cap as-is would load 40k sites × their recces/installs per page view (heavy on the 1 GiB API)
  and draw 40k DOM markers (browser freezes).
- Clicking a pin calls `onSelect(point)` (drill-in) — needs the outlet's id.

## Proposed design (recommended)
1. **Stage per outlet computed in SQL** — one aggregate query per scope: for each site, booleans/maxima over
   its recces and installs (`bool_or(...)`) that encode exactly the `siteFunnelStage` ladder, mapped to the
   6 map stages. No per-outlet recce/install rows are shipped to the API process. Parity test: the SQL stage
   equals `siteFunnelStage` for every fixture combination (app/manual, ASM/HO approved/rejected, re-capture,
   install/audit states).
2. **Compact, uncapped (up to 50k) point payload** — `[siteId, lat, lng, stageIndex]` per outlet (names/codes
   are fetched on click, not shipped for every outlet). ~40k outlets ≈ 1.6 MB JSON, ~400 KB gzipped, one request.
   Same tenant / vendor-fleet / ASM scoping as today. `truncated` only past 50k (with an honest notice).
3. **Browser clustering with `supercluster`** (new small dependency, ~10 KB): zoomed out → numbered bubbles
   (e.g. "1,240") drawn as a **donut showing the stage mix** (so coverage gaps stay visible); tapping a bubble
   zooms in; at street level → individual coloured pins exactly as today. Smooth pan/zoom, no extra requests.
4. **Pin click** → small request for that outlet's name/code/town/status, then the existing drill-in.
5. Legend, stage toggle (Recce / Install), loading/empty/error states unchanged.

### Alternative (if outlets will go far beyond 50k)
Server-side grid clustering per viewport/zoom (the API returns cluster counts for the visible area; individual
points only when zoomed in). Scales without limit but needs a request on every pan/zoom and is more complex.
Not needed at 13k–40k.

## Verification
SQL-vs-JS stage parity tests; seed 40k outlets locally → measure API time/memory and browser render
(target: API < 2 s and < 200 MB extra; map interactive in < 1 s after data); admin + vendor HO real logins
(vendor sees only its fleet); drill-in from a pin; independent audit + UI/UX lane; staging check.

## Effort
~1.5–2 days incl. tests, audit and staging verification.
