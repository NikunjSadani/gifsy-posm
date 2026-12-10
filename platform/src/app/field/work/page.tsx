'use client';

/**
 * Installation — the vendor field user's own post-submit recce/install jobs, grouped by status
 * with the right action per recce:
 *
 *   APPROVED  → tap the outlet → the shared outlet sheet (details + Directions + "Start installation",
 *               like "Recce to do") → /field/install/[recceId], or the picker for >1 recce.
 *   SUBMITTED → read-only "Awaiting ASM/HO approval".
 *
 * A rejected recce splits by how it was captured:
 *   - APP-rejected    → re-captured from "Recce to do" (/field/sites), whose list includes rejected
 *                       outlets; tapping one lands on the recce page in resubmit mode. These do NOT
 *                       appear here.
 *   - MANUAL-rejected → has NO outlet-list home (a manual outlet carries no RS/Beat and never shows
 *                       in Recce to do), so it WOULD be stranded. This screen gives it the only
 *                       re-capture surface: a 'Needs re-capture' entry → /field/recce/:siteId?recceId=.
 *   - ASM-rejected APP (`asmRejectedFinal`, D6) → TERMINAL for the app flow and no longer in Recce to
 *                       do, so this screen is where the rep LEARNS of it: a read-only "App recce
 *                       rejected by ASM (final)" group with the reason + "Log a manual recce".
 *
 * Data is `GET /api/recce` (vendor + submitter scoped server-side). Each row carries its
 * installation status (installed recces drop out) and the outlet geotag (for the distance sort).
 *
 * RS is OPTIONAL here (owner 2026-11-15; Recce to do keeps it compulsory). With no RS saved on the
 * device the screen shows ALL the exec's own work across every RS (one unfiltered drain — the API
 * pins it to the exec's own recces in their vendor). A saved RS (+ beats) — the same per-device
 * filter "Recce to do" sets — narrows it; the chip offers "Change" and "Clear".
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ClipboardList,
  MapPin,
  Loader2,
  AlertCircle,
  Clock,
  CheckCircle2,
  ShieldCheck,
  Hammer,
  RefreshCw,
  SlidersHorizontal,
  Search,
  Ban,
  ClipboardPlus,
  X,
  ChevronRight,
  ChevronDown,
} from 'lucide-react';
import { SortToggle } from '@/components/field/sort-toggle';
import { SiteSheet } from '@/components/field/site-sheet';
import { OutletCode } from '@/components/ui/outlet-code';
import { isProvisionalCode } from '@/lib/provisional-code';
import {
  fetchAllMyRecces,
  groupRecces,
  groupInstallableByOutlet,
  rejectionLabel,
  type RecceListRow,
  type RecceGroup,
  type RecceGroupKey,
  type InstallableOutlet,
  asmRejectionReasonText,
  ASM_REJECTED_FINAL_CHIP,
} from '@/lib/field/recce-api';
import {
  rankByDistance,
  formatDistance,
  siteCoords,
  type FieldSortMode,
  type LatLng,
} from '@/lib/field/sites';
import { useGeo } from '@/lib/field/geo';
import { getOutletFilter, clearOutletFilter, beatSummary, type OutletFilter } from '@/lib/field/outlet-filter';

// This screen handles the post-submit install pipeline PLUS the one re-capture case that has no other
// home: a MANUAL-rejected recce (APP-rejected is re-captured from "Recce to do", never here). So the
// group set is the full RecceGroupKey — but NEEDS_RECAPTURE is populated only by MANUAL rejects (see
// the APP-rejected filter before grouping).
type WorkGroupKey = RecceGroupKey;

const STATUS_META: Record<
  WorkGroupKey,
  // `wash` = a VERY faint background tint for the whole section (owner 2026-11-20: tell the sections
  // apart at a glance without drawing attention); the white cards sit on top of it.
  { label: string; icon: typeof Clock; tint: string; dot: string; wash: string }
> = {
  NEEDS_RECAPTURE: { label: 'Needs re-capture', icon: RefreshCw, tint: 'text-red-600', dot: '#dc2626', wash: 'bg-red-50/50' },
  READY_TO_INSTALL: { label: 'Ready to install', icon: CheckCircle2, tint: 'text-emerald-600', dot: '#16a34a', wash: 'bg-emerald-50/50' },
  AWAITING_HO: { label: 'Awaiting HO approval', icon: ShieldCheck, tint: 'text-sky-600', dot: '#0284c7', wash: 'bg-sky-50/50' },
  AWAITING_ASM: { label: 'Awaiting ASM approval', icon: Clock, tint: 'text-amber-600', dot: '#d97706', wash: 'bg-amber-50/50' },
  ASM_REJECTED_FINAL: { label: 'App recce rejected by ASM (final)', icon: Ban, tint: 'text-red-700', dot: '#b91c1c', wash: 'bg-rose-50/50' },
  // Never rendered — a recce already submitted for installation is dropped from My Work by
  // groupRecces (not in RECCE_GROUP_ORDER). Present only to satisfy the exhaustive Record type.
  INSTALLED: { label: 'Submitted for installation', icon: CheckCircle2, tint: 'text-gray-500', dot: '#6b7280', wash: 'bg-gray-50/50' },
};

export default function MyWorkPage() {
  const router = useRouter();

  // The per-device outlet filter, read at mount (lazy initial state). `null` = none set → ALL RS (RS
  // is optional on this screen); object = active. Only "Clear" changes it while the screen is open.
  // Safe for hydration: the /field layout's RequireAuth renders nothing until it has read the
  // client-only stored user, so this page only ever first-renders on the client.
  const [outlet, setOutlet] = useState<OutletFilter | null>(() => getOutletFilter());
  const [recces, setRecces] = useState<RecceListRow[] | null>(null);
  const loadGenRef = useRef(0); // load generation — ignore a superseded load's response
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // The ready-to-install outlet whose sheet is open (tap a card → sheet → "Start installation").
  const [selectedInstall, setSelectedInstall] = useState<InstallableOutlet | null>(null);
  // Sections the rep has folded away (tap a section header) so the next header is in easy reach.
  // Session-only: every visit starts with all sections open, so nothing is ever hidden by surprise.
  const [collapsed, setCollapsed] = useState<ReadonlySet<WorkGroupKey>>(() => new Set());
  const toggleGroup = useCallback((key: WorkGroupKey) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Stable (SiteSheet's Escape listener re-binds on onClose identity).
  const closeInstallSheet = useCallback(() => setSelectedInstall(null), []);

  // Sort-by-distance — the shared device-location hook (no second geolocation path), default Nearest.
  // Sort only (unfenced) → a good first fix may be accepted at once (keeps the old speed).
  const { coords, loading: geoLoading, capture } = useGeo({ trustFirstFix: true });
  const [sortMode, setSortMode] = useState<FieldSortMode>('nearest');

  useEffect(() => {
    void capture().catch(() => {});
  }, [capture]);

  // Fetch-only half: state is set only in the promise callbacks (asynchronously). The first load
  // relies on the initial state (loading true, no error); Retry / Clear go through load().
  const fetchWork = useCallback((f: OutletFilter | null) => {
    // With NO RS: ONE drain of the exec's own recces (APP + MANUAL, every RS) — the API pins it to the
    // submitter + vendor. With an RS: the APP recces for that RS/Beat, plus the exec's own MANUAL
    // recces regardless of beat (a manual outlet has a null RS/Beat, so without this a manual
    // submission — incl. a rejected one that must be re-captured here — would never show).
    const reqs = f
      ? [fetchAllMyRecces({ rsCode: f.rsCode, beatNames: f.beatNames }), fetchAllMyRecces({ recceMode: 'MANUAL' })]
      : [fetchAllMyRecces({})];
    const gen = ++loadGenRef.current; // a superseded load (e.g. RS-filtered, then Clear) is dropped
    return Promise.all(reqs).then(([appRes, manualRes]) => {
      if (gen !== loadGenRef.current) return;
      if (appRes.success) {
        // Merge + dedupe by id (a manual recce could in principle surface in both lists), then sort
        // newest-first so the two sources interleave by capture/receive time, not by source.
        const byId = new Map<string, RecceListRow>();
        for (const r of appRes.data.recces ?? []) byId.set(r.id, r);
        if (manualRes?.success) {
          for (const r of manualRes.data.recces ?? []) byId.set(r.id, r);
        }
        const merged = [...byId.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        setRecces(merged);
      } else {
        setError(
          appRes.status === 403
            ? 'Installation is not available for your account. Please ask your admin to grant access.'
            : appRes.error || 'Could not load your work. Please try again.',
        );
        setRecces(null);
      }
      setLoading(false);
    });
  }, []);

  // Event-driven reload (Retry / Clear): spinner, clear the error, then refetch.
  const load = (f: OutletFilter | null) => {
    setLoading(true);
    setError(null);
    return fetchWork(f);
  };

  // Mount-only first load; later loads are event-driven (Retry / Clear) through load().
  useEffect(() => {
    void fetchWork(getOutletFilter());
  }, [fetchWork]);

  // "Clear": drop the per-device RS/Beat filter (shared with Recce to do) and show ALL work.
  const clearFilter = () => {
    clearOutletFilter();
    setOutlet(null);
    setQuery('');
    void load(null);
  };

  // Client-side name/code search over the already-loaded (bounded) list — mirrors the recce
  // screen's search box. Filtering happens before grouping so empty status groups drop out.
  const q = query.trim().toLowerCase();
  const filtered = recces
    ? recces.filter((r) => !q || r.site.name.toLowerCase().includes(q) || r.site.code.toLowerCase().includes(q))
    : null;
  // Drop re-capturable APP-rejected recces BEFORE grouping: those are re-captured from "Recce to do",
  // not here. What survives into NEEDS_RECAPTURE is therefore only MANUAL rejects — the strand-prone
  // case with no outlet-list home. KEEP the ASM-final APP recce (D6): its outlet has left Recce to do,
  // so this read-only ASM_REJECTED_FINAL group is where the rep learns of the rejection.
  const forWork = filtered
    ? filtered.filter((r) => !(r.status === 'REJECTED' && r.recceMode === 'APP' && r.asmRejectedFinal !== true))
    : null;
  const groups: RecceGroup[] = forWork ? groupRecces(forWork) : [];
  const hasAnyWork = !!recces && recces.length > 0;

  // Device fix for the distance sort; outlet coords ride on each recce row's `site` (no extra request).
  const fix: LatLng | null = coords ? { lat: coords.lat, lng: coords.lng } : null;
  const hasFix = !!coords;
  const coordsOf = (site: RecceListRow['site']): LatLng | null =>
    siteCoords({ lat: site.lat ?? null, lng: site.lng ?? null });

  return (
    <div className="px-4 pt-4">
      <h1 className="mb-3 text-lg font-bold text-gray-900">Installation</h1>

      {/* Optional outlet filter — "All RS" when none; RS code · Beat with Change + Clear when set.
          Setting/changing it happens on Recce to do (the shared per-device RS/Beat picker). */}
      <div
        data-testid="work-filter-chip"
        className="mb-4 flex w-full items-center justify-between gap-2 rounded-2xl border border-[var(--brand-primary)]/30 bg-[var(--brand-primary-light)] px-3 py-1.5"
      >
        <span className="flex min-w-0 items-center gap-2 text-sm text-gray-800">
          <SlidersHorizontal className="h-4 w-4 shrink-0 text-[var(--brand-primary)]" />
          {outlet ? (
            <span className="truncate">
              RS <span className="font-semibold">{outlet.rsCode}</span> ·{' '}
              <span className="font-semibold">{beatSummary(outlet.beatNames)}</span>
            </span>
          ) : (
            <span className="truncate font-semibold">All RS</span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {outlet ? (
            <>
              <button
                type="button"
                onClick={() => router.push('/field/sites')}
                className="min-h-[44px] rounded-xl px-2 text-xs font-bold text-[var(--brand-primary)] active:scale-95 transition-transform"
              >
                Change
              </button>
              <button
                type="button"
                onClick={clearFilter}
                aria-label="Clear RS filter"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-[var(--brand-primary)] active:scale-95 transition-transform"
              >
                <X className="h-4 w-4" />
              </button>
            </>
          ) : (
            <Link
              href="/field/sites"
              aria-label="Filter by RS"
              className="flex min-h-[44px] items-center rounded-xl px-2 text-xs font-bold text-[var(--brand-primary)] active:scale-95 transition-transform"
            >
              Filter
            </Link>
          )}
        </span>
      </div>

      {/* Outlet search — client-side over this rep's loaded work (mirrors the recce screen). */}
      {!loading && !error && hasAnyWork && (
        <div className="mb-4 flex items-center gap-2 bg-white rounded-2xl border border-gray-200 px-3 py-2.5 focus-within:border-[var(--brand-primary)] transition-colors">
          <Search className="h-4 w-4 text-gray-400 shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name…"
            className="flex-1 text-sm text-gray-900 focus:outline-none bg-transparent"
          />
        </div>
      )}

      {/* Sort control — Nearest (device distance) / A–Z, applied WITHIN each status group below. */}
      {!loading && !error && hasAnyWork && (
        <SortToggle
          mode={sortMode}
          onChange={setSortMode}
          hasFix={hasFix}
          locating={geoLoading}
          onRetryLocation={() => void capture().catch(() => {})}
          className="mb-4"
        />
      )}

      {loading && (
        <div className="mt-6 flex items-center justify-center gap-2 py-16 text-sm text-gray-400">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading your work…
        </div>
      )}

      {!loading && error && (
        <div className="mt-4 rounded-2xl border border-[var(--brand-primary)]/30 bg-[var(--brand-primary-light)] p-4">
          <div className="flex items-start gap-2 text-sm text-gray-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" />
            <span>{error}</span>
          </div>
          <button
            onClick={() => void load(outlet)}
            className="mt-3 inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2 text-sm font-bold text-white active:scale-95 transition-transform"
          >
            <RefreshCw className="h-4 w-4" />
            Retry
          </button>
        </div>
      )}

      {!loading && !error && groups.length === 0 && hasAnyWork && (
        <div className="text-center py-16 px-6">
          <div className="mx-auto mb-3 h-12 w-12 rounded-2xl bg-gray-100 flex items-center justify-center">
            <MapPin className="h-6 w-6 text-gray-400" />
          </div>
          <p className="text-sm font-medium text-gray-700">No matching outlets</p>
          <p className="text-xs text-gray-500 mt-1">Try a different search.</p>
        </div>
      )}

      {/* RS-filtered and empty: the work may be under another RS — say so and offer All RS. */}
      {!loading && !error && groups.length === 0 && !hasAnyWork && outlet && (
        <div className="rounded-2xl border border-gray-100 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--brand-primary-light)]">
            <ClipboardList className="h-7 w-7 text-[var(--brand-primary)]" />
          </div>
          <h2 className="text-base font-bold text-gray-900">No work in this RS</h2>
          <p className="mt-1.5 text-sm text-gray-500">
            You have no recces or installations under RS {outlet.rsCode}. Clear the filter to see all your work.
          </p>
          <button
            type="button"
            onClick={clearFilter}
            className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-2xl bg-[var(--brand-primary)] px-5 py-3 font-bold text-white transition-all hover:bg-[var(--brand-primary-dark)] active:scale-95"
          >
            Show all RS
          </button>
        </div>
      )}

      {!loading && !error && groups.length === 0 && !hasAnyWork && !outlet && (
        <div className="rounded-2xl border border-gray-100 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--brand-primary-light)]">
            <ClipboardList className="h-7 w-7 text-[var(--brand-primary)]" />
          </div>
          <h2 className="text-base font-bold text-gray-900">No work yet</h2>
          <p className="mt-1.5 text-sm text-gray-500">
            Start a recce at one of your outlets and it will show up here with its status.
          </p>
          <Link
            href="/field/sites"
            className="mt-5 inline-flex items-center gap-2 rounded-2xl bg-[var(--brand-primary)] px-5 py-3 font-bold text-white transition-all hover:bg-[var(--brand-primary-dark)] active:scale-95"
          >
            <MapPin className="h-4 w-4" />
            Browse my outlets
          </Link>
        </div>
      )}

      {!loading && !error && groups.length > 0 && (
        <div className="space-y-4 pb-4">
          {groups.map((group) => {
            const meta = STATUS_META[group.key];
            const Icon = meta.icon;
            const isCollapsed = collapsed.has(group.key);
            // Ready-to-install collapses by OUTLET: tapping one opens its sheet, whose "Start
            // installation" goes to capture (one recce) or the picker (several, manual).
            const installOutlets =
              group.key === 'READY_TO_INSTALL' ? groupInstallableByOutlet(group.recces) : null;
            const headerCount = installOutlets ? installOutlets.length : group.recces.length;
            // Order WITHIN the group by the chosen sort (status grouping itself stays action-first).
            // Outlets with no resolvable geotag sink to the end, tagged "No location".
            const rankedOutlets = installOutlets
              ? rankByDistance(installOutlets, fix, (o) => coordsOf(o.site), (o) => o.site.name, sortMode)
              : null;
            const rankedRecces = installOutlets
              ? null
              : rankByDistance(group.recces, fix, (r) => coordsOf(r.site), (r) => r.site.name, sortMode);
            return (
              <section key={group.key} data-testid={`work-group-${group.key}`} className={`-mx-2 rounded-2xl px-2 py-1 ${meta.wash}`}>
                {/* Tap the header to fold the section away (and back). Whole row = 44px tap target. */}
                <h2 className="m-0">
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={!isCollapsed}
                    aria-controls={`work-group-body-${group.key}`}
                    className="flex min-h-[44px] w-full items-center gap-2 rounded-xl text-left"
                  >
                    <Icon className={`h-4 w-4 shrink-0 ${meta.tint}`} aria-hidden="true" />
                    <span className="text-sm font-bold text-gray-700">{meta.label}</span>
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-500">
                      {headerCount}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={`ml-auto h-5 w-5 shrink-0 text-gray-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
                    />
                  </button>
                </h2>
                <div id={`work-group-body-${group.key}`} hidden={isCollapsed} className="space-y-3 pb-1.5">
                  {rankedOutlets
                    ? rankedOutlets.map(({ item, distanceMeters }) => (
                        <InstallOutletCard
                          key={item.site.id}
                          outlet={item}
                          distanceMeters={distanceMeters}
                          noLocation={hasFix && distanceMeters == null}
                          onClick={() => setSelectedInstall(item)}
                        />
                      ))
                    : rankedRecces!.map(({ item, distanceMeters }) => (
                        <RecceCard
                          key={item.id}
                          recce={item}
                          groupKey={group.key}
                          distanceMeters={distanceMeters}
                          noLocation={hasFix && distanceMeters == null}
                        />
                      ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Outlet sheet for a ready-to-install outlet — the SAME sheet "Recce to do" uses, with the
          primary action swapped to "Start installation" (routing unchanged: see installHref). */}
      <SiteSheet
        site={
          selectedInstall
            ? {
                id: selectedInstall.site.id,
                code: selectedInstall.site.code,
                name: selectedInstall.site.name,
                town: selectedInstall.site.town,
                lat: selectedInstall.site.lat ?? null,
                lng: selectedInstall.site.lng ?? null,
              }
            : null
        }
        onClose={closeInstallSheet}
        badge={
          <>
            <ReadyToInstallChip />
            {/* Several ready recces → "Start installation" opens a picker; say so up front. */}
            {selectedInstall && selectedInstall.recces.length > 1 && (
              <span
                data-testid="install-sheet-recce-count"
                className="inline-flex shrink-0 items-center rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700"
              >
                {selectedInstall.recces.length} recces ready
              </span>
            )}
          </>
        }
        action={
          selectedInstall
            ? { label: 'Start installation', href: installHref(selectedInstall), icon: Hammer }
            : undefined
        }
      />
    </div>
  );
}

// A device-distance chip for the work cards: "1.2 km" when ranked, a muted "No location" when a
// fix exists but the outlet has no geotag (so the rep sees why it sorted last), else nothing.
function DistanceTag({
  distanceMeters,
  noLocation,
}: {
  distanceMeters?: number | null;
  noLocation?: boolean;
}) {
  if (typeof distanceMeters === 'number') {
    return (
      <span className="font-medium text-[var(--brand-primary)]"> · {formatDistance(distanceMeters)}</span>
    );
  }
  if (noLocation) return <span className="text-gray-400"> · No location</span>;
  return null;
}

// ── One recce row with its group-specific action ──────────────────────────────
// Reached by the read-only waiting states, the defensive install fallback, AND the MANUAL-rejected
// 'Needs re-capture' case (its re-capture action is the only home a manual reject has — APP rejects
// are filtered out before grouping and re-captured from "Recce to do" instead).
function RecceCard({
  recce,
  groupKey,
  distanceMeters,
  noLocation,
}: {
  recce: RecceListRow;
  groupKey: WorkGroupKey;
  distanceMeters?: number | null;
  noLocation?: boolean;
}) {
  const key = groupKey;
  const meta = STATUS_META[key];
  const posmLabel = `${recce.posmCount} Element${recce.posmCount === 1 ? '' : 's'}`;

  return (
    <div className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-bold text-gray-900">{recce.site.name}</h3>
          <p className="mt-0.5 text-xs text-gray-500">
            <OutletCode code={recce.site.code} className="font-mono text-gray-400" />
            {recce.site.town && <span> · {recce.site.town}</span>}
            <span> · {posmLabel}</span>
            <DistanceTag distanceMeters={distanceMeters} noLocation={noLocation} />
          </p>
        </div>
        <span
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-gray-50 px-2.5 py-1 text-[11px] font-semibold text-gray-600"
          // The final group's label is long — a short chip keeps the outlet name readable at 375px;
          // the full meaning stays in the accessible name.
          aria-label={key === 'ASM_REJECTED_FINAL' ? meta.label : undefined}
          title={key === 'ASM_REJECTED_FINAL' ? meta.label : undefined}
          data-testid={`work-chip-${recce.id}`}
        >
          <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: meta.dot }} aria-hidden="true" />
          {key === 'ASM_REJECTED_FINAL' ? ASM_REJECTED_FINAL_CHIP : meta.label}
        </span>
      </div>

      {/* MANUAL-rejected re-capture — the only re-capture surface for a manual reject (no "Recce to
          do" home). Carries the recceId so the recce page loads THIS rejected recce and re-captures
          with element type + dimensions locked to the original. */}
      {/* D6: terminal for the app flow — read-only, with the reason and the manual-recce path. */}
      {key === 'ASM_REJECTED_FINAL' && (
        <>
          {asmRejectionReasonText({ reasonCode: recce.rejectionReasonCode, reason: recce.rejectionReason }) && (
            <p className="mt-3 flex items-start gap-1.5 text-xs text-red-700" data-testid="asm-final-reason">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Reason: {asmRejectionReasonText({ reasonCode: recce.rejectionReasonCode, reason: recce.rejectionReason })}
            </p>
          )}
          {isProvisionalCode(recce.site.code) ? (
            // A provisional walk-in outlet has no real Outlet ID yet: a manual recce from here would
            // mint a SECOND provisional outlet for the same shop (a silent duplicate). Say so instead.
            <p className="mt-1 text-xs text-gray-500">
              No further app recce at this outlet. It is still awaiting its Outlet ID from Head Office — ask
              Head Office before logging another recce here.
            </p>
          ) : (
            <>
              <p className="mt-1 text-xs text-gray-500">No further app recce at this outlet — a manual recce is still possible.</p>
              <Link
                href={`/field/manual?outletId=${encodeURIComponent(recce.site.code)}`}
                className="mt-3 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border-2 border-[var(--brand-primary)] py-3 text-sm font-bold text-[var(--brand-primary)] active:scale-95 transition-transform"
              >
                <ClipboardPlus className="h-4 w-4" />
                Log a manual recce
              </Link>
            </>
          )}
        </>
      )}

      {key === 'NEEDS_RECAPTURE' && (
        <>
          {rejectionLabel(recce.hoRejectionReasonCode ?? recce.rejectionReasonCode) && (
            <p className="mt-3 flex items-start gap-1.5 text-xs text-red-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Sent back: {rejectionLabel(recce.hoRejectionReasonCode ?? recce.rejectionReasonCode)}
            </p>
          )}
          <Link
            href={`/field/recce/${encodeURIComponent(recce.site.id)}?recceId=${encodeURIComponent(recce.id)}`}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--brand-primary)] py-3 text-sm font-bold text-white transition-all hover:bg-[var(--brand-primary-dark)] active:scale-95"
          >
            <RefreshCw className="h-4 w-4" />
            Re-capture
          </Link>
        </>
      )}

      {key === 'AWAITING_ASM' && (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-gray-500">
          <Clock className="h-3.5 w-3.5" />
          Awaiting ASM approval.
        </p>
      )}

      {/* Awaiting Head-Office sign-off — read-only, no install action yet. A manual recce lands
          here straight from submit (it never passes through the ASM), so don't claim ASM approval. */}
      {key === 'AWAITING_HO' && (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-sky-700">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          {recce.recceMode === 'MANUAL'
            ? 'Manual recce — awaiting Head-Office approval before installation.'
            : 'Approved by ASM — awaiting Head-Office approval before installation.'}
        </p>
      )}

      {/* Install is offered ONLY once the recce is fully approved (ASM + HO). READY_TO_INSTALL is
          normally rendered by InstallOutletCard (grouped by outlet); this stays as a defensive
          per-recce fallback. */}
      {key === 'READY_TO_INSTALL' && (
        <Link
          href={`/field/install/${encodeURIComponent(recce.id)}`}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--brand-primary)] py-3 text-sm font-bold text-white transition-all hover:bg-[var(--brand-primary-dark)] active:scale-95"
        >
          <Hammer className="h-4 w-4" />
          Start installation
        </Link>
      )}
    </div>
  );
}

// ── One installable OUTLET (ready-to-install, collapsed by outlet) ─────────────
// Tapping the card opens the outlet sheet; its "Start installation" goes where the card's old inline
// link went — a single installable recce → its capture screen; several (manual only) → the picker.
function InstallOutletCard({
  outlet,
  distanceMeters,
  noLocation,
  onClick,
}: {
  outlet: InstallableOutlet;
  distanceMeters?: number | null;
  noLocation?: boolean;
  onClick: () => void;
}) {
  const { site, recces } = outlet;
  const many = recces.length > 1;
  const subtitle = many
    ? `${recces.length} recces ready`
    : `${recces[0].posmCount} Element${recces[0].posmCount === 1 ? '' : 's'}`;

  // The whole card is the tap target (mirrors "Recce to do"'s SiteCard): it opens the outlet sheet
  // (details + Directions + "Start installation"), never navigates directly. A <button> may not wrap
  // a heading (invalid, and it hides the outlet from heading navigation), so the outlet name stays an
  // <h3> holding the button, and the button's ::after is stretched over the whole (relative) card —
  // every pixel of the ≥44px card still opens the sheet. The details line describes the button.
  const detailsId = useId();
  return (
    <div
      data-testid={`install-outlet-card-${site.id}`}
      className="relative flex w-full items-center gap-3 rounded-2xl border border-gray-100 bg-white p-4 text-left shadow-sm hover:border-gray-200 focus-within:ring-2 focus-within:ring-[var(--brand-primary)] active:scale-[0.98] transition-transform"
    >
      <div className="flex min-w-0 flex-1 items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-bold text-gray-900">
            <button
              type="button"
              onClick={onClick}
              aria-describedby={detailsId}
              data-testid={`install-outlet-${site.id}`}
              className="text-left after:absolute after:inset-0 after:rounded-2xl after:content-[''] focus:outline-none"
            >
              {site.name}
            </button>
          </h3>
          <p id={detailsId} className="mt-0.5 text-xs text-gray-500">
            <OutletCode code={site.code} className="font-mono text-gray-400" />
            {site.town && <span> · {site.town}</span>}
            <span> · {subtitle}</span>
            <DistanceTag distanceMeters={distanceMeters} noLocation={noLocation} />
          </p>
        </div>
        <ReadyToInstallChip />
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-gray-300" aria-hidden="true" />
    </div>
  );
}

// The "Ready to install" status chip — shared by the outlet card and its sheet so the two never drift.
function ReadyToInstallChip() {
  const meta = STATUS_META.READY_TO_INSTALL;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-gray-50 px-2.5 py-1 text-[11px] font-semibold text-gray-600">
      <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: meta.dot }} />
      {meta.label}
    </span>
  );
}

/**
 * The install route an outlet's "Start installation" goes to — UNCHANGED from the old inline link:
 * one installable recce → its capture screen; several (manual only) → the recce picker.
 */
function installHref(outlet: InstallableOutlet): string {
  return outlet.recces.length > 1
    ? `/field/install/select/${encodeURIComponent(outlet.site.id)}`
    : `/field/install/${encodeURIComponent(outlet.recces[0].id)}`;
}
