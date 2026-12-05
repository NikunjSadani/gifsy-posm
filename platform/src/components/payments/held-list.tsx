'use client';

import { AlertTriangle } from 'lucide-react';
import { heldReasonLabel, type HeldItem } from '@/lib/payments/api';

/**
 * The HELD list — installed, audit-approved elements that are NOT in the report, with WHY (Rate
 * missing / No state on outlet / Size missing). Never hidden: it always renders, including an
 * explicit "nothing held" line, so a skipped element can never pass silently.
 */
export function HeldList({
  held,
  total,
  vendorName,
  limit,
}: {
  held: HeldItem[];
  /** Render at most this many rows (the rest are summarised — they are all in the report's Held sheet). */
  limit?: number;
  /** The server's full held count when it sent only part of the list. */
  total?: number;
  vendorName?: (id: string) => string;
}) {
  const byReason = new Map<string, number>();
  for (const h of held) byReason.set(String(h.reason), (byReason.get(String(h.reason)) ?? 0) + 1);
  const count = Math.max(total ?? 0, held.length);
  const shown = limit !== undefined ? held.slice(0, limit) : held;
  const truncated = count > shown.length;

  return (
    <section aria-labelledby="held-heading" className="rounded-2xl border border-amber-200 bg-white">
      <div className="flex flex-wrap items-center gap-2 border-b border-amber-100 bg-amber-50 px-4 py-3 rounded-t-2xl">
        <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />
        <h3 id="held-heading" className="text-sm font-semibold text-amber-900">
          Held — not included ({count.toLocaleString('en-IN')})
        </h3>
        <div className="flex flex-wrap gap-1.5 ml-auto">
          {[...byReason.entries()].map(([reason, n]) => (
            <span key={reason} className="rounded-full border border-amber-200 bg-white px-2 py-0.5 text-xs font-medium text-amber-800">
              {heldReasonLabel(reason)}: {n}
            </span>
          ))}
        </div>
      </div>
      {count === 0 ? (
        <p className="px-4 py-3 text-sm text-gray-600">Nothing held — every payable element has an approved rate, a state and a size.</p>
      ) : (
        <>
          <p className="px-4 pt-3 text-xs text-gray-500">
            These are picked up by a later report automatically once fixed (e.g. when the missing rate is approved).
          </p>
          {truncated && (
            <p className="px-4 pt-1 text-xs font-medium text-amber-800">
              Showing the first {shown.length.toLocaleString('en-IN')} of {count.toLocaleString('en-IN')} — and{' '}
              {(count - shown.length).toLocaleString('en-IN')} more. The full list is in the report&apos;s “Held” sheet after
              generating.
            </p>
          )}
          <div className="max-h-80 overflow-auto px-4 pb-3 pt-2">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500">
                  <th className="py-1.5 pr-3 font-semibold">Outlet</th>
                  <th className="py-1.5 pr-3 font-semibold">State</th>
                  <th className="py-1.5 pr-3 font-semibold">Vendor</th>
                  <th className="py-1.5 pr-3 font-semibold">Element</th>
                  <th className="py-1.5 font-semibold">Reason</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((h, i) => (
                  <tr key={h.installPosmId ?? i} className="border-t border-gray-100">
                    <td className="py-1.5 pr-3 text-gray-800">
                      {h.outletName || h.outletCode || '—'}
                      {h.outletName && h.outletCode && <span className="text-gray-400"> · {h.outletCode}</span>}
                    </td>
                    <td className="py-1.5 pr-3 text-gray-700">{h.state || '—'}</td>
                    <td className="py-1.5 pr-3 text-gray-700">
                      {h.vendorName ?? (h.vendorId ? (vendorName?.(h.vendorId) ?? h.vendorId) : 'No vendor (installer or outlet)')}
                    </td>
                    <td className="py-1.5 pr-3 text-gray-700">
                      {h.elementName || '—'}
                      {h.slotNo ? <span className="text-gray-400"> · Element {h.slotNo}</span> : null}
                    </td>
                    <td className="py-1.5">
                      <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800 whitespace-nowrap">
                        {h.reasonLabel || heldReasonLabel(String(h.reason))}
                      </span>
                      {h.detail && <p className="mt-0.5 text-xs text-gray-500">{h.detail}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

export default HeldList;
