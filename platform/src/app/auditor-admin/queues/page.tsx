'use client';

/**
 * Auditor Admin — Queues tab: every auditor's pending installations, read-only, with "Assigned to"
 * and an assignee filter (incl. "Unassigned"). The Auditor Admin cannot approve, reject, reclassify or
 * move items (multi-auditor plan §5; the API 403s the writes).
 */

import { AuditQueueScreen } from '@/components/audit/audit-queue-screen';

export default function AuditorAdminQueuesPage() {
  return <AuditQueueScreen detailBase="/auditor-admin/queues" showAssignee readOnly title="Auditor queues" />;
}
