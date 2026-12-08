'use client';

/**
 * Auditor Admin — payment reports (ELEMENT-COST-PAYMENTS-PLAN §6, D3/D4/D6; MULTI-AUDITOR-PLAN decision 11).
 * Mounted at `/auditor-admin/payments`. (Auditors lost payments in the multi-auditor change — the
 * former `/audit/payments` route is gone.)
 *
 * Pick vendors (all / some) → "Preview" (no writes): per-vendor totals, vendor × element lines, the
 * grand total and the HELD list with reasons → "Generate payment report" opens a confirm dialog that
 * states exactly how many elements get marked paid for how much and that it CANNOT be undone. The
 * request pays EXACTLY the previewed elements (owner D-A): it carries the preview's vendor scope,
 * element ids, signed token (valid 30 min), fingerprint, total and count. If a previewed element can no
 * longer be paid as previewed the server answers 409 with the list → we show it and re-preview; work
 * approved after the preview waits for the next report. On success the Excel downloads (and stays
 * re-downloadable from the history below).
 *
 * Races: every preview is tagged with the vendor scope it was made for; a late response for an old
 * scope is ignored, the vendor controls are disabled while a preview runs, and Generate can't fire
 * twice (ref guard on top of the button's loading state).
 *
 * Only the AUDITOR_ADMIN previews and generates (multi-auditor decision 11; the API re-checks it). Any
 * other role rendering this console sees the cost summary + history, no generate.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import toast from 'react-hot-toast';
import { Eye, FileSpreadsheet, Download, AlertTriangle, CheckCircle2, Info, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/admin/confirm-dialog';
import { DataTable, type Column } from '@/components/admin/data-table';
import { HeldList } from '@/components/payments/held-list';
import { CostSummary } from '@/components/payments/cost-summary';
import { PaymentHistoryTable } from '@/components/payments/payment-history-table';
import { getStoredUser } from '@/lib/auth-client';
import { fetchVendorOptions, vendorOptionLabel, type VendorOption } from '@/lib/element-rates/api';
import { formatPaise, formatQty, toPaiseBigInt } from '@/lib/money';
import {
  paymentsApi,
  downloadPaymentReport,
  confirmDescription,
  fallbackNote,
  previewProblems,
  CHANGED_SINCE_PREVIEW_MESSAGE,
  type PreviewProblem,
  UNKNOWN_RESULT_MESSAGE,
  type PaymentPreview,
  type PaymentReport,
  type PreviewLine,
  type PreviewVendorTotal,
} from '@/lib/payments/api';
import { cn } from '@/lib/utils';

const noopSubscribe = () => () => {};
const readRole = () => getStoredUser()?.role ?? null;
const serverRole = () => null;

export function PaymentsConsole() {
  const role = useSyncExternalStore(noopSubscribe, readRole, serverRole);
  const canGenerate = role === 'AUDITOR_ADMIN';

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [vendorsLoading, setVendorsLoading] = useState(true);
  const [vendorsError, setVendorsError] = useState<string | null>(null);

  const [scope, setScope] = useState<'all' | 'some'>('all');
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const [preview, setPreview] = useState<PaymentPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [changedNotice, setChangedNotice] = useState(false);
  const [problems, setProblems] = useState<{ list: PreviewProblem[]; count: number } | null>(null);
  // Request sequencing: only the LATEST preview request may land; Generate is single-flight.
  const previewSeq = useRef(0);
  const generatingRef = useRef(false);
  const [unknownResult, setUnknownResult] = useState(false);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<PaymentReport | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);
  const [summaryKey, setSummaryKey] = useState(0);
  const [showHow, setShowHow] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetchVendorOptions();
      if (cancelled) return;
      if (res.success) setVendors(res.data);
      else setVendorsError(res.error || 'Could not load the vendor list.');
      setVendorsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const vendorById = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);
  const vendorName = useCallback((id: string) => vendorById.get(id)?.name ?? id, [vendorById]);

  const vendorIds = scope === 'all' ? [] : [...picked];
  const scopeVendorNames = vendorIds.map((id) => vendorById.get(id)?.name ?? id);
  const scopeValid = scope === 'all' || picked.size > 0;

  // Any change of scope makes a shown preview stale → drop it (never confirm a stale total).
  const changeScope = (next: 'all' | 'some') => {
    setScope(next);
    previewSeq.current += 1; // any in-flight preview is for the old scope → ignore it
    setPreview(null);
    setChangedNotice(false);
    setGenerated(null);
  };
  const togglePick = (id: string) => {
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
    previewSeq.current += 1;
    setPreview(null);
    setChangedNotice(false);
    setGenerated(null);
  };

  const runPreview = async (ids: string[] = vendorIds) => {
    const seq = ++previewSeq.current;
    setPreviewing(true);
    setPreviewError(null);
    const res = await paymentsApi.preview(ids);
    if (seq !== previewSeq.current) return false; // a newer preview / scope change superseded this one
    setPreviewing(false);
    if (!res.success) {
      setPreview(null);
      setPreviewError(res.error || 'Could not build the preview.');
      return false;
    }
    setPreview(res.data);
    return true;
  };

  const onPreview = async () => {
    setChangedNotice(false);
    setProblems(null);
    setUnknownResult(false);
    setGenerated(null);
    await runPreview();
  };

  const heldCount = preview ? Math.max(preview.heldCount ?? 0, preview.held?.length ?? 0) : 0;
  const totalPaise = preview ? toPaiseBigInt(preview.totalPaise) : null;
  const canConfirm = canGenerate && !!preview && preview.lineCount > 0 && totalPaise !== null && totalPaise > BigInt(0);

  const generate = async () => {
    if (!preview || totalPaise === null || generatingRef.current) return;
    generatingRef.current = true; // synchronous double-click guard (state updates are async)
    setGenerating(true);
    setGenerateError(null);
    setUnknownResult(false);
    // Pays EXACTLY this preview — its own vendor scope, ids, token (never the live picker state).
    const res = await paymentsApi.generate(preview);
    generatingRef.current = false;
    if (!res.success) {
      setGenerating(false);
      if (res.status === 409) {
        // A previewed element can't be paid as previewed (or the preview expired) → nothing was
        // generated; show which ones and refresh the preview for the SAME scope it was made for.
        const p = previewProblems(res.details);
        setProblems(p.count > 0 ? { list: p.problems, count: p.count } : null);
        setConfirmOpen(false);
        setChangedNotice(true);
        if (p.count === 0 && res.error) setPreviewError(res.error);
        await runPreview(preview.vendorIds);
        return;
      }
      if (res.status === 400) {
        // A definite refusal (e.g. nothing to pay) — the server saved nothing.
        setGenerateError(`${res.error || 'The server refused this payment report.'} Nothing was marked paid.`);
        return;
      }
      // Timeout / network / 5xx / unknown: the report MAY have been generated. Never claim either way —
      // drop the (possibly stale) preview so it can't be re-confirmed blindly, and reload the history.
      setConfirmOpen(false);
      setPreview(null);
      setUnknownResult(true);
      setHistoryKey((k) => k + 1);
      setSummaryKey((k) => k + 1);
      return;
    }
    setGenerating(false);
    setConfirmOpen(false);
    setPreview(null);
    setGenerated(res.data);
    setHistoryKey((k) => k + 1);
    setSummaryKey((k) => k + 1); // paid / unpaid totals just changed
    toast.success(`${res.data.code} generated — ${res.data.lineCount} elements marked paid`);
    // Offer AND start the download; a failed download never hides the report (it's in the history).
    setDownloading(true);
    const err = await downloadPaymentReport(res.data);
    setDownloading(false);
    if (err) toast.error(`${err} You can download ${res.data.code} again below.`);
  };

  const redownload = async () => {
    if (!generated) return;
    setDownloading(true);
    const err = await downloadPaymentReport(generated);
    setDownloading(false);
    if (err) toast.error(err);
  };

  const vendorLabel = (r: { vendorId: string; vendorName?: string | null; vendorCode?: string | null }) => {
    const v = vendorById.get(r.vendorId);
    const name = r.vendorName ?? v?.name ?? r.vendorId;
    const code = r.vendorCode ?? v?.code;
    return code ? `${name} (${code})` : name;
  };

  const vendorCols: Column<PreviewVendorTotal>[] = [
    {
      key: 'vendor',
      header: 'Vendor',
      render: (r) => (
        <div>
          <span className="font-medium text-gray-900">{vendorLabel(r)}</span>
          {(r.fallbackLineCount ?? 0) > 0 && (
            <p className="mt-0.5 text-xs text-amber-700">{fallbackNote(r.fallbackLineCount!)}</p>
          )}
        </div>
      ),
    },
    { key: 'lines', header: 'Elements', className: 'text-right', render: (r) => <span className="tabular-nums">{r.lineCount.toLocaleString('en-IN')}</span> },
    {
      key: 'total',
      header: 'Amount',
      className: 'text-right',
      render: (r) => <span className="tabular-nums font-semibold whitespace-nowrap">{formatPaise(r.totalPaise)}</span>,
    },
  ];
  const lineCols: Column<PreviewLine>[] = [
    { key: 'vendor', header: 'Vendor', render: (r) => vendorLabel(r) },
    { key: 'element', header: 'Element', render: (r) => r.elementName },
    { key: 'count', header: 'Elements', className: 'text-right', render: (r) => <span className="tabular-nums">{r.count.toLocaleString('en-IN')}</span> },
    {
      key: 'qty',
      header: 'Quantity',
      className: 'text-right',
      render: (r) => (
        <span className="tabular-nums whitespace-nowrap">
          {formatQty(r.qty)} <span className="text-gray-400">{r.unit === 'PIECE' ? 'pcs' : 'sq ft'}</span>
        </span>
      ),
    },
    {
      key: 'amount',
      header: 'Amount',
      className: 'text-right',
      render: (r) => <span className="tabular-nums whitespace-nowrap">{formatPaise(r.amountPaise)}</span>,
    },
  ];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Payment reports</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Pay vendors for audit-approved installations at the approved rates. Each element is paid once.
        </p>
        <button
          type="button"
          onClick={() => setShowHow((s) => !s)}
          aria-expanded={showHow}
          className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-[var(--brand-primary)] hover:underline"
        >
          <Info className="h-3.5 w-3.5" />
          How payment reports work
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showHow && 'rotate-180')} />
        </button>
        {showHow && (
          <ol className="mt-2 list-decimal space-y-1 rounded-xl border border-gray-200 bg-white p-3 pl-8 text-sm text-gray-700">
            <li>Choose all vendors or some vendors, then click “Preview”. Nothing is saved yet.</li>
            <li>Check the totals and the “Held” list — held elements (no approved rate, no state on the outlet, or no size) are left out and picked up by a later report once fixed.</li>
            <li>Click “Generate payment report” and confirm within 30 minutes. Exactly the previewed elements are marked paid — this is final and cannot be undone. Anything approved after your preview goes into the next report.</li>
            <li>The Excel downloads straight away and can be downloaded again any time from the history below.</li>
          </ol>
        )}
      </div>

      {role !== null && !canGenerate && (
        <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
          <Info className="h-4 w-4 mt-0.5 shrink-0" />
          <span>
            View only — payment reports are previewed and generated by the Auditor Admin. You can see the cost summary and
            download past reports below.
          </span>
        </div>
      )}

      {/* Step 1 — vendor scope (preview / generate are AUDITOR_ADMIN-only on the API) */}
      {canGenerate && (
      <section className="rounded-2xl border border-gray-200 bg-white p-4" aria-labelledby="scope-heading">
        <h2 id="scope-heading" className="text-sm font-semibold text-gray-900 mb-2">Vendors</h2>
        {/* Disabled while a preview runs, so the preview shown always matches the scope picked. */}
        <fieldset disabled={previewing || generating} className="contents">
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="inline-flex items-center gap-2">
            <input type="radio" name="scope" checked={scope === 'all'} onChange={() => changeScope('all')} className="accent-[var(--brand-primary)]" />
            All vendors
          </label>
          <label className="inline-flex items-center gap-2">
            <input type="radio" name="scope" checked={scope === 'some'} onChange={() => changeScope('some')} className="accent-[var(--brand-primary)]" />
            Choose vendors
          </label>
        </div>
        {scope === 'some' && (
          <div className="mt-3">
            {vendorsLoading ? (
              <p className="text-sm text-gray-500">Loading vendors…</p>
            ) : vendorsError ? (
              <p role="alert" className="text-sm text-red-700">{vendorsError}</p>
            ) : vendors.length === 0 ? (
              <p className="text-sm text-gray-500">No vendors yet.</p>
            ) : (
              <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3 max-h-56 overflow-auto" role="group" aria-label="Vendors to include">
                {vendors.map((v) => (
                  <label key={v.id} className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-gray-50">
                    <input
                      type="checkbox"
                      checked={picked.has(v.id)}
                      onChange={() => togglePick(v.id)}
                      className="h-4 w-4 accent-[var(--brand-primary)]"
                    />
                    {vendorOptionLabel(v)}
                  </label>
                ))}
              </div>
            )}
          </div>
        )}
        </fieldset>
        <div className="mt-4 flex items-center gap-3">
          <Button variant="primary" onClick={onPreview} loading={previewing} disabled={!scopeValid || generating}>
            <Eye className="h-4 w-4" />
            Preview
          </Button>
          {!scopeValid && <span className="text-xs text-gray-500">Choose at least one vendor.</span>}
        </div>
      </section>
      )}

      {changedNotice && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{CHANGED_SINCE_PREVIEW_MESSAGE}</span>
          </div>
          {problems && problems.list.length > 0 && (
            <ul className="mt-2 ml-6 list-disc space-y-0.5 text-xs" aria-label="Elements that changed">
              {problems.list.slice(0, 20).map((p) => (
                <li key={p.installPosmId}>
                  {[p.outletCode, p.elementCode].filter(Boolean).join(' · ') || p.installPosmId} — {p.reason}
                </li>
              ))}
              {problems.count > 20 && <li>…and {(problems.count - 20).toLocaleString('en-IN')} more</li>}
            </ul>
          )}
        </div>
      )}
      {unknownResult && (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-sm text-red-800">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{UNKNOWN_RESULT_MESSAGE}</span>
        </div>
      )}
      {previewError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
          {previewError}
        </div>
      )}

      {generated && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
          <CheckCircle2 className="h-5 w-5 text-emerald-600" />
          <p className="text-sm text-emerald-900">
            <strong>{generated.code}</strong> generated — {generated.lineCount.toLocaleString('en-IN')} elements marked paid for{' '}
            <strong>{formatPaise(generated.totalPaise)}</strong>.
          </p>
          <Button variant="outline" size="sm" className="ml-auto bg-white" loading={downloading} onClick={redownload}>
            <Download className="h-4 w-4" />
            Download Excel
          </Button>
        </div>
      )}

      {/* Step 2 — preview */}
      {preview && (
        <section className="space-y-4" aria-labelledby="preview-heading">
          <div className="flex flex-wrap items-end justify-between gap-3 rounded-2xl border border-gray-200 bg-white p-4">
            <div>
              <h2 id="preview-heading" className="text-sm font-semibold text-gray-900">Preview — nothing saved yet</h2>
              <p className="mt-0.5 text-xs text-gray-500">
                Generating pays exactly these elements (valid for 30 minutes). Anything approved after this preview goes into the next report.
              </p>
              <p className="mt-1 text-sm text-gray-600">
                {preview.lineCount.toLocaleString('en-IN')} element{preview.lineCount === 1 ? '' : 's'} ready to pay ·{' '}
                {heldCount.toLocaleString('en-IN')} held
              </p>
              {(preview.notPayableCount ?? 0) > 0 && (
                <p className="mt-0.5 text-xs text-gray-500">
                  {preview.notPayableCount!.toLocaleString('en-IN')} installed element
                  {preview.notPayableCount === 1 ? ' is' : 's are'} not audit-approved yet — not payable until approved.
                </p>
              )}
            </div>
            <div className="text-right">
              <p className="text-xs uppercase tracking-wide text-gray-500">Grand total</p>
              <p className="text-2xl font-black tabular-nums text-gray-900" data-testid="grand-total">
                {formatPaise(preview.totalPaise)}
              </p>
            </div>
          </div>

          {preview.lineCount === 0 ? (
            <div className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-center text-sm text-gray-600">
              Nothing to pay for this selection right now — everything approved is already paid or held.
            </div>
          ) : (
            <>
              <DataTable columns={vendorCols} rows={preview.vendors ?? []} rowKey={(r) => r.vendorId} />
              <div>
                <h3 className="text-sm font-semibold text-gray-900 mb-2">By vendor and element</h3>
                <DataTable
                  columns={lineCols}
                  rows={preview.lines ?? []}
                  rowKey={(r) => `${r.vendorId}:${r.posmTypeId ?? r.elementName}:${r.unit}`}
                />
              </div>
            </>
          )}

          <HeldList held={preview.held ?? []} total={preview.heldCount} vendorName={vendorName} limit={100} />

          {canGenerate && (
            <div className="flex justify-end">
              <Button
                variant="primary"
                size="lg"
                disabled={!canConfirm}
                onClick={() => {
                  setGenerateError(null);
                  setConfirmOpen(true);
                }}
              >
                <FileSpreadsheet className="h-5 w-5" />
                Generate payment report
              </Button>
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="cost-summary-heading">
        <h2 id="cost-summary-heading" className="text-base font-semibold text-gray-900 mb-2">Cost summary</h2>
        <CostSummary reloadKey={summaryKey} />
      </section>

      <section aria-labelledby="history-heading">
        <h2 id="history-heading" className="text-base font-semibold text-gray-900 mb-2">History</h2>
        <PaymentHistoryTable reloadKey={historyKey} vendorName={vendorName} />
      </section>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(o) => !generating && setConfirmOpen(o)}
        title="Generate payment report?"
        description={preview ? confirmDescription(preview, heldCount, scopeVendorNames) : undefined}
        confirmLabel="Generate and mark paid"
        destructive
        loading={generating}
        error={generateError}
        onConfirm={generate}
      />
    </div>
  );
}

export default PaymentsConsole;
