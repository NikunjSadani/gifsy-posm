'use client';

import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { DataTable, type Column } from '@/components/admin/data-table';
import { fetchVendorOptions, vendorOptionLabel, type VendorOption } from '@/lib/element-rates/api';
import { formatPaise, formatQty, sumPaise } from '@/lib/money';
import { paymentsApi, HELD_REASON_LABEL, type HeldReason, type PaymentSummary, type SummaryRow } from '@/lib/payments/api';
import { cn } from '@/lib/utils';

const HELD_ORDER: HeldReason[] = ['RATE_MISSING', 'NO_STATE', 'SIZE_MISSING', 'AMOUNT_ZERO'];

/**
 * The cost summary (plan §6): approved-but-unpaid, paid and held (by reason) per vendor × element, with
 * a vendor filter + refresh. Read-only; shared by HO admin (/admin/payments) and the auditor
 * (/auditor-admin/payments). Shows a vendor-list failure honestly. `reloadKey` lets the parent refetch it
 * (the payments console bumps it after a generate, whose result changes the paid / unpaid totals).
 */
export function CostSummary({ reloadKey: externalKey = 0 }: { reloadKey?: number } = {}) {
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [vendorId, setVendorId] = useState('');
  const [summary, setSummary] = useState<PaymentSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // A parent-driven reload shows the spinner again (adjusted during render, not in the effect).
  const [prevExternalKey, setPrevExternalKey] = useState(externalKey);
  if (prevExternalKey !== externalKey) {
    setPrevExternalKey(externalKey);
    setLoading(true);
  }

  const [vendorsError, setVendorsError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchVendorOptions().then((res) => {
      if (cancelled) return;
      if (res.success) setVendors(res.data);
      else setVendorsError(res.error || 'Could not load the vendor list.');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    paymentsApi.summary(vendorId || undefined).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setSummary(res.data);
        setError(null);
      } else {
        setError(res.error || 'Could not load the cost summary.');
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [vendorId, reloadKey, externalKey]);

  const reload = () => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  };

  const vendorById = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);
  const vendorLabel = (r: SummaryRow) => {
    if (!r.vendorId) return r.vendorName || 'No vendor (installer or outlet)';
    const v = vendorById.get(r.vendorId);
    const name = r.vendorName ?? v?.name ?? r.vendorId;
    const code = r.vendorCode ?? v?.code;
    return code ? `${name} (${code})` : name;
  };

  const rows = useMemo(() => summary?.rows ?? [], [summary]);
  const totals = useMemo(() => {
    // Prefer the server's totals (exact paise); fall back to an exact BigInt sum of the rows.
    const t = summary?.totals;
    if (t) {
      const heldBy: Record<string, number> = {};
      for (const k of HELD_ORDER) heldBy[k] = t.held?.[k] ?? 0;
      return {
        unpaid: t.unpaidPaise,
        paid: t.paidPaise,
        unpaidCount: t.unpaidCount,
        paidCount: t.paidCount,
        heldBy,
        held: t.heldCount,
        notPayable: t.notPayableCount ?? 0,
      };
    }
    const heldBy: Record<string, number> = {};
    for (const r of rows) for (const k of HELD_ORDER) heldBy[k] = (heldBy[k] ?? 0) + (r.held?.[k] ?? 0);
    return {
      unpaid: sumPaise(rows.map((r) => r.unpaidPaise)),
      paid: sumPaise(rows.map((r) => r.paidPaise)),
      unpaidCount: rows.reduce((n, r) => n + (r.unpaidCount ?? 0), 0),
      paidCount: rows.reduce((n, r) => n + (r.paidCount ?? 0), 0),
      heldBy,
      held: Object.values(heldBy).reduce((a, b) => a + b, 0),
      notPayable: rows.reduce((n, r) => n + (r.notPayableCount ?? 0), 0),
    };
  }, [rows, summary]);

  const unitShort = (u: string) => (u === 'PIECE' ? 'pcs' : 'sq ft');

  const columns: Column<SummaryRow>[] = [
    { key: 'vendor', header: 'Vendor', render: (r) => <span className="font-medium text-gray-900">{vendorLabel(r)}</span> },
    { key: 'element', header: 'Element', render: (r) => r.elementName },
    {
      key: 'unpaid',
      header: 'Approved, unpaid',
      className: 'text-right',
      render: (r) => (
        <div className="tabular-nums whitespace-nowrap">
          <div className="font-semibold text-gray-900">{formatPaise(r.unpaidPaise)}</div>
          <div className="text-xs text-gray-500">
            {r.unpaidCount.toLocaleString('en-IN')} · {formatQty(r.unpaidQty)} {unitShort(String(r.unit))}
          </div>
        </div>
      ),
    },
    {
      key: 'paid',
      header: 'Paid',
      className: 'text-right',
      render: (r) => (
        <div className="tabular-nums whitespace-nowrap">
          <div className="font-semibold text-gray-900">{formatPaise(r.paidPaise)}</div>
          <div className="text-xs text-gray-500">
            {r.paidCount.toLocaleString('en-IN')} · {formatQty(r.paidQty)} {unitShort(String(r.unit))}
          </div>
        </div>
      ),
    },
    {
      key: 'held',
      header: 'Held',
      render: (r) => {
        const parts = HELD_ORDER.filter((k) => (r.held?.[k] ?? 0) > 0);
        if (!parts.length) return <span className="text-gray-300">—</span>;
        return (
          <div className="flex flex-wrap gap-1">
            {parts.map((k) => (
              <span
                key={k}
                className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 whitespace-nowrap"
              >
                {HELD_REASON_LABEL[k]}: {r.held[k]}
              </span>
            ))}
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex items-center gap-2">
          <select
            aria-label="Filter by vendor"
            value={vendorId}
            onChange={(e) => {
              setLoading(true);
              setVendorId(e.target.value);
            }}
            className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
          >
            <option value="">All vendors</option>
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>
                {vendorOptionLabel(v)}
              </option>
            ))}
          </select>
          <button
            onClick={reload}
            disabled={loading}
            aria-label="Refresh"
            className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 hover:border-gray-300 disabled:opacity-50 active:scale-95 transition-all"
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>
      {vendorsError && (
        <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {vendorsError} The vendor filter is unavailable; the summary below still covers all vendors.
        </p>
      )}

      {!loading && !error && summary && (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-2xl border border-gray-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Approved, unpaid</p>
            <p className="mt-1 text-2xl font-black tabular-nums text-gray-900" data-testid="total-unpaid">
              {formatPaise(totals.unpaid)}
            </p>
            <p className="text-xs text-gray-500">{totals.unpaidCount.toLocaleString('en-IN')} elements</p>
          </div>
          <div className="rounded-2xl border border-gray-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Paid</p>
            <p className="mt-1 text-2xl font-black tabular-nums text-gray-900" data-testid="total-paid">
              {formatPaise(totals.paid)}
            </p>
            <p className="text-xs text-gray-500">{totals.paidCount.toLocaleString('en-IN')} elements</p>
          </div>
          <div className={cn('rounded-2xl border p-4', totals.held > 0 ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-white')}>
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Held — not payable yet</p>
            <p className="mt-1 text-2xl font-black tabular-nums text-gray-900" data-testid="total-held">
              {totals.held.toLocaleString('en-IN')}
            </p>
            <p className="text-xs text-gray-600">
              {HELD_ORDER.map((k) => `${HELD_REASON_LABEL[k]}: ${totals.heldBy[k] ?? 0}`).join(' · ')}
            </p>
            {totals.notPayable > 0 && (
              <p className="mt-1 text-xs text-gray-500">
                + {totals.notPayable.toLocaleString('en-IN')} installed, not audit-approved yet (not payable)
              </p>
            )}
          </div>
        </div>
      )}

      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => `${r.vendorId ?? 'none'}:${r.posmTypeId ?? r.elementName}:${r.unit}`}
        loading={loading}
        error={error}
        emptyTitle="No costs yet"
        emptyDescription="Costs appear once installations are audit-approved for elements with an approved rate."
      />

    </div>
  );
}

export default CostSummary;
