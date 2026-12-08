'use client';

/**
 * Admin analytics dashboard — the full tenant view: KPI cards, the execution funnel (click a
 * stage → drill-down), a geo heatmap of every site, and vendor scorecards (click a vendor →
 * drill-down). Plus an Excel export. Every widget loads/errors independently — a slow or failed
 * one never blanks the rest. The backend scopes the data to the admin's tenant automatically.
 *
 * The Execution funnel carries an All / App / Manual toggle (`?mode=`, FUNNEL-RECCE-MODE-TOGGLE-PLAN
 * D1–D8). ALL reuses the plain summary; App / Manual fetch a mode-scoped waterfall for the funnel
 * ONLY — KPI tiles, the map and scorecards are never filtered (D7). A funnel-row drill-down (and
 * its Excel) carries the mode the clicked numbers were computed for.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { KpiCards } from '@/components/analytics/KpiCards';
import { NoAuditorBanner } from '@/components/audit/no-auditor-banner';
import { WaterfallFunnel } from '@/components/analytics/WaterfallFunnel';
import { GeoMap } from '@/components/analytics/GeoMap';
import { VendorScorecards } from '@/components/analytics/VendorScorecards';
import { ExportButton } from '@/components/analytics/ExportButton';
import { MetricDrilldownSheet } from '@/components/ui/metric-drilldown-sheet';
import { Spinner } from '@/components/ui/spinner';
import {
  fetchSummary,
  fetchVendorScorecards,
  fetchGeo,
  fetchAnalyticsDrilldown,
  fetchFunnelWaterfall,
  drilldownExportUrl,
  funnelDrillScope,
  type AnalyticsSummary,
  type VendorScorecard,
  type GeoResult,
  type AnalyticsStage,
  type AnalyticsMetric,
  type RecceModeFilter,
} from '@/lib/analytics/api';
import { useFunnelMode } from '@/lib/analytics/use-funnel-mode';

interface Widget<T> {
  loading: boolean;
  error: string | null;
  data: T | null;
}

const initial = <T,>(): Widget<T> => ({ loading: true, error: null, data: null });

/** The active drill-down target for the shared sheet, or null when closed. */
interface DrillTarget {
  metric: AnalyticsMetric;
  title: string;
  /** When set, the sheet narrows to one vendor (scorecard-row drill-down), scoped server-side. */
  vendorId?: string;
  /** Execution-funnel rows only: the recce mode of the clicked numbers (undefined = unfiltered). */
  recceMode?: RecceModeFilter;
}

// Pure loaders: fetch → widget state. State is set by the caller AFTER the await, so the mount
// effects never set state synchronously.
async function getSummary(): Promise<Widget<AnalyticsSummary>> {
  const res = await fetchSummary();
  return res.success ? { loading: false, error: null, data: res.data } : { loading: false, error: res.error, data: null };
}
async function getScorecards(): Promise<Widget<VendorScorecard[]>> {
  const res = await fetchVendorScorecards();
  return res.success ? { loading: false, error: null, data: res.data.items } : { loading: false, error: res.error, data: null };
}
async function getGeo(st: AnalyticsStage): Promise<Widget<GeoResult>> {
  const res = await fetchGeo(st);
  return res.success ? { loading: false, error: null, data: res.data } : { loading: false, error: res.error, data: null };
}

export default function AdminAnalyticsPage() {
  // `useSearchParams` (the funnel's `?mode=`) needs a Suspense boundary in the App Router.
  return (
    <Suspense
      fallback={
        <div className="flex justify-center py-16">
          <Spinner size="lg" />
        </div>
      }
    >
      <AdminAnalyticsInner />
    </Suspense>
  );
}

function AdminAnalyticsInner() {
  const [summary, setSummary] = useState<Widget<AnalyticsSummary>>(initial);
  const [scorecards, setScorecards] = useState<Widget<VendorScorecard[]>>(initial);
  const [geo, setGeo] = useState<Widget<GeoResult>>(initial);
  const [stage, setStage] = useState<AnalyticsStage>('recce');
  const [drill, setDrill] = useState<DrillTarget | null>(null);

  const loadSummary = useCallback(() => {
    setSummary((s) => ({ ...s, loading: true, error: null }));
    void getSummary().then(setSummary);
  }, []);

  const loadScorecards = useCallback(() => {
    setScorecards((s) => ({ ...s, loading: true, error: null }));
    void getScorecards().then(setScorecards);
  }, []);

  // Geo generation: EVERY geo request (stage effect, Refresh, Retry) takes a ticket; only the
  // newest ticket's response is applied, so a slow earlier lens/refresh can't overwrite a newer one.
  const geoGen = useRef(0);
  const loadGeo = useCallback((st: AnalyticsStage) => {
    const gen = ++geoGen.current;
    setGeo((s) => ({ ...s, loading: true, error: null }));
    void getGeo(st).then((w) => {
      if (gen === geoGen.current) setGeo(w);
    });
  }, []);

  // Initial load (state starts as loading, so nothing to set synchronously here).
  useEffect(() => {
    let alive = true;
    void getSummary().then((w) => alive && setSummary(w));
    void getScorecards().then((w) => alive && setScorecards(w));
    return () => {
      alive = false;
    };
  }, []);

  // Geo follows the stage lens; a superseded stage's response is dropped.
  useEffect(() => {
    const gen = ++geoGen.current;
    void getGeo(stage).then((w) => {
      if (gen === geoGen.current) setGeo(w);
    });
  }, [stage]);

  const changeStage = (st: AnalyticsStage) => {
    if (st === stage) return;
    setGeo((s) => ({ ...s, loading: true, error: null }));
    setStage(st);
  };

  // Execution funnel: ALL reuses the plain summary; App / Manual fetch a mode-scoped waterfall.
  const funnel = useFunnelMode(fetchFunnelWaterfall, {
    data: summary.data?.waterfall ?? null,
    loading: summary.loading,
    error: summary.error,
    onRetry: loadSummary,
  });

  // Bumped by Refresh so the no-auditor banner re-checks along with everything else.
  const [bannerKey, setBannerKey] = useState(0);

  const refreshAll = () => {
    setBannerKey((k) => k + 1);
    loadSummary();
    loadScorecards();
    loadGeo(stage);
    funnel.refresh();
  };

  // One fetcher for the single shared sheet; rebuilt when the target metric/vendor/mode changes so
  // the sheet re-fetches the right slice. The sheet owns paging and passes the last loaded row's id
  // as the KEYSET cursor (`afterId`); `limit: 200` is the per-page size it walks through (infinite
  // scroll) to reach ALL records.
  const drillFetcher = useMemo(
    () => (afterId?: string) =>
      fetchAnalyticsDrilldown(drill?.metric ?? 'total-outlets', {
        vendorId: drill?.vendorId,
        afterId,
        limit: 200,
        recceMode: drill?.recceMode,
      }),
    [drill?.metric, drill?.vendorId, drill?.recceMode],
  );
  // The sheet resets on the TARGET identity (metric + vendor + mode), not the display title.
  const drillTargetKey = drill ? `${drill.metric}|${drill.vendorId ?? ''}|${drill.recceMode ?? 'ALL'}` : '';

  return (
    <div className="space-y-6 fade-in">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Analytics</h1>
          <p className="text-sm text-gray-500 mt-0.5">Field execution performance across your vendors and outlets.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={refreshAll}
            className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white text-gray-700 text-sm font-medium px-3 py-2.5 hover:bg-gray-50 active:scale-95 transition-all"
          >
            <RefreshCw className="h-4 w-4" /> Refresh
          </button>
          <ExportButton />
        </div>
      </div>

      {/* Multi-auditor plan §4.6: installations waiting with NO auditor are called out loudly. */}
      <NoAuditorBanner refreshKey={bannerKey} />

      <KpiCards
        kpis={summary.data?.kpis ?? null}
        byRecceMode={summary.data?.byRecceMode ?? null}
        loading={summary.loading}
        error={summary.error}
        onRetry={loadSummary}
        onMetricClick={(metric, label) => setDrill({ metric, title: label })}
      />

      <div className="grid lg:grid-cols-2 gap-4">
        <WaterfallFunnel
          waterfall={funnel.data}
          loading={funnel.loading}
          error={funnel.error}
          onRetry={funnel.retry}
          mode={funnel.mode}
          dataMode={funnel.dataMode}
          onModeChange={funnel.setMode}
          onStageClick={(metric, label, recceMode) => setDrill({ metric, ...funnelDrillScope(label, recceMode) })}
        />
        <GeoMap
          points={geo.data?.points ?? null}
          total={geo.data?.total}
          truncated={geo.data?.truncated}
          stage={stage}
          onStageChange={changeStage}
          loading={geo.loading}
          error={geo.error}
          onRetry={() => loadGeo(stage)}
        />
      </div>

      <VendorScorecards
        items={scorecards.data}
        loading={scorecards.loading}
        error={scorecards.error}
        onRetry={loadScorecards}
        onVendorClick={(v) =>
          setDrill({ metric: 'recce', vendorId: v.vendorId, title: `${v.vendorName} — records` })
        }
      />

      {/* One unified drill-down sheet for every drillable tile. No admin-accessible recce detail
          page exists, so rows render un-linked (onItemHref omitted) — the sheet still shows outlet
          code/name/status + the element breakdown, which is the drill-down detail. */}
      <MetricDrilldownSheet
        open={drill !== null}
        title={drill?.title ?? ''}
        targetKey={drillTargetKey}
        onClose={() => setDrill(null)}
        fetcher={drillFetcher}
        exportHref={drill ? drilldownExportUrl(drill.metric, { vendorId: drill.vendorId, recceMode: drill.recceMode }) : null}
      />
    </div>
  );
}
