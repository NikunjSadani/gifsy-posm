'use client';

import { useEffect, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { X, Navigation, Phone, MapPin, Camera, type LucideIcon } from 'lucide-react';
import { StatusChip } from '@/components/field/status-chip';
import { OutletCode } from '@/components/ui/outlet-code';
import { directionsUrl, siteCoords, type Site } from '@/lib/field/sites';

/**
 * The outlet fields the sheet renders. A full `Site` (Recce to do / Nearby) satisfies it; the
 * Installation list passes the lighter recce-row outlet (no status / phone / RS — those lines and the
 * status chip are simply omitted).
 */
export type SiteSheetSite = Pick<Site, 'id' | 'code' | 'name' | 'town' | 'lat' | 'lng'> &
  Partial<Pick<Site, 'status' | 'phone' | 'rsCode'>>;

/** The sheet's primary action. Omitted → "Start recce" → `/field/recce/:siteId` (the recce flow). */
export interface SiteSheetAction {
  label: string;
  href: string;
  icon: LucideIcon;
}

/**
 * Bottom-sheet site detail — slides up over a scrim. Shows name / phone / address and two
 * actions: "Get directions" (a free Google Maps directions deep-link, no API key) and the primary
 * action — "Start recce" (the recce capture flow) by default, or a caller-supplied one (the
 * Installation list's "Start installation").
 *
 * Directions are disabled when the site has no geotag (nothing to route to).
 */
export function SiteSheet({
  site,
  onClose,
  action,
  badge,
}: {
  site: SiteSheetSite | null;
  onClose: () => void;
  /** Primary action override; defaults to "Start recce". */
  action?: SiteSheetAction;
  /** Optional chip beside the outlet code (e.g. "Ready to install" when there is no site status). */
  badge?: ReactNode;
}) {
  const router = useRouter();

  // Close on Escape.
  useEffect(() => {
    if (!site) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [site, onClose]);

  if (!site) return null;

  const dir = directionsUrl(site);
  const hasGeo = !!siteCoords(site);
  const primary: SiteSheetAction = action ?? {
    label: 'Start recce',
    href: `/field/recce/${site.id}`,
    icon: Camera,
  };
  const PrimaryIcon = primary.icon;

  return (
    <div className="fixed inset-0 z-[1000] flex items-end justify-center" role="dialog" aria-modal="true">
      {/* Scrim */}
      <button
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/40 animate-[fadeIn_0.2s_ease-out]"
      />
      {/* Sheet */}
      <div className="relative w-full max-w-md bg-white rounded-t-3xl shadow-2xl p-5 pb-8 fade-in">
        <div className="mx-auto mb-4 h-1.5 w-10 rounded-full bg-gray-200" />
        <button
          onClick={onClose}
          aria-label="Close"
          className="absolute right-4 top-4 h-8 w-8 rounded-full bg-gray-100 flex items-center justify-center active:scale-90 transition-transform"
        >
          <X className="h-4 w-4 text-gray-600" />
        </button>

        <div className="flex flex-wrap items-center gap-2 mb-1">
          <OutletCode code={site.code} className="text-xs font-mono font-semibold text-gray-500" />
          {site.status && <StatusChip status={site.status} />}
          {badge}
        </div>
        <h2 className="text-lg font-bold text-gray-900 leading-tight">{site.name}</h2>

        <div className="mt-4 space-y-3 text-sm">
          <div className="flex items-start gap-3">
            <MapPin className="h-4 w-4 text-gray-400 mt-0.5 shrink-0" />
            <span className="text-gray-700">
              {site.town || 'Town not recorded'}
              {site.rsCode && <span className="text-gray-400"> · RS {site.rsCode}</span>}
            </span>
          </div>
          {site.phone && (
            <div className="flex items-start gap-3">
              <Phone className="h-4 w-4 text-gray-400 mt-0.5 shrink-0" />
              <a href={`tel:${site.phone}`} className="text-[var(--brand-primary)] font-medium">
                {site.phone}
              </a>
            </div>
          )}
        </div>

        <div className="mt-6 grid grid-cols-2 gap-3">
          {hasGeo && dir ? (
            <a
              href={dir}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 bg-white border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] font-bold py-3.5 rounded-2xl active:scale-95 transition-transform"
            >
              <Navigation className="h-4 w-4" />
              Directions
            </a>
          ) : (
            <button
              disabled
              className="flex items-center justify-center gap-2 bg-gray-50 border-2 border-gray-100 text-gray-400 font-bold py-3.5 rounded-2xl cursor-not-allowed"
              title="This outlet has no location on record"
            >
              <Navigation className="h-4 w-4" />
              No location
            </button>
          )}
          <button
            onClick={() => router.push(primary.href)}
            className="flex items-center justify-center gap-2 bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold py-3.5 rounded-2xl active:scale-95 transition-all"
          >
            <PrimaryIcon className="h-4 w-4" />
            {primary.label}
          </button>
        </div>
      </div>
    </div>
  );
}

export default SiteSheet;
