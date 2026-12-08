'use client';

/**
 * Audit detail (`/audit/installations/:id`) — AUDITOR / HO. The screen is the shared
 * {@link AuditDetailScreen}; HO (CLIENT_ADMIN / GIFSY_ADMIN) also sees who it is assigned to. An
 * AUDITOR passes their own id, so an item that isn't theirs opens view-only with the reason up front.
 */

import { use, useSyncExternalStore } from 'react';
import { AuditDetailScreen } from '@/components/audit/audit-detail-screen';
import { getStoredUser } from '@/lib/auth-client';

const noopSubscribe = () => () => {};
const readRole = () => getStoredUser()?.role ?? null;
const readId = () => getStoredUser()?.id ?? null;
const serverNull = () => null;

export default function AuditDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const role = useSyncExternalStore(noopSubscribe, readRole, serverNull);
  const userId = useSyncExternalStore(noopSubscribe, readId, serverNull);
  const isHo = role === 'CLIENT_ADMIN' || role === 'GIFSY_ADMIN';
  return (
    <AuditDetailScreen
      id={id}
      backHref="/audit/installations"
      showAssignee={isHo}
      currentAuditorId={role === 'AUDITOR' && userId ? userId : undefined}
    />
  );
}
