'use client';

/**
 * The loud "no auditor" banner (docs/plans/MULTI-AUDITOR-PLAN.md §4.6). Installations waiting with no
 * auditor assigned are never silent: HO's dashboard and the Auditor Admin's Team tab show a RED banner
 * with the count. `UnassignedBanner` is the presentational piece; `NoAuditorBanner` fetches the count
 * itself (for screens that don't already load the team snapshot) and says so if the check fails.
 *
 * The banner is a polite `role="status"` (not `alert`): it is standing information on page load, not
 * an interruption. An un-assumed Gifsy operator gets the API's 400 "assume a tenant" — not applicable
 * in platform view, so `NoAuditorBanner` renders nothing for that one case.
 */

import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { fetchTeamStats, isPlatformViewError, unassignedBannerText, type TeamViewer } from '@/lib/audit/team-stats';

export function UnassignedBanner({ count, viewer = 'HO' }: { count: number; viewer?: TeamViewer }) {
  if (count <= 0) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-sm font-semibold text-red-800"
    >
      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>{unassignedBannerText(count, viewer)}</span>
    </div>
  );
}

type BannerState = { count: number } | { error: true } | { notApplicable: true };

export function NoAuditorBanner({ className, refreshKey = 0 }: { className?: string; refreshKey?: number }) {
  const [state, setState] = useState<BannerState | null>(null);

  useEffect(() => {
    let cancelled = false;
    // The default range is fine: `unassignedPending` is a live count, not limited to the dates.
    fetchTeamStats().then((res) => {
      if (cancelled) return;
      if (isPlatformViewError(res)) {
        setState({ notApplicable: true });
        return;
      }
      const count = res.success ? res.data?.unassignedPending : undefined;
      setState(typeof count === 'number' ? { count } : { error: true });
    });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  if (!state || 'notApplicable' in state) return null;
  if ('error' in state) {
    return (
      <p className={`text-xs text-amber-700 ${className ?? ''}`}>
        Could not check whether every installation has an auditor. Open the Auditor team page to see the figures.
      </p>
    );
  }
  if (state.count <= 0) return null;
  return (
    <div className={className}>
      <UnassignedBanner count={state.count} />
    </div>
  );
}

export default NoAuditorBanner;
