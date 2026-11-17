import { cn } from '@/lib/utils';
import { isProvisionalCode, PROVISIONAL_OUTLET_EXPLANATION } from '@/lib/provisional-code';

/**
 * Renders an outlet code for display. A provisional manual-recce code (`MAN-<uuid>`) becomes a small
 * amber "Provisional" pill whose tooltip explains HO assigns the real Outlet ID at approval (the raw
 * code stays in the tooltip so support can still look it up). Any other code renders as plain text
 * with the caller's `className`.
 *
 * `className` styles the plain-text code only; `pillClassName` adds layout classes (e.g. `shrink-0`,
 * `ml-1.5`) to the pill without inheriting the caller's text colour/font.
 */
export function OutletCode({
  code,
  className,
  pillClassName,
}: {
  code?: string | null;
  className?: string;
  pillClassName?: string;
}) {
  if (!code) return null;
  if (!isProvisionalCode(code)) return <span className={className}>{code}</span>;
  return (
    <span
      data-testid="outlet-code-provisional"
      title={`${PROVISIONAL_OUTLET_EXPLANATION} (provisional code ${code})`}
      className={cn(
        'inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px align-middle font-sans text-[10px] font-semibold uppercase tracking-wide text-amber-700 whitespace-nowrap',
        pillClassName,
      )}
    >
      <span>Provisional</span>
      <span className="sr-only"> — Outlet ID pending</span>
    </span>
  );
}
