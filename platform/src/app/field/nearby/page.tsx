'use client';

/**
 * Nearby — a Leaflet/OpenStreetMap map of the vendor's geotagged sites, colour-coded by
 * status, centred on the device location. Tapping a pin opens the shared site sheet. The map
 * is loaded client-side only (`ssr:false`) since Leaflet needs `window`.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { LocateFixed, Loader2, AlertCircle, RefreshCw } from 'lucide-react';
import { SiteSheet } from '@/components/field/site-sheet';
import {
  fetchAllSites,
  siteCoords,
  RECCE_TODO_PIN_COLOR,
  READY_INSTALL_PIN_COLOR,
  type Site,
} from '@/lib/field/sites';
import { fetchAllMyRecces } from '@/lib/field/recce-api';
import { filterNearbySites, readyToInstallSiteIds, type NearbyFilter } from '@/lib/field/nearby-filter';

const NearbyMap = dynamic(() => import('@/components/field/nearby-map'), {
  ssr: false,
  loading: () => (
    <div className="h-full w-full flex items-center justify-center bg-gray-100">
      <Loader2 className="h-6 w-6 animate-spin text-[var(--brand-primary)]" />
    </div>
  ),
});

type GeoState = 'locating' | 'ok' | 'denied' | 'unsupported';

// Geolocation support is a static device capability — nothing to subscribe to. The server snapshot
// assumes support so SSR and hydration agree; the client snapshot then settles the real answer.
const noopSubscribe = () => () => {};
const hasGeolocation = () => typeof navigator !== 'undefined' && !!navigator.geolocation;
const serverHasGeolocation = () => true;

/** The three map filters, with their segmented-control labels. */
const FILTER_OPTIONS: { key: NearbyFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'recce', label: 'Recce to do' },
  { key: 'install', label: 'Install' },
];

/** Stable empty id set — a not-yet-loaded/failed work set resolves to this (keeps the memo stable). */
const EMPTY_IDS: ReadonlySet<string> = new Set();

export default function NearbyPage() {
  const [sites, setSites] = useState<Site[]>([]);
  const [selected, setSelected] = useState<Site | null>(null);
  const [userLocation, setUserLocation] = useState<{ lat: number; lng: number } | null>(null);
  // Starts 'locating': the mount effect immediately requests a device fix (previously it flipped
  // 'idle'→'locating' from inside that effect). An unsupported device always reads 'unsupported'.
  const geoSupported = useSyncExternalStore(noopSubscribe, hasGeolocation, serverHasGeolocation);
  const [rawGeoState, setGeoState] = useState<GeoState>('locating');
  const geoState: GeoState = geoSupported ? rawGeoState : 'unsupported';
  // Bumped on each successful fix so the map recentres on a fresh locate, but not on a plain
  // re-render (e.g. selecting a pin), which would otherwise yank the map back.
  const [fixNonce, setFixNonce] = useState(0);
  // The active category filter + the two work sets it draws on (site ids). A set is null until its
  // fetch SUCCEEDS — so a failed load reads as "couldn't load", never a silent "0 need a recce".
  const [filter, setFilter] = useState<NearbyFilter>('all');
  const [recceToDoIds, setRecceToDoIds] = useState<ReadonlySet<string> | null>(null);
  const [installIds, setInstallIds] = useState<ReadonlySet<string> | null>(null);
  const [loading, setLoading] = useState(true);
  const [baseError, setBaseError] = useState<string | null>(null);

  // The Nearby map is INTENTIONALLY fleet-wide — it is NOT gated by the per-device RS/Beat filter the
  // way /field/sites + /field/work are, so these sets use the SAME classification as those screens but
  // across the whole fleet (membership/counts will therefore differ from those beat-scoped screens).
  // All pages are drained (not a single 200 window) so no outlet is silently cut and the work-status
  // sets can't be bounded by the base page size.
  // Fetch only — state is set in the `.then` callback (asynchronously). The first load relies on
  // `loading` starting true; Retry goes through load() below.
  const fetchAll = useCallback(
    () =>
      Promise.all([
        fetchAllSites({}),
        fetchAllSites({ pendingRecce: true }),
        fetchAllMyRecces(),
      ]).then(([baseRes, recceRes, installRes]) => {
        if (baseRes.success) setSites(baseRes.data.sites);
        else setBaseError(baseRes.error || 'Could not load your outlets.');
        setRecceToDoIds(recceRes.success ? new Set(recceRes.data.sites.map((s) => s.id)) : null);
        setInstallIds(installRes.success ? readyToInstallSiteIds(installRes.data.recces) : null);
        setLoading(false);
      }),
    [],
  );

  // Event-driven reload (Retry): spinner + clear the error, then refetch.
  const load = () => {
    setLoading(true);
    setBaseError(null);
    return fetchAll();
  };

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  // Ask the device for a fix. State is only set in the geolocation callbacks (asynchronously).
  const requestFix = () => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setFixNonce((n) => n + 1);
        setGeoState('ok');
      },
      () => setGeoState('denied'),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  };

  // Locate button: show the spinner, then request a fresh fix.
  const locate = () => {
    if (!geoSupported) {
      setGeoState('unsupported');
      return;
    }
    setGeoState('locating');
    requestFix();
  };

  // Attempt a device fix on first mount (`geoState` starts as 'locating' for exactly this request;
  // an unsupported device is derived into 'unsupported' below).
  useEffect(() => {
    if (hasGeolocation()) requestFix();
  }, []);

  // The active filter's set failed to load (null) → flag it honestly instead of pretending it's empty.
  const activeSetFailed =
    (filter === 'recce' && recceToDoIds === null) || (filter === 'install' && installIds === null);

  // The sites actually plotted for the active filter (All = every site; otherwise the matching set).
  // A not-yet-loaded/failed set resolves to empty here; the count line flags the failure separately.
  const visibleSites = useMemo(
    () => filterNearbySites(sites, filter, recceToDoIds ?? EMPTY_IDS, installIds ?? EMPTY_IDS),
    [sites, filter, recceToDoIds, installIds],
  );
  const geoTaggedCount = useMemo(() => visibleSites.filter((s) => siteCoords(s)).length, [visibleSites]);
  // The count line reads honestly per filter — and says so when that set couldn't load.
  const countLabel = activeSetFailed
    ? 'Couldn’t load — tap to retry'
    : filter === 'recce'
      ? `${geoTaggedCount} ${geoTaggedCount === 1 ? 'outlet needs' : 'outlets need'} a recce`
      : filter === 'install'
        ? `${geoTaggedCount} ready to install`
        : `${geoTaggedCount} outlets on map`;

  // Clear a selection the active filter has hidden, so the bottom sheet never lingers over an outlet
  // that is no longer on the (filtered) map. Adjusted during render (guarded, so it converges).
  if (selected && !visibleSites.some((s) => s.id === selected.id)) setSelected(null);

  return (
    // Fill the viewport between the sticky header and the fixed bottom nav. Uses dvh (the DYNAMIC
    // viewport) not vh, so on iOS Safari the map shrinks when the bottom toolbar shows instead of
    // running under it; the extra env(safe-area-inset-bottom) keeps the legend clear of the nav's
    // home-indicator padding. 8.25rem = header (~4.5rem) + nav (~3.75rem) so the map's bottom edge
    // meets the nav's top exactly rather than hiding a few px of tiles behind it.
    <div className="relative" style={{ height: 'calc(100dvh - 8.25rem - env(safe-area-inset-bottom))' }}>
      <NearbyMap sites={visibleSites} userLocation={userLocation} onSelect={setSelected} selectedId={selected?.id ?? null} recenterKey={fixNonce} filter={filter} />

      {/* Recenter / locate control */}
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

      {/* Top overlay: category filter + the outlet count. Pinned left of the locate button so the
          44px locate control (top-right) stays clear at 375px. */}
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
                className={`flex-1 whitespace-nowrap rounded-xl px-2 py-1.5 text-xs font-semibold transition-colors ${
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

        {/* Count + location status. When the active filter's set failed to load, the whole chip is a
            retry button (honest unhappy path — never a silent "0"). */}
        {activeSetFailed ? (
          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-amber-200 px-3 py-2 active:scale-95 transition-transform"
          >
            <RefreshCw className="h-3.5 w-3.5 text-amber-600" />
            <span className="text-xs font-semibold text-amber-700">{countLabel}</span>
          </button>
        ) : (
          <div className="inline-block bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 px-3 py-2">
            <p className="text-xs font-semibold text-gray-800">{countLabel}</p>
            {geoState === 'denied' && (
              <p className="text-[11px] text-amber-600 mt-0.5">Location off — showing outlets only</p>
            )}
            {geoState === 'unsupported' && (
              <p className="text-[11px] text-amber-600 mt-0.5">Location not supported on this device</p>
            )}
          </div>
        )}
      </div>

      {/* Legend — reflects the active filter so a filtered map's pins are named for their category. */}
      <div className="absolute left-4 bottom-4 z-[500] max-w-[calc(100%-2rem)] bg-white/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        {filter === 'all' && (
          <>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#16a34a' }} />
              Active
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#9ca3af' }} />
              Inactive
            </span>
          </>
        )}
        {filter === 'recce' && (
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: RECCE_TODO_PIN_COLOR }} />
            Recce to do
          </span>
        )}
        {filter === 'install' && (
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: READY_INSTALL_PIN_COLOR }} />
            Ready to install
          </span>
        )}
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#E3000F' }} />
          Selected
        </span>
      </div>

      {/* Base-outlets load failed → the map can't show pins; offer an honest retry (not a blank map). */}
      {baseError && !loading && (
        <div className="absolute inset-x-4 top-1/2 z-[600] -translate-y-1/2 rounded-2xl border border-[var(--brand-primary)]/30 bg-white p-4 shadow-lg">
          <div className="flex items-start gap-2 text-sm text-gray-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" />
            <span>{baseError}</span>
          </div>
          <button
            onClick={() => void load()}
            className="mt-3 inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2 text-sm font-bold text-white active:scale-95 transition-transform"
          >
            <RefreshCw className="h-4 w-4" />
            Retry
          </button>
        </div>
      )}

      <SiteSheet site={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
