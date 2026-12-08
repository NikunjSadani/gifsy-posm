'use client';

/**
 * Auditor Admin shell (`/auditor-admin/*`; multi-auditor plan §5). Guards the tree to AUDITOR_ADMIN
 * (the edge proxy's ROLE_ROUTES['/auditor-admin'] gates the page navigation; this is the in-app mirror).
 * Wider column than the Audit Console because the Team table and the Recce Report are wide.
 */

import { RequireAuth } from '@/components/auth/require-auth';
import { PORTAL_ROLES } from '@/lib/auth-client';
import { AuditorAdminHeader } from '@/components/auditor-admin/auditor-admin-header';

export default function AuditorAdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.auditorAdmin}>
      <div className="min-h-screen flex flex-col bg-gray-50">
        <AuditorAdminHeader />
        <main className="flex-1 w-full max-w-screen-xl mx-auto px-4 sm:px-6 py-5">{children}</main>
      </div>
    </RequireAuth>
  );
}
