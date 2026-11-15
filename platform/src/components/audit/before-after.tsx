'use client';

/**
 * Side-by-side recce("before") vs install("after") comparison for one POSM — the auditor's
 * core review unit. Renders both photos with their honest geo status, a prominent header pill with
 * the distance between the two captures (coloured by the tenant geofence radius — see
 * distance-pill.tsx), and any soft integrity flags the backend raised at capture time.
 */

import { Ruler, AlertTriangle } from 'lucide-react';
import { MediaImage } from './media-image';
import { GeoBadge } from './geo-badge';
import { DistancePill } from './distance-pill';
import {
  activeQualityFlags,
  beforeAfterSimilarity,
  formatLatLng,
  type CompareRow,
} from '@/lib/audit/api';

/** Best-effort dimensions label from the recce POSM's JSON. */
function dimensionsLabel(dimensions: unknown): string | null {
  if (!dimensions) return null;
  if (typeof dimensions === 'string') return dimensions;
  if (typeof dimensions === 'object') {
    const d = dimensions as Record<string, unknown>;
    const w = d.width ?? d.w;
    const h = d.height ?? d.h;
    if (w != null && h != null) {
      const unit = typeof d.unit === 'string' ? ` ${d.unit}` : '';
      return `${String(w)} × ${String(h)}${unit}`;
    }
  }
  return null;
}

export function BeforeAfter({
  row,
  index,
  onEnlarge,
  fenceRadiusMeters,
}: {
  row: CompareRow;
  index: number;
  onEnlarge?: (src: string, alt: string, markup?: unknown) => void;
  /** Tenant geofence radius R for the distance pill colour; absent → the 100 m default. */
  fenceRadiusMeters?: number | null;
}) {
  const dims = dimensionsLabel(row.dimensions);
  const flags = activeQualityFlags(row.qualityFlags);
  // The shared verdict (also drives the queue's "N to check"): 'similar' only for a MEASURED hamming
  // below the floor — a legacy `false` with no measured distance shows no badge.
  const similarity = beforeAfterSimilarity(row);
  const noDiff = similarity !== 'ok';
  const recceCoords = row.reccePhoto?.geo
    ? formatLatLng(row.reccePhoto.geo.lat, row.reccePhoto.geo.lng)
    : null;
  const installCoords =
    formatLatLng(row.installGeo.lat, row.installGeo.lng) ??
    (row.installPhoto?.geo ? formatLatLng(row.installPhoto.geo.lat, row.installPhoto.geo.lng) : null);

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      {/* POSM header */}
      <div
        data-testid="element-header"
        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-100"
      >
        <div className="min-w-0">
          <p className="text-sm font-bold text-gray-900 truncate">
            {index}. {row.posmType.name}
          </p>
          <p className="text-[11px] text-gray-500 font-mono">{row.posmType.code}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          {dims && (
            <span className="inline-flex items-center gap-1 text-xs text-gray-600">
              <Ruler className="h-3.5 w-3.5 text-gray-400" />
              {dims}
            </span>
          )}
          {/* The recce↔install distance, prominent in the header (owner 2026-11-07). */}
          <DistancePill meters={row.distanceFromRecce} fenceRadiusMeters={fenceRadiusMeters} />
          <GeoBadge geoFenceOk={row.geoFenceOk} />
        </div>
      </div>

      {/* Photos */}
      <div className="grid grid-cols-2 gap-px bg-gray-100">
        <figure className="bg-white">
          <div className="flex items-center justify-between px-3 pt-2.5">
            <figcaption className="text-[11px] font-bold uppercase tracking-wide text-gray-500">
              Before · Recce
            </figcaption>
          </div>
          <MediaImage
            photo={row.reccePhoto}
            alt={`Recce photo for ${row.posmType.name}`}
            /* No fixed aspect: with markup the recce photo renders at its natural aspect so
               the markup (WHERE the POSM install is proposed) aligns to the image content box. */
            className="m-2 rounded-xl"
            onEnlarge={onEnlarge}
            markup={row.recceMarkup}
          />
          <p className="px-3 pb-2.5 text-[11px] text-gray-500 font-mono truncate">
            {recceCoords ?? 'No geotag'}
          </p>
        </figure>

        <figure className="bg-white">
          <div className="flex items-center justify-between px-3 pt-2.5">
            <figcaption className="text-[11px] font-bold uppercase tracking-wide text-gray-500">
              After · Installed
            </figcaption>
          </div>
          <MediaImage
            photo={row.installPhoto}
            alt={`Installation photo for ${row.posmType.name}`}
            /* Natural aspect (no fixed aspect-*) so it sizes identically to the overlaid recce
               photo on the left — a fixed 4/3 here would mismatch the before/after columns. */
            className="m-2 rounded-xl"
            fitToWidth
            onEnlarge={onEnlarge}
          />
          <p className="px-3 pb-2.5 text-[11px] text-gray-500 font-mono truncate">
            {installCoords ?? 'No geotag'}
          </p>
        </figure>
      </div>

      {/* Integrity signals (the distance now lives in the header pill). Rendered only when there is
          something to flag, so a clean element has no empty strip. */}
      {(noDiff || flags.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-t border-gray-100">
          {similarity === 'similar' && (
            /* Near-identical similarity HINT (aHash < 5 of 256 bits apart). Never blocked the submit;
               honest copy: an automatic hint for the reviewer, not proof of reuse. */
            <span
              data-testid="similar-to-recce-badge"
              className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
            >
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Looks very similar to the recce photo
              <span className="font-normal text-amber-700">
                · automatic similarity hint, not proof of reuse — compare both photos
              </span>
            </span>
          )}
          {similarity === 'unverified' && (
            <span className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Before/after not verified
            </span>
          )}
          {flags.map((f) => (
            <span
              key={f}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700"
            >
              <AlertTriangle className="h-3 w-3" />
              {f}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export default BeforeAfter;
