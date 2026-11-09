'use client';

/**
 * All / App / Manual segmented control for the Execution funnel (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md
 * D8). Compact enough for a phone card header. Accessible as a radio group (WAI-ARIA radio pattern):
 * one tab stop (roving tabindex on the checked option), Arrow keys move AND select (wrapping),
 * Home / End jump to the ends, and a visible focus ring. Purely presentational — the page owns the
 * state (the `?mode=` URL param) and the refetch.
 */

import { useRef, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { RECCE_MODE_FILTERS, RECCE_MODE_LABELS, type RecceModeFilter } from '@/lib/analytics/recce-mode';

export function RecceModeToggle({
  value,
  onChange,
  label = 'Recce source',
  busy = false,
  className,
}: {
  value: RecceModeFilter;
  onChange: (mode: RecceModeFilter) => void;
  /** Accessible name for the group (not rendered visually). */
  label?: string;
  /** True while the selected mode's numbers are loading — exposed as aria-busy. */
  busy?: boolean;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const select = (index: number) => {
    const n = RECCE_MODE_FILTERS.length;
    const i = ((index % n) + n) % n;
    const next = RECCE_MODE_FILTERS[i];
    refs.current[i]?.focus();
    if (next !== value) onChange(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        e.preventDefault();
        select(index + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        e.preventDefault();
        select(index - 1);
        break;
      case 'Home':
        e.preventDefault();
        select(0);
        break;
      case 'End':
        e.preventDefault();
        select(RECCE_MODE_FILTERS.length - 1);
        break;
      default:
        break;
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-busy={busy || undefined}
      data-testid="recce-mode-toggle"
      className={cn('inline-flex shrink-0 items-center rounded-lg bg-gray-100 p-0.5', className)}
    >
      {RECCE_MODE_FILTERS.map((mode, i) => {
        const checked = mode === value;
        return (
          <button
            key={mode}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            data-testid={`recce-mode-${mode.toLowerCase()}`}
            onClick={() => select(i)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              // ≥44px tap target (WCAG 2.5.5 / iOS HIG) while staying a compact pill visually.
              'min-h-[44px] min-w-[44px] rounded-md px-2.5 text-xs font-semibold transition-colors',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-1',
              checked ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-800',
            )}
          >
            {RECCE_MODE_LABELS[mode]}
          </button>
        );
      })}
    </div>
  );
}

export default RecceModeToggle;
