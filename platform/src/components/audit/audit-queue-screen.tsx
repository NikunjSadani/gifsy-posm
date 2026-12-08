'use client';

/**
 * Audit review queue — the SUBMITTED installations awaiting a decision, in FIFO order, with
 * site/town filters, thumbnails and an integrity hint per row. Loading / empty / error states are all
 * handled explicitly. Shared by:
 *  - `/audit/installations` — an AUDITOR sees only their OWN items (the API does it); HO
 *    (CLIENT_ADMIN / GIFSY_ADMIN) sees everyone's, with "Assigned to" + an assignee filter;
 *  - `/auditor-admin/queues` — the Auditor Admin's read-only view of every auditor's queue.
 */

import { useEffect, useMemo, useState } from 'react';
import { Search, SlidersHorizontal, ClipboardCheck, RefreshCw, ChevronLeft, ChevronRight, Eye } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { InstallRow } from '@/components/audit/install-row';
import { pageCount } from '@/components/audit/pagination';
import { fetchAuditQueue, type QueueItem } from '@/lib/audit/api';
import { fetchTeamStats, isPlatformViewError, type TeamAuditorStats } from '@/lib/audit/team-stats';

const PAGE_SIZE = 50;

/** The assignee-filter value for "no auditor assigned" (sent as-is to the API). */
export const UNASSIGNED = 'unassigned';

export interface AuditQueueScreenProps {
  /** Detail route base — each row links to `${detailBase}/${id}`. */
  detailBase?: string;
  /** HO / Auditor Admin: the "Assigned to" line + the assignee filter (incl. "Unassigned"). */
  showAssignee?: boolean;
  /** Auditor Admin: a view-only note (the detail has no decision buttons). */
  readOnly?: boolean;
  title?: string;
}

export function AuditQueueScreen({
  detailBase = '/audit/installations',
  showAssignee = false,
  readOnly = false,
  title = 'Review queue',
}: AuditQueueScreenProps) {
  const [siteCode, setSiteCode] = useState('');
  const [town, setTown] = useState('');
  const [assignee, setAssignee] = useState('');
  const [auditors, setAuditors] = useState<TeamAuditorStats[]>([]);
  const [auditorsError, setAuditorsError] = useState<'failed' | 'platform' | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<QueueItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const filters = useMemo(
    () => ({ siteCode: siteCode.trim(), town: town.trim(), ...(showAssignee && assignee ? { assignedAuditorId: assignee } : {}) }),
    [siteCode, town, assignee, showAssignee],
  );

  // The assignee filter's auditor list comes from the team snapshot (same roles: HO + Auditor Admin).
  useEffect(() => {
    if (!showAssignee) return;
    let cancelled = false;
    fetchTeamStats().then((res) => {
      if (cancelled) return;
      if (res.success) setAuditors(res.data.auditors);
      // An un-assumed Gifsy operator: auditor names are tenant-only — "not applicable", not a failure.
      else setAuditorsError(isPlatformViewError(res) ? 'platform' : 'failed');
    });
    return () => {
      cancelled = true;
    };
  }, [showAssignee]);
  const filtersKey = JSON.stringify(filters);

  // Changing the filters resets to the first page (otherwise a page-3 filter could land on an
  // empty page). The fetch effect below then refetches page 1. Any filter/page change or refresh
  // also shows the spinner again. Both are adjusted during render, not inside the fetch effect.
  const [prevFiltersKey, setPrevFiltersKey] = useState(filtersKey);
  if (prevFiltersKey !== filtersKey) {
    setPrevFiltersKey(filtersKey);
    setPage(1);
  }
  const requestKey = `${filtersKey}|${page}|${reloadKey}`;
  const [prevRequestKey, setPrevRequestKey] = useState(requestKey);
  if (prevRequestKey !== requestKey) {
    setPrevRequestKey(requestKey);
    setLoading(true);
  }

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(async () => {
      const res = await fetchAuditQueue({ ...filters, page, limit: PAGE_SIZE });
      if (cancelled) return;
      if (res.success) {
        setItems(res.data.items);
        setTotal(res.data.total);
        setError(null);
      } else {
        setError(res.error || 'Could not load the audit queue.');
        setItems([]);
        setTotal(0);
      }
      setLoading(false);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtersKey, page, reloadKey]);

  const activeFilterCount = [siteCode, town, showAssignee ? assignee : ''].filter((v) => v.trim()).length;
  const totalPages = pageCount(total, PAGE_SIZE);

  return (
    <div className="fade-in">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{title}</h1>
          {!loading && !error && (
            <p className="text-sm text-gray-500 mt-0.5">
              {total} installation{total === 1 ? '' : 's'} awaiting audit
              {totalPages > 1 && ` · page ${page} of ${totalPages}`}
            </p>
          )}
        </div>
        <button
          onClick={() => setReloadKey((k) => k + 1)}
          disabled={loading}
          aria-label="Refresh"
          className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 hover:border-gray-300 disabled:opacity-50 active:scale-95 transition-all"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {/* Search + filter toggle */}
      <div className="flex items-center gap-2 mb-3">
        <div className="flex-1 flex items-center gap-2 bg-white rounded-2xl border border-gray-200 px-3 py-2.5 focus-within:border-[var(--brand-primary)] transition-colors">
          <Search className="h-4 w-4 text-gray-400 shrink-0" />
          <input
            value={siteCode}
            onChange={(e) => setSiteCode(e.target.value)}
            placeholder="Search by outlet code…"
            aria-label="Search by outlet code"
            className="flex-1 text-sm text-gray-900 focus:outline-none bg-transparent"
          />
        </div>
        <button
          onClick={() => setShowFilters((s) => !s)}
          aria-label="Filters"
          className={`relative h-11 w-11 rounded-2xl border flex items-center justify-center active:scale-95 transition-transform ${
            showFilters || activeFilterCount
              ? 'bg-[var(--brand-primary-light)] border-[var(--brand-primary)] text-[var(--brand-primary)]'
              : 'bg-white border-gray-200 text-gray-500'
          }`}
        >
          <SlidersHorizontal className="h-4 w-4" />
          {activeFilterCount > 0 && (
            <span className="absolute -top-1 -right-1 h-4 w-4 rounded-full bg-[var(--brand-primary)] text-white text-[10px] font-bold flex items-center justify-center">
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>

      {showAssignee && (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <label htmlFor="assignee-filter" className="text-sm font-medium text-gray-600">
            Assigned to
          </label>
          <select
            id="assignee-filter"
            value={assignee}
            onChange={(e) => setAssignee(e.target.value)}
            className="text-sm text-gray-900 bg-white rounded-xl border border-gray-200 px-3 py-2 focus:outline-none focus:border-[var(--brand-primary)]"
          >
            <option value="">Everyone</option>
            <option value={UNASSIGNED}>Unassigned (no auditor)</option>
            {auditors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.isActive ? '' : ' (inactive)'}
              </option>
            ))}
          </select>
          {auditorsError === 'failed' && (
            <span className="text-xs text-amber-700">Could not load the auditor list — you can still filter by Unassigned.</span>
          )}
          {auditorsError === 'platform' && (
            <span className="text-xs text-gray-500">
              Auditor names are not available in platform view — assume a tenant to filter by auditor. You can still filter by
              Unassigned.
            </span>
          )}
        </div>
      )}

      {readOnly && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
          <Eye className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>View only — every auditor&apos;s pending installations. Only the assigned auditor (or Head Office) can approve or reject.</span>
        </div>
      )}

      {showFilters && (
        <div className="grid grid-cols-2 gap-2 mb-4 fade-in">
          <input
            value={siteCode}
            onChange={(e) => setSiteCode(e.target.value)}
            placeholder="Outlet code"
            aria-label="Outlet code"
            className="text-sm text-gray-900 bg-white rounded-xl border border-gray-200 px-3 py-2 focus:outline-none focus:border-[var(--brand-primary)]"
          />
          <input
            value={town}
            onChange={(e) => setTown(e.target.value)}
            placeholder="Town"
            aria-label="Town"
            className="text-sm text-gray-900 bg-white rounded-xl border border-gray-200 px-3 py-2 focus:outline-none focus:border-[var(--brand-primary)]"
          />
        </div>
      )}

      {/* List states */}
      {loading ? (
        <div className="flex justify-center py-20">
          <Spinner size="lg" />
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-16 px-6">
          <div className="text-4xl mb-3">⚠️</div>
          <p className="text-sm text-gray-600">{error}</p>
          <button
            onClick={() => setReloadKey((k) => k + 1)}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            <RefreshCw className="h-4 w-4" />
            Try again
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-16 px-6">
          <div className="mx-auto mb-3 h-12 w-12 rounded-2xl bg-green-50 flex items-center justify-center">
            <ClipboardCheck className="h-6 w-6 text-[var(--brand-confirm)]" />
          </div>
          <p className="text-sm font-medium text-gray-700">{readOnly ? 'Nothing waiting' : 'Nothing to audit'}</p>
          <p className="text-xs text-gray-500 mt-1">
            {activeFilterCount
              ? 'No installations match your filters.'
              : showAssignee
                ? 'No installations are waiting for audit.'
                : 'The queue is empty — you’re all caught up.'}
          </p>
        </div>
      ) : (
        <>
          <div className="space-y-2.5">
            {items.map((item) => (
              <InstallRow key={item.id} item={item} href={`${detailBase}/${item.id}`} showAssignee={showAssignee} />
            ))}
          </div>

          {/* Pagination — the whole backlog must be reachable (auditor is a commercial gate). */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-3 pt-3">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1 || loading}
                className="flex items-center gap-1 text-sm font-medium text-gray-600 hover:text-gray-900 bg-white border border-gray-200 rounded-xl px-3 py-2 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="h-4 w-4" /> Previous
              </button>
              <span className="text-sm text-gray-500">Page {page} of {totalPages}</span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages || loading}
                className="flex items-center gap-1 text-sm font-medium text-gray-600 hover:text-gray-900 bg-white border border-gray-200 rounded-xl px-3 py-2 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Next <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default AuditQueueScreen;
