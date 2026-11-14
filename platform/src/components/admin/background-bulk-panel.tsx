'use client';

import { useId, useRef, useState } from 'react';
import { UploadCloud, Ban, Download, XCircle, Info } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BULK_JOB_LIMITS_COPY, formatMb, validateBulkJobFile } from '@/lib/admin/bulk-jobs';
import type { UseBulkJobs } from '@/lib/admin/use-bulk-jobs';
import { BulkJobProgressCard } from './bulk-job-progress-card';

/** "Uploading file (2.3 MB)… 45% — keep this window open until it starts." (role=status) */
export function BulkSendingStatus({ sending }: { sending: NonNullable<UseBulkJobs['sending']> }) {
  const pct = sending.fraction == null ? null : Math.round(sending.fraction * 100);
  return (
    <div role="status" className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2.5 text-sm text-gray-700">
      <p>
        Uploading file ({formatMb(sending.size)})…{pct != null ? ` ${pct}%` : ''} — keep this window open until it starts.
      </p>
      {pct != null && (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-gray-200" aria-hidden="true">
          <div className="h-full rounded-full bg-[var(--brand-primary)]" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

/** The start error (400 / 409 / network), shared by the dialog panel and the page section. */
export function BulkStartError({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
      <XCircle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

/**
 * Excel bulk-action panel for the BACKGROUND-JOB endpoints (outlet bulk upload / bulk deactivate).
 * Template download, limits copy, a file picker with a client pre-check (.xlsx, ≤ 8 MB), the
 * file-transfer progress, then the live job card. All job/start state lives in the page-level
 * `useBulkJobs`, so closing the dialog never loses progress or a start error.
 */
export function BackgroundBulkPanel({
  instructions,
  templateUrl,
  templateFileName = 'template.xlsx',
  jobs,
  onViewRecent,
}: {
  instructions?: React.ReactNode;
  templateUrl: string;
  templateFileName?: string;
  jobs: UseBulkJobs;
  /** Runs when the finished card's "View in Recent …" link is used (e.g. close the dialog). */
  onViewRecent?: () => void;
}) {
  const { copy } = jobs;
  const inputRef = useRef<HTMLInputElement>(null);
  const busyNoteId = useId();
  // Only a start made while THIS panel is open moves focus (never on re-open).
  const [seqAtMount] = useState(jobs.startSeq);
  const [file, setFile] = useState<File | null>(null);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const sending = jobs.sending != null;
  const blocked = jobs.busy || sending;

  const downloadTemplate = async () => {
    setDownloadingTemplate(true);
    setLocalError(null);
    try {
      const res = await fetch(templateUrl, { method: 'GET', credentials: 'include' });
      if (!res.ok) {
        setLocalError(res.status === 403 ? 'You are not allowed to download the template.' : `Template download failed (${res.status}).`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = templateFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      setLocalError('Could not download the template. Please try again.');
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const resetPicker = () => {
    setFile(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const pick = (f: File | null) => {
    if (blocked) return; // guard: never swap the file mid-send / while a job runs
    setLocalError(null);
    if (!f) {
      setFile(null);
      return;
    }
    const problem = validateBulkJobFile(f);
    if (problem) {
      setLocalError(problem);
      resetPicker();
      return;
    }
    setFile(f);
  };

  const doStart = async () => {
    if (!file || blocked) return;
    setLocalError(null);
    const ok = await jobs.start(file);
    if (ok) resetPicker();
  };

  const retry = () => {
    jobs.clear();
    resetPicker();
    setLocalError(null);
    inputRef.current?.focus();
  };

  const error = localError ?? jobs.startError;
  const focusSignal = jobs.startSeq > seqAtMount ? jobs.startSeq : 0;

  return (
    <div className="flex flex-col gap-3">
      {instructions && <p className="text-sm text-gray-500">{instructions}</p>}

      <p className="flex items-start gap-1.5 text-xs text-gray-500">
        <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" aria-hidden="true" />
        <span>{BULK_JOB_LIMITS_COPY}</span>
      </p>

      <div>
        <button
          type="button"
          onClick={downloadTemplate}
          disabled={downloadingTemplate}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400"
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          {downloadingTemplate ? 'Preparing…' : 'Download template'}
        </button>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <input
          ref={inputRef}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          aria-label="Choose an .xlsx file"
          disabled={blocked}
          onChange={(e) => pick(e.target.files?.[0] ?? null)}
          className="block w-full text-sm text-gray-600 file:mr-3 file:min-h-[44px] file:rounded-lg file:border-0 file:bg-gray-100 file:px-3 file:py-2 file:text-sm file:font-medium file:text-gray-700 hover:file:bg-gray-200 disabled:opacity-50"
        />
        <Button
          variant="primary"
          onClick={doStart}
          disabled={!file || blocked}
          loading={sending}
          className="shrink-0 min-h-[44px]"
          aria-describedby={jobs.busy ? busyNoteId : undefined}
        >
          {jobs.kind === 'SITE_DEACTIVATE' ? (
            <Ban className="h-4 w-4" aria-hidden="true" />
          ) : (
            <UploadCloud className="h-4 w-4" aria-hidden="true" />
          )}
          {copy.action}
        </Button>
      </div>

      {jobs.sending && <BulkSendingStatus sending={jobs.sending} />}

      {jobs.busy && (
        <p id={busyNoteId} className="text-sm text-gray-600">
          {copy.aNoun} is in progress. You can start another once it finishes.
        </p>
      )}

      {error && <BulkStartError message={error} />}

      {jobs.activeJobId != null && (
        <BulkJobProgressCard
          job={jobs.activeJob}
          kind={jobs.kind}
          pollError={jobs.pollError}
          onRetry={retry}
          onDismiss={jobs.clear}
          focusSignal={focusSignal}
          onViewRecent={onViewRecent}
        />
      )}
    </div>
  );
}

export default BackgroundBulkPanel;
