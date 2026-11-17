'use client';

import { MapPin, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { OutletCode } from '@/components/ui/outlet-code';
import { StatusChip } from '@/components/field/status-chip';
import { formatDistance, type Site } from '@/lib/field/sites';
import { ASM_REJECTED_FINAL_LABEL, ASM_REJECTED_FINAL_CHIP } from '@/lib/field/recce-api';

/**
 * A tappable site card — code, name, town, a status chip, and (when sorting by distance) a distance
 * chip. `active:scale-[0.98]` gives the Kwality press feedback.
 *
 * Distance display: when `distanceMeters` is a number, a "1.2 km" chip renders. When `noLocation`
 * is set (a device fix exists but this outlet has no geotag, so it can't be ranked), a muted "No
 * location" tag renders instead — the rep sees why it sorted to the bottom.
 */
export function SiteCard({
  site,
  distanceMeters,
  noLocation = false,
  onClick,
}: {
  site: Site;
  distanceMeters?: number | null;
  noLocation?: boolean;
  onClick: () => void;
}) {
  // A rejected recce (needs re-capture) gets a red border + "Sent back" chip so it stands out from
  // the never-recced outlets it sits beside in "Recce to do". An ASM rejection is TERMINAL (D6):
  // for the APP flow: it reads "App recce rejected by ASM (final)" instead — tapping opens the recce
  // page in its final state, which still offers the manual-recce path.
  const final = site.asmRejectedFinal === true;
  const rejected = final || site.hasRejectedRecce === true;
  return (
    <button
      onClick={onClick}
      className={cn(
        'w-full text-left bg-white rounded-2xl border shadow-sm p-4',
        'flex items-center gap-3 active:scale-[0.98] transition-transform',
        rejected ? 'border-red-300 bg-red-50/40 hover:border-red-400' : 'border-gray-100 hover:border-gray-200',
      )}
    >
      <div className={cn(
        'shrink-0 h-10 w-10 rounded-xl flex items-center justify-center',
        rejected ? 'bg-red-100' : 'bg-[var(--brand-primary-light)]',
      )}>
        <MapPin className={cn('h-5 w-5', rejected ? 'text-red-500' : 'text-[var(--brand-primary)]')} />
      </div>
      <div className="min-w-0 flex-1">
        {/* flex-wrap: on a narrow phone the chip drops to its own line instead of squeezing the code. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <OutletCode code={site.code} className="text-[11px] font-mono font-semibold text-gray-500 shrink-0" pillClassName="shrink-0" />
          <StatusChip status={site.status} />
          {rejected && (
            <span
              className="shrink-0 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700"
              // Short visible chip; the full meaning for screen readers.
              aria-label={final ? ASM_REJECTED_FINAL_LABEL : undefined}
              title={final ? ASM_REJECTED_FINAL_LABEL : undefined}
            >
              {final ? ASM_REJECTED_FINAL_CHIP : 'Sent back'}
            </span>
          )}
        </div>
        <p className="text-sm font-semibold text-gray-900 truncate mt-0.5">{site.name}</p>
        <p className="text-xs text-gray-500 truncate">{site.town || 'No town'}</p>
        {/* Distance on its OWN line (not sharing the truncated town line) so it is never clipped. */}
        {typeof distanceMeters === 'number' ? (
          <p className="text-xs font-medium text-[var(--brand-primary)]">{formatDistance(distanceMeters)}</p>
        ) : (
          noLocation && <p className="text-xs text-gray-400">No location</p>
        )}
      </div>
      <ChevronRight className="h-5 w-5 text-gray-300 shrink-0" />
    </button>
  );
}

export default SiteCard;
