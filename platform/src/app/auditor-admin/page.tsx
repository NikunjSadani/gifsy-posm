'use client';

/**
 * Auditor Admin — Team tab (the landing page): the per-auditor snapshot. See {@link TeamSnapshot}.
 * The Auditor Admin can't add users, so the snapshot words its fixes as "ask Head Office …".
 */

import { TeamSnapshot } from '@/components/audit/team-snapshot';

export default function AuditorAdminTeamPage() {
  return <TeamSnapshot viewer="AUDITOR_ADMIN" />;
}
