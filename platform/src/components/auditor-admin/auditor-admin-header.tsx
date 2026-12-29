'use client';

/**
 * Header for the Auditor Admin area (`/auditor-admin`; multi-auditor plan §5). Same Kwality red bar as
 * the Audit Console, with the tabs Team · Queues · Rates · Payments · Reports, then Help and Log out.
 */

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Users, ListChecks, IndianRupee, Wallet, FileSpreadsheet, HelpCircle, LogOut } from 'lucide-react';
import { logout } from '@/lib/auth-client';
import { ChangePasswordLink, HEADER_PILL_TARGET } from '@/components/auth/change-password-link';

export const AUDITOR_ADMIN_NAV = [
  { href: '/auditor-admin', label: 'Team', icon: Users, exact: true },
  { href: '/auditor-admin/queues', label: 'Queues', icon: ListChecks, exact: false },
  { href: '/auditor-admin/rates', label: 'Rates', icon: IndianRupee, exact: false },
  { href: '/auditor-admin/payments', label: 'Payments', icon: Wallet, exact: false },
  { href: '/auditor-admin/reports', label: 'Reports', icon: FileSpreadsheet, exact: false },
];

export function AuditorAdminHeader() {
  const pathname = usePathname() ?? '';

  return (
    <header className="bg-[var(--brand-primary)] shadow-lg sticky top-0 z-50">
      <div className="max-w-screen-xl mx-auto px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link href="/auditor-admin" className="bg-white rounded-xl px-2 py-1 shadow-sm shrink-0" aria-label="Auditor Admin home">
            <Image src="/kwality-walls-logo.png" alt="Kwality Wall's" width={40} height={40} priority />
          </Link>
          <div className="min-w-0 hidden md:block">
            <p className="text-white font-black text-sm tracking-wide leading-tight truncate">Auditor Admin</p>
            <p className="text-[var(--brand-accent)] text-[10px] font-semibold tracking-widest uppercase truncate">
              Audit team &amp; payments
            </p>
          </div>
        </div>

        {/* Five tabs don't fit a 360 px phone: they scroll sideways; Help / Change password / Log out never move. */}
        <div className="flex min-w-0 items-center">
        <nav className="flex min-w-0 items-center gap-1 overflow-x-auto" aria-label="Auditor Admin">
          {AUDITOR_ADMIN_NAV.map(({ href, label, icon: Icon, exact }) => {
            const active = exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);
            return (
              <Link
                key={href}
                href={href}
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                className={`shrink-0 flex items-center gap-1.5 rounded-xl px-2.5 sm:px-3 py-2 text-xs sm:text-sm font-medium whitespace-nowrap active:scale-95 transition-all ${HEADER_PILL_TARGET} ${
                  active ? 'bg-white text-[var(--brand-primary)]' : 'text-white/90 hover:text-white hover:bg-white/15'
                }`}
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">{label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="flex shrink-0 items-center">
          <Link
            href="/help"
            aria-label="Help & guides"
            className={`flex items-center gap-1.5 text-white/90 hover:text-white text-xs sm:text-sm font-medium bg-white/10 hover:bg-white/20 rounded-xl px-2.5 py-2 active:scale-95 transition-all ml-1 ${HEADER_PILL_TARGET}`}
          >
            <HelpCircle className="h-4 w-4" aria-hidden="true" />
            <span className="hidden lg:inline">Help</span>
          </Link>
          <ChangePasswordLink className="sm:text-sm ml-1" labelClassName="hidden xl:inline" />
          <button
            onClick={() => logout()}
            aria-label="Log out"
            className={`flex items-center gap-1.5 text-white/90 hover:text-white text-xs sm:text-sm font-medium bg-white/10 hover:bg-white/20 rounded-xl px-2.5 py-2 active:scale-95 transition-all ml-1 ${HEADER_PILL_TARGET}`}
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span className="hidden lg:inline">Log out</span>
          </button>
        </div>
        </div>
      </div>
    </header>
  );
}

export default AuditorAdminHeader;
