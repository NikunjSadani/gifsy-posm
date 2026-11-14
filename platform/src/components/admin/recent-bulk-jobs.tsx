'use client';

import { Download } from 'lucide-react';
import { bulkJobResultUrl, formatCount, jobCountItems, type BulkJob, type BulkJobStatus } from '@/lib/admin/bulk-jobs';
import type { UseBulkJobs } from '@/lib/admin/use-bulk-jobs';
import { BulkJobProgressCard } from './bulk-job-progress-card';
import { BulkSendingStatus, BulkStartError } from './background-bulk-panel';
import { cn } from '@/lib/utils';

const STATUS_LABEL: Record<BulkJobStatus, string> = {
  QUEUED: 'Queued',
  RUNNING: 'Running',
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
};
const STATUS_STYLE: Record<BulkJobStatus, string> = {
  QUEUED: 'bg-gray-100 text-gray-700',
  RUNNING: 'bg-blue-50 text-blue-700',
  SUCCEEDED: 'bg-emerald-50 text-emerald-700',
  FAILED: 'bg-red-50 text-red-700',
};

/** Always India time — the app's audience — regardless of the viewer's machine clock zone. */
export function formatJobTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });
}

function counts(job: BulkJob): React.ReactNode {
  if (job.status === 'SUCCEEDED') {
    return jobCountItems(job).map((c, i) => (
      <span key={c.label} className={c.tone === 'bad' ? 'text-red-700 font-medium' : undefined}>
        {i > 0 && ' · '}
        {c.label} {formatCount(c.value)}
      </span>
    ));
  }
  if (job.status === 'RUNNING' && job.totalRows) {
    return `${formatCount(job.processedRows)} of ${formatCount(job.totalRows)} rows`;
  }
  if (job.status === 'FAILED') return job.errorMessage || 'Failed';
  return '—';
}

/**
 * Recent jobs for one background-job kind: the live card of the job in flight (if any), the
 * file-transfer status / start error when the dialog is closed, and the last ~10 jobs with
 * when / file / by / status / counts / report download.
 */
export function RecentBulkJobs({
  jobs,
  showStartState = true,
}: {
  jobs: UseBulkJobs;
  /** Show the sending status + start error here (pass false while the dialog that shows them is open). */
  showStartState?: boolean;
}) {
  const { jobs: list, listLoading, listError, copy } = jobs;

  return (
    <section id={copy.recentId} aria-label={copy.recentTitle} className="scroll-mt-4 rounded-xl border border-gray-200 bg-white p-4">
      <h2 className="text-sm font-semibold text-gray-900">{copy.recentTitle}</h2>

      {showStartState && jobs.sending && (
        <div className="mt-3">
          <BulkSendingStatus sending={jobs.sending} />
        </div>
      )}
      {showStartState && jobs.startError && (
        <div className="mt-3">
          <BulkStartError message={jobs.startError} />
        </div>
      )}

      {jobs.busy && (
        <div className="mt-3">
          <BulkJobProgressCard job={jobs.activeJob} kind={jobs.kind} pollError={jobs.pollError} />
        </div>
      )}

      {listLoading ? (
        <p className="mt-2 text-sm text-gray-500">Loading…</p>
      ) : listError ? (
        <p className="mt-2 text-sm text-red-700">{listError}</p>
      ) : list.length === 0 ? (
        <p className="mt-2 text-sm text-gray-500">No {copy.plural} yet.</p>
      ) : (
        <ul className="mt-2 divide-y divide-gray-100">
          {list.map((job) => (
            <li key={job.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className="w-28 shrink-0 text-xs text-gray-500">{formatJobTime(job.createdAt)}</span>
              <span className="min-w-0 flex-1 truncate text-gray-900" title={job.fileName ?? undefined}>
                {job.fileName || 'Untitled file'}
                {job.createdByName && <span className="text-xs text-gray-500"> · by {job.createdByName}</span>}
              </span>
              <span className={cn('rounded px-1.5 py-0.5 text-xs font-medium', STATUS_STYLE[job.status])}>
                {STATUS_LABEL[job.status]}
              </span>
              <span className="w-full text-xs text-gray-600 sm:w-auto">{counts(job)}</span>
              {job.hasResult && (
                <a
                  href={bulkJobResultUrl(job.id)}
                  download
                  aria-label={`Download report for ${job.fileName || `this ${copy.noun}`}`}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--brand-primary)] hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Report
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default RecentBulkJobs;
