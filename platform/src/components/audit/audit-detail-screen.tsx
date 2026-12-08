'use client';

/**
 * Audit detail — the per-installation review desk, shared by the auditor/HO console
 * (`/audit/installations/:id`) and the Auditor Admin's read-only Queues tab
 * (`/auditor-admin/queues/:id`). Shows site + submission context and a side-by-side
 * before(recce)/after(install) comparison for every POSM, then the two consequential decisions:
 * Approve (confirm step) and Reject (reason required) — unless `readOnly`, which shows the same
 * evidence with NO approve / reject / reclassify controls (the API 403s them for AUDITOR_ADMIN too).
 *
 * Data source: `GET /api/audit/installations/:id` — the auditor/admin-scoped single-record
 * read. It returns an installation in any status and works past the queue's page cap. Only a
 * SUBMITTED installation is actionable; anything already audited (or out of scope) shows the honest
 * "no longer awaiting audit" state. After a decision the record leaves the queue → back to queue.
 *
 * Multi-auditor (plan §4.5): an AUDITOR acting on an item that was moved to another auditor gets 409
 * with {@link MOVED_TO_ANOTHER_AUDITOR_MESSAGE}; we show exactly that message and go back to the queue,
 * which reloads it.
 */

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import toast from 'react-hot-toast';
import {
  ArrowLeft,
  CheckCircle2,
  XCircle,
  MapPin,
  User,
  Clock,
  Camera,
  Replace,
  Clock3,
  UserCheck,
  Eye,
} from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { OutletCode } from '@/components/ui/outlet-code';
import { displayOutletCode } from '@/lib/provisional-code';
import { BeforeAfter } from '@/components/audit/before-after';
import { FarthestFromRecce } from '@/components/audit/distance-pill';
import { installOutcome, isFinalInstallRejection } from '@/lib/ho-review/api';
import { GeoBadge } from '@/components/audit/geo-badge';
import { ConfirmDialog } from '@/components/audit/confirm-dialog';
import { RejectDialog } from '@/components/audit/reject-dialog';
import { Lightbox } from '@/components/audit/media-image';
import {
  approveInstallation,
  fetchInstallation,
  rejectInstallation,
  reclassifyInstallation,
  fetchElementTypes,
  formatLatLng,
  type QueueItem,
  type RejectBody,
  type ReclassifyChange,
  type ElementTypeOption,
  isMovedToAnotherAuditor,
  MOVED_TO_ANOTHER_AUDITOR_MESSAGE,
} from '@/lib/audit/api';
import { formatDateTime } from '@/lib/utils';

export interface AuditDetailScreenProps {
  id: string;
  /** Where "Back to queue" and a finished decision go. */
  backHref?: string;
  /** View only (Auditor Admin): no approve / reject / reclassify controls. */
  readOnly?: boolean;
  /** Show who the installation is assigned to (HO / Auditor Admin views). */
  showAssignee?: boolean;
  /**
   * Set when the caller is an AUDITOR (their user id). An item not assigned to them (another auditor's,
   * or unassigned) says so up front and shows NO decision controls — the API would refuse them anyway.
   */
  currentAuditorId?: string;
}

export function AuditDetailScreen({
  id,
  backHref = '/audit/installations',
  readOnly = false,
  showAssignee = false,
  currentAuditorId,
}: AuditDetailScreenProps) {
  const router = useRouter();

  const [item, setItem] = useState<QueueItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false); // no longer in the SUBMITTED queue
  // The already-settled record (loaded but not SUBMITTED) — drives the honest terminal-outcome line,
  // e.g. an installation closed because HO declined the auditor's element change (2026-11-07).
  const [decided, setDecided] = useState<QueueItem | null>(null);

  const [confirmApprove, setConfirmApprove] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [lightbox, setLightbox] = useState<{ src: string; alt: string; markup?: unknown } | null>(null);

  // ── Reclassify (Workstream C) ───────────────────────────────────────────────
  const [elementTypes, setElementTypes] = useState<ElementTypeOption[]>([]);
  // slotNo → chosen element-type id (seeded from the current type once the item loads).
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [confirmReclassify, setConfirmReclassify] = useState(false);
  const [reclassifying, setReclassifying] = useState(false);

  const reclassifyPending = item?.reclassifyStatus === 'PENDING';
  // An AUDITOR looking at an item that isn't theirs: view only, said up front.
  const notMine = currentAuditorId !== undefined && !!item && item.assignedAuditor?.id !== currentAuditorId;
  const viewOnly = readOnly || notMine;

  // Navigating to another id resets the view to loading (adjusted during render; the initial
  // state already covers the first load).
  const [prevId, setPrevId] = useState(id);
  if (prevId !== id) {
    setPrevId(id);
    setLoading(true);
    setError(null);
    setGone(false);
    setDecided(null);
  }

  useEffect(() => {
    let cancelled = false;
    fetchInstallation(id).then((res) => {
      if (cancelled) return;
      if (res.success) {
        // Only a SUBMITTED installation is actionable; anything already audited shows the
        // honest "no longer awaiting audit" state (same UX as before, now also correct for a
        // record beyond the queue's page cap).
        if (res.data.status === 'SUBMITTED') setItem(res.data);
        else {
          setDecided(res.data);
          setGone(true);
        }
      } else if (res.status === 404) {
        // Not found or outside this auditor's tenant scope.
        setGone(true);
      } else {
        setError(res.error || 'Could not load this installation.');
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Load the active element-type catalogue once (for the reclassification picker).
  useEffect(() => {
    if (readOnly) return; // no picker in the view-only screen
    let cancelled = false;
    fetchElementTypes().then((res) => {
      if (!cancelled && res.success) setElementTypes(res.data);
    });
    return () => {
      cancelled = true;
    };
  }, [readOnly]);

  // Seed the per-slot picks from the current element types whenever the item (re)loads.
  // Adjusted during render (keyed on the item's identity) rather than in an effect.
  const [seededFor, setSeededFor] = useState<QueueItem | null>(null);
  if (item !== seededFor) {
    setSeededFor(item);
    if (item) {
      const seed: Record<number, string> = {};
      for (const row of item.compare) seed[row.slotNo] = row.posmType.id;
      setPicks(seed);
    }
  }

  const siteLabel = item ? `${item.site.name} (${displayOutletCode(item.site.code)})` : 'this installation';

  // The slots whose picked type differs from the current one — the reclassification payload.
  const pendingChanges = useMemo<ReclassifyChange[]>(() => {
    if (!item) return [];
    return item.compare
      .filter((row) => picks[row.slotNo] && picks[row.slotNo] !== row.posmType.id)
      .map((row) => ({ slotNo: row.slotNo, posmTypeId: picks[row.slotNo] }));
  }, [item, picks]);

  // The item was moved to another auditor while open (multi-auditor rebalance / deactivation): say so
  // in the API's exact words and go back to the queue, which reloads without it. Returns true if handled.
  const handleMoved = (res: { success: false; status?: number; error: string }) => {
    if (!isMovedToAnotherAuditor(res)) return false;
    toast.error(MOVED_TO_ANOTHER_AUDITOR_MESSAGE);
    setConfirmApprove(false);
    setRejectOpen(false);
    setConfirmReclassify(false);
    router.push(backHref);
    return true;
  };

  const doReclassify = async () => {
    setReclassifying(true);
    const res = await reclassifyInstallation(id, { changes: pendingChanges });
    setReclassifying(false);
    setConfirmReclassify(false);
    if (res.success) {
      toast.success('Reclassification sent to HO for approval');
      router.push(backHref);
    } else if (!handleMoved(res)) {
      toast.error(res.error || 'Could not propose the reclassification. Please try again.');
      if (res.status === 409) setGone(true);
    }
  };

  const doApprove = async () => {
    setSubmitting(true);
    const res = await approveInstallation(id);
    setSubmitting(false);
    if (res.success) {
      setConfirmApprove(false);
      toast.success('Installation approved');
      router.push(backHref);
    } else if (!handleMoved(res)) {
      // Keep the dialog open on a recoverable error; surface a clear message.
      toast.error(res.error || 'Could not approve. Please try again.');
      if (res.status === 409) {
        setConfirmApprove(false);
        setGone(true);
      }
    }
  };

  const doReject = async (body: RejectBody) => {
    setSubmitting(true);
    const res = await rejectInstallation(id, body);
    setSubmitting(false);
    if (res.success) {
      setRejectOpen(false);
      toast.success('Installation rejected');
      router.push(backHref);
    } else if (!handleMoved(res)) {
      toast.error(res.error || 'Could not reject. Please try again.');
      if (res.status === 409) {
        setRejectOpen(false);
        setGone(true);
      }
    }
  };

  return (
    <div className="fade-in pb-24">
      <Link
        href={backHref}
        className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900 mb-4 active:scale-95 transition-transform"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to queue
      </Link>

      {loading ? (
        <div className="flex justify-center py-20">
          <Spinner size="lg" />
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-16 px-6">
          <div className="text-4xl mb-3">⚠️</div>
          <p className="text-sm text-gray-600">{error}</p>
          <Link
            href={backHref}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            Back to queue
          </Link>
        </div>
      ) : gone || !item ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-16 px-6">
          {/* A FINAL rejection reads as a rejection (red X), never a neutral grey check. */}
          {decided && isFinalInstallRejection(decided) ? (
            <div
              className="mx-auto mb-3 h-12 w-12 rounded-2xl bg-red-50 flex items-center justify-center"
              data-testid="terminal-icon-rejected"
            >
              <XCircle className="h-6 w-6 text-red-600" aria-hidden="true" />
            </div>
          ) : (
            <div className="mx-auto mb-3 h-12 w-12 rounded-2xl bg-gray-100 flex items-center justify-center">
              <CheckCircle2 className="h-6 w-6 text-gray-400" aria-hidden="true" />
            </div>
          )}
          <p className="text-sm font-medium text-gray-700">No longer awaiting audit</p>
          {decided && installOutcome(decided) ? (
            <>
              <p className="mt-2 text-sm font-semibold text-gray-900">{installOutcome(decided)}</p>
              {decided.hoRejectionReason && (
                <p className="mt-1 text-xs text-gray-600">HO remarks: {decided.hoRejectionReason}</p>
              )}
            </>
          ) : (
            <p className="text-xs text-gray-500 mt-1">
              This installation has already been audited or is outside your scope.
            </p>
          )}
          <Link
            href={backHref}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            Back to queue
          </Link>
        </div>
      ) : (
        <>
          {notMine && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
              <Eye className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">{item.assignedAuditor ? 'Assigned to another auditor' : 'Not assigned to you'}</p>
                <p className="text-xs mt-0.5">
                  {item.assignedAuditor
                    ? 'This installation was moved to another auditor, so you can only view it. Go back to your queue for your own work.'
                    : 'This installation has no auditor at the moment, so you can only view it. Go back to your queue for your own work.'}
                </p>
              </div>
            </div>
          )}

          {/* Site + submission context */}
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5 mb-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h1 className="text-lg font-bold text-gray-900">{item.site.name}</h1>
                <p className="text-xs font-mono text-gray-400"><OutletCode code={item.site.code} /></p>
                {item.site.town && <p className="text-sm text-gray-600 mt-0.5">{item.site.town}</p>}
              </div>
              <GeoBadge geoFenceOk={item.recceGeo.geoFenceOk} />
            </div>

            {/* The worst element's recce↔install distance, up top so a far install is seen without
                scrolling (coloured by the tenant radius; absent radius → 100 m default). */}
            <div className="mt-3">
              <FarthestFromRecce rows={item.compare} fenceRadiusMeters={item.fenceRadiusMeters} />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">
              <Meta icon={User} label="Submitted by" value={item.submittedBy?.name ?? 'Unknown'} />
              <Meta icon={Camera} label="Elements" value={String(item.compare.length)} />
              <Meta
                icon={Clock}
                label="Captured"
                value={item.capturedAt ? formatDateTime(item.capturedAt) : '—'}
              />
              <Meta icon={Clock} label="Received" value={formatDateTime(item.receivedAt)} />
              {showAssignee && (
                <Meta icon={UserCheck} label="Assigned to" value={item.assignedAuditor?.name ?? 'No auditor assigned'} />
              )}
            </div>

            {formatLatLng(item.site.lat, item.site.lng) && (
              <p className="mt-3 inline-flex items-center gap-1 text-[11px] text-gray-500 font-mono">
                <MapPin className="h-3.5 w-3.5 text-gray-400" />
                Outlet: {formatLatLng(item.site.lat, item.site.lng)}
              </p>
            )}
          </div>

          {/* Per-POSM before/after */}
          <div className="space-y-4">
            {item.compare.map((row, i) => (
              <BeforeAfter
                key={row.installPosmId}
                row={row}
                index={i + 1}
                fenceRadiusMeters={item.fenceRadiusMeters}
                onEnlarge={(src, alt, markup) => setLightbox({ src, alt, markup })}
              />
            ))}
          </div>

          {viewOnly ? (
            <>
              {/* An element change with HO is shown read-only too (owner 2026-12-08). */}
              {reclassifyPending && (
                <div className="mt-4">
                  <AwaitingHoBlock item={item} own={false} />
                </div>
              )}
              {readOnly && (
                <div className="mt-4 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
                  <Eye className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    View only. The assigned auditor approves or rejects this installation; Head Office can also audit it.
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
          {/* Reclassify elements (Workstream C) */}
          <div className="mt-4 bg-white rounded-2xl border border-gray-100 shadow-sm p-5">
            <div className="flex items-center gap-2">
              <Replace className="h-4 w-4 text-[var(--brand-primary)]" />
              <h2 className="text-sm font-bold text-gray-900">Reclassify element type</h2>
            </div>

            {reclassifyPending ? (
              /* Read-only: a change is already staged and awaiting install-HO approval. */
              <div className="mt-3">
                <AwaitingHoBlock item={item} own />
              </div>
            ) : (
              <>
                <p className="mt-1 text-xs text-gray-500">
                  Change an element&apos;s type if it was recced under the wrong one. This is type-only —
                  dimensions are cleared on approval. The change routes to Head-Office: if HO applies it,
                  the installation returns here for a final audit. If HO rejects it, the installation is
                  rejected (final).
                </p>
                <div className="mt-3 space-y-3">
                  {item.compare.map((row) => (
                    <div key={row.installPosmId} className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-gray-600 w-20 shrink-0">
                        Element {row.slotNo}
                      </span>
                      <select
                        aria-label={`Element ${row.slotNo} type`}
                        value={picks[row.slotNo] ?? row.posmType.id}
                        onChange={(e) => setPicks((p) => ({ ...p, [row.slotNo]: e.target.value }))}
                        disabled={submitting || reclassifying}
                        className="flex-1 min-w-[12rem] text-sm text-gray-900 bg-white rounded-xl border border-gray-200 px-3 py-2 focus:outline-none focus:border-[var(--brand-primary)] disabled:opacity-50"
                      >
                        {/* Keep the current type selectable even if it is no longer in the active list. */}
                        {!elementTypes.some((t) => t.id === row.posmType.id) && (
                          <option value={row.posmType.id}>{row.posmType.name} (current)</option>
                        )}
                        {elementTypes.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                            {t.id === row.posmType.id ? ' (current)' : ''}
                            {t.isGsb ? ' · GSB' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    onClick={() => setConfirmReclassify(true)}
                    disabled={submitting || reclassifying || pendingChanges.length === 0}
                    className="inline-flex items-center gap-2 rounded-xl border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] hover:bg-[var(--brand-primary-light)] font-bold px-4 py-2 text-sm disabled:opacity-40 disabled:cursor-not-allowed active:scale-95 transition-all"
                  >
                    <Replace className="h-4 w-4" />
                    Propose reclassification
                    {pendingChanges.length > 0 && ` (${pendingChanges.length})`}
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Sticky action bar — audit decisions are locked while a reclassification is pending HO. */}
          <div className="fixed inset-x-0 bottom-0 z-40 bg-white/95 backdrop-blur border-t border-gray-200">
            <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-end gap-3">
              {reclassifyPending && (
                <p className="mr-auto text-xs text-amber-700 font-medium inline-flex items-center gap-1.5">
                  <Clock3 className="h-3.5 w-3.5" />
                  Locked — element change awaiting HO
                </p>
              )}
              <button
                onClick={() => setRejectOpen(true)}
                disabled={submitting || reclassifying || reclassifyPending}
                className="inline-flex items-center gap-2 rounded-xl border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] hover:bg-[var(--brand-primary-light)] font-bold px-5 py-2.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
              >
                <XCircle className="h-4 w-4" />
                Reject
              </button>
              <button
                onClick={() => setConfirmApprove(true)}
                disabled={submitting || reclassifying || reclassifyPending}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-confirm)] hover:brightness-95 text-white font-bold px-5 py-2.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
              >
                <CheckCircle2 className="h-4 w-4" />
                Approve
              </button>
            </div>
          </div>

          <ConfirmDialog
            open={confirmApprove}
            title="Approve this installation?"
            message={`This approves the installation at ${siteLabel} — the final QA sign-off. This cannot be changed from here.`}
            confirmLabel="Approve"
            loading={submitting}
            onConfirm={doApprove}
            onCancel={() => !submitting && setConfirmApprove(false)}
          />

          <ConfirmDialog
            open={confirmReclassify}
            title="Propose this element reclassification?"
            message={`This sends a TYPE change for ${pendingChanges.length} element(s) at ${siteLabel} to Head-Office for approval. If HO applies it, dimensions are cleared and the installation returns here for a final audit; if HO rejects it, the installation is REJECTED (final). The audit is paused until HO decides.`}
            confirmLabel="Send to HO"
            loading={reclassifying}
            onConfirm={doReclassify}
            onCancel={() => !reclassifying && setConfirmReclassify(false)}
          />

          <RejectDialog
            open={rejectOpen}
            siteLabel={siteLabel}
            loading={submitting}
            onSubmit={doReject}
            onCancel={() => !submitting && setRejectOpen(false)}
          />
            </>
          )}
        </>
      )}

      <Lightbox src={lightbox?.src ?? null} alt={lightbox?.alt ?? ''} markup={lightbox?.markup} onClose={() => setLightbox(null)} />
    </div>
  );
}

/** The element change waiting with Head Office: `own` = the auditor's desk wording, else neutral view-only. */
function AwaitingHoBlock({ item, own }: { item: QueueItem; own: boolean }) {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
      <p className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-amber-800">
        <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
        Awaiting HO approval
      </p>
      <p className="mt-1 text-xs text-amber-800">
        {own
          ? 'You proposed an element change for this installation. It is locked until Head-Office decides: if HO applies it, the installation returns here for a final audit; if HO rejects it, the installation is rejected (final).'
          : 'An element change for this installation is with Head Office. Nobody can approve or reject it until HO decides: if HO applies it, it goes back to an auditor for a final audit; if HO rejects it, the installation is rejected (final).'}
      </p>
      <ul className="mt-2 space-y-1">
        {item.compare
          .filter((row) => row.proposedPosmType)
          .map((row) => (
            <li key={row.installPosmId} className="text-xs text-amber-900">
              Element {row.slotNo}:{' '}
              <span className="line-through text-amber-700">{row.posmType.name}</span>{' '}
              → <span className="font-semibold">{row.proposedPosmType?.name}</span>
            </li>
          ))}
      </ul>
    </div>
  );
}

function Meta({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
}) {
  return (
    <div className="min-w-0">
      <p className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
        <Icon className="h-3 w-3" />
        {label}
      </p>
      <p className="text-sm text-gray-800 mt-0.5 truncate">{value}</p>
    </div>
  );
}
