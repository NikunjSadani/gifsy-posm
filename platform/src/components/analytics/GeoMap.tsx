'use client';

/**
 * SSR-safe geo execution-map card. The Leaflet map (`GeoMapInner`) is loaded via `next/dynamic`
 * with `ssr:false` — Leaflet touches `window` at import, so it must never render on the
 * server or the build breaks. This wrapper owns the stage filter, the legend, the loading /
 * empty / error states (a failed geo call never blanks the dashboard), the honest "capped"
 * notice, and the tapped-outlet details card.
 *
 * The geo payload is compact (id + position + stage only), so tapping a pin fetches that outlet's
 * name / code / town / vendor / status (`fetchGeoSite`) and shows it here; once loaded, the
 * optional `onSelect` drill-in receives the details.
 */

import { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Loader2, AlertTriangle, MapPinOff, X } from 'lucide-react';
import { OutletCode } from '@/components/ui/outlet-code';
import {
  STAGE_ORDER,
  STAGE_COLORS,
  STAGE_LABELS,
  fetchGeoSite,
  geoTruncationNote,
  stageColor,
  type GeoPoint,
  type GeoSelection,
  type GeoSiteDetail,
  type AnalyticsStage,
} from '@/lib/analytics/api';

const GeoMapInner = dynamic(() => import('./GeoMapInner'), {
  ssr: false,
  loading: () => (
    <div className="h-full w-full flex items-center justify-center bg-gray-100">
      <Loader2 className="h-6 w-6 animate-spin text-[var(--brand-primary)]" />
    </div>
  ),
});

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 border-t border-gray-100 bg-gray-50/60">
      {STAGE_ORDER.map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5 text-xs text-gray-600">
          <span className="h-2.5 w-2.5 rounded-full border border-white shadow-sm" style={{ backgroundColor: STAGE_COLORS[s] }} />
          {STAGE_LABELS[s]}
        </span>
      ))}
    </div>
  );
}

/** The tapped outlet + its details request, bound to the data set it was tapped in. */
interface Selection {
  points: GeoPoint[];
  point: GeoPoint;
  loading: boolean;
  error: string | null;
  detail: GeoSiteDetail | null;
}

function SiteDetailsCard({
  sel,
  onClose,
  onRetry,
}: {
  sel: Selection;
  onClose: () => void;
  onRetry: () => void;
}) {
  const d = sel.detail;
  const stage = d?.furthestStage ?? sel.point.furthestStage;
  return (
    <div
      role="region"
      aria-label="Outlet details"
      aria-live="polite"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      className="absolute left-3 right-3 bottom-3 z-10 sm:right-auto sm:w-80 rounded-xl border border-gray-200 bg-white shadow-lg p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {sel.loading ? (
            <p className="flex items-center gap-2 text-sm text-gray-600">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--brand-primary)]" /> Loading outlet…
            </p>
          ) : sel.error ? (
            <div>
              <p className="text-sm font-medium text-gray-800">Couldn&apos;t load this outlet</p>
              <p className="text-xs text-gray-500 mt-0.5">{sel.error}</p>
              <button onClick={onRetry} className="mt-1.5 text-xs font-medium text-[var(--brand-primary)] hover:underline">
                Try again
              </button>
            </div>
          ) : d ? (
            <div>
              <p className="text-sm font-semibold text-gray-900 truncate">{d.name}</p>
              <p className="text-xs text-gray-500 truncate">
                <OutletCode code={d.code} />
                {d.town ? ` · ${d.town}` : ''}
              </p>
              {d.vendorName && <p className="text-xs text-gray-500 truncate">Vendor: {d.vendorName}</p>}
            </div>
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 text-gray-700 px-2 py-0.5 text-[11px] font-medium">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: stageColor(stage) }} />
              {STAGE_LABELS[stage] ?? stage}
            </span>
            {d?.latestStatusLabel && (
              <span className="inline-flex items-center rounded-full bg-gray-100 text-gray-700 px-2 py-0.5 text-[11px] font-medium">
                {d.latestStatusLabel}
              </span>
            )}
          </div>
        </div>
        <button
          onClick={onClose}
          aria-label="Close outlet details"
          className="shrink-0 -m-1 rounded-lg p-2 text-gray-500 hover:bg-gray-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export function GeoMap({
  points,
  total,
  stage,
  onStageChange,
  loading,
  error,
  onRetry,
  onSelect,
  truncated,
  title = 'Outlet execution map',
}: {
  points: GeoPoint[] | null;
  /** Outlets in scope server-side (drives the capped notice). Defaults to `points.length`. */
  total?: number;
  stage: AnalyticsStage;
  onStageChange?: (stage: AnalyticsStage) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Drill-in for a tapped outlet — called once its details have loaded. */
  onSelect?: (site: GeoSelection) => void;
  /** Backend flagged the point set as capped (GEO_POINT_CAP) — show an honest notice. */
  truncated?: boolean;
  title?: string;
}) {
  const plottable = points ?? [];
  const note = geoTruncationNote(plottable.length, total ?? plottable.length, truncated);

  // A selection belongs to the data set it was made in: a stage toggle / refresh (new `points`)
  // hides it without a state reset, and the request generation drops any late response for it.
  const [selection, setSelection] = useState<Selection | null>(null);
  const sel = selection && selection.points === points ? selection : null;
  const reqGen = useRef(0);
  useEffect(() => {
    reqGen.current += 1;
  }, [points]);

  const loadDetails = (point: GeoPoint) => {
    if (!points) return;
    const gen = ++reqGen.current;
    const forPoints = points;
    setSelection({ points: forPoints, point, loading: true, error: null, detail: null });
    void fetchGeoSite(point.siteId).then((res) => {
      if (gen !== reqGen.current) return; // superseded by a newer tap / data set
      if (res.success) {
        setSelection({ points: forPoints, point, loading: false, error: null, detail: res.data });
        onSelect?.({ ...res.data, lat: point.lat, lng: point.lng });
      } else {
        setSelection({ points: forPoints, point, loading: false, error: res.error, detail: null });
      }
    });
  };

  const closeDetails = () => {
    reqGen.current += 1;
    setSelection(null);
  };

  return (
    <div className="rounded-2xl border border-gray-200 bg-white overflow-hidden">
      <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between gap-3">
        <h2 className="text-sm font-bold text-gray-900">{title}</h2>
        {onStageChange && (
          <div className="inline-flex rounded-xl border border-gray-200 p-0.5 text-xs">
            {(['recce', 'install'] as AnalyticsStage[]).map((s) => (
              <button
                key={s}
                onClick={() => onStageChange(s)}
                aria-pressed={stage === s}
                className={
                  'px-3 py-1 rounded-lg font-medium capitalize transition-colors ' +
                  (stage === s ? 'bg-[var(--brand-primary)] text-white' : 'text-gray-600 hover:text-gray-900')
                }
              >
                {s}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="h-[420px] relative">
        {loading ? (
          <div className="h-full w-full flex items-center justify-center" role="status" aria-label="Loading map">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--brand-primary)]" />
          </div>
        ) : error ? (
          <div className="h-full w-full flex flex-col items-center justify-center px-6 text-center">
            <div className="p-3 bg-red-50 rounded-full mb-3 text-red-500">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-gray-800">Couldn&apos;t load the map</p>
            <p className="text-sm text-gray-500 mt-1 max-w-md">{error}</p>
            {onRetry && (
              <button onClick={onRetry} className="mt-4 text-sm font-medium text-[var(--brand-primary)] hover:underline">
                Try again
              </button>
            )}
          </div>
        ) : plottable.length === 0 ? (
          <div className="h-full w-full flex flex-col items-center justify-center px-6 text-center bg-gray-50">
            <div className="p-4 bg-gray-100 rounded-full mb-3 text-gray-400">
              <MapPinOff className="h-6 w-6" />
            </div>
            {/* The map plots the OUTLET MASTER's lat/lng (geo SQL: sites with coordinates); the install
                lens additionally needs an installation. Copy says exactly that, per lens. */}
            <p className="text-base font-semibold text-gray-900">
              {stage === 'install' ? 'No installed outlets yet' : 'No outlets with a location yet'}
            </p>
            <p className="text-sm text-gray-500 mt-1 max-w-sm">
              {stage === 'install'
                ? 'Outlets appear here once they have an installation and a location on the outlet list.'
                : 'Outlets appear here once they have a latitude and longitude on the outlet list.'}
            </p>
          </div>
        ) : (
          <>
            <GeoMapInner points={plottable} onPinSelect={loadDetails} selectedSiteId={sel?.point.siteId ?? null} />
            {sel && <SiteDetailsCard sel={sel} onClose={closeDetails} onRetry={() => loadDetails(sel.point)} />}
          </>
        )}
      </div>

      {note && !loading && !error && (
        <div className="px-4 py-2 border-t border-amber-100 bg-amber-50 text-xs text-amber-800" role="note">
          {note}
        </div>
      )}

      <Legend />
    </div>
  );
}

export default GeoMap;
