'use client';

/**
 * Six-stage execution funnel (Total outlets → Recce → ASM approved → HO approved → Installed →
 * Audited) drawn as horizontal bars whose width is each stage's share of total outlets (clamped),
 * with the step conversion % annotated (unclamped). ASM approved (status APPROVED) is shown
 * distinctly from HO approved (installable: status APPROVED && hoReviewStatus APPROVED). Clicking a
 * drillable stage calls `onStageClick` so the page can open the evidence drill-down.
 *
 * All / App / Manual (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md): when `onModeChange` is given, a
 * `RecceModeToggle` sits in the card header (rendered in every state, so a failing mode can be
 * switched away from). `dataMode` is the mode the shown numbers were computed for — it drives the
 * rules: under MANUAL the ASM-approved row stays in place greyed "N/A — manual recces skip ASM" and
 * is not clickable (D3); HO "% of prev" follows `buildFunnel` (D4); each row's drill-down carries
 * the mode except Total outlets (D2). While a new mode loads, the previous numbers stay visible,
 * dimmed (`loading` with a `waterfall`) — no flash of wrong numbers. Owns its loading / error UI.
 */

import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { RecceModeToggle } from '@/components/analytics/RecceModeToggle';
import {
  buildFunnel,
  formatPct,
  stageColor,
  ASM_NOT_APPLICABLE_LABEL,
  FUNNEL_COUNTS_CAPTION,
  type SummaryWaterfall,
  type FunnelStage,
  type AnalyticsMetric,
  type RecceModeFilter,
} from '@/lib/analytics/api';

// Bar colour per funnel stage, aligned to the map heatmap where a stage maps cleanly.
const STAGE_BAR: Record<FunnelStage['key'], string> = {
  totalSites: '#6b7280', // slate — the universe
  recced: stageColor('RECCED'),
  approved: stageColor('ASM_APPROVED'),
  hoApproved: stageColor('HO_APPROVED'),
  installed: stageColor('INSTALLED'),
  audited: stageColor('AUDITED'),
};

export function WaterfallFunnel({
  waterfall,
  loading,
  error,
  onRetry,
  onStageClick,
  mode = 'ALL',
  dataMode,
  onModeChange,
}: {
  waterfall: SummaryWaterfall | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /**
   * Open a stage's drill-down. `recceMode` is the mode the clicked numbers were computed for
   * (undefined for Total outlets, which is mode-independent).
   */
  onStageClick?: (metric: AnalyticsMetric, label: string, recceMode?: RecceModeFilter) => void;
  /** The selected recce mode (toggle state). */
  mode?: RecceModeFilter;
  /** The mode `waterfall` was computed for (defaults to `mode`). */
  dataMode?: RecceModeFilter;
  /** Show the All / App / Manual toggle and report changes. */
  onModeChange?: (mode: RecceModeFilter) => void;
}) {
  const shownMode = dataMode ?? mode;
  const refreshing = !!loading && !!waterfall;

  const header = (
    <div className="mb-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-gray-900">Execution funnel</h2>
        {onModeChange && <RecceModeToggle value={mode} onChange={onModeChange} busy={!!loading} />}
      </div>
      <p className="mt-1 text-xs text-gray-400">
        {FUNNEL_COUNTS_CAPTION} · width = share of total outlets
      </p>
    </div>
  );

  let body: ReactNode;
  if (!waterfall && loading) {
    body = (
      <div className="flex items-center justify-center py-12">
        <Spinner size="lg" />
      </div>
    );
  } else if (!waterfall && error) {
    body = (
      <div className="flex flex-col items-center justify-center py-8 px-6 text-center">
        <div className="p-3 bg-red-50 rounded-full mb-3 text-red-500">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <p className="text-sm font-medium text-gray-800">Couldn&apos;t load the funnel</p>
        <p className="text-sm text-gray-500 mt-1 max-w-md">{error}</p>
        {onRetry && (
          <button onClick={onRetry} className="mt-4 text-sm font-medium text-[var(--brand-primary)] hover:underline">
            Try again
          </button>
        )}
      </div>
    );
  } else if (!waterfall) {
    return null;
  } else if (waterfall.totalSites === 0) {
    body = <p className="text-sm text-gray-500 py-6 text-center">No outlets yet — the funnel will populate as recces come in.</p>;
  } else {
    const stages = buildFunnel(waterfall, shownMode);
    body = (
      <ul
        className={`space-y-3 transition-opacity ${refreshing ? 'opacity-50' : ''}`}
        aria-busy={refreshing || undefined}
        data-testid="funnel-stages"
      >
        {stages.map((s) => {
          const width = s.pctOfTotal == null ? 0 : Math.min(100, Math.max(s.pctOfTotal, 2)); // keep a sliver visible
          const clickable = !!onStageClick && !s.notApplicable;
          // While a mode change loads, the dimmed (previous-mode) rows are not interactive.
          const inactive = refreshing;
          const Row = (
            <div className="w-full">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className={`text-sm font-medium ${s.notApplicable ? 'text-gray-400' : 'text-gray-800'}`}>{s.label}</span>
                {s.notApplicable ? (
                  <span className="text-xs font-medium text-gray-400" data-testid={`funnel-na-${s.key}`}>
                    {ASM_NOT_APPLICABLE_LABEL}
                  </span>
                ) : (
                  <span className="text-sm font-semibold text-gray-900 tabular-nums" data-testid={`funnel-count-${s.key}`}>
                    {s.count == null ? '—' : s.count.toLocaleString()}
                    {s.conversionFromPrev != null && (
                      <span className="ml-2 text-xs font-normal text-gray-400">{formatPct(s.conversionFromPrev)} of prev</span>
                    )}
                  </span>
                )}
              </div>
              <div className={`h-6 w-full rounded-lg overflow-hidden ${s.notApplicable ? 'bg-gray-50' : 'bg-gray-100'}`}>
                <div
                  className="h-full rounded-lg transition-all"
                  style={{ width: `${width}%`, backgroundColor: STAGE_BAR[s.key] }}
                />
              </div>
            </div>
          );
          return (
            <li key={s.key}>
              {clickable ? (
                <button
                  type="button"
                  onClick={() => {
                    if (inactive) return;
                    onStageClick!(s.metric, s.label, s.modeScoped ? shownMode : undefined);
                  }}
                  data-testid={`funnel-stage-${s.key}`}
                  aria-disabled={inactive || undefined}
                  tabIndex={inactive ? -1 : undefined}
                  className={`w-full text-left rounded-xl px-1 py-1 -mx-1 hover:bg-gray-50 active:scale-[0.99] transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] ${inactive ? 'pointer-events-none' : ''}`}
                  aria-label={`View ${s.label} records`}
                >
                  {Row}
                </button>
              ) : (
                <div
                  className="px-1 py-1"
                  data-testid={`funnel-stage-${s.key}`}
                  aria-disabled={s.notApplicable || undefined}
                >
                  {Row}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-5" data-testid="waterfall-funnel">
      {header}
      {body}
    </div>
  );
}

export default WaterfallFunnel;
