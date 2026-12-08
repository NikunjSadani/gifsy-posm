'use client';

/**
 * Auditor dashboard — the count of installations awaiting audit + a quick link into the queue.
 * The Auditor is the final QA gate before an installation is considered done, so the headline
 * metric is simply "how many are waiting on me".
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { ListChecks, ClipboardCheck, ArrowRight, RefreshCw, Clock } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { fetchAuditQueue, type QueueItem } from '@/lib/audit/api';
import { getStoredUser } from '@/lib/auth-client';
import { formatRelativeTime } from '@/lib/utils';

const noopSubscribe = () => () => {};
const readRole = () => getStoredUser()?.role ?? null;
const serverRole = () => null;

/** How many of an auditor's own items the dashboard reads to find the oldest (the API's page cap). */
const AUDITOR_SCAN_LIMIT = 200;

/** When the item started waiting for THIS auditor: (last) given to them, else when it was received. */
const waitingSince = (i: QueueItem) => i.assignedAt ?? i.receivedAt;

/**
 * The auditor's oldest-waiting item among those they can act on — an item with HO (element change
 * pending) is locked until HO decides, so it never counts as "oldest waiting" (owner 2026-12-08).
 */
function oldestActionable(items: QueueItem[]): QueueItem | null {
  let best: QueueItem | null = null;
  for (const i of items) {
    if (i.reclassifyStatus === 'PENDING') continue;
    if (!best || Date.parse(waitingSince(i)) < Date.parse(waitingSince(best))) best = i;
  }
  return best;
}

export default function AuditDashboard() {
  const role = useSyncExternalStore(noopSubscribe, readRole, serverRole);
  const isAuditor = role === 'AUDITOR';
  const [total, setTotal] = useState<number | null>(null);
  const [oldest, setOldest] = useState<QueueItem | null>(null);
  const [withHo, setWithHo] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Refresh / Try again: show the spinner + clear the error in the handler, then bump the key
  // the fetch effect depends on (the initial state already covers the first load).
  const reload = () => {
    setLoading(true);
    setError(null);
    setReloadKey((k) => k + 1);
  };

  useEffect(() => {
    let cancelled = false;
    // HO: FIFO order → the first item is the oldest received. AUDITOR: their own items (the API returns
    // only those); "oldest" runs from when each was (last) given to them, so read the whole page.
    fetchAuditQueue({ page: 1, limit: isAuditor ? AUDITOR_SCAN_LIMIT : 1 }).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setTotal(res.data.total);
        if (isAuditor) {
          setOldest(oldestActionable(res.data.items));
          setWithHo(res.data.items.filter((i) => i.reclassifyStatus === 'PENDING').length);
        } else {
          setOldest(res.data.items[0] ?? null);
          setWithHo(0);
        }
      } else {
        setError(res.error || 'Could not load the audit queue.');
        setTotal(null);
        setOldest(null);
        setWithHo(0);
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey, isAuditor]);

  return (
    <div className="fade-in">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Audit dashboard</h1>
          <p className="text-sm text-gray-500 mt-0.5">Review installed Elements against the approved recce.</p>
        </div>
        <button
          onClick={reload}
          disabled={loading}
          aria-label="Refresh"
          className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 hover:border-gray-300 disabled:opacity-50 active:scale-95 transition-all"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {loading ? (
        <div className="flex justify-center py-20">
          <Spinner size="lg" />
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-16 px-6">
          <div className="text-4xl mb-3">⚠️</div>
          <p className="text-sm text-gray-600">{error}</p>
          <button
            onClick={reload}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            <RefreshCw className="h-4 w-4" />
            Try again
          </button>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {/* Awaiting-audit metric */}
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
            <div className="flex items-center gap-2 text-gray-500">
              <ClipboardCheck className="h-4 w-4" />
              <span className="text-xs font-semibold uppercase tracking-wide">
                {isAuditor ? 'Assigned to you' : 'Awaiting audit'}
              </span>
            </div>
            <p className="mt-3 text-5xl font-black text-gray-900">{total ?? 0}</p>
            {total && total > 0 && oldest ? (
              <p className="mt-2 inline-flex items-center gap-1 text-xs text-gray-500">
                <Clock className="h-3.5 w-3.5 text-gray-400" />
                Oldest waiting {formatRelativeTime(isAuditor ? waitingSince(oldest) : oldest.receivedAt)}
              </p>
            ) : total && total > 0 ? null : (
              <p className="mt-2 text-xs text-gray-500">You&apos;re all caught up.</p>
            )}
            {withHo > 0 && (
              <p className="mt-1 text-xs text-gray-500">
                {withHo === 1 ? '1 is' : `${withHo} are`} with Head Office (an element change) — locked until HO decides.
              </p>
            )}
          </div>

          {/* Quick link */}
          <Link
            href="/audit/installations"
            className="group bg-[var(--brand-primary)] rounded-2xl shadow-sm p-6 flex flex-col justify-between text-white hover:bg-[var(--brand-primary-dark)] active:scale-[0.99] transition-all"
          >
            <div className="flex items-center gap-2">
              <ListChecks className="h-5 w-5" />
              <span className="text-sm font-bold">Review queue</span>
            </div>
            <div className="mt-6 flex items-center justify-between">
              <span className="text-sm text-white/90">
                {total && total > 0 ? `Start reviewing ${total} installation${total === 1 ? '' : 's'}` : 'Open the queue'}
              </span>
              <ArrowRight className="h-5 w-5 group-hover:translate-x-0.5 transition-transform" />
            </div>
          </Link>
        </div>
      )}
    </div>
  );
}
