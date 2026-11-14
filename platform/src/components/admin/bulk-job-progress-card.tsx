'use client';

import { useEffect, useRef } from 'react';
import { CheckCircle2, Clock, Download, Loader2, RotateCcw, XCircle, AlertTriangle, X, List } from 'lucide-react';
import {
  BULK_JOB_COPY,
  bulkJobResultUrl,
  formatCount,
  jobCountItems,
  type BulkJob,
  type BulkJobKind,
} from '@/lib/admin/bulk-jobs';
import { cn } from '@/lib/utils';

const ACTION_BTN =
  'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400';

const TONE: Record<'good' | 'neutral' | 'bad', string> = {
  good: 'text-emerald-700',
  neutral: 'text-gray-800',
  bad: 'text-red-700',
};

/**
 * Progress card for ONE background bulk job: Queued → Running (determinate bar once totalRows is
 * known, indeterminate before) → Succeeded (per-kind counts + report download + Dismiss) → Failed
 * (message + Try again). Purely presentational — polling lives in `useBulkJobs`.
 */
export function BulkJobProgressCard({
  job,
  kind,
  pollError,
  onRetry,
  onDismiss,
  focusSignal = 0,
  onViewRecent,
}: {
  /** null = just started, first poll not back yet. */
  job: BulkJob | null;
  kind: BulkJobKind;
  pollError?: string | null;
  /** Shown on FAILED as "Try again". */
  onRetry?: () => void;
  /** Shown on SUCCEEDED as "Dismiss". */
  onDismiss?: () => void;
  /** When this changes to a value > 0, focus moves to the card heading (after a successful start). */
  focusSignal?: number;
  /** When given, a finished card links to the page's recent list (and this runs, e.g. to close the dialog). */
  onViewRecent?: () => void;
}) {
  const copy = BULK_JOB_COPY[kind];
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusSignal > 0) headingRef.current?.focus();
  }, [focusSignal]);

  const status = job?.status ?? 'QUEUED';
  const total = job?.totalRows ?? 0;
  const processed = Math.min(job?.processedRows ?? 0, total || Number.MAX_SAFE_INTEGER);
  const determinate = status === 'RUNNING' && total > 0;
  const pct = determinate ? Math.round((processed / total) * 100) : 0;

  const headline =
    status === 'QUEUED'
      ? 'Waiting to start…'
      : status === 'RUNNING'
        ? determinate
          ? `Processing ${formatCount(processed)} of ${formatCount(total)} rows`
          : 'Processing… counting rows'
        : status === 'SUCCEEDED'
          ? `${copy.Noun} finished — ${formatCount(job?.totalRows ?? job?.processedRows)} rows.`
          : `${copy.Noun} failed.`;

  // Status transitions only — announced politely, never the per-poll counter.
  const announcement = !job
    ? `${copy.Noun} starting…`
    : status === 'QUEUED'
      ? `${copy.Noun} queued.`
      : status === 'RUNNING'
        ? `${copy.Noun} in progress.`
        : status === 'SUCCEEDED'
          ? `${copy.Noun} finished.`
          : `${copy.Noun} failed.`;

  return (
    <div
      className={cn(
        'rounded-xl border p-4',
        status === 'SUCCEEDED' && (job?.errorCount ? 'border-amber-200 bg-amber-50' : 'border-emerald-200 bg-emerald-50'),
        status === 'FAILED' && 'border-red-200 bg-red-50',
        (status === 'QUEUED' || status === 'RUNNING') && 'border-gray-200 bg-white',
      )}
      data-testid="bulk-job-card"
    >
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      <div className="flex items-start gap-2">
        {status === 'QUEUED' && <Clock className="h-5 w-5 text-gray-500 mt-0.5 shrink-0" aria-hidden="true" />}
        {status === 'RUNNING' && <Loader2 className="h-5 w-5 text-gray-500 mt-0.5 shrink-0 animate-spin" aria-hidden="true" />}
        {status === 'SUCCEEDED' &&
          (job?.errorCount ? (
            <AlertTriangle className="h-5 w-5 text-amber-600 mt-0.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-5 w-5 text-emerald-600 mt-0.5 shrink-0" aria-hidden="true" />
          ))}
        {status === 'FAILED' && <XCircle className="h-5 w-5 text-red-600 mt-0.5 shrink-0" aria-hidden="true" />}

        <div className="min-w-0 flex-1">
          {job?.fileName && <p className="truncate text-xs text-gray-500">{job.fileName}</p>}

          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-gray-900 focus:outline-none focus-visible:underline">
            {headline}
          </h3>

          {status === 'RUNNING' && (
            <>
              <div
                role="progressbar"
                aria-label={`${copy.Noun} progress`}
                aria-valuemin={determinate ? 0 : undefined}
                aria-valuemax={determinate ? total : undefined}
                aria-valuenow={determinate ? processed : undefined}
                aria-valuetext={determinate ? `${formatCount(processed)} of ${formatCount(total)} rows` : 'Counting rows'}
                className="mt-2 h-2 w-full overflow-hidden rounded-full bg-gray-200"
              >
                {determinate ? (
                  <div
                    className="h-full rounded-full bg-[var(--brand-primary)] transition-[width] duration-500"
                    style={{ width: `${pct}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 animate-pulse rounded-full bg-[var(--brand-primary)]" />
                )}
              </div>
              <p className="mt-1 text-xs text-gray-500">You can leave this page — the {copy.noun} keeps running.</p>
            </>
          )}

          {status === 'SUCCEEDED' && job && (
            <>
              <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600">
                {jobCountItems(job).map((c) => (
                  <div key={c.label} className="flex gap-1">
                    <dt>{c.label}:</dt>
                    <dd className={cn('font-semibold', TONE[c.tone])}>{formatCount(c.value)}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-3 flex flex-wrap gap-2">
                {job.hasResult && (
                  <a href={bulkJobResultUrl(job.id)} download className={ACTION_BTN}>
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Download report
                  </a>
                )}
                {onViewRecent && (
                  <a href={`#${copy.recentId}`} onClick={onViewRecent} className={ACTION_BTN}>
                    <List className="h-4 w-4" aria-hidden="true" />
                    View in {copy.recentTitle}
                  </a>
                )}
                {onDismiss && (
                  <button type="button" onClick={onDismiss} className={ACTION_BTN}>
                    <X className="h-4 w-4" aria-hidden="true" />
                    Dismiss
                  </button>
                )}
              </div>
            </>
          )}

          {status === 'FAILED' && (
            <>
              <p className="mt-1 text-sm text-red-700">
                {job?.errorMessage || 'Something went wrong while processing the file.'}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {job?.hasResult && (
                  <a href={bulkJobResultUrl(job.id)} download className={ACTION_BTN}>
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Download report
                  </a>
                )}
                {onRetry && (
                  <button type="button" onClick={onRetry} className={ACTION_BTN}>
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    Try again
                  </button>
                )}
              </div>
            </>
          )}

          {pollError && <p className="mt-2 text-xs text-amber-700">{pollError}</p>}
        </div>
      </div>
    </div>
  );
}

export default BulkJobProgressCard;
