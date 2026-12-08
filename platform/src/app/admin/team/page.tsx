'use client';

/**
 * HO — Auditor team snapshot (`/admin/team`; multi-auditor plan §6, O3). The same shared
 * {@link TeamSnapshot} the Auditor Admin sees on their Team tab, including the red no-auditor banner.
 */

import { TeamSnapshot } from '@/components/audit/team-snapshot';

export default function AdminTeamPage() {
  return <TeamSnapshot />;
}
