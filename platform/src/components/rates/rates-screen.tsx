'use client';

/**
 * Element rates screen — one table, two roles (plan §6):
 *  - `auditor` (`/audit/rates`): enter / edit DRAFT rates inline, "Add rate", submit (single + bulk),
 *    Excel template + upload, history. SUBMITTED and APPROVED (locked) rows are NOT editable — a
 *    locked row says "Ask Head Office to unlock".
 *  - `ho` (`/admin/rates`): approve (single + bulk), send back (reason), unlock (reason + consequence
 *    notice), history. No editing.
 *
 * The API is the authority on every transition (it 409s an illegal one); the UI only offers the
 * actions legal for the row's status. Money is integer paise (`@/lib/money`) — no float maths.
 * An admin who opens `/audit/rates` sees the auditor table read-only (rates are entered by AUDITOR or
 * AUDITOR_ADMIN — the latter at `/auditor-admin/rates`).
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import toast from 'react-hot-toast';
import {
  Plus, Pencil, Send, History, Lock, Check, X, Upload, Undo2, Unlock, RefreshCw, Search, Info,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { DataTable, type Column } from '@/components/admin/data-table';
import { FormDialog } from '@/components/admin/form-dialog';
import { ConfirmDialog } from '@/components/admin/confirm-dialog';
import { BulkActionPanel } from '@/components/admin/bulk-action-panel';
import { RateStatusChip } from '@/components/rates/rate-status-chip';
import { RateHistoryDrawer } from '@/components/rates/rate-history-drawer';
import { ReasonDialog } from '@/components/rates/reason-dialog';
import { posmTypesApi } from '@/lib/admin/api';
import type { PosmType } from '@/lib/admin/types';
import { getStoredUser } from '@/lib/auth-client';
import { formatPaise, paiseToRupeeInput, parseRupeeAmount, toPaiseBigInt } from '@/lib/money';
import {
  ratesApi,
  fetchVendorOptions,
  vendorOptionLabel,
  unitLabel,
  unitForMeasurement,
  RATE_STATUS_LABEL,
  RATE_UPLOAD_HEADERS,
  type ElementRate,
  type RateStatus,
  type VendorOption,
} from '@/lib/element-rates/api';
import { cn } from '@/lib/utils';

export type RatesMode = 'auditor' | 'ho';

const noopSubscribe = () => () => {};
const readRole = () => getStoredUser()?.role ?? null;
const serverRole = () => null;

/** Case / space-insensitive state key — mirrors the API's matching rule (plan D5). */
export function stateKey(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The draft amount on screen as a JSON-safe integer (what HO approves), or null when absent. */
function expectedPaise(r: ElementRate): number | null {
  const b = toPaiseBigInt(r.draftPaise);
  if (b === null || b > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(b);
}

const FILTER_CLASS =
  'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:border-[var(--brand-primary)] focus:ring-[var(--brand-primary)]/20';

interface InlineEdit {
  id: string;
  value: string;
  error: string | null;
  saving: boolean;
}

export function RatesScreen({ mode }: { mode: RatesMode }) {
  const role = useSyncExternalStore(noopSubscribe, readRole, serverRole);
  // Auditor / Auditor Admin consoles: the AUDITOR and the AUDITOR_ADMIN enter rates (multi-auditor plan
  // owner decision 10); an HO admin viewing /audit/rates is read-only.
  const canEdit = mode === 'auditor' && (role === 'AUDITOR' || role === 'AUDITOR_ADMIN');
  const isHo = mode === 'ho';

  const [rates, setRates] = useState<ElementRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [posmTypes, setPosmTypes] = useState<PosmType[]>([]);
  const [lookupError, setLookupError] = useState<string | null>(null);

  const [fVendor, setFVendor] = useState('');
  const [fState, setFState] = useState('');
  const [fElement, setFElement] = useState('');
  const [fStatus, setFStatus] = useState<RateStatus | ''>(isHo ? 'SUBMITTED' : '');

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  /** Snapshot of the rates (and amounts) shown in the bulk-approve dialog — exactly what gets sent. */
  const [bulkItems, setBulkItems] = useState<ElementRate[]>([]);
  const [approveFor, setApproveFor] = useState<ElementRate | null>(null);
  const [approveBusy, setApproveBusy] = useState(false);

  const [edit, setEdit] = useState<InlineEdit | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ vendorId: '', state: '', posmTypeId: '', amount: '' });
  const [addErrors, setAddErrors] = useState<Record<string, string>>({});
  const [addError, setAddError] = useState<string | null>(null);
  const [addSaving, setAddSaving] = useState(false);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [history, setHistory] = useState<ElementRate | null>(null);

  const [reasonFor, setReasonFor] = useState<{ kind: 'send-back' | 'unlock'; rate: ElementRate } | null>(null);
  const [reasonBusy, setReasonBusy] = useState(false);
  const [reasonError, setReasonError] = useState<string | null>(null);

  // ── Loading ────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    ratesApi.list().then((res) => {
      if (cancelled) return;
      if (res.success) {
        setRates(res.data ?? []);
        setLoadError(null);
      } else {
        setLoadError(res.error || 'Could not load the rates.');
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [v, p] = await Promise.all([fetchVendorOptions(), posmTypesApi.list()]);
      if (cancelled) return;
      if (v.success) setVendors(v.data);
      if (p.success) setPosmTypes(p.data);
      if (!v.success || !p.success) {
        setLookupError(
          `Could not load the ${!v.success ? 'vendor' : 'element'} list — "Add rate" is unavailable. Refresh to try again, or use the Excel upload.`,
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const reload = useCallback(() => {
    setLoading(true);
    setSelected(new Set());
    setEdit(null);
    setReloadKey((k) => k + 1);
  }, []);

  // Replace one row in place after a single-row action (no full reload / scroll jump).
  const patchRow = (updated: ElementRate | undefined) => {
    if (!updated?.id) return reload();
    setRates((rs) => rs.map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
    setSelected((s) => {
      if (!s.has(updated.id)) return s;
      const n = new Set(s);
      n.delete(updated.id);
      return n;
    });
  };

  // Every picker lists exactly what the API returns (active + inactive-with-a-rate, labelled "(inactive)").
  const vendorOptions = vendors;

  const vendorText = useCallback(
    (r: ElementRate) => (r.vendorName ? `${r.vendorName}${r.vendorCode ? ` (${r.vendorCode})` : ''}` : r.vendorId),
    [],
  );
  const elementText = useCallback((r: ElementRate) => r.elementName || r.elementCode || r.posmTypeId, []);
  const rowTitle = (r: ElementRate) => `${vendorText(r)} · ${r.state} · ${elementText(r)}`;
  /** The amount IN FORCE in words, with the unit it was APPROVED in ("₹40.00 per sq ft" / "not approved yet"). */
  const inForceText = (r: ElementRate) =>
    toPaiseBigInt(r.approvedPaise) === null ? 'not approved yet' : `${formatPaise(r.approvedPaise)} ${unitLabel(r.approvedUnit ?? r.unit)}`;
  /** "Acme (VEN1) · Goa · Glow Board — reason" for a bulk failure (falls back to the id if the rate is gone). */
  const describeFailure = (f: { id: string; error: string }) => {
    const r = rates.find((x) => x.id === f.id);
    return { id: f.id, label: r ? rowTitle(r) : `Rate ${f.id}`, reason: f.error };
  };
  const [bulkFailures, setBulkFailures] = useState<{ title: string; items: { id: string; label: string; reason: string }[] } | null>(null);

  // ── Filtering (client-side; instant) ─────────────────────────────────────────
  const filtered = useMemo(() => {
    const sk = stateKey(fState);
    return rates.filter(
      (r) =>
        (!fVendor || r.vendorId === fVendor) &&
        (!fElement || r.posmTypeId === fElement) &&
        (!fStatus || r.status === fStatus) &&
        (!sk || stateKey(r.state).includes(sk)),
    );
  }, [rates, fVendor, fElement, fStatus, fState]);

  const counts = useMemo(() => {
    const c: Record<RateStatus, number> = { DRAFT: 0, SUBMITTED: 0, APPROVED: 0 };
    for (const r of rates) c[r.status] = (c[r.status] ?? 0) + 1;
    return c;
  }, [rates]);

  /** Which rows the bulk action applies to. */
  const isSelectable = useCallback(
    (r: ElementRate) =>
      isHo ? r.status === 'SUBMITTED' && expectedPaise(r) !== null : canEdit && r.status === 'DRAFT' && toPaiseBigInt(r.draftPaise) !== null,
    [isHo, canEdit],
  );
  const selectableVisible = filtered.filter(isSelectable);
  const selectedVisible = selectableVisible.filter((r) => selected.has(r.id));
  const allSelected = selectableVisible.length > 0 && selectedVisible.length === selectableVisible.length;

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(selectableVisible.map((r) => r.id)));

  const withBusy = async (id: string, fn: () => Promise<void>) => {
    setBusyIds((s) => new Set(s).add(id));
    try {
      await fn();
    } finally {
      setBusyIds((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    }
  };

  // ── Auditor actions ──────────────────────────────────────────────────────────
  const startEdit = (r: ElementRate) =>
    setEdit({ id: r.id, value: paiseToRupeeInput(r.draftPaise ?? r.approvedPaise), error: null, saving: false });

  const saveEdit = async (r: ElementRate) => {
    if (!edit) return;
    const parsed = parseRupeeAmount(edit.value);
    if (!parsed.ok) {
      setEdit({ ...edit, error: parsed.error });
      return;
    }
    setEdit({ ...edit, saving: true, error: null });
    const res = await ratesApi.upsert({
      vendorId: r.vendorId,
      state: r.state,
      posmTypeId: r.posmTypeId,
      amount: Number(parsed.rupees),
    });
    if (!res.success) {
      setEdit({ ...edit, saving: false, error: res.error || 'Could not save the rate.' });
      return;
    }
    setEdit(null);
    toast.success('Draft saved — submit it when ready');
    if (res.data.warning) toast(res.data.warning, { icon: '⚠️', duration: 8000 });
    patchRow(res.data.rate);
  };

  const submitOne = (r: ElementRate) =>
    withBusy(r.id, async () => {
      const res = await ratesApi.submit(r.id);
      if (!res.success) {
        toast.error(res.error || 'Could not submit the rate.');
        return;
      }
      toast.success('Sent to Head Office for approval');
      patchRow(res.data);
    });

  const submitSelected = async () => {
    const ids = selectedVisible.map((r) => r.id);
    if (!ids.length) return;
    setBulkBusy(true);
    const res = await ratesApi.submitMany(ids);
    setBulkBusy(false);
    if (!res.success) {
      toast.error(res.error || 'Could not submit the selected rates.');
      return;
    }
    const failures = res.data.failed;
    const ok = res.data.succeeded.length;
    if (failures.length === 0) toast.success(`${ok} rate${ok === 1 ? '' : 's'} sent to Head Office`);
    else {
      // Name WHICH rates failed (vendor · state · element — reason), never just a count.
      toast.error(`${ok} of ${ids.length} submitted — ${failures.length} not submitted (listed below)`, { duration: 8000 });
      setBulkFailures({ title: 'Not submitted', items: failures.map((f) => describeFailure(f)) });
    }
    reload();
  };

  const openAdd = () => {
    setAddForm({ vendorId: fVendor, state: '', posmTypeId: fElement, amount: '' });
    setAddErrors({});
    setAddError(null);
    setAddOpen(true);
  };

  const addType = posmTypes.find((t) => t.id === addForm.posmTypeId);

  const submitAdd = async () => {
    const errs: Record<string, string> = {};
    if (!addForm.vendorId) errs.vendorId = 'Choose a vendor.';
    if (!addForm.state.trim()) errs.state = 'Enter the state.';
    if (!addForm.posmTypeId) errs.posmTypeId = 'Choose an element.';
    const parsed = parseRupeeAmount(addForm.amount);
    if (!parsed.ok) errs.amount = parsed.error;
    setAddErrors(errs);
    if (Object.keys(errs).length || !parsed.ok) return;
    // An existing locked / waiting rate for the same vendor + state + element can't be edited here.
    const clash = rates.find(
      (r) =>
        r.vendorId === addForm.vendorId &&
        r.posmTypeId === addForm.posmTypeId &&
        stateKey(r.state) === stateKey(addForm.state) &&
        r.status !== 'DRAFT',
    );
    if (clash) {
      setAddError(
        clash.status === 'APPROVED'
          ? 'This vendor + state + element already has an approved (locked) rate. Ask Head Office to unlock it.'
          : 'This vendor + state + element already has a rate waiting for Head Office.',
      );
      return;
    }
    setAddSaving(true);
    setAddError(null);
    const res = await ratesApi.upsert({
      vendorId: addForm.vendorId,
      state: addForm.state.trim().replace(/\s+/g, ' '),
      posmTypeId: addForm.posmTypeId,
      amount: Number(parsed.rupees),
    });
    setAddSaving(false);
    if (!res.success) {
      setAddError(res.error || 'Could not save the rate.');
      return;
    }
    toast.success('Rate saved as a draft');
    if (res.data.warning) toast(res.data.warning, { icon: '⚠️', duration: 8000 });
    setAddOpen(false);
    reload();
  };

  // ── HO actions ────────────────────────────────────────────────────────────────
  // Approve = approve EXACTLY the draft amount HO is looking at (the API 409s if it changed since).
  const confirmApproveOne = async () => {
    const r = approveFor;
    if (!r || approveBusy) return;
    const expected = expectedPaise(r);
    if (expected === null) {
      setApproveFor(null);
      toast.error('This rate has no amount to approve.');
      return;
    }
    setApproveBusy(true);
    const res = await ratesApi.approve(r.id, expected);
    setApproveBusy(false);
    setApproveFor(null);
    if (!res.success) {
      // e.g. 409 — the draft changed since this screen loaded. Say why and show the current data.
      toast.error(res.error || 'Could not approve the rate.', { duration: 8000 });
      reload();
      return;
    }
    toast.success('Rate approved and locked');
    patchRow(res.data);
  };

  const openBulkApprove = () => {
    setBulkError(null);
    setBulkItems(selectedVisible.filter((r) => expectedPaise(r) !== null));
    setBulkConfirm(true);
  };

  const approveSelected = async () => {
    const items = bulkItems.map((r) => ({ id: r.id, expectedDraftPaise: expectedPaise(r)! }));
    if (!items.length) return;
    setBulkBusy(true);
    setBulkError(null);
    const res = await ratesApi.approveMany(items);
    setBulkBusy(false);
    if (!res.success) {
      setBulkError(res.error || 'Could not approve the selected rates.');
      reload();
      return;
    }
    setBulkConfirm(false);
    const failed = res.data.failed;
    const approved = res.data.succeeded.length;
    if (failed.length === 0) toast.success(`${approved} rate${approved === 1 ? '' : 's'} approved and locked`);
    else {
      toast.error(`${approved} approved — ${failed.length} not approved (listed below)`, { duration: 8000 });
      setBulkFailures({ title: 'Not approved', items: failed.map((f) => describeFailure(f)) });
    }
    reload();
  };

  const confirmReason = async (reason: string) => {
    if (!reasonFor) return;
    setReasonBusy(true);
    setReasonError(null);
    const { kind, rate } = reasonFor;
    const res = kind === 'unlock' ? await ratesApi.unlock(rate.id, reason) : await ratesApi.sendBack(rate.id, reason);
    setReasonBusy(false);
    if (!res.success) {
      setReasonError(res.error || `Could not ${kind === 'unlock' ? 'unlock' : 'send back'} the rate.`);
      return;
    }
    toast.success(kind === 'unlock' ? 'Rate unlocked — the auditor team can edit it' : 'Sent back to the auditor team');
    setReasonFor(null);
    patchRow(res.data);
  };

  // ── Columns ───────────────────────────────────────────────────────────────────
  const showSelect = isHo || canEdit;

  const columns: Column<ElementRate>[] = [
    ...(showSelect
      ? [
          {
            key: 'select',
            header: '',
            className: 'w-10',
            render: (r: ElementRate) =>
              isSelectable(r) ? (
                <input
                  type="checkbox"
                  checked={selected.has(r.id)}
                  onChange={() => toggle(r.id)}
                  aria-label={`Select ${rowTitle(r)}`}
                  className="h-4 w-4 cursor-pointer accent-[var(--brand-primary)]"
                />
              ) : null,
          } satisfies Column<ElementRate>,
        ]
      : []),
    { key: 'vendor', header: 'Vendor', render: (r) => <span className="font-medium text-gray-900">{vendorText(r)}</span> },
    { key: 'state', header: 'State', render: (r) => r.state },
    { key: 'element', header: 'Element', render: (r) => elementText(r) },
    { key: 'unit', header: 'Unit', render: (r) => <span className="text-gray-500 whitespace-nowrap">{unitLabel(r.unit)}</span> },
    {
      key: 'draft',
      header: 'Draft amount',
      className: 'text-right',
      render: (r) => {
        if (edit?.id === r.id) {
          return (
            <form
              className="flex flex-col items-end gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                void saveEdit(r);
              }}
            >
              <div className="flex items-center gap-1">
                <span className="text-gray-400 text-sm">₹</span>
                <input
                  autoFocus
                  inputMode="decimal"
                  value={edit.value}
                  onChange={(e) => setEdit({ ...edit, value: e.target.value, error: null })}
                  onKeyDown={(e) => e.key === 'Escape' && setEdit(null)}
                  aria-label={`Draft amount for ${rowTitle(r)}`}
                  aria-invalid={!!edit.error}
                  className={cn(
                    'w-28 rounded-lg border px-2 py-1 text-right text-sm tabular-nums focus:outline-none focus:ring-2',
                    edit.error ? 'border-red-400 focus:ring-red-200' : 'border-gray-300 focus:ring-[var(--brand-primary)]/20',
                  )}
                />
                <Button type="submit" variant="primary" size="sm" loading={edit.saving} aria-label="Save draft amount">
                  <Check className="h-4 w-4" />
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setEdit(null)} aria-label="Cancel edit" disabled={edit.saving}>
                  <X className="h-4 w-4" />
                </Button>
              </div>
              {edit.error && <p role="alert" className="text-xs text-red-600">{edit.error}</p>}
            </form>
          );
        }
        return (
          <span className="tabular-nums whitespace-nowrap">
            {formatPaise(r.draftPaise)}
          </span>
        );
      },
    },
    {
      key: 'approved',
      header: 'In force (approved)',
      className: 'text-right',
      render: (r) =>
        toPaiseBigInt(r.approvedPaise) === null ? (
          <span className="text-xs text-gray-400 whitespace-nowrap">Not approved yet</span>
        ) : (
          <span className="tabular-nums font-medium text-gray-900 whitespace-nowrap">
            {formatPaise(r.approvedPaise)}{' '}
            {/* The unit the amount in force was APPROVED in (never the draft's unit). */}
            <span className="text-xs font-normal text-gray-500">{unitLabel(r.approvedUnit ?? r.unit)}</span>
          </span>
        ),
    },
    { key: 'status', header: 'Status', render: (r) => <RateStatusChip status={r.status} /> },
    {
      key: 'actions',
      header: '',
      className: 'text-right',
      render: (r) => {
        const busy = busyIds.has(r.id) || bulkBusy;
        const historyBtn = (
          <Button variant="ghost" size="sm" onClick={() => setHistory(r)} aria-label={`History for ${rowTitle(r)}`}>
            <History className="h-4 w-4" />
            <span className="hidden xl:inline">History</span>
          </Button>
        );
        if (isHo) {
          return (
            <div className="flex items-center justify-end gap-1 whitespace-nowrap">
              {r.status === 'SUBMITTED' && (
                <>
                  <Button variant="primary" size="sm" disabled={busy || approveBusy} onClick={() => setApproveFor(r)}>
                    <Check className="h-4 w-4" />
                    Approve
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setReasonError(null);
                      setReasonFor({ kind: 'send-back', rate: r });
                    }}
                  >
                    <Undo2 className="h-4 w-4" />
                    Send back
                  </Button>
                </>
              )}
              {r.status === 'APPROVED' && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setReasonError(null);
                    setReasonFor({ kind: 'unlock', rate: r });
                  }}
                >
                  <Unlock className="h-4 w-4" />
                  Unlock
                </Button>
              )}
              {r.status === 'DRAFT' && <span className="text-xs text-gray-400 px-2">With the auditor team</span>}
              {historyBtn}
            </div>
          );
        }
        // Auditor console.
        return (
          <div className="flex items-center justify-end gap-1 whitespace-nowrap">
            {r.status === 'DRAFT' && canEdit && edit?.id !== r.id && (
              <>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => startEdit(r)} aria-label={`Edit ${rowTitle(r)}`}>
                  <Pencil className="h-4 w-4" />
                  Edit
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  loading={busyIds.has(r.id)}
                  disabled={busy || toPaiseBigInt(r.draftPaise) === null}
                  title={toPaiseBigInt(r.draftPaise) === null ? 'Enter an amount first' : 'Send to Head Office for approval'}
                  onClick={() => submitOne(r)}
                >
                  <Send className="h-4 w-4" />
                  Submit
                </Button>
              </>
            )}
            {r.status === 'SUBMITTED' && <span className="text-xs text-gray-500 px-2">Waiting for HO</span>}
            {r.status === 'APPROVED' && (
              <span className="inline-flex items-center gap-1 text-xs text-gray-500 px-2" title="Approved rates are locked">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                Ask Head Office to unlock
              </span>
            )}
            {historyBtn}
          </div>
        );
      },
    },
  ];

  const filtersActive = !!(fVendor || fState || fElement || fStatus);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{isHo ? 'Element rates — approval' : 'Element rates'}</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {isHo
              ? 'Approve the rates the auditors or the Auditor Admin submitted. Approved rates are locked and used for costs and payment reports.'
              : 'Rate per vendor, state and element. Submit drafts to Head Office — once approved a rate is locked.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={reload}
            disabled={loading}
            aria-label="Refresh"
            className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-600 hover:border-gray-300 disabled:opacity-50 active:scale-95 transition-all"
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          {canEdit && (
            <>
              <Button variant="outline" onClick={() => setUploadOpen(true)}>
                <Upload className="h-4 w-4" />
                Upload Excel
              </Button>
              <Button variant="primary" onClick={openAdd} disabled={!vendorOptions.length || !posmTypes.length}>
                <Plus className="h-4 w-4" />
                Add rate
              </Button>
            </>
          )}
        </div>
      </div>

      {mode === 'auditor' && role !== null && !canEdit && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
          <Info className="h-4 w-4 mt-0.5 shrink-0" />
          <span>View only — rates are entered by the auditors or the Auditor Admin. Approve them in Admin → Rates.</span>
        </div>
      )}
      {lookupError && (
        <div role="alert" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
          {lookupError}
        </div>
      )}

      {/* Filters */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
        <select aria-label="Filter by vendor" value={fVendor} onChange={(e) => setFVendor(e.target.value)} className={FILTER_CLASS}>
          <option value="">All vendors</option>
          {vendorOptions.map((v) => (
            <option key={v.id} value={v.id}>
              {vendorOptionLabel(v)}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 focus-within:border-[var(--brand-primary)]">
          <Search className="h-4 w-4 text-gray-400 shrink-0" />
          <input
            aria-label="Filter by state"
            value={fState}
            onChange={(e) => setFState(e.target.value)}
            placeholder="State…"
            className="flex-1 min-w-0 text-sm text-gray-900 focus:outline-none bg-transparent"
          />
        </div>
        <select aria-label="Filter by element" value={fElement} onChange={(e) => setFElement(e.target.value)} className={FILTER_CLASS}>
          <option value="">All elements</option>
          {posmTypes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by status"
          value={fStatus}
          onChange={(e) => setFStatus(e.target.value as RateStatus | '')}
          className={FILTER_CLASS}
        >
          <option value="">All statuses ({rates.length})</option>
          {(['DRAFT', 'SUBMITTED', 'APPROVED'] as RateStatus[]).map((s) => (
            <option key={s} value={s}>
              {RATE_STATUS_LABEL[s]} ({counts[s]})
            </option>
          ))}
        </select>
      </div>

      {/* Bulk bar */}
      {showSelect && selectableVisible.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white px-3 py-2">
          <label className="inline-flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleAll}
              className="h-4 w-4 accent-[var(--brand-primary)]"
              aria-label={isHo ? 'Select all rates waiting for approval' : 'Select all drafts with an amount'}
            />
            Select all {selectableVisible.length} {isHo ? 'waiting for approval' : 'drafts with an amount'}
          </label>
          <span className="text-sm text-gray-500">{selectedVisible.length} selected</span>
          <div className="ml-auto">
            {isHo ? (
              <Button
                variant="primary"
                size="sm"
                disabled={!selectedVisible.length || bulkBusy}
                onClick={openBulkApprove}
              >
                <Check className="h-4 w-4" />
                Approve selected ({selectedVisible.length})
              </Button>
            ) : (
              <Button variant="primary" size="sm" loading={bulkBusy} disabled={!selectedVisible.length} onClick={submitSelected}>
                <Send className="h-4 w-4" />
                Submit selected ({selectedVisible.length})
              </Button>
            )}
          </div>
        </div>
      )}

      {bulkFailures && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">
          <div className="flex items-start justify-between gap-3">
            <p className="font-semibold">
              {bulkFailures.title} ({bulkFailures.items.length})
            </p>
            <button type="button" className="text-xs underline" onClick={() => setBulkFailures(null)}>
              Dismiss
            </button>
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs" aria-label={bulkFailures.title}>
            {bulkFailures.items.map((f) => (
              <li key={f.id}>
                <span className="font-medium">{f.label}</span> — {f.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      <DataTable
        columns={columns}
        rows={filtered}
        rowKey={(r) => r.id}
        loading={loading}
        error={loadError}
        emptyTitle={
          isHo && fStatus === 'SUBMITTED' && !fVendor && !fState && !fElement
            ? 'Nothing waiting for approval'
            : filtersActive
              ? 'No rates match these filters'
              : 'No rates yet'
        }
        emptyDescription={
          filtersActive
            ? 'Clear a filter to see more.'
            : canEdit
              ? 'Add a rate or upload the Excel template to get started.'
              : 'The auditor team has not entered any rates yet.'
        }
        rowClassName={(r) => (r.status === 'APPROVED' ? 'bg-gray-50/60' : undefined)}
      />

      {/* Add rate */}
      <FormDialog
        open={addOpen}
        onOpenChange={(o) => !o && setAddOpen(false)}
        title="Add rate"
        description="Saved as a draft. Submit it to Head Office when ready."
        submitLabel="Save draft"
        loading={addSaving}
        error={addError}
        onSubmit={submitAdd}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor="add-rate-vendor" className="text-sm font-medium text-gray-700">Vendor</label>
          <select
            id="add-rate-vendor"
            value={addForm.vendorId}
            onChange={(e) => setAddForm((f) => ({ ...f, vendorId: e.target.value }))}
            className={FILTER_CLASS}
          >
            <option value="">Choose a vendor…</option>
            {vendorOptions.map((v) => (
              <option key={v.id} value={v.id}>
                {vendorOptionLabel(v)}
              </option>
            ))}
          </select>
          {addErrors.vendorId && <p className="text-xs text-red-600">{addErrors.vendorId}</p>}
        </div>
        <Input
          id="add-rate-state"
          label="State"
          placeholder="e.g. Maharashtra"
          value={addForm.state}
          onChange={(e) => setAddForm((f) => ({ ...f, state: e.target.value }))}
          error={addErrors.state}
          helperText="Matched to the outlet's state ignoring capitals and extra spaces."
          maxLength={80}
        />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="add-rate-element" className="text-sm font-medium text-gray-700">Element</label>
          <select
            id="add-rate-element"
            value={addForm.posmTypeId}
            onChange={(e) => setAddForm((f) => ({ ...f, posmTypeId: e.target.value }))}
            className={FILTER_CLASS}
          >
            <option value="">Choose an element…</option>
            {posmTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.code})
              </option>
            ))}
          </select>
          {addErrors.posmTypeId && <p className="text-xs text-red-600">{addErrors.posmTypeId}</p>}
        </div>
        <Input
          id="add-rate-amount"
          label={`Rate (₹ ${addType ? unitLabel(unitForMeasurement(addType.measurement)) : 'per sq ft / per piece'})`}
          inputMode="decimal"
          placeholder="e.g. 45.50"
          value={addForm.amount}
          onChange={(e) => setAddForm((f) => ({ ...f, amount: e.target.value }))}
          error={addErrors.amount}
          helperText={
            addType
              ? addType.measurement === 'UNIT'
                ? 'This element is counted per piece.'
                : 'This element is measured by area — the rate is per sq ft.'
              : undefined
          }
        />
      </FormDialog>

      {/* Upload */}
      <Modal
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        title="Upload rates from Excel"
        description="Every row lands as a DRAFT. Rows for a rate that is waiting for HO or approved (locked) are rejected."
      >
        <BulkActionPanel
          instructions={`Columns: ${RATE_UPLOAD_HEADERS.join(', ')}. Unit is "sqft" or "piece" and must match the element type.`}
          templateUrl={ratesApi.templateUrl}
          templateFileName="element-rates-template.xlsx"
          reportBaseName="element-rates"
          upload={ratesApi.upload}
          onDone={reload}
        />
      </Modal>

      <RateHistoryDrawer rate={history} title={history ? rowTitle(history) : ''} onClose={() => setHistory(null)} />

      <ReasonDialog
        key={reasonFor ? `${reasonFor.kind}-${reasonFor.rate.id}` : 'none'}
        open={reasonFor !== null}
        onOpenChange={(o) => !o && setReasonFor(null)}
        title={reasonFor?.kind === 'unlock' ? 'Unlock this rate?' : 'Send back to the auditor team?'}
        description={reasonFor ? rowTitle(reasonFor.rate) : undefined}
        notice={
          reasonFor?.kind === 'unlock' ? (
            <>
              The auditors and the Auditor Admin will be able to edit it again. The approved amount{' '}
              <strong>{formatPaise(reasonFor.rate.approvedPaise)}</strong> stays in force for costs and payment reports
              until a new amount is approved.
            </>
          ) : reasonFor ? (
            <>The rate returns to Draft so the auditors or the Auditor Admin can correct it and submit again.</>
          ) : undefined
        }
        confirmLabel={reasonFor?.kind === 'unlock' ? 'Unlock rate' : 'Send back'}
        destructive={reasonFor?.kind === 'unlock'}
        loading={reasonBusy}
        error={reasonError}
        onConfirm={confirmReason}
      />

      {/* Single approve — shows exactly what is being approved (the API approves only this amount). */}
      <ConfirmDialog
        open={approveFor !== null}
        onOpenChange={(o) => !o && !approveBusy && setApproveFor(null)}
        title="Approve this rate?"
        description={
          approveFor
            ? `${vendorText(approveFor)} · ${approveFor.state} · ${elementText(approveFor)} — ${inForceText(approveFor)} → ${formatPaise(approveFor.draftPaise)} ${unitLabel(approveFor.unit)}. Once approved it is locked and used for costs and payment reports.`
            : undefined
        }
        confirmLabel="Approve and lock"
        destructive={false}
        loading={approveBusy}
        onConfirm={confirmApproveOne}
      />

      {/* Bulk approve — lists every rate + amount being approved (a snapshot; exactly what is sent). */}
      <Modal
        open={bulkConfirm}
        onOpenChange={(o) => !o && !bulkBusy && setBulkConfirm(false)}
        title={`Approve ${bulkItems.length} rate${bulkItems.length === 1 ? '' : 's'}?`}
        description="Approved rates are locked and become the amounts used for costs and payment reports. You can unlock a rate later if it needs to change."
      >
        {bulkError && (
          <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
            {bulkError}
          </div>
        )}
        <ul aria-label="Rates to approve" className="max-h-72 overflow-auto divide-y divide-gray-100 rounded-lg border border-gray-200 mb-4">
          {bulkItems.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="min-w-0 text-gray-700">
                {vendorText(r)} · {r.state} · {elementText(r)}
              </span>
              <span className="shrink-0 tabular-nums font-semibold text-gray-900">
                <span className="font-normal text-gray-500">{inForceText(r)} → </span>
                {formatPaise(r.draftPaise)} <span className="text-xs font-normal text-gray-500">{unitLabel(r.unit)}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" onClick={() => setBulkConfirm(false)} disabled={bulkBusy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={approveSelected} loading={bulkBusy} disabled={!bulkItems.length}>
            Approve {bulkItems.length}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

export default RatesScreen;
