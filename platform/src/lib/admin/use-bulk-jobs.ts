'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  bulkJobsApi,
  isTerminal,
  BULK_JOB_COPY,
  BULK_JOB_POLL_MS,
  BULK_JOB_HIDDEN_POLL_MS,
  BULK_JOB_MAX_BACKOFF_MS,
  type BulkJob,
  type BulkJobCopy,
  type BulkJobKind,
  type StartJobResult,
  type UploadProgress,
} from './bulk-jobs';

export type BulkJobStarter = (file: File, onProgress?: UploadProgress) => Promise<StartJobResult>;

export interface UseBulkJobs {
  kind: BulkJobKind;
  copy: BulkJobCopy;
  /** Recent jobs of this kind (newest first), as last fetched. */
  jobs: BulkJob[];
  listLoading: boolean;
  listError: string | null;
  refresh: () => Promise<void>;
  /** The job being tracked (just started, or found running on load). Null when none. */
  activeJobId: string | null;
  /** The latest polled state of `activeJobId` — never a previous job's state. */
  activeJob: BulkJob | null;
  /** A polling problem for the active job (e.g. connection lost — retrying). */
  pollError: string | null;
  /** True while a job of this kind is queued/running (or its first poll hasn't landed yet). */
  busy: boolean;
  /** The file is being sent (before the 202). `fraction` is null until progress is known. */
  sending: { size: number; fraction: number | null } | null;
  /** Why the last start failed (400 / 409 / network). Lives here so closing the dialog can't lose it. */
  startError: string | null;
  /** Increments on every successful start (lets the panel move focus to the new card). */
  startSeq: number;
  /** Send a file and start tracking the job. Resolves true on 202. Ignored while sending/busy. */
  start: (file: File) => Promise<boolean>;
  /** Stop tracking + clear any start error (Try again / Dismiss). */
  clear: () => void;
  /** Clear a FINISHED job's card (no-op while one is in flight). */
  dismissFinished: () => void;
}

/**
 * Page-level state for one background-job kind (outlet bulk upload OR bulk deactivate):
 *  - sends the file (XHR with progress) and keeps the start error even if the dialog closes;
 *  - loads the recent list and, if a job is still QUEUED/RUNNING, tracks it (leave + return works);
 *  - polls GET /api/bulk-jobs/:id every ~2 s (~10 s while the tab is hidden; immediately on
 *    return), backs off on network/server errors (doubling, max 30 s), stops on 403/404,
 *    SUCCEEDED/FAILED and unmount;
 *  - on a terminal state refreshes the list, clears a stale 409 alert and calls `onFinished`.
 */
export function useBulkJobs(
  kind: BulkJobKind,
  starter: BulkJobStarter,
  onFinished?: (job: BulkJob) => void,
): UseBulkJobs {
  const copy = BULK_JOB_COPY[kind];
  const [jobs, setJobs] = useState<BulkJob[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  // Polled state + poll error are keyed by job id so a previous job's state never leaks through.
  const [polled, setPolled] = useState<BulkJob | null>(null);
  const [pollErr, setPollErr] = useState<{ id: string; message: string; permanent: boolean } | null>(null);
  const [sending, setSending] = useState<{ size: number; fraction: number | null } | null>(null);
  const [startErr, setStartErr] = useState<{ message: string; conflict: boolean } | null>(null);
  const [startSeq, setStartSeq] = useState(0);
  const sendingRef = useRef(false);

  // State is only set in the `.then` callback, i.e. asynchronously (safe to call from an effect).
  const refresh = useCallback(
    () =>
      bulkJobsApi.list(kind, 10).then((res) => {
        setListLoading(false);
        if (!res.success) {
          setListError(res.error || `Could not load recent ${BULK_JOB_COPY[kind].plural}.`);
          return;
        }
        setListError(null);
        const list = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
        setJobs(list);
        // Pick up a job still in flight (started earlier, or by another admin) when none is tracked.
        const running = list.find((j) => !isTerminal(j.status));
        if (running) setActiveJobId((cur) => cur ?? running.id);
      }),
    [kind],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const finished = useEffectEvent((job: BulkJob) => {
    // A 409 ("already running") alert is stale once the job in flight has finished.
    setStartErr((e) => (e?.conflict ? null : e));
    void refresh();
    onFinished?.(job);
  });

  useEffect(() => {
    if (!activeJobId) return;
    const id = activeJobId;
    const noun = BULK_JOB_COPY[kind].noun;
    let cancelled = false;
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = BULK_JOB_POLL_MS;

    const isHidden = () => typeof document !== 'undefined' && document.hidden;
    const schedule = () => {
      if (cancelled || stopped) return;
      timer = setTimeout(() => void run(), isHidden() ? Math.max(delay, BULK_JOB_HIDDEN_POLL_MS) : delay);
    };

    const run = async () => {
      timer = undefined;
      inFlight = true;
      const res = await bulkJobsApi.get(id);
      inFlight = false;
      if (cancelled) return;
      if (res.success && res.data && res.data.id === id) {
        delay = BULK_JOB_POLL_MS;
        setPollErr(null);
        setPolled(res.data);
        if (isTerminal(res.data.status)) {
          stopped = true;
          finished(res.data);
          return;
        }
      } else if (!res.success && (res.status === 404 || res.status === 403)) {
        stopped = true;
        setPollErr({
          id,
          message:
            res.status === 404
              ? `This ${noun} could not be found.`
              : `You don't have permission to view this ${noun}.`,
          permanent: true,
        });
        return;
      } else {
        delay = Math.min(delay * 2, BULK_JOB_MAX_BACKOFF_MS);
        setPollErr({ id, message: 'Connection problem while checking progress — retrying…', permanent: false });
      }
      schedule();
    };

    // Back on the tab → check now instead of waiting out the hidden-tab interval.
    const onVisibility = () => {
      if (!isHidden() && timer && !inFlight && !stopped && !cancelled) {
        clearTimeout(timer);
        timer = undefined;
        void run();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    void run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeJobId, kind]);

  const activeJob = polled && activeJobId && polled.id === activeJobId ? polled : null;
  const currentPollErr = pollErr && pollErr.id === activeJobId ? pollErr : null;
  const pollError = currentPollErr?.message ?? null;
  // Until the first poll lands we assume the tracked job is in flight — unless polling failed for good.
  const busy =
    activeJobId != null && (activeJob ? !isTerminal(activeJob.status) : !currentPollErr?.permanent);

  const start = useCallback(
    async (file: File) => {
      if (sendingRef.current || busy) return false;
      sendingRef.current = true;
      setStartErr(null);
      setSending({ size: file.size, fraction: null });
      const res = await starter(file, (fraction) => setSending((s) => (s ? { ...s, fraction } : s)));
      sendingRef.current = false;
      setSending(null);
      if (res.success) {
        setActiveJobId(res.data.jobId);
        setStartSeq((n) => n + 1);
        void refresh();
        return true;
      }
      if (res.status === 409) {
        setStartErr({
          message: res.error || `${BULK_JOB_COPY[kind].aNoun} is already in progress. Please wait for it to finish.`,
          conflict: true,
        });
        // Switch to the blocking job (id from the 409; else whatever the list shows running).
        setActiveJobId(res.jobId ?? null);
        void refresh();
        return false;
      }
      setStartErr({ message: res.error || 'The file could not be sent. Please try again.', conflict: false });
      return false;
    },
    [busy, starter, refresh, kind],
  );

  const clear = useCallback(() => {
    setActiveJobId(null);
    setStartErr(null);
  }, []);

  const dismissFinished = useCallback(() => {
    if (!busy) setActiveJobId(null);
  }, [busy]);

  return {
    kind,
    copy,
    jobs,
    listLoading,
    listError,
    refresh,
    activeJobId,
    activeJob,
    pollError,
    busy,
    sending,
    startError: startErr?.message ?? null,
    startSeq,
    start,
    clear,
    dismissFinished,
  };
}
