'use client';

/** Auditor Admin — one installation, view only (no approve / reject / reclassify). */

import { use } from 'react';
import { AuditDetailScreen } from '@/components/audit/audit-detail-screen';

export default function AuditorAdminInstallationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <AuditDetailScreen id={id} backHref="/auditor-admin/queues" readOnly showAssignee />;
}
