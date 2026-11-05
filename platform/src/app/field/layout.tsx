'use client';

/**
 * Field PWA shell — the vendor's mobile app frame.
 *
 * - Guards the whole `/field/*` tree to the vendor roles (VENDOR_FIELD / VENDOR_HO). The
 *   edge proxy already role-gates the page navigation; this client guard is the in-app
 *   mirror that bounces a wrong-role/no-session user before any field UI renders.
 * - Sticky red Kwality header + a mobile `max-w-md` column + a bottom nav (Recce to do · Nearby ·
 *   Tasks · Installation). Content is padded to clear the fixed bottom nav + iOS safe-area.
 */

import { MapPin, Compass, Wrench, ListChecks, Images, ClipboardPlus } from 'lucide-react';
import { RequireAuth } from '@/components/auth/require-auth';
import { NavBottom, type NavItem } from '@/components/layout/nav-bottom';
import { FieldHeader } from '@/components/field/field-header';
import { InstallPrompt } from '@/components/pwa/install-prompt';
import { FIELD_ROLES } from '@/lib/field/config';

// The 6-item bar no longer wraps/crowds at ~360px because nav-bottom truncates (ellipsis) with
// whitespace-nowrap; labels keep their full, established wording (CSS truncation leaves the
// accessible name intact, so a long label clips visually but stays "Recce to do" in the DOM).
const NAV: NavItem[] = [
  { href: '/field/sites', label: 'Recce to do', icon: MapPin },
  { href: '/field/manual', label: 'Manual', icon: ClipboardPlus },
  { href: '/field/nearby', label: 'Nearby', icon: Compass },
  { href: '/field/tasks', label: 'Tasks', icon: ListChecks },
  { href: '/field/work', label: 'Installation', icon: Wrench },
  { href: '/field/catalogue', label: 'Catalogue', icon: Images },
];

export default function FieldLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={[...FIELD_ROLES]}>
      {/* min-h-dvh (NOT the large 100vh): on iOS Safari 100vh ignores the visible bottom toolbar, which
          anchors the fixed bottom nav BEHIND the toolbar. The dynamic viewport tracks the visible area so
          the nav sits at the real bottom. */}
      <div className="min-h-dvh flex flex-col bg-gray-50">
        <FieldHeader />
        <main
          className="flex-1 w-full max-w-md mx-auto"
          style={{ paddingBottom: 'calc(4.5rem + env(safe-area-inset-bottom))' }}
        >
          {children}
        </main>
        <NavBottom items={NAV} />
        <InstallPrompt />
      </div>
    </RequireAuth>
  );
}
