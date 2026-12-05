'use client';

/**
 * Users → Activity tab (plan §6b; owner: "keep a tab of who is changing passwords or creating users").
 * A paged, newest-first table of user-account events from GET /api/users/activity: when, who did it,
 * what happened, the user affected and what changed. Filters: action type + date range (IST days).
 * Role changes into / out of AUDITOR or CLIENT_ADMIN (and users created in those roles) are marked
 * "Sensitive". Honest loading / empty / error states; password values are never shown (the API never
 * returns them — a reset reads "Password → reset").
 */

import { useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DataTable, type Column } from '@/components/admin/data-table';
import { cn } from '@/lib/utils';
import {
  ACTION_LABELS,
  USER_ACTIVITY_ACTIONS,
  formatActivityTime,
  userActivityApi,
  type UserActivityAction,
  type UserActivityItem,
  type UserActivityPage,
} from '@/lib/users/activity';

const PAGE_SIZE = 50;

/** The tab's filter + page state — lifted to the page so it survives switching tabs. */
export interface ActivityFilterState {
  action: UserActivityAction | '';
  from: string;
  to: string;
  page: number;
}
export const EMPTY_ACTIVITY_FILTERS: ActivityFilterState = { action: '', from: '', to: '', page: 1 };

export function UserActivityTab({
  filters: controlled,
  onFiltersChange,
}: {
  /** Controlled filters (the Users page keeps them so they persist across tab switches). */
  filters?: ActivityFilterState;
  onFiltersChange?: (f: ActivityFilterState) => void;
} = {}) {
  const [local, setLocal] = useState<ActivityFilterState>(EMPTY_ACTIVITY_FILTERS);
  const state = controlled ?? local;
  const update = (patch: Partial<ActivityFilterState>) => {
    const next = { ...state, ...patch };
    if (onFiltersChange) onFiltersChange(next);
    if (!controlled) setLocal(next);
  };
  const { action, from, to, page } = state;
  const setAction = (v: UserActivityAction | '') => update({ action: v, page: 1 });
  const setFrom = (v: string) => update({ from: v, page: 1 });
  const setTo = (v: string) => update({ to: v, page: 1 });
  const setPage = (fn: (p: number) => number) => update({ page: fn(page) });
  // Bumped by "Refresh" so the same filters re-fetch.
  const [nonce, setNonce] = useState(0);
  // The result is stored WITH the request key it answers; "loading" is derived (key ≠ the shown
  // result's key), so the effect never sets state synchronously (react-hooks/set-state-in-effect).
  const [result, setResult] = useState<{ key: string; data: UserActivityPage | null; error: string | null } | null>(null);
  const reqRef = useRef<AbortController | null>(null);

  const rangeInvalid = !!from && !!to && from > to;
  const key = JSON.stringify([page, action, from, to, nonce]);

  useEffect(() => {
    if (rangeInvalid) return;
    reqRef.current?.abort();
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    void userActivityApi.list({ page, limit: PAGE_SIZE, action, from, to }, { signal: ctrl.signal }).then((res) => {
      if (ctrl.signal.aborted) return; // superseded by a newer filter / page
      setResult(
        res.success
          ? { key, data: res.data, error: null }
          : { key, data: null, error: res.error || 'Could not load the activity log.' },
      );
    });
    return () => ctrl.abort();
  }, [key, page, action, from, to, rangeInvalid]);

  const loading = !rangeInvalid && result?.key !== key;
  const data = loading ? null : (result?.data ?? null);
  const error = loading ? null : (result?.error ?? null);
  const filtered = !!action || !!from || !!to;
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const columns: Column<UserActivityItem>[] = [
    {
      key: 'at',
      header: 'When',
      className: 'whitespace-nowrap text-gray-600',
      render: (r) => formatActivityTime(r.at),
    },
    {
      key: 'actor',
      header: 'Who',
      render: (r) =>
        r.actorName ? (
          <div>
            <div className="text-gray-900">{r.actorName}</div>
            {r.actorRole && <div className="text-xs text-gray-500">{r.actorRole}</div>}
          </div>
        ) : (
          <span className="text-gray-400">Unknown</span>
        ),
    },
    {
      key: 'action',
      header: 'Action',
      render: (r) => (
        <div className="flex flex-wrap items-center gap-1">
          {r.actions.map((a) => (
            <Badge key={a} variant={a === 'PASSWORD_RESET' || a === 'ROLE_CHANGED' ? 'warning' : a === 'USER_DEACTIVATED' || a === 'BULK_DEACTIVATE' ? 'danger' : 'default'}>
              {ACTION_LABELS[a] ?? a}
            </Badge>
          ))}
          {r.sensitive && (
            <Badge variant="danger" aria-label="Sensitive change" data-testid="sensitive-badge">
              <ShieldAlert className="h-3 w-3" aria-hidden />
              Sensitive
            </Badge>
          )}
          {r.source === 'BULK_UPLOAD' && <span className="text-xs text-gray-500">via bulk upload</span>}
        </div>
      ),
    },
    {
      key: 'target',
      header: 'User affected',
      render: (r) =>
        r.targetName || r.targetEmail ? (
          <div>
            <div className="text-gray-900">{r.targetName ?? '—'}</div>
            {r.targetEmail && <div className="text-xs text-gray-500">{r.targetEmail}</div>}
          </div>
        ) : (
          <span className="text-gray-400">—</span>
        ),
    },
    {
      key: 'changes',
      header: 'What changed',
      render: (r) => (
        <div className="text-sm">
          <p className="text-gray-700">{r.summary}</p>
          {r.changes.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-gray-500">
              {r.changes.map((c) => (
                <li key={c.field}>
                  <span className="font-medium text-gray-600">{c.label}:</span>{' '}
                  {c.from != null ? `${c.from} → ` : ''}
                  {c.to ?? '(blank)'}
                </li>
              ))}
            </ul>
          )}
        </div>
      ),
    },
  ];


  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Action
          <select
            aria-label="Action type"
            value={action}
            onChange={(e) => setAction(e.target.value as UserActivityAction | '')}
            className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-900"
          >
            <option value="">All actions</option>
            {USER_ACTIVITY_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {ACTION_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          From
          <input
            type="date"
            aria-label="From date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-900"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          To
          <input
            type="date"
            aria-label="To date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="h-9 rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-900"
          />
        </label>
        {filtered && (
          <Button
            variant="outline"
            onClick={() => update(EMPTY_ACTIVITY_FILTERS)}
          >
            Clear filters
          </Button>
        )}
        <Button variant="outline" onClick={() => setNonce((n) => n + 1)} disabled={loading || rangeInvalid}>
          Refresh
        </Button>
      </div>

      {rangeInvalid ? (
        <p role="alert" className="py-10 text-center text-sm text-red-600">
          The “From” date is after the “To” date — pick a valid range.
        </p>
      ) : (
        <>
          {data?.truncated && (
            <p role="status" className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Showing the most recent 20,000 log entries only — narrow the date range to see older activity.
            </p>
          )}
          <DataTable
            columns={columns}
            rows={data?.items ?? []}
            rowKey={(r) => r.id}
            loading={loading}
            error={error}
            emptyTitle={filtered ? 'No activity matches these filters' : 'No user activity recorded yet'}
            emptyDescription={
              filtered
                ? 'Try another action type or a wider date range.'
                : 'User creation, role and vendor changes, password resets and deactivations will appear here.'
            }
            rowClassName={(r) => (r.sensitive ? cn('bg-red-50/60') : undefined)}
          />
          {!loading && !error && total > 0 && (
            <div className="mt-3 flex items-center justify-between text-sm text-gray-600">
              <span>
                {total.toLocaleString('en-IN')} event{total === 1 ? '' : 's'} · page {page} of {pages}
              </span>
              <div className="flex gap-2">
                <Button variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <Button variant="outline" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default UserActivityTab;
