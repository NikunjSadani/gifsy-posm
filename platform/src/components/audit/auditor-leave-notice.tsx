'use client';

/**
 * What happens to an auditor's waiting work when HO takes them off the team — shown in the Users page's
 * deactivate dialog and in Edit when the role changes away from Auditor (multi-auditor rule 5). The count
 * comes from the team snapshot; if that lookup fails we say so plainly rather than leave it out.
 */

import { useEffect, useState } from 'react';
import { Users } from 'lucide-react';
import { auditorLeaveText, fetchTeamStats, type TeamStats } from '@/lib/audit/team-stats';

export function AuditorLeaveNotice({ auditorId, className }: { auditorId: string; className?: string }) {
  const [result, setResult] = useState<{ id: string; stats: TeamStats | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchTeamStats().then((res) => {
      if (!cancelled) setResult({ id: auditorId, stats: res.success ? res.data : null });
    });
    return () => {
      cancelled = true;
    };
  }, [auditorId]);

  const ready = result?.id === auditorId;
  return (
    <div
      className={`flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 ${className ?? ''}`}
      aria-live="polite"
    >
      <Users className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>{ready ? auditorLeaveText(result.stats, auditorId) : 'Checking their waiting work…'}</span>
    </div>
  );
}

export default AuditorLeaveNotice;
