'use client';

/**
 * ASM dashboard: how many recces await review, the site-execution funnel (waterfall), and a
 * quick link into the approval queue. Every panel has its own loading / error state; the funnel
 * degrades gracefully if only one of the calls fails.
 *
 * Every funnel tile is a button that opens the shared `MetricDrilldownSheet` for that stage — the
 * sheet lists the underlying outlet records (scoped server-side) and a per-element-type rollup,
 * and deep-links recce-backed rows into the recce detail view.
 *
 * The Execution funnel carries the All / App / Manual toggle (`?mode=`, FUNNEL-RECCE-MODE-TOGGLE-PLAN
 * D1–D8): the waterfall + each tile's drill-down/Excel narrow by recce mode (Outlets never does, D2);
 * under Manual the ASM-approved tile is a greyed, non-clickable N/A (D3). The pending-review count and
 * the element funnel are NOT filtered (D7).
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ClipboardCheck,
  MapPin,
  CheckCircle2,
  Hammer,
  ShieldCheck,
  Clock,
  ArrowRight,
  ChevronRight,
  RefreshCw,
  AlertTriangle,
} from 'lucide-react';
import { fetchWaterfall, fetchQueue, fetchRecords, recordsExportUrl, type Waterfall, type ApprovalRecord } from '@/lib/review/api';
import {
  fetchSummary,
  funnelDrillScope,
  ASM_NOT_APPLICABLE_LABEL,
  FUNNEL_COUNTS_CAPTION,
  type ElementFunnelRow,
  type RecceModeFilter,
} from '@/lib/analytics/api';
import { useFunnelMode } from '@/lib/analytics/use-funnel-mode';
import { Spinner } from '@/components/ui/spinner';
import { MetricDrilldownSheet } from '@/components/ui/metric-drilldown-sheet';
import { ElementFunnel } from '@/components/analytics/ElementFunnel';
import { RecceModeToggle } from '@/components/analytics/RecceModeToggle';

interface DashboardState {
  loading: boolean;
  /** The pending-queue fetch error (the funnel loads/fails on its own). */
  queueError: string | null;
  pending: number | null;
  /** Per-element funnel for this ASM's territory (from the scoped analytics summary). */
  elementFunnels: ElementFunnelRow[] | null;
  /** True only when the elementFunnels fetch itself failed (the funnel/queue may still have loaded). */
  elementFunnelsError: boolean;
}

/** The active drill-down target (which funnel stage the sheet is showing), or null when closed. */
interface DrillTarget {
  stage: string;
  title: string;
  /** The recce mode of the clicked tile's numbers (undefined = unfiltered, e.g. Outlets). */
  recceMode?: RecceModeFilter;
}

/** Whole-number percentage of `value` against `total`, or null when there's no denominator. */
function pctOf(value: number, total: number): number | null {
  if (!total || total <= 0) return null;
  return Math.round((value / total) * 100);
}

/** The approval waterfall for one recce mode (stable module-level fetcher for `useFunnelMode`). */
function fetchModeWaterfall(mode: RecceModeFilter) {
  return fetchWaterfall({ recceMode: mode });
}

/** Queue count + element funnel (both UNFILTERED by recce mode). State is set after the await. */
async function getDashboard(): Promise<DashboardState> {
  // The element-wise funnel rides the SCOPED analytics summary (territory-confined server-side for
  // an ASM). It loads/fails INDEPENDENTLY of the approval waterfall + queue, so a summary error
  // never blanks the main dashboard.
  const [queue, summary] = await Promise.all([fetchQueue({ limit: 1 }), fetchSummary()]);
  return {
    loading: false,
    queueError: queue.success ? null : queue.error || 'Could not load the dashboard.',
    pending: queue.success ? queue.data.total : null,
    elementFunnels: summary.success ? summary.data.elementFunnels : null,
    elementFunnelsError: !summary.success,
  };
}

export default function ReviewDashboardPage() {
  // `useSearchParams` (the funnel's `?mode=`) needs a Suspense boundary in the App Router.
  return (
    <Suspense
      fallback={
        <div className="flex justify-center py-16">
          <Spinner size="lg" />
        </div>
      }
    >
      <ReviewDashboardInner />
    </Suspense>
  );
}

function ReviewDashboardInner() {
  const [state, setState] = useState<DashboardState>({
    loading: true,
    queueError: null,
    pending: null,
    elementFunnels: null,
    elementFunnelsError: false,
  });
  const [drill, setDrill] = useState<DrillTarget | null>(null);

  // The funnel (approval waterfall) is mode-scoped and owns its fetch + race guard.
  const funnel = useFunnelMode<Waterfall>(fetchModeWaterfall);

  useEffect(() => {
    let alive = true;
    void getDashboard().then((s) => alive && setState(s));
    return () => {
      alive = false;
    };
  }, []);

  const reload = () => {
    setState((s) => ({ ...s, loading: true, queueError: null, elementFunnelsError: false }));
    void getDashboard().then(setState);
    funnel.refresh();
  };

  // A recce-backed row deep-links into the recce detail; non-recce rows stay plain.
  const itemHref = useCallback(
    (item: ApprovalRecord) => (item.recceId ? `/review/recces/${item.recceId}` : null),
    [],
  );
  // Rebuilt when the target stage/mode changes (so the sheet re-fetches the right slice). The sheet
  // owns paging and passes the last loaded row's id as the KEYSET cursor (`afterId`); `limit: 200`
  // is the per-page size it walks through (infinite scroll) to reach ALL records for the stage.
  const fetcher = useMemo(
    () => (afterId?: string) =>
      fetchRecords(drill?.stage ?? 'outlets', { afterId, limit: 200, recceMode: drill?.recceMode }),
    [drill?.stage, drill?.recceMode],
  );

  const wf = funnel.data;
  const shownMode = funnel.dataMode;
  const refreshing = funnel.loading && wf != null;
  const asmNa = shownMode === 'MANUAL';
  // A mode-scoped tile opens its drill-down narrowed to the mode of the numbers on screen.
  const openTile = (stage: string, label: string, modeScoped = true) =>
    setDrill({ stage, ...funnelDrillScope(label, modeScoped ? shownMode : undefined) });

  const initialLoading = state.loading && state.pending == null && funnel.loading && wf == null;
  const fatal = !state.loading && state.queueError && !funnel.loading && funnel.error && wf == null;
  const busy = state.loading || funnel.loading;

  return (
    <div className="space-y-6 fade-in">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Approval dashboard</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Review field recces for your territory and keep installations moving.
          </p>
        </div>
        <button
          onClick={reload}
          disabled={busy}
          aria-label="Refresh"
          className="shrink-0 flex items-center gap-1.5 text-sm font-medium text-gray-600 hover:text-gray-900 bg-white border border-gray-200 rounded-xl px-3 py-2 active:scale-95 transition-all disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {initialLoading ? (
        <div className="flex justify-center py-16">
          <Spinner size="lg" />
        </div>
      ) : fatal ? (
        <ErrorPanel message={funnel.error || state.queueError || 'Could not load the dashboard.'} onRetry={reload} />
      ) : (
        <>
          {/* Pending review — the ASM's primary call to action (never mode-filtered). */}
          <Link
            href="/review/recces"
            className="block rounded-2xl bg-[var(--brand-primary)] text-white p-5 shadow-sm hover:bg-[var(--brand-primary-dark)] active:scale-[0.99] transition-all"
          >
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="bg-white/15 rounded-xl p-3">
                  <ClipboardCheck className="h-7 w-7" />
                </div>
                <div>
                  <p className="text-3xl font-black leading-none">
                    {state.pending ?? '—'}
                  </p>
                  <p className="text-sm text-white/90 mt-1">
                    recce{state.pending === 1 ? '' : 's'} awaiting your review
                  </p>
                </div>
              </div>
              <span className="hidden sm:flex items-center gap-1.5 text-sm font-semibold bg-white/15 rounded-xl px-3 py-2">
                Open queue <ArrowRight className="h-4 w-4" />
              </span>
            </div>
          </Link>

          {/* Execution funnel — every applicable tile opens the per-stage drill-down sheet */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-gray-700">Execution funnel</h2>
                <p className="text-xs text-gray-400">{FUNNEL_COUNTS_CAPTION}</p>
              </div>
              <RecceModeToggle value={funnel.mode} onChange={funnel.setMode} busy={funnel.loading} />
            </div>
            {wf ? (
              <div
                className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 transition-opacity ${refreshing ? 'opacity-50' : ''}`}
                aria-busy={refreshing || undefined}
                data-testid="review-funnel"
              >
                <FunnelCard
                  icon={<MapPin className="h-5 w-5" />}
                  label="Outlets"
                  value={wf.totalSites}
                  tone="gray"
                  stage="outlets"
                  inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'Outlets', false)}
                />
                <FunnelCard
                  icon={<ClipboardCheck className="h-5 w-5" />}
                  label="Recce"
                  value={wf.recced}
                  pct={pctOf(wf.sitesRecced, wf.totalSites)}
                  tone="blue"
                  stage="recce"
                  inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'Recce')}
                />
                {asmNa ? (
                  <NotApplicableCard icon={<CheckCircle2 className="h-5 w-5" />} label="ASM approved" stage="asm-approved" />
                ) : (
                  <FunnelCard
                    icon={<CheckCircle2 className="h-5 w-5" />}
                    label="ASM approved"
                    value={wf.approved}
                    tone="indigo"
                    stage="asm-approved"
                    inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'ASM approved')}
                  />
                )}
                <FunnelCard
                  icon={<ShieldCheck className="h-5 w-5" />}
                  label="HO approved"
                  value={wf.hoApproved}
                  tone="green"
                  stage="ho-approved"
                  inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'HO approved')}
                />
                <FunnelCard
                  icon={<Clock className="h-5 w-5" />}
                  label="Pending install"
                  value={wf.pendingInstall}
                  tone="orange"
                  stage="pending-install"
                  inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'Pending install')}
                />
                <FunnelCard
                  icon={<Hammer className="h-5 w-5" />}
                  label="Installed"
                  value={wf.installed}
                  pct={pctOf(wf.sitesInstalled, wf.totalSites)}
                  tone="amber"
                  stage="installed"
                  inactive={refreshing}
                  onOpen={(stage) => openTile(stage, 'Installed')}
                />
              </div>
            ) : funnel.loading ? (
              <div className="flex justify-center rounded-2xl border border-gray-100 bg-white py-10">
                <Spinner size="lg" />
              </div>
            ) : (
              <div className="rounded-2xl border border-gray-100 bg-white p-4 text-sm text-gray-500">
                <span data-testid="review-funnel-error">
                  {funnel.error ? `The funnel could not be loaded: ${funnel.error}` : 'The funnel could not be loaded right now.'}
                </span>{' '}
                <button onClick={funnel.retry} className="font-medium text-[var(--brand-primary)] hover:underline">
                  Try again
                </button>
              </div>
            )}
          </div>

          {/* The SAME funnel broken down per element type — directly below the execution funnel.
              NOT filtered by the funnel's recce mode (D7). */}
          <ElementFunnel
            rows={state.elementFunnels}
            // Show the spinner on a manual Refresh (content stays mounted once loaded) rather than
            // leaving stale element rows while the rest of the dashboard re-animates.
            loading={state.loading && !state.elementFunnelsError}
            error={state.elementFunnelsError ? 'The element funnel could not be loaded right now.' : null}
            onRetry={reload}
          />
        </>
      )}

      <MetricDrilldownSheet
        open={drill !== null}
        title={drill?.title ?? ''}
        // Reset the sheet on the TARGET identity (stage + mode), not the display title.
        targetKey={drill ? `${drill.stage}|${drill.recceMode ?? 'ALL'}` : ''}
        onClose={() => setDrill(null)}
        fetcher={fetcher}
        onItemHref={itemHref}
        exportHref={drill ? recordsExportUrl(drill.stage, { recceMode: drill.recceMode }) : null}
      />
    </div>
  );
}

const toneStyles: Record<string, string> = {
  gray: 'text-gray-600 bg-gray-100',
  blue: 'text-blue-600 bg-blue-50',
  indigo: 'text-indigo-600 bg-indigo-50',
  green: 'text-emerald-600 bg-emerald-50',
  orange: 'text-orange-600 bg-orange-50',
  amber: 'text-amber-600 bg-amber-50',
};

function FunnelCard({
  icon,
  label,
  value,
  pct,
  tone,
  stage,
  onOpen,
  inactive = false,
}: {
  icon: React.ReactNode;
  label: string;
  value: number | null;
  pct?: number | null;
  tone: keyof typeof toneStyles;
  stage: string;
  onOpen: (stage: string) => void;
  /** True while a mode change loads — the dimmed previous-mode tile is not interactive. */
  inactive?: boolean;
}) {
  const shown = value ?? '—';
  return (
    <button
      type="button"
      onClick={() => {
        if (!inactive) onOpen(stage);
      }}
      data-testid={`funnel-tile-${stage}`}
      aria-disabled={inactive || undefined}
      tabIndex={inactive ? -1 : undefined}
      aria-label={`${label}: ${shown}${pct != null ? ` (${pct}%)` : ''} — open records`}
      className={`group relative text-left rounded-2xl border border-gray-100 bg-white p-4 shadow-sm hover:border-gray-200 hover:shadow-md active:scale-[0.98] transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] ${inactive ? 'pointer-events-none' : ''}`}
    >
      <div className="flex items-start justify-between">
        <div className={`inline-flex rounded-lg p-2 ${toneStyles[tone]}`}>{icon}</div>
        <ChevronRight className="h-4 w-4 text-gray-300 group-hover:text-gray-400 transition-colors" aria-hidden />
      </div>
      <p className="text-2xl font-black text-gray-900 mt-2 leading-none">
        {shown}
        {pct != null && <span className="ml-1 text-sm font-bold text-gray-400">({pct}%)</span>}
      </p>
      <p className="text-xs text-gray-500 mt-1">{label}</p>
    </button>
  );
}

/** A greyed, non-clickable tile for a stage that doesn't apply to the mode (ASM under Manual, D3). */
function NotApplicableCard({ icon, label, stage }: { icon: React.ReactNode; label: string; stage: string }) {
  return (
    <div
      data-testid={`funnel-tile-${stage}`}
      aria-disabled="true"
      className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 p-4 text-left"
    >
      <div className="inline-flex rounded-lg p-2 text-gray-400 bg-gray-100">{icon}</div>
      <p className="text-2xl font-black text-gray-300 mt-2 leading-none">N/A</p>
      <p className="text-xs text-gray-500 mt-1">{label}</p>
      <p className="text-[11px] text-gray-400 mt-0.5">{ASM_NOT_APPLICABLE_LABEL.replace(/^N\/A — /, '')}</p>
    </div>
  );
}

function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center">
      <AlertTriangle className="h-8 w-8 text-red-500 mx-auto mb-2" />
      <p className="text-sm font-semibold text-red-800">Couldn&apos;t load the dashboard</p>
      <p className="text-sm text-red-600 mt-1">{message}</p>
      <button
        onClick={onRetry}
        className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-white bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] rounded-xl px-4 py-2 active:scale-95 transition-all"
      >
        <RefreshCw className="h-4 w-4" /> Try again
      </button>
    </div>
  );
}
