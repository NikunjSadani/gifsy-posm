'use client';

/**
 * Audit review queue (`/audit/installations`). An AUDITOR sees only the installations assigned to them
 * (the API filters); HO (CLIENT_ADMIN / GIFSY_ADMIN) sees everyone's, with "Assigned to" and an
 * assignee filter. The screen is the shared {@link AuditQueueScreen}.
 */

import { useSyncExternalStore } from 'react';
import { AuditQueueScreen } from '@/components/audit/audit-queue-screen';
import { getStoredUser } from '@/lib/auth-client';

const noopSubscribe = () => () => {};
const readRole = () => getStoredUser()?.role ?? null;
const serverRole = () => null;

export default function AuditQueuePage() {
  const role = useSyncExternalStore(noopSubscribe, readRole, serverRole);
  const isHo = role === 'CLIENT_ADMIN' || role === 'GIFSY_ADMIN';
  return <AuditQueueScreen detailBase="/audit/installations" showAssignee={isHo} title={isHo ? 'Audit queue' : 'Review queue'} />;
}
