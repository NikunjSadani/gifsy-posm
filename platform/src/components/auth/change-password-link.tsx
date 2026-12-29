'use client';

/**
 * "Change password" header control — present in EVERY portal header (admin, review/ASM, audit,
 * auditor-admin, vendor, field) next to Help, styled like the Help / Log out pills. Opens the
 * voluntary `/auth/change-password` screen (any signed-in role; docs/plans/FORGOT-PASSWORD-PLAN.md).
 * `labelClassName` lets each header hide the text label at the same breakpoint as its Help label; when
 * hidden the link is icon-only with the accessible name "Change password".
 */

import Link from 'next/link';
import { KeyRound } from 'lucide-react';
import { cn } from '@/lib/utils';

export const CHANGE_PASSWORD_HREF = '/auth/change-password';

/**
 * Minimum 44×44 px tap area for the header pills (Help / Change password / Log out) without changing
 * their look: the pill grows to the minimum and centres its icon.
 */
export const HEADER_PILL_TARGET = 'min-h-11 min-w-11 justify-center';

export function ChangePasswordLink({
  className,
  labelClassName = 'hidden sm:inline',
}: {
  className?: string;
  labelClassName?: string;
}) {
  return (
    <Link
      href={CHANGE_PASSWORD_HREF}
      aria-label="Change password"
      title="Change password"
      className={cn(
        'shrink-0 flex items-center gap-1.5 text-white/90 hover:text-white text-xs font-medium bg-white/10 hover:bg-white/20 rounded-xl px-2.5 py-2 active:scale-95 transition-all whitespace-nowrap',
        HEADER_PILL_TARGET,
        className,
      )}
    >
      <KeyRound className="h-4 w-4" aria-hidden="true" />
      <span className={labelClassName}>Change password</span>
    </Link>
  );
}
