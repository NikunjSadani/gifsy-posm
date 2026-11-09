'use client';

/**
 * Prominent recce↔install distance indicators for the auditor / install-HO consoles.
 *
 * Colour follows the tenant's geofence radius R (`fenceRadiusMeters` from the detail API; when the
 * API omits it we colour by the fixed 100 m default — DEFAULT_FENCE_RADIUS_METERS — rather than hide
 * the signal): ≤ R green, ≤ 2R amber, > 2R red, unknown grey. Severity is never colour-only: the
 * icon changes (ruler → warning triangle when far) and the far state carries an explicit
 * "far from recce" label for assistive tech.
 */

import { AlertTriangle, Ruler } from 'lucide-react';
import {
  distanceBand,
  distanceLabel,
  maxDistanceFromRecce,
  unknownDistanceCount,
  type CompareRow,
  type DistanceBand,
} from '@/lib/audit/api';

const BAND_STYLES: Record<DistanceBand, string> = {
  near: 'bg-green-50 text-green-800 border-green-300',
  warn: 'bg-amber-50 text-amber-800 border-amber-300',
  far: 'bg-red-50 text-red-700 border-red-300',
  unknown: 'bg-gray-100 text-gray-600 border-gray-200',
};

/** A short human severity word that travels with the number (screen readers + colour-blind users). */
const BAND_WORD: Record<DistanceBand, string> = {
  near: 'within geofence radius',
  warn: 'beyond geofence radius',
  far: 'far from recce',
  unknown: 'distance unknown',
};

function BandIcon({ band }: { band: DistanceBand }) {
  return band === 'far' ? (
    <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
  ) : (
    <Ruler className="h-4 w-4 shrink-0" aria-hidden="true" />
  );
}

/** One element's distance pill: "{N} m from recce" (or "Distance unknown"). */
export function DistancePill({
  meters,
  fenceRadiusMeters,
  className = '',
}: {
  meters: number | null | undefined;
  fenceRadiusMeters?: number | null;
  className?: string;
}) {
  const band = distanceBand(meters, fenceRadiusMeters);
  const text = band === 'unknown' ? 'Distance unknown' : `${distanceLabel(meters)} from recce`;
  const aria = band === 'unknown' ? text : `${text} — ${BAND_WORD[band]}`;
  return (
    <span
      data-testid="distance-pill"
      data-band={band}
      role="img"
      aria-label={aria}
      title={aria}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-semibold ${BAND_STYLES[band]} ${className}`}
    >
      <BandIcon band={band} />
      {text}
    </span>
  );
}

/**
 * Page-top summary: the WORST (farthest) known element's distance, so a far install shows without
 * scrolling. When some elements' distances are unknown the max is only a lower bound, so the line
 * says "· N unknown" and never shows green (an unknown element could be far).
 */
export function FarthestFromRecce({
  rows,
  fenceRadiusMeters,
}: {
  rows: Pick<CompareRow, 'distanceFromRecce'>[];
  fenceRadiusMeters?: number | null;
}) {
  const max = maxDistanceFromRecce(rows);
  const unknown = max == null ? 0 : unknownDistanceCount(rows);
  const knownBand = distanceBand(max, fenceRadiusMeters);
  // A partial picture can't be "within radius": downgrade green to the neutral style.
  const band: DistanceBand = knownBand === 'near' && unknown > 0 ? 'unknown' : knownBand;
  const text =
    max == null
      ? 'Farthest from recce: Distance unknown'
      : `Farthest from recce: ${distanceLabel(max)}${unknown > 0 ? ` · ${unknown} unknown` : ''}`;
  return (
    <p
      data-testid="farthest-from-recce"
      data-band={band}
      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-sm font-semibold ${BAND_STYLES[band]}`}
    >
      <BandIcon band={band} />
      {text}
      {band === 'far' ? (
        <span className="ml-1 text-xs font-bold uppercase tracking-wide">Far from recce</span>
      ) : band !== 'unknown' && unknown === 0 ? (
        <span className="sr-only"> — {BAND_WORD[band]}</span>
      ) : null}
    </p>
  );
}

export default DistancePill;
