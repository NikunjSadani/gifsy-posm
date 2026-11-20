/**
 * Field-app site model + helpers.
 *
 * A "site" is a retail outlet the vendor's field user may recce/install at. The backend
 * `GET /v1/sites` list is already vendor-scoped (a VENDOR_FIELD login only ever sees its own
 * fleet), so the field app just renders what it is given.
 *
 * lat/lng arrive as Prisma Decimal values, which serialise to JSON *strings* (not numbers).
 * `siteCoords()` normalises either form to numbers and returns null when a site has no
 * geotag — a site with no coordinates can't be mapped or routed to.
 */

import { api, type ApiResponse } from '@/lib/api-client';

export type SiteStatus = 'ACTIVE' | 'INACTIVE';

/** A site row as returned by `GET /v1/sites`. */
export interface Site {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  /** Decimal → serialised as a string over JSON; may also be null. */
  lat: string | number | null;
  lng: string | number | null;
  town: string | null;
  rsCode: string | null;
  /** Human RS/distributor name (alongside the RS code). */
  rsName: string | null;
  beatName: string | null;
  /** Postal pincode. */
  pincode: string | null;
  vendorId: string | null;
  asmUserId: string | null;
  /** Whether the GSB element type may be captured at this outlet. Gates the recce element picker. */
  gsbAllowed: boolean;
  status: SiteStatus;
  /**
   * On the "Recce to do" list: true when this outlet is here because its APP recce was REJECTED
   * (needs re-capture), vs an outlet that was never recced. Only set by the pendingRecce list.
   */
  hasRejectedRecce?: boolean;
  /**
   * D6: true when the APP flow at this outlet is closed (its APP recce was rejected by the ASM) —
   * "App recce rejected by ASM (final)": no APP re-capture / new APP recce; MANUAL recces are still
   * possible. Optional; when absent the recce page still resolves it via `for-site`.
   */
  asmRejectedFinal?: boolean;
}

/** The `GET /v1/sites` envelope payload (already unwrapped by the api-client). */
export interface SiteListResult {
  sites: Site[];
  total: number;
  page: number;
  limit: number;
}

/** Filters accepted by the sites list endpoint. */
export interface SiteFilters {
  name?: string;
  code?: string;
  town?: string;
  rsCode?: string;
  /**
   * Beats are matched EXACTLY by name (there is no beatId) and are OPTIONAL + MULTI — the
   * filter-first field screen. Sent as a repeated `beatNames` query param (`?beatNames=A&beatNames=B`);
   * an empty/absent array means "all beats under the RS code".
   */
  beatNames?: string[];
  /** "Recce to do": only outlets that still owe a recce (no recce yet). */
  pendingRecce?: boolean;
  page?: number;
  limit?: number;
}

/**
 * Fetch the vendor-scoped site list with optional filters. Returns the api-client
 * `ApiResponse` so callers can branch on `.success`.
 */
export function fetchSites(filters: SiteFilters = {}) {
  const params = new URLSearchParams();
  if (filters.name) params.set('name', filters.name);
  if (filters.code) params.set('code', filters.code);
  if (filters.town) params.set('town', filters.town);
  if (filters.rsCode) params.set('rsCode', filters.rsCode);
  // Beats are optional + multi: each selected beat becomes a repeated `beatNames` param.
  for (const b of filters.beatNames ?? []) params.append('beatNames', b);
  if (filters.pendingRecce) params.set('pendingRecce', 'true');
  params.set('page', String(filters.page ?? 1));
  params.set('limit', String(filters.limit ?? 200));
  const qs = params.toString();
  return api.get<SiteListResult>(`/api/sites?${qs}`);
}

/** Page size used when draining every matching outlet (the backend list cap — `limit` max 200). */
export const SITES_PAGE_SIZE = 200;

/**
 * Most pages {@link fetchAllSites} will drain (= 5,000 outlets). An RS/Beat-filtered set is far
 * below this; the cap stops a mis-filtered call from firing dozens of sequential requests (the
 * storm that 429'd the Nearby map on a 13k-outlet tenant) — it errors instead, asking to narrow.
 */
export const FETCH_ALL_MAX_PAGES = 25;

/**
 * Fetch EVERY matching outlet across pages, not just the first window.
 *
 * A client-side global sort (e.g. nearest-first by distance from the device) is only correct
 * when the field app holds the FULL matching set — a single `fetchSites` page would sort just
 * that window and silently mis-rank an RS/Beat with more than {@link SITES_PAGE_SIZE} outlets.
 * This drains the paginated endpoint (page 1..n) until the server reports no more rows, then
 * returns the merged list. A failure on any page short-circuits to that page's error so the
 * caller surfaces it rather than sorting a partial set. (`page`/`limit` on the incoming filters
 * are ignored — this owns pagination.)
 *
 * `rsCode` is REQUIRED (type-level): draining the whole unfiltered fleet is exactly the request
 * storm this must never do — a map of "outlets around me" uses {@link fetchNearbySites} instead.
 * Bounded at {@link FETCH_ALL_MAX_PAGES} pages.
 */
export async function fetchAllSites(
  filters: Omit<SiteFilters, 'page' | 'limit' | 'rsCode'> & { rsCode: string },
): Promise<ApiResponse<{ sites: Site[]; total: number }>> {
  const all: Site[] = [];
  let page = 1;
  // Hard cap on iterations so a misbehaving/looping backend — or a huge set — can never storm.
  for (let guard = 0; guard < FETCH_ALL_MAX_PAGES; guard += 1) {
    const res = await fetchSites({ ...filters, page, limit: SITES_PAGE_SIZE });
    if (!res.success) return res;
    const batch = res.data.sites ?? [];
    all.push(...batch);
    // Exhausted = a short/empty page. This is the RELIABLE signal; we do NOT stop on
    // `all.length >= total`, because an under-reported `total` would silently drop later pages.
    if (batch.length < SITES_PAGE_SIZE) {
      return { success: true, data: { sites: all, total: res.data.total ?? all.length } };
    }
    page += 1;
  }
  // Cap hit before a short page — surface an error rather than returning a partial set as "complete"
  // (which would be globally sorted as if it were the whole fleet).
  return { success: false, error: 'Too many outlets to load at once — narrow the RS/Beat filter and try again.' };
}

// ── Nearby (the field Nearby map) ─────────────────────────────────────────────

/** Radius choices on the Nearby map (km) — the chips. */
export const NEARBY_RADIUS_OPTIONS_KM = [1, 2, 5, 10, 25, 50] as const;
export type NearbyRadiusKm = (typeof NEARBY_RADIUS_OPTIONS_KM)[number];
/** Default radius (owner 2026-11-15) — also the API's default. */
export const NEARBY_DEFAULT_RADIUS_KM: NearbyRadiusKm = 2;
const NEARBY_RADIUS_STORAGE_KEY = 'posm.nearby.radiusKm';

/** The rep's last radius choice on this device (falls back to the default; storage may be blocked). */
export function loadNearbyRadiusKm(): NearbyRadiusKm {
  try {
    const raw = Number(window.localStorage.getItem(NEARBY_RADIUS_STORAGE_KEY));
    return (NEARBY_RADIUS_OPTIONS_KM as readonly number[]).includes(raw) ? (raw as NearbyRadiusKm) : NEARBY_DEFAULT_RADIUS_KM;
  } catch {
    return NEARBY_DEFAULT_RADIUS_KM;
  }
}

/** Remember the radius choice on this device (best-effort; a blocked storage is ignored). */
export function saveNearbyRadiusKm(km: NearbyRadiusKm): void {
  try {
    window.localStorage.setItem(NEARBY_RADIUS_STORAGE_KEY, String(km));
  } catch {
    /* private mode / blocked storage — the choice just isn't remembered */
  }
}

/** A nearby row: a Site + its distance and the work flags the map's tabs filter on. */
export interface NearbySite extends Site {
  /** Metres from the query point (server haversine, rounded). */
  distanceMeters: number;
  /** Still owes an app recce (the /field/sites "Recce to do" rule). */
  recceToDo: boolean;
  /** The rep's own recce here is ASM + HO approved and not installed (My Work "Ready to install"). */
  readyToInstall: boolean;
  /**
   * The outlet's execution stage (All-tab pin colour), computed server-side over every recce at the
   * outlet (outstanding work first: Installation pending > In review > Installed > Recce pending) —
   * see api `sites/nearby-stage.ts`.
   */
  stage: NearbyStage;
}

/**
 * Nearby All-tab execution stage:
 *  - RECCE_PENDING        — no recce yet, or every recce rejected (re-capture / ASM-final / HO-rejected manual);
 *  - IN_REVIEW            — a recce awaits the ASM or Head Office;
 *  - INSTALLATION_PENDING — a recce is ASM + HO approved, not installed yet;
 *  - INSTALLED            — an installation exists (any audit state).
 */
export type NearbyStage = 'RECCE_PENDING' | 'IN_REVIEW' | 'INSTALLATION_PENDING' | 'INSTALLED';

/** Per-tab totals inside the radius, computed server-side BEFORE the row cap. */
export interface NearbyCounts {
  all: number;
  recceToDo: number;
  readyToInstall: number;
}

/** `GET /v1/sites?near=…` payload. */
export interface NearbySiteResult {
  /**
   * Nearest `limit` outlets overall ∪ nearest `limit` "Recce to do" ∪ ALL the rep's own ready-to-install
   * / re-capture outlets inside the radius — nearest first.
   */
  sites: NearbySite[];
  /** Outlets inside the radius (may exceed `sites.length` when truncated). */
  total: number;
  /** True when a tab shows fewer outlets than its count, or the server's candidate cap was hit. */
  truncated: boolean;
  radiusKm: number;
  limit: number;
  /** Per-tab totals (pre-cap). Optional so an older API payload still renders. */
  counts?: NearbyCounts;
  /** The rep's ready-to-install outlets NOT on this map (beyond the radius or without a geotag). */
  readyToInstallOutside?: number;
  /** The server hit its candidate-row cap — the counts are lower bounds. */
  candidatesCapped?: boolean;
}

/** The device must move at least this far (or 25% of the covered radius, if larger) to refetch. */
export const NEARBY_REFETCH_MIN_MOVE_M = 200;

/**
 * How far (metres) the rep must move from where the nearby data was loaded before it is refetched:
 * max(200 m, 25% of the COVERED radius).
 *
 * The covered radius is normally the whole requested circle. But a TRUNCATED / candidate-capped load
 * (e.g. the nearest 500 of a dense 50 km ring, all within 4 km) only covers out to its farthest
 * reliably-loaded outlet — using 25% of 50 km there would let a rep drive 12 km off the loaded area onto
 * an empty map with no refresh. So for such a load the coverage is the distance of the `limit`-th
 * nearest row (= the farthest of the server's "nearest N overall" — the union's extra recce-to-do /
 * own-work rows can lie much farther and must not stretch it), or the farthest row when fewer came back.
 * `loaded` must be the data loaded for THIS radius; pass null otherwise (the requested circle is used).
 */
export function nearbyRefetchThresholdMeters(
  radiusKm: number,
  loaded: Pick<NearbySiteResult, 'sites' | 'truncated' | 'candidatesCapped' | 'limit'> | null,
): number {
  let coverage = radiusKm * 1000;
  if (loaded && (loaded.truncated || loaded.candidatesCapped)) {
    const dists = loaded.sites
      .map((s) => s.distanceMeters)
      .filter((d) => Number.isFinite(d))
      .sort((a, b) => a - b);
    const k = loaded.limit > 0 ? Math.min(loaded.limit, dists.length) : dists.length;
    const covered = k > 0 ? dists[k - 1] : 0;
    coverage = Math.min(coverage, covered);
  }
  return Math.max(NEARBY_REFETCH_MIN_MOVE_M, coverage * 0.25);
}

/**
 * ONE request: the caller's (vendor-scoped) outlets within `radiusKm` of `at`, nearest first, capped
 * server-side (500 per tab) with `truncated`. Replaces draining the whole fleet for the Nearby map.
 * `signal` aborts a superseded request.
 */
export function fetchNearbySites(at: LatLng, radiusKm: number, opts?: { signal?: AbortSignal }) {
  const params = new URLSearchParams();
  // 6 decimals ≈ 0.1 m — plenty, and keeps the URL short / cache-friendly.
  params.set('near', `${at.lat.toFixed(6)},${at.lng.toFixed(6)}`);
  params.set('radiusKm', String(radiusKm));
  return api.get<NearbySiteResult>(`/api/sites?${params.toString()}`, opts);
}

/**
 * Fetch ONE vendor-scoped outlet by id (`GET /v1/sites/:id`). Authoritative per-outlet read —
 * used by the recce page to resolve an outlet's `gsbAllowed` gate for the exact `siteId` instead
 * of scanning the capped list (which could miss an outlet beyond the window for a large fleet).
 * Scoped server-side to the caller's vendor/tenant: a 404 means "not your outlet". Returns the
 * api-client `ApiResponse` so callers branch on `.success`.
 */
export function fetchSite(id: string) {
  return api.get<Site>(`/api/sites/${encodeURIComponent(id)}`);
}

/**
 * One outlet matched by `GET /v1/sites/lookup?outletId=…` (the warn-and-prefill contract). Note
 * `address` is carried here (the list `Site` has no address) because the manual-recce form
 * prefills it read-only when an entered Outlet ID already exists.
 */
export interface SiteLookupMatch {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  /** Optional on the type so an older API payload (no field) still parses; prefill treats absent as blank. */
  pincode?: string | null;
  beatName?: string | null;
  /** Whether the GSB element type may be captured at the matched (attached) outlet. */
  gsbAllowed: boolean;
}

/** `GET /v1/sites/lookup` payload — `exists` plus the matched outlet when found. */
export interface SiteLookupResult {
  exists: boolean;
  site?: SiteLookupMatch;
}

/**
 * Look up an outlet by its Outlet ID (= `Site.code`). Drives the manual-recce warn-and-prefill
 * UX (D6): a hit means the recce attaches to that existing outlet. Scoped server-side to the
 * caller's tenant/fleet. Returns the api-client `ApiResponse` so callers branch on `.success`.
 */
export function lookupSiteByOutletId(outletId: string) {
  return api.get<SiteLookupResult>(`/api/sites/lookup?outletId=${encodeURIComponent(outletId)}`);
}

/** One RS/distributor option — the code plus its (optional) human name, for labeled display. */
export interface RsCodeOption {
  code: string;
  name: string | null;
}

/**
 * Distinct, sorted RS codes available to this vendor login (for the filter-first screen's
 * first dropdown). Each carries the RS code and its human name so the dropdown can show — and
 * search by — both. Vendor-scoped server-side.
 */
export function fetchRsCodes() {
  return api.get<{ rsCodes: RsCodeOption[] }>('/api/sites/filter-options/rs-codes');
}

/**
 * Distinct, sorted beat names under a given RS code (the filter screen's second dropdown).
 * Beats have no id — they are matched by name — so this returns plain strings.
 */
export function fetchBeats(rsCode: string) {
  return api.get<{ beats: string[] }>(
    `/api/sites/filter-options/beats?rsCode=${encodeURIComponent(rsCode)}`,
  );
}

/** Normalise a site's lat/lng to numbers, or null when it has no (valid) geotag. */
export function siteCoords(site: Pick<Site, 'lat' | 'lng'>): { lat: number; lng: number } | null {
  if (site.lat == null || site.lng == null) return null;
  const lat = typeof site.lat === 'number' ? site.lat : Number(site.lat);
  const lng = typeof site.lng === 'number' ? site.lng : Number(site.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

/** A free Google Maps directions deep-link to a site's geotag (no API key required). */
export function directionsUrl(site: Pick<Site, 'lat' | 'lng'>): string | null {
  const c = siteCoords(site);
  if (!c) return null;
  return `https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lng}`;
}

/**
 * Pin/legend colours for the Nearby-map category filters. Shared by the map markers AND the page
 * legend so a filtered map and its legend never drift. "Recce to do" borrows the amber the My Work
 * screen uses for a pending/awaiting state; "Ready to install" borrows its ready-green.
 */
export const RECCE_TODO_PIN_COLOR = '#d97706'; /* amber — outlet still owes a recce */
export const READY_INSTALL_PIN_COLOR = '#16a34a'; /* green — HO-approved recce, ready to install */

/** A bare geographic coordinate (device fix or outlet geotag). */
export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Great-circle distance in metres between two coordinates (haversine). Pure — unit-tested.
 * Used to rank outlet lists by proximity to the device's current location.
 */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Human-friendly distance — "1.2 km" at 1000 m and above, "350 m" below. Pure — unit-tested. */
export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

/** How a field outlet list is ordered: nearest-first by distance, or A–Z by name. */
export type FieldSortMode = 'nearest' | 'name';

/** An item annotated with its distance from the device (null when it can't be ranked). */
export interface Ranked<T> {
  item: T;
  /** Metres from the device fix, or null when there is no fix or the item has no geotag. */
  distanceMeters: number | null;
}

/**
 * Order an outlet list for the field screens, annotating each item with its distance from the
 * device. Pure — unit-tested. Reused by BOTH the recce-to-do and installation lists.
 *
 * - Every item is tagged with `distanceMeters` whenever a `fix` is known AND `coordsOf` resolves
 *   the item's geotag — so a distance chip can render regardless of the chosen sort.
 * - `mode: 'nearest'` sorts nearest-first. Items that can't be ranked (no geotag, or no fix at
 *   all) sink to the END, keeping their original relative order (stable). With NO fix, every
 *   item is unrankable, so the list is returned in its ORIGINAL order untouched — the honest
 *   fallback when location is denied/unavailable (never reorders, never empties the list).
 * - `mode: 'name'` sorts A–Z by `nameOf` (case-insensitive), independent of any fix.
 */
export function rankByDistance<T>(
  items: T[],
  fix: LatLng | null,
  coordsOf: (item: T) => LatLng | null,
  nameOf: (item: T) => string,
  mode: FieldSortMode,
): Ranked<T>[] {
  const annotated: Ranked<T>[] = items.map((item) => {
    const c = coordsOf(item);
    return { item, distanceMeters: fix && c ? distanceMeters(fix, c) : null };
  });

  if (mode === 'name') {
    return [...annotated].sort((x, y) =>
      nameOf(x.item).localeCompare(nameOf(y.item), undefined, { sensitivity: 'base' }),
    );
  }

  // Nearest-first; unrankable items (null distance) always last, original order preserved among
  // equals (Array.prototype.sort is stable). With no fix, all are null → list returned as-is.
  return [...annotated].sort((x, y) => {
    if (x.distanceMeters == null && y.distanceMeters == null) return 0;
    if (x.distanceMeters == null) return 1;
    if (y.distanceMeters == null) return -1;
    return x.distanceMeters - y.distanceMeters;
  });
}
