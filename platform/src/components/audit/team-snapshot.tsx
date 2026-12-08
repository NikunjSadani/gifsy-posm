'use client';

/**
 * Auditor team snapshot (docs/plans/MULTI-AUDITOR-PLAN.md §6) — shared by the Auditor Admin's Team tab
 * (`/auditor-admin`) and HO's Team page (`/admin/team`). One row per auditor for a date range (IST days,
 * default last 30): assigned, approved, rejected, element changes proposed, pending now, waiting on HO
 * (owner 2026-12-08: items with HO are not in pending now / oldest pending), average time to decide,
 * oldest pending, overruled by HO; then a bar chart of decisions per auditor (per week over 60 days; it
 * scrolls sideways on a phone) with the exact numbers in a collapsible table. Deactivated auditors with
 * activity in the range are labelled "Inactive". A RED banner calls out installations waiting with no
 * auditor assigned. `viewer="AUDITOR_ADMIN"` words the fixes as "ask Head Office …" (they can't add
 * users). An un-assumed Gifsy operator gets a plain "not available in platform view" note.
 */

import { useEffect, useState } from 'react';
import { Info, RefreshCw, Users } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { UnassignedBanner } from '@/components/audit/no-auditor-banner';
import {
  fetchTeamStats,
  istToday,
  shiftDay,
  daySpan,
  formatHours,
  isPlatformViewError,
  MAX_RANGE_DAYS,
  PLATFORM_VIEW_MESSAGE,
  type TeamStats,
  type TeamAuditorStats,
  type TeamViewer,
} from '@/lib/audit/team-stats';

/** Ranges longer than this are charted (and tabled) per week, not per day, so the bars stay readable. */
const WEEKLY_OVER_DAYS = 60;

interface Period {
  /** First IST day of the period (the day itself, or the week's first day). */
  label: string;
  decided: number;
}

/** Per-day figures, or 7-day buckets (from the range's first day) when the range is over 60 days. */
function toPeriods(daily: TeamAuditorStats['daily'], perWeek: boolean): Period[] {
  if (!perWeek) return daily.map((d) => ({ label: d.date, decided: d.decided }));
  const out: Period[] = [];
  for (let i = 0; i < daily.length; i += 7) {
    const chunk = daily.slice(i, i + 7);
    out.push({ label: chunk[0].date, decided: chunk.reduce((s, d) => s + d.decided, 0) });
  }
  return out;
}

const PRESETS = [7, 30, 90] as const;

const INPUT_CLASS =
  'rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:border-[var(--brand-primary)] focus:ring-[var(--brand-primary)]/20';

function rangeError(from: string, to: string): string | null {
  if (!from || !to) return 'Choose both a start and an end date.';
  if (from > to) return 'The start date must be on or before the end date.';
  if (daySpan(from, to) > MAX_RANGE_DAYS) return `Choose a range of ${MAX_RANGE_DAYS} days or fewer.`;
  return null;
}

export function TeamSnapshot({ viewer = 'HO' }: { viewer?: TeamViewer } = {}) {
  const [to, setTo] = useState(() => istToday());
  const [from, setFrom] = useState(() => shiftDay(istToday(), -29));
  const [data, setData] = useState<TeamStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // An un-assumed Gifsy operator: the figures are tenant-only — say so plainly, no dead-end retry.
  const [platformView, setPlatformView] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const invalid = rangeError(from, to);
  const requestKey = invalid ? null : `${from}|${to}|${reloadKey}`;

  // A new valid range or a retry shows the spinner again — adjusted during render, not in the effect.
  const [prevKey, setPrevKey] = useState(requestKey);
  if (prevKey !== requestKey) {
    setPrevKey(requestKey);
    if (requestKey) {
      setLoading(true);
      setError(null);
    }
  }

  useEffect(() => {
    if (!requestKey) return;
    let cancelled = false;
    fetchTeamStats({ from, to }).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setData(res.data);
        setError(null);
        setPlatformView(false);
      } else if (isPlatformViewError(res)) {
        setData(null);
        setError(null);
        setPlatformView(true);
      } else {
        setData(null);
        setError(res.error || 'Could not load the team figures.');
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestKey encodes from/to/reloadKey
  }, [requestKey]);

  const applyPreset = (n: number) => {
    const today = istToday();
    setTo(today);
    setFrom(shiftDay(today, -(n - 1)));
  };
  const activePreset = to === istToday() ? PRESETS.find((n) => from === shiftDay(to, -(n - 1))) : undefined;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Auditor team</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            How much each auditor was given and decided in the chosen dates (India time).
          </p>
        </div>
        <button
          onClick={() => setReloadKey((k) => k + 1)}
          disabled={loading || !!invalid}
          aria-label="Refresh"
          className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 hover:border-gray-300 disabled:opacity-50 active:scale-95 transition-all"
        >
          <RefreshCw className={`h-4 w-4 ${loading && !invalid ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {/* Date range — presets + custom from/to, one row above the figures. */}
      <div className="flex flex-wrap items-end gap-3 bg-white rounded-2xl border border-gray-100 shadow-sm p-3">
        <div className="flex gap-1" role="group" aria-label="Quick ranges">
          {PRESETS.map((n) => (
            <button
              key={n}
              onClick={() => applyPreset(n)}
              aria-pressed={activePreset === n}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium border transition-colors ${
                activePreset === n
                  ? 'bg-[var(--brand-primary)] border-[var(--brand-primary)] text-white'
                  : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
              }`}
            >
              Last {n} days
            </button>
          ))}
        </div>
        <label className="flex flex-col text-xs font-medium text-gray-600">
          From
          <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className={INPUT_CLASS} />
        </label>
        <label className="flex flex-col text-xs font-medium text-gray-600">
          To
          <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className={INPUT_CLASS} />
        </label>
      </div>

      {invalid ? (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800">{invalid}</p>
      ) : loading ? (
        <div className="flex justify-center py-16">
          <Spinner size="lg" />
        </div>
      ) : platformView ? (
        <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
          <Info className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{PLATFORM_VIEW_MESSAGE}</span>
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-12 px-6">
          <p className="text-sm text-gray-600">{error}</p>
          <button
            onClick={() => setReloadKey((k) => k + 1)}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            Try again
          </button>
        </div>
      ) : data ? (
        <>
          <UnassignedBanner count={data.unassignedPending} viewer={viewer} />
          {data.auditors.length === 0 ? (
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-12 px-6">
              <Users className="mx-auto h-8 w-8 text-gray-300" aria-hidden="true" />
              <p className="mt-2 text-sm font-medium text-gray-700">No auditors yet</p>
              <p className="text-xs text-gray-500 mt-1">
                {viewer === 'AUDITOR_ADMIN'
                  ? 'Ask Head Office to add or re-activate an auditor.'
                  : 'Create an Auditor login in Admin → Users.'}{' '}
                New installations are shared out between active auditors.
              </p>
            </div>
          ) : (
            <>
              <FiguresTable auditors={data.auditors} />
              <DecisionsChart auditors={data.auditors} />
            </>
          )}
        </>
      ) : null}
    </div>
  );
}

const TH = 'px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-gray-500 whitespace-nowrap';
const TD = 'px-3 py-2 text-sm text-gray-800 tabular-nums whitespace-nowrap';

function FiguresTable({ auditors }: { auditors: TeamAuditorStats[] }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-x-auto">
      <table className="min-w-full" aria-label="Auditor figures">
        <thead className="bg-gray-50 border-b border-gray-100">
          <tr>
            <th scope="col" className={TH}>Auditor</th>
            <th scope="col" className={TH}>Assigned</th>
            <th scope="col" className={TH}>Approved</th>
            <th scope="col" className={TH}>Rejected</th>
            <th scope="col" className={TH}>Element changes proposed</th>
            <th scope="col" className={TH}>Pending now</th>
            <th scope="col" className={TH}>Waiting on HO</th>
            <th scope="col" className={TH}>Avg time to decide</th>
            <th scope="col" className={TH}>Oldest pending</th>
            <th scope="col" className={TH}>Overruled by HO</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {auditors.map((a) => (
            <tr key={a.id}>
              <th scope="row" className="px-3 py-2 text-left text-sm font-semibold text-gray-900 whitespace-nowrap">
                {a.name}
                {!a.isActive && (
                  <span className="ml-2 rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-gray-600">
                    Inactive
                  </span>
                )}
              </th>
              <td className={TD}>{a.assigned}</td>
              <td className={TD}>{a.approved}</td>
              <td className={TD}>{a.rejected}</td>
              <td className={TD}>{a.elementChangesProposed}</td>
              <td className={TD}>{a.pendingNow}</td>
              <td className={TD}>{a.waitingOnHo ?? 0}</td>
              <td className={TD}>{formatHours(a.avgHoursToDecide)}</td>
              <td className={TD}>{formatHours(a.oldestPendingHours)}</td>
              <td className={TD}>{a.overruledByHo}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-3 py-2 text-[11px] text-gray-500 border-t border-gray-100 space-y-1">
        <p>
          Assigned = installations given to them in these dates that they still hold. Items later moved to another
          auditor drop out, so approved + rejected can be more than Assigned.
        </p>
        <p>
          Pending now, Waiting on HO and Oldest pending are live and not limited to the dates. Waiting on HO = an
          element change on the installation is with Head Office, so it is not counted in Pending now or Oldest
          pending.
        </p>
        <p>
          Oldest pending is measured from when the installation was (last) given to them. Average time is from then
          to their decision. Overruled by HO counts rejections that HO later approved.
        </p>
      </div>
    </div>
  );
}

/** Bar width on screen — the chart scrolls sideways rather than squashing bars on a phone. */
const BAR_SLOT_PX = 8;

function DecisionsChart({ auditors }: { auditors: TeamAuditorStats[] }) {
  const perWeek = (auditors[0]?.daily.length ?? 0) > WEEKLY_OVER_DAYS;
  const unit = perWeek ? 'week' : 'day';
  const periods = auditors.map((a) => toPeriods(a.daily, perWeek));
  const labels = periods[0]?.map((p) => p.label) ?? [];
  return (
    <section aria-labelledby="daily-heading" className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
      <h2 id="daily-heading" className="text-sm font-bold text-gray-900">Decisions per {unit}</h2>
      <p className="text-xs text-gray-500 mt-0.5">
        Approved + rejected each {unit}
        {perWeek ? ` (the range is over ${WEEKLY_OVER_DAYS} days, so it is shown per week; each week starts on the date shown)` : ''}.
        Each auditor&apos;s bars are scaled to that auditor&apos;s own busiest {unit}, so compare the numbers, not bar
        heights, across auditors. The exact numbers are in the table below the chart.
      </p>
      <div className="mt-3 space-y-4">
        {auditors.map((a, i) => (
          <Bars key={a.id} auditor={a} periods={periods[i]} unit={unit} days={a.daily.length} />
        ))}
      </div>

      <details className="mt-4 group">
        <summary className="cursor-pointer text-xs font-semibold text-[var(--brand-primary)] hover:underline">
          Show the numbers (per {unit})
        </summary>
        <div className="mt-2 overflow-x-auto max-h-80 overflow-y-auto rounded-xl border border-gray-100">
          <table className="min-w-full" aria-label={`Decisions per ${unit}`}>
            <thead className="bg-gray-50 sticky top-0">
              <tr>
                <th scope="col" className={TH}>{perWeek ? 'Week starting' : 'Day'}</th>
                {auditors.map((a) => (
                  <th key={a.id} scope="col" className={TH}>
                    {a.name}
                    {!a.isActive && ' (inactive)'}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {labels.map((label, r) => (
                <tr key={label}>
                  <th scope="row" className="px-3 py-1.5 text-left text-xs font-medium text-gray-700 whitespace-nowrap tabular-nums">
                    {label}
                  </th>
                  {auditors.map((a, c) => (
                    <td key={a.id} className="px-3 py-1.5 text-xs text-gray-800 tabular-nums">
                      {periods[c][r]?.decided ?? 0}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

function Bars({
  auditor,
  periods,
  unit,
  days,
}: {
  auditor: TeamAuditorStats;
  periods: Period[];
  unit: 'day' | 'week';
  days: number;
}) {
  const max = Math.max(1, ...periods.map((p) => p.decided));
  const total = periods.reduce((s, p) => s + p.decided, 0);
  const n = periods.length;
  const busiest = periods.find((p) => p.decided === max && total > 0);
  const summary =
    `${auditor.name}: ${total} decided over ${days} days${unit === 'week' ? ', shown per week' : ''}` +
    (busiest ? `; busiest ${unit} ${busiest.label} with ${max}` : '');
  return (
    <div>
      <p className="text-xs font-semibold text-gray-700">
        {auditor.name}
        {!auditor.isActive && <span className="ml-1 font-normal text-gray-500">(inactive)</span>}
        <span className="ml-2 font-normal text-gray-500">{total} decided</span>
      </p>
      {/* Bars + their from/to labels share ONE scroll box (same width), so the labels stay under the ends. */}
      <div className="overflow-x-auto">
        <div style={{ minWidth: n * BAR_SLOT_PX }}>
          <div role="img" aria-label={summary} className="mt-1 flex items-end gap-[2px] h-14 border-b border-gray-200">
            {periods.map((p) => (
              <div
                key={p.label}
                aria-hidden="true"
                title={`${unit === 'week' ? 'Week of ' : ''}${p.label}: ${p.decided} decided`}
                className="group relative flex-1 min-w-[2px] h-full flex items-end"
              >
                <div
                  className="w-full rounded-t-[4px] bg-[var(--brand-primary)] group-hover:brightness-90"
                  style={{ height: p.decided > 0 ? `${Math.max(6, (p.decided / max) * 100)}%` : 0 }}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-between text-[10px] text-gray-400 mt-0.5" aria-hidden="true">
            <span>{periods[0]?.label}</span>
            <span>{periods[n - 1]?.label}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

export default TeamSnapshot;
