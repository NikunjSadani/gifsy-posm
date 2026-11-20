'use client';

/**
 * Nearby — a Leaflet/OpenStreetMap map of the vendor's outlets AROUND THE REP, colour-coded (All tab)
 * by execution stage — Recce pending / In review / Installation pending / Installed, the row's
 * server-computed `stage` — centred on the device location. Tapping a pin opens the shared site sheet ("Start recce";
 * "Start installation" for a ready-to-install outlet on the Install / All tabs, matching the
 * Installation tab). The map is
 * loaded client-side only (`ssr:false`) since Leaflet needs `window`.
 *
 * DATA: ONE server-side nearby request (`fetchNearbySites`: outlets within the chosen radius, nearest
 * first, capped at 500 per tab with `truncated`) feeds ALL THREE tabs — each row carries `recceToDo` /
 * `readyToInstall`, so switching tabs never refetches. (It used to drain the whole fleet twice plus
 * every recce — ~67 sequential requests per load on a 13k-outlet tenant, which 429'd.) A refetch
 * happens only when: the radius chip changes, the rep presses locate / Retry, or the device moves
 * meaningfully from where the data was loaded (max(200 m, 25% of the radius — or, for a truncated load,
 * of the distance its nearest-N rows actually cover)) — always debounced; a superseded request is aborted and
 * its response ignored (stale-response guard).
 *
 * HONESTY: tab counts come from the server's pre-cap per-tab totals (the row cap can never make a tab
 * read 0 while its work exists — the rep's own ready/re-capture outlets are always returned); the
 * dashed ring is drawn where the CURRENT data was loaded (not where the dot has drifted to); a failed
 * refresh keeps the last good map with an error note; and the map only auto-fits on the first load or
 * an explicit locate / radius change — never after the rep has panned.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { LocateFixed, Loader2, AlertCircle, RefreshCw, Hammer } from 'lucide-react';
import { SiteSheet } from '@/components/field/site-sheet';
import {
  distanceMeters,
  fetchNearbySites,
  loadNearbyRadiusKm,
  nearbyRefetchThresholdMeters,
  saveNearbyRadiusKm,
  NEARBY_DEFAULT_RADIUS_KM,
  NEARBY_RADIUS_OPTIONS_KM,
  type LatLng,
  type NearbyRadiusKm,
  type NearbySiteResult,
  type Site,
} from '@/lib/field/sites';
import { filterNearbySites, type NearbyFilter } from '@/lib/field/nearby-filter';
import { nearbyLegend } from '@/lib/field/nearby-pins';

const NearbyMap = dynamic(() => import('@/components/field/nearby-map'), {
  ssr: false,
  loading: () => (
    <div className="h-full w-full flex items-center justify-center bg-gray-100">
      <Loader2 className="h-6 w-6 animate-spin text-[var(--brand-primary)]" />
    </div>
  ),
});

/**
 * `denied` = PERMISSION_DENIED only. `unavailable` = no fix yet for any other reason (timeout /
 * position unavailable) — retryable, and NOT "location off".
 */
type GeoState = 'locating' | 'ok' | 'denied' | 'unavailable' | 'unsupported';

// Geolocation support is a static device capability — nothing to subscribe to. The server snapshot
// assumes support so SSR and hydration agree; the client snapshot then settles the real answer.
const noopSubscribe = () => () => {};
const hasGeolocation = () => typeof navigator !== 'undefined' && !!navigator.geolocation;
const serverHasGeolocation = () => true;
// The stored radius choice — read via useSyncExternalStore so SSR renders the default and the client
// settles the remembered value without a hydration mismatch (or a setState-in-effect).
const serverRadius = (): NearbyRadiusKm => NEARBY_DEFAULT_RADIUS_KM;

/** Debounce before a nearby request fires — collapses chip taps / locate mashing into ONE request. */
const NEARBY_FETCH_DEBOUNCE_MS = 400;
/** A watch fix less accurate than this never re-anchors the data (a wild jump would refetch junk). */
const NEARBY_MAX_ANCHOR_ACCURACY_M = 500;
/** GeolocationPositionError.PERMISSION_DENIED. */
const GEO_PERMISSION_DENIED = 1;

const GEO_OPTIONS: PositionOptions = { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 };

/** The three map filters, with their segmented-control labels. */
const FILTER_OPTIONS: { key: NearbyFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'recce', label: 'Recce to do' },
  { key: 'install', label: 'Install' },
];

/** Where (and with which radius) the current data set is loaded for. `v` bumps on a forced refresh. */
interface Anchor extends LatLng {
  v: number;
}

/** The last successfully loaded set — and WHERE it was loaded (the ring is drawn there). */
interface Good {
  key: string;
  at: LatLng;
  radiusKm: number;
  data: NearbySiteResult;
}

export default function NearbyPage() {
  const [selected, setSelected] = useState<Site | null>(null);
  const [userLocation, setUserLocation] = useState<LatLng | null>(null);
  // Starts 'locating': the mount effect immediately requests a device fix. An unsupported device
  // always reads 'unsupported'.
  const geoSupported = useSyncExternalStore(noopSubscribe, hasGeolocation, serverHasGeolocation);
  const [rawGeoState, setGeoState] = useState<GeoState>('locating');
  const geoState: GeoState = geoSupported ? rawGeoState : 'unsupported';
  // Bumped when the map should fit to the loaded area: the FIRST load, or a load the rep explicitly
  // asked for (locate / radius chip). Never for a watch-driven refresh, never after the rep panned.
  const [fitNonce, setFitNonce] = useState(0);
  const fitPendingRef = useRef(false);
  const [filter, setFilter] = useState<NearbyFilter>('all');

  // Radius: the rep's pick this session, else the remembered per-device choice, else 2 km.
  const storedRadius = useSyncExternalStore(noopSubscribe, loadNearbyRadiusKm, serverRadius);
  const [pickedRadius, setPickedRadius] = useState<NearbyRadiusKm | null>(null);
  const radiusKm: NearbyRadiusKm = pickedRadius ?? storedRadius;
  const radiusRef = useRef(radiusKm);
  useEffect(() => {
    radiusRef.current = radiusKm;
  }, [radiusKm]);

  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const anchorRef = useRef<Anchor | null>(null);
  const versionRef = useRef(0);
  const [good, setGood] = useState<Good | null>(null);
  // The last good load, readable from the (mount-registered) geolocation callbacks.
  const goodRef = useRef<Good | null>(null);
  useEffect(() => {
    goodRef.current = good;
  }, [good]);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  // The request key the page currently WANTS; a response for any other key is stale and dropped.
  const wantedKeyRef = useRef<string | null>(null);

  /** Move the data anchor to `fix` (a new version → a new request key). */
  const moveAnchor = (fix: LatLng) => {
    versionRef.current += 1;
    const next = { lat: fix.lat, lng: fix.lng, v: versionRef.current };
    anchorRef.current = next;
    setAnchor(next);
  };

  /**
   * Every successful fix (mount fix, watch update, locate). The FIRST fix anchors the data (whichever
   * source lands first — the other mount source then only moves the dot unless the rep really moved,
   * so mount costs ONE load + ONE fit). An explicit locate always re-anchors (= refresh) and re-fits.
   * A later passive fix re-anchors only when it is accurate enough and moved meaningfully.
   */
  const onFix = (pos: GeolocationPosition, explicit: boolean) => {
    const fix = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    setUserLocation(fix);
    setGeoState('ok');
    const a = anchorRef.current;
    if (explicit || !a) {
      fitPendingRef.current = true;
      moveAnchor(fix);
      return;
    }
    const acc = pos.coords.accuracy;
    if (typeof acc === 'number' && acc > NEARBY_MAX_ANCHOR_ACCURACY_M) return;
    // max(200 m, 25% of the COVERED radius): a truncated / candidate-capped load only covers out to its
    // farthest nearest-N outlet, so the threshold shrinks to that (else a rep could drive off the loaded
    // area onto an empty map). Only the load for the CURRENT radius counts.
    const g = goodRef.current;
    const threshold = nearbyRefetchThresholdMeters(
      radiusRef.current,
      g && g.radiusKm === radiusRef.current ? g.data : null,
    );
    if (distanceMeters(a, fix) >= threshold) moveAnchor(fix);
  };

  /**
   * A geolocation error. Only PERMISSION_DENIED means "location off"; a timeout / unavailable once a
   * fix exists is ignored (e.g. the mount getCurrentPosition timing out after the watch already
   * delivered a fix), and before any fix it is a retryable "couldn't get your location".
   */
  const onGeoError = (err: GeolocationPositionError | null | undefined) => {
    if (err?.code === GEO_PERMISSION_DENIED) {
      setGeoState('denied');
      return;
    }
    setGeoState(anchorRef.current ? 'ok' : 'unavailable');
  };

  // Ask the device for one fix (mount = passive; locate = explicit).
  const requestFix = (explicit: boolean) => {
    navigator.geolocation.getCurrentPosition((pos) => onFix(pos, explicit), onGeoError, GEO_OPTIONS);
  };

  // Locate button: show the spinner, then request a fresh fix (→ debounced refresh + re-fit).
  const locate = () => {
    if (!geoSupported) {
      setGeoState('unsupported');
      return;
    }
    setGeoState('locating');
    requestFix(true);
  };

  // On mount: one fix, plus a position watch (where supported) so walking reps get new outlets once
  // they move meaningfully. State is only set in the geolocation callbacks (async).
  useEffect(() => {
    if (!hasGeolocation()) return;
    requestFix(false);
    const geo = navigator.geolocation;
    if (typeof geo.watchPosition !== 'function') return;
    const id = geo.watchPosition(
      (pos) => onFix(pos, false),
      // A watch error only matters when it's a real denial; timeouts are retried by the watch itself.
      (err) => {
        if (err?.code === GEO_PERMISSION_DENIED) setGeoState('denied');
      },
      GEO_OPTIONS,
    );
    return () => geo.clearWatch?.(id);
    // Mount-only: the callbacks read live values through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The request this view needs: anchor version + point + radius. Null until there is a fix.
  const requestKey = anchor ? `${anchor.v}|${anchor.lat}|${anchor.lng}|${radiusKm}` : null;

  // Debounced fetch: every key change restarts the timer, so rapid changes cost ONE request; a
  // request already in flight for a superseded key is ABORTED. State is set only in the promise
  // callback, and only for the still-wanted key (stale-response guard).
  useEffect(() => {
    wantedKeyRef.current = requestKey;
    if (!anchor || !requestKey) return;
    const key = requestKey;
    const at = { lat: anchor.lat, lng: anchor.lng };
    const r = radiusKm;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      void fetchNearbySites(at, r, { signal: ctrl.signal }).then((res) => {
        if (wantedKeyRef.current !== key) return; // superseded — drop it
        if (res.success) {
          setGood({ key, at, radiusKm: r, data: res.data });
          setFailed(null);
          if (fitPendingRef.current) {
            fitPendingRef.current = false;
            setFitNonce((n) => n + 1);
          }
        } else {
          setFailed({ key, error: res.error || 'Could not load nearby outlets.' });
        }
      });
    }, NEARBY_FETCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [requestKey, anchor, radiusKm]);

  const pickRadius = (km: NearbyRadiusKm) => {
    if (km !== radiusKm) fitPendingRef.current = true; // an explicit change → fit the new area
    setPickedRadius(km);
    saveNearbyRadiusKm(km);
  };

  // Retry after an error: same place, forced new version → one fresh request.
  const retry = () => {
    const a = anchorRef.current;
    if (a) moveAnchor(a);
  };

  // The rep panned the map: cancel any pending automatic fit (an explicit action re-arms it).
  const onUserMove = () => {
    fitPendingRef.current = false;
  };

  const settled = good?.key === requestKey || failed?.key === requestKey;
  const loading = requestKey !== null && !settled;
  // Keep showing the last good set while a refresh is in flight — or after it FAILED (no blank map).
  const lastGood = good?.data ?? null;
  const loadError = !loading && failed && failed.key === requestKey ? failed.error : null;

  const visibleSites = useMemo(
    () => (lastGood ? filterNearbySites(lastGood.sites, filter) : []),
    [lastGood, filter],
  );
  const n = visibleSites.length;
  // Per-tab totals inside the radius (server, pre-cap); fall back to the rows when absent.
  const loadedRadius = good?.radiusKm ?? radiusKm;
  const tabTotal = lastGood
    ? filter === 'recce'
      ? lastGood.counts?.recceToDo ?? n
      : filter === 'install'
        ? lastGood.counts?.readyToInstall ?? n
        : lastGood.counts?.all ?? lastGood.total
    : 0;
  const plus = lastGood?.candidatesCapped ? '+' : '';
  const within = `within ${loadedRadius} km`;
  const countLabel =
    geoState === 'unsupported'
      ? 'Location not supported on this device'
      : !anchor
        ? geoState === 'locating'
          ? 'Finding your location…'
          : geoState === 'unavailable'
            ? 'Couldn’t get your location — tap locate to try again'
            : 'Turn on location to see nearby outlets'
        : !lastGood
          ? loadError
            ? 'Couldn’t load nearby outlets'
            : 'Loading nearby outlets…'
          : filter === 'recce'
            ? `${tabTotal}${plus} ${tabTotal === 1 && !plus ? 'outlet needs' : 'outlets need'} a recce ${within}`
            : filter === 'install'
              ? `${tabTotal} ready to install ${within}`
              : `${tabTotal}${plus} ${tabTotal === 1 && !plus ? 'outlet' : 'outlets'} ${within}`;
  const cappedNote =
    lastGood && (n < tabTotal || (lastGood.candidatesCapped && filter !== 'install'))
      ? filter === 'all' && !lastGood.candidatesCapped
        ? `Showing the ${n} nearest of ${tabTotal} — pick a smaller radius or move to see others`
        : `Showing the ${n} nearest of ${tabTotal}${plus} — pick a smaller radius or move to see others`
      : null;
  // The rep's ready-to-install work NOT on this map → point to My Work (which needs no RS now).
  const outside = lastGood?.readyToInstallOutside ?? 0;
  const showOutside = !!lastGood && outside > 0 && filter !== 'recce';
  // Empty → suggest the next larger radius chip (L4).
  const nextRadius = NEARBY_RADIUS_OPTIONS_KM.find((km) => km > loadedRadius) ?? null;
  const showEmpty = !!lastGood && !loading && n === 0;

  // Clear a selection the active filter / a refresh has hidden, so the bottom sheet never lingers over
  // an outlet that is no longer on the map. Adjusted during render (guarded, so it converges).
  const selectedRow = selected ? visibleSites.find((s) => s.id === selected.id) : undefined;
  if (selected && !selectedRow) setSelected(null);
  // The selected pin is in the rep's ready-to-install set (the Install tab's flag) → install action.
  const selectedReady = selectedRow?.readyToInstall === true;

  return (
    // Fill the viewport between the sticky header and the fixed bottom nav. Uses dvh (the DYNAMIC
    // viewport) not vh, so on iOS Safari the map shrinks when the bottom toolbar shows instead of
    // running under it; the extra env(safe-area-inset-bottom) keeps the legend clear of the nav's
    // home-indicator padding. 8.25rem = header (~4.5rem) + nav (~3.75rem) so the map's bottom edge
    // meets the nav's top exactly rather than hiding a few px of tiles behind it.
    <div className="relative" style={{ height: 'calc(100dvh - 8.25rem - env(safe-area-inset-bottom))' }}>
      <NearbyMap
        sites={visibleSites}
        userLocation={userLocation}
        onSelect={setSelected}
        selectedId={selected?.id ?? null}
        recenterKey={fitNonce}
        filter={filter}
        // The ring (and the fit) = the area the shown data was LOADED for, not the drifting dot.
        ringCenter={good ? good.at : anchor ? { lat: anchor.lat, lng: anchor.lng } : null}
        radiusMeters={loadedRadius * 1000}
        onUserMove={onUserMove}
      />

      {/* Recenter / locate control (also refreshes the nearby set) */}
      <button
        onClick={locate}
        aria-label="Center on my location"
        className="absolute right-4 top-4 z-[500] h-11 w-11 rounded-2xl bg-white shadow-lg border border-gray-200 flex items-center justify-center active:scale-95 transition-transform"
      >
        {geoState === 'locating' ? (
          <Loader2 className="h-5 w-5 animate-spin text-[var(--brand-primary)]" />
        ) : (
          <LocateFixed className="h-5 w-5 text-[var(--brand-primary)]" />
        )}
      </button>

      {/* Top overlay: category filter + radius chips + the outlet count. Pinned left of the locate
          button so the 44px locate control (top-right) stays clear at 375px. */}
      <div className="absolute left-4 right-16 top-4 z-[500] space-y-2">
        {/* Segmented filter — All / Recce to do / Install. */}
        <div
          role="tablist"
          aria-label="Filter outlets"
          className="flex rounded-2xl bg-white/95 backdrop-blur shadow-lg border border-gray-100 p-1"
        >
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.key;
            return (
              <button
                key={opt.key}
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(opt.key)}
                className={`min-h-[44px] flex-1 whitespace-nowrap rounded-xl px-2 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-[var(--brand-primary)] text-white shadow-sm'
                    : 'text-gray-600 active:bg-gray-100'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {/* Radius chips — how far around the rep to load (remembered per device). 44px tap targets.
            SIX chips must fit the overlay (left-4 right-16 → 280 px at 360 px, 295 px at 375 px): each
            chip grows equally from a 44 px floor with 2 px side padding ("10 km" ≈ 34 px text + 6 px
            padding/border = 40 px < 44), gap 2 px → minimum row 6×44 + 5×2 = 274 px. Fallback if a
            larger font ever pushes past that: the row scrolls sideways (no wrap, hidden scrollbar)
            instead of clipping a chip. */}
        <div
          role="group"
          aria-label="Search radius"
          className="flex gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {NEARBY_RADIUS_OPTIONS_KM.map((km) => {
            const active = radiusKm === km;
            return (
              <button
                key={km}
                type="button"
                aria-pressed={active}
                onClick={() => pickRadius(km)}
                className={`min-h-[44px] min-w-[44px] flex-1 shrink-0 whitespace-nowrap rounded-full border px-0.5 text-xs font-semibold shadow-sm transition-colors ${
                  active
                    ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)] text-white'
                    : 'border-gray-200 bg-white/95 text-gray-700 active:bg-gray-100'
                }`}
              >
                {km} km
              </button>
            );
          })}
        </div>

        {/* Count + location status + the capped / error / elsewhere notes. */}
        <div className="inline-block bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 px-3 py-2">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-gray-800">
            {loading && lastGood && <Loader2 className="h-3 w-3 animate-spin text-gray-400" aria-hidden />}
            {countLabel}
          </p>
          {cappedNote && <p className="text-[11px] text-amber-700 mt-0.5">{cappedNote}</p>}
          {showOutside && (
            <Link href="/field/work" className="mt-0.5 block text-[11px] font-semibold text-[var(--brand-primary)] underline">
              +{outside} more ready to install farther away — see the Installation tab
            </Link>
          )}
          {loadError && lastGood && (
            <div className="mt-1 flex items-center gap-2 text-[11px] text-[var(--brand-primary)]">
              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
              <span>Couldn’t refresh — showing earlier results. {loadError}</span>
              <button type="button" onClick={retry} className="min-h-[44px] shrink-0 px-1 font-bold underline">
                Retry
              </button>
            </div>
          )}
          {geoState === 'denied' && (
            <p className="text-[11px] text-amber-600 mt-0.5">Location off — turn it on to see outlets near you</p>
          )}
        </div>

        {/* Empty result → suggest the next larger radius. */}
        {showEmpty && (
          <div className="inline-block bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 px-3 py-2 text-xs text-gray-700">
            {nextRadius ? (
              <span className="flex items-center gap-2">
                Nothing here {within}.
                <button
                  type="button"
                  onClick={() => pickRadius(nextRadius)}
                  className="min-h-[44px] font-bold text-[var(--brand-primary)] underline"
                >
                  Try {nextRadius} km
                </button>
              </span>
            ) : (
              <span>Nothing here {within} — move closer to your outlets.</span>
            )}
          </div>
        )}
      </div>

      {/* Legend — reflects the active filter so a filtered map's pins are named for their category. */}
      <div className="absolute left-4 bottom-4 z-[500] max-w-[calc(100%-2rem)] bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        {/* All = the 4 execution stages; Recce to do / Install = their single category. No
            "Selected" swatch: the open pin keeps its hue and is enlarged + brand-red-outlined instead. */}
        {nearbyLegend(filter).map((item) => (
          <span key={item.key} data-testid={`legend-${item.key}`} className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: item.color }} aria-hidden />
            {item.label}
          </span>
        ))}
      </div>

      {/* The FIRST load failed (nothing to keep showing) → an honest retry, not a blank "0 outlets"
          map. A 429 arrives here already as the api-client's friendly "Too many requests…" line. A
          failed REFRESH keeps the earlier map and shows the inline note above instead. */}
      {loadError && !lastGood && (
        <div className="absolute inset-x-4 top-1/2 z-[600] -translate-y-1/2 rounded-2xl border border-[var(--brand-primary)]/30 bg-white p-4 shadow-lg">
          <div className="flex items-start gap-2 text-sm text-gray-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" />
            <span>{loadError}</span>
          </div>
          <button
            onClick={retry}
            className="mt-3 inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2 text-sm font-bold text-white active:scale-95 transition-transform"
          >
            <RefreshCw className="h-4 w-4" />
            Retry
          </button>
        </div>
      )}

      {/* A ready-to-install pin's sheet offers "Start installation" (like the Installation tab)
          instead of "Start recce" — on the Install tab, and on All when the outlet is in the
          ready-to-install set (`readyToInstall`, the same flag the Install tab filters on). An outlet
          can be BOTH recce-to-do and ready (e.g. a rejected APP recce + an approved MANUAL one): All
          prefers install; the Recce-to-do tab always keeps "Start recce" (that tab is the recce path).
          The nearby row carries no recce id, so it goes to the per-outlet install route, which
          forwards straight to capture for one recce or shows the picker for several. */}
      <SiteSheet
        site={selected}
        onClose={() => setSelected(null)}
        action={
          selected && (filter === 'install' || (filter === 'all' && selectedReady))
            ? {
                label: 'Start installation',
                href: `/field/install/select/${encodeURIComponent(selected.id)}`,
                icon: Hammer,
              }
            : undefined
        }
      />
    </div>
  );
}
