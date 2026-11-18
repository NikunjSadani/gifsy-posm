/**
 * Field-app recce API client + pure workflow helpers.
 *
 * A "recce" is the vendor field user's pre-installation capture at a site (1–2 POSM lines,
 * each a marked photo + dimensions). The backend `GET /v1/recce` list is already vendor-scoped
 * AND submitter-scoped (a VENDOR_FIELD login only ever sees its OWN recces). The workflow is:
 *
 *   SUBMITTED → (ASM) APPROVED → (HO) APPROVED → installation
 *   SUBMITTED → (HO) REJECTED  → re-capture (straight back to HO)
 *   SUBMITTED → (ASM) REJECTED → TERMINAL for the APP flow ("App recce rejected by ASM (final)",
 *                                 D6 of FUNNEL-RECCE-MODE-TOGGLE-PLAN.md): no re-capture and no new
 *                                 APP recce at that outlet (`asmRejectedFinal`; the API 409s).
 *                                 MANUAL recces at the outlet are unaffected.
 *
 * A REJECTED recce is NOT re-created with a fresh `POST /v1/recce` (that returns 409 — one live
 * recce per site); it is re-captured via `POST /v1/recce/:id/resubmit` with the fresh POSM
 * lines only (site is fixed server-side). This module is the thin typed edge over those routes
 * plus PURE helpers (unit-tested) the My Work + capture screens lean on.
 */

import { api, type ApiResponse } from '@/lib/api-client';
import type { CapturedReccePosm } from '@/components/field/capture/PosmCaptureCard';
import type { RecceMarkup } from '@/lib/markup';

/** The recce lifecycle status (mirrors the backend `RecceStatus` enum). */
export type RecceStatus = 'SUBMITTED' | 'APPROVED' | 'REJECTED';

/**
 * How a recce entered the system (mirrors the backend `RecceMode` enum). `APP` = the in-app
 * recce captured against a master outlet (ASM → HO); `MANUAL` = a field-typed outlet that goes
 * straight to HO. Every legacy row is backfilled to `APP`.
 */
export type RecceMode = 'APP' | 'MANUAL';

/**
 * The Head-Office review decision on an ASM-approved recce (mirrors the backend enum). A recce is
 * only installable once the ASM has approved it (`status==='APPROVED'`) AND HO has too
 * (`hoReviewStatus==='APPROVED'`). 'NONE' = not yet at the HO stage; 'PENDING' = ASM-approved,
 * awaiting HO; 'REJECTED' pairs with `status==='REJECTED'` to mean HO sent it back.
 */
export type HoReviewStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

/** The controlled ASM reject-reason vocabulary (mirrors the backend `RejectReasonCode`). */
export type RejectReasonCode =
  | 'BLURRY'
  | 'WRONG_SITE'
  | 'POSM_NOT_VISIBLE'
  | 'GEO_MISMATCH'
  | 'DUPLICATE_PHOTO'
  | 'WRONG_POSM'
  | 'DIMENSIONS_MISMATCH'
  | 'OTHER';

/** The site fields carried on a recce list row. */
export interface RecceSiteLite {
  id: string;
  code: string;
  name: string;
  town: string | null;
  /** The outlet geotag (numbers; null when none, e.g. a manual outlet) — the My Work distance sort. */
  lat?: number | string | null;
  lng?: number | string | null;
}

/** One row of `GET /v1/recce` (the field user's own recces) — the `list()` shape. */
export interface RecceListRow {
  id: string;
  status: RecceStatus;
  /** How this recce entered the system — an APP recce runs ASM→HO; a MANUAL recce goes straight to HO. */
  recceMode: RecceMode;
  /** The HO review decision — distinguishes 'ready to install' (APPROVED) from 'awaiting HO' (PENDING). */
  hoReviewStatus: HoReviewStatus;
  version: number;
  site: RecceSiteLite;
  posmCount: number;
  geoFenceOk: boolean | null;
  distanceMeters: number | null;
  capturedAt: string | null;
  receivedAt: string;
  rejectionReasonCode: RejectReasonCode | null;
  /** The ASM's free-text rejection note, when the list payload carries it (optional). */
  rejectionReason?: string | null;
  /** HO's rejection reason — set only when HO sent the recce back (hoReviewStatus === 'REJECTED'). */
  hoRejectionReasonCode: RejectReasonCode | null;
  /** The recce's installation status (SUBMITTED / AUDIT_APPROVED / AUDIT_REJECTED), or null when it
   *  has never been installed. Non-null ⇒ the install job is done, so My Work drops it from
   *  "Ready to install" (a second submit 409s — see classifyRecce). */
  installStatus: string | null;
  /**
   * D6 (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md): true only for the ASM-rejected APP recce itself — TERMINAL,
   * no re-capture (manual recces are always false). Optional: an older payload omits it (→ false).
   */
  asmRejectedFinal?: boolean;
}

/** The `GET /v1/recce` envelope payload (already unwrapped by the api-client). */
export interface RecceListResult {
  recces: RecceListRow[];
  total: number;
  page: number;
  limit: number;
}

/** A media reference the UI can render (the `present()` MediaRef shape). */
export interface RecceMediaRef {
  key: string;
  viewPath: string;
  geo: { lat: number; lng: number; accuracy?: number } | null;
}

/** One POSM line on a recce detail (the `present()` shape). */
export interface RecceDetailPosm {
  id: string;
  slotNo: number;
  posmType: { id: string; code: string; name: string };
  dimensions: { width?: number; height?: number; unit?: string } | null;
  photo: RecceMediaRef | null;
  markup: unknown;
}

/** `GET /v1/recce/:id` — a single recce with POSM lines, integrity + the rejection reason. */
export interface RecceDetail {
  id: string;
  status: RecceStatus;
  /** The HO review decision on this recce (NONE | PENDING | APPROVED | REJECTED). */
  hoReviewStatus: HoReviewStatus;
  version: number;
  site: { id: string; code: string; name: string; town: string | null; lat: number | null; lng: number | null };
  /** The rep's as-observed outlet name captured with this recce (null → fall back to site.name). */
  observedOutletName: string | null;
  submittedBy: { id: string; name: string };
  capturedAt: string | null;
  receivedAt: string;
  rejectionReasonCode: RejectReasonCode | null;
  rejectionReason: string | null;
  /** HO's rejection reason when HO sent the recce back (status REJECTED && hoReviewStatus REJECTED). */
  hoRejectionReasonCode: RejectReasonCode | null;
  hoRejectionReason: string | null;
  posms: RecceDetailPosm[];
  /** D6: true only for the ASM-rejected APP recce itself — terminal (no re-capture). Manual → false. */
  asmRejectedFinal?: boolean;
}

/** Badge copy for an outlet whose APP flow is closed by a final ASM rejection (D6). */
export const ASM_REJECTED_FINAL_LABEL = 'App recce rejected by ASM (final)';

/** Short chip form of the badge (list rows); the full label goes in its aria-label. */
export const ASM_REJECTED_FINAL_CHIP = 'ASM rejected (final)';

/**
 * True when a failed APP recce create/resubmit is the D6 refusal (409 with the API's "Rejected by
 * ASM — this is final; no further app recces at this outlet." message). Pure — unit-tested.
 */
export function isAsmRejectedFinalError(res: { status?: number; error?: string }): boolean {
  return res.status === 409 && /rejected by asm/i.test(res.error ?? '');
}

// ── API edge ────────────────────────────────────────────────────────────────

/** Optional filters for the field user's own recce list. */
export interface MyReccesFilters {
  status?: RecceStatus;
  /** Filter-first field screen: EXACT RS code + optional MULTI beats (there is no beatId). */
  rsCode?: string;
  /** Beats matched EXACTLY by name; sent as repeated `beatNames` params. Empty/absent = all beats. */
  beatNames?: string[];
  /**
   * Restrict to one entry mode. MANUAL recces carry a null RS/Beat (a provisional outlet), so the
   * exec fetches them with `recceMode: 'MANUAL'` INDEPENDENT of the RS/Beat gate — otherwise their
   * own manual submissions (including a rejected one they must re-capture) would never show.
   */
  recceMode?: RecceMode;
  page?: number;
  limit?: number;
}

/** Fetch the field user's own recces (optionally filtered by status / RS code / beat / mode). */
export function fetchMyRecces(filters: MyReccesFilters = {}) {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.rsCode) params.set('rsCode', filters.rsCode);
  // Beats are optional + multi: each selected beat becomes a repeated `beatNames` param.
  for (const b of filters.beatNames ?? []) params.append('beatNames', b);
  if (filters.recceMode) params.set('recceMode', filters.recceMode);
  if (filters.page) params.set('page', String(filters.page));
  // Match the sites screen's page size (backend max is 200) so a rep's work in a beat isn't
  // silently truncated at the default of 50.
  params.set('limit', String(filters.limit ?? RECCE_PAGE_SIZE));
  const qs = params.toString();
  return api.get<RecceListResult>(`/api/recce${qs ? `?${qs}` : ''}`);
}

/** Page size used when draining every matching recce (the backend list cap). */
export const RECCE_PAGE_SIZE = 200;
/** Most pages {@link fetchAllMyRecces} drains. */
export const RECCE_FETCH_ALL_MAX_PAGES = 25;

/**
 * Fetch EVERY matching recce across pages, not just the first window. The installation screen
 * sorts the rep's work globally (nearest-first by outlet distance), which is only correct over
 * the FULL set — a single {@link RECCE_PAGE_SIZE} page would mis-rank a rep whose RS/Beat (or
 * manual-recce) history exceeds the window. Drains page 1..n until the server runs out, then
 * returns the merged list. Any page failure short-circuits to that error. (`page`/`limit` on the
 * incoming filters are ignored — this owns pagination.)
 */
export async function fetchAllMyRecces(
  filters: Omit<MyReccesFilters, 'page' | 'limit'> = {},
): Promise<ApiResponse<{ recces: RecceListRow[]; total: number }>> {
  const all: RecceListRow[] = [];
  let page = 1;
  // Bounded (25 pages = 5,000 of the rep's OWN recces — `GET /recce` is submitter-scoped) so it can
  // never turn into a request storm; beyond that it errors honestly instead of looping.
  for (let guard = 0; guard < RECCE_FETCH_ALL_MAX_PAGES; guard += 1) {
    const res = await fetchMyRecces({ ...filters, page, limit: RECCE_PAGE_SIZE });
    if (!res.success) return res;
    const batch = res.data.recces ?? [];
    all.push(...batch);
    // Exhausted = a short/empty page (reliable); don't stop on a possibly-under-reported `total`.
    if (batch.length < RECCE_PAGE_SIZE) {
      return { success: true, data: { recces: all, total: res.data.total ?? all.length } };
    }
    page += 1;
  }
  // Cap hit — surface an error rather than a silently-partial set reported as complete.
  return { success: false, error: 'Too many records to load at once — narrow the filter and try again.' };
}

/** Fetch one recce with its POSM lines + rejection reason (by id, vendor+submitter scoped). */
export function fetchRecce(id: string) {
  return api.get<RecceDetail>(`/api/recce/${encodeURIComponent(id)}`);
}

/** The `GET /v1/recce/for-site/:siteId` resolver payload: the single REJECTED recce this user may resubmit, or null. */
/** The ASM's terminal rejection of the outlet's APP recce (D6), as carried by `for-site`. */
export interface AsmRejectionInfo {
  reasonCode?: RejectReasonCode | null;
  reason?: string | null;
  rejectedAt?: string | null;
}

/**
 * The ASM rejection reason for display: BOTH the code label and the ASM's free-text note when present
 * ("Wrong outlet — Board is on the neighbouring shop"), else whichever exists; null when neither.
 */
export function asmRejectionReasonText(
  r: { reasonCode?: RejectReasonCode | null; reason?: string | null } | null | undefined,
): string | null {
  if (!r) return null;
  const parts = [rejectionLabel(r.reasonCode ?? null), r.reason?.trim() || null].filter((x): x is string => !!x);
  return parts.length ? parts.join(' — ') : null;
}

export interface RecceForSiteResult {
  /** The REJECTED recce for this site the current user may re-capture, or null when there is none. */
  recce: RecceDetail | null;
  /**
   * D6: true when the APP flow at this outlet is closed by a final ASM rejection — no re-capture and
   * no new APP recce (manual recces are still possible). Optional: an older payload omits it (→ false).
   */
  asmRejectedFinal?: boolean;
  /** D6: the ASM's rejection (reason code / free text / when), present when the app flow is closed. Optional. */
  asmRejection?: AsmRejectionInfo | null;
}

/**
 * Resolve the REJECTED recce for a site that the current user may resubmit (null when none). Used by
 * the recce page to pick the RIGHT recce to re-capture even when the site also carries a newer
 * non-rejected recce — a plain newest-wins lookup (`findSiteRecce`) would otherwise resolve the newer
 * one and wrongly block. Scoped + single-result server-side, so it also dodges the list's 200-row cap.
 */
export function fetchRejectedRecceForSite(siteId: string) {
  return api.get<RecceForSiteResult>(`/api/recce/for-site/${encodeURIComponent(siteId)}`);
}

/**
 * One `posms[]` entry of the recce POST body (create + resubmit). Mirrors the backend
 * `CreateRecceDto`/`ResubmitRecceDto` POSM shape: the required capture fields plus the REQUIRED
 * `markup` blob (marking the recce photo is compulsory — every line carries ≥1 shape).
 */
export interface ReccePosmBody {
  posmTypeId: string;
  /** W×H (feet) for a DIMENSION element; null for a UNIT element (no dimensions). */
  dimensions: { width: number; height: number; unit: string } | null;
  photo: { key: string; geo: CapturedReccePosm['photo']['geo'] };
  markup: RecceMarkup;
}

/** Map a captured line to its POST-body entry. Marking is compulsory, so every line carries markup. */
function toPosmBody(p: CapturedReccePosm): ReccePosmBody {
  return {
    posmTypeId: p.posmTypeId,
    dimensions: p.dimensions,
    photo: p.photo,
    markup: p.markup,
  };
}

/** Submit a fresh recce for a site (∅ → SUBMITTED). `outletName` is the rep's as-observed name. */
export function submitRecce(siteId: string, posms: CapturedReccePosm[], outletName?: string) {
  const name = outletName?.trim();
  return api.post<{ id: string; status: RecceStatus }>('/api/recce', {
    siteId,
    ...(name ? { outletName: name } : {}),
    posms: posms.map(toPosmBody),
  });
}

/**
 * Re-capture a REJECTED recce (REJECTED → SUBMITTED, version++). The body carries the fresh POSM
 * lines and the (editable) as-observed outlet name — the site is fixed server-side, matching
 * `ResubmitRecceDto`.
 */
export function resubmitRecce(recceId: string, posms: CapturedReccePosm[], outletName?: string) {
  const name = outletName?.trim();
  return api.post<{ id: string; status: RecceStatus }>(
    `/api/recce/${encodeURIComponent(recceId)}/resubmit`,
    { ...(name ? { outletName: name } : {}), posms: posms.map(toPosmBody) },
  );
}

/**
 * The manual-recce submit body (mirrors the backend `POST /v1/recce/manual` contract). Only
 * `outletName` is required; `outletId`/address/phone are optional. When `outletId` matches an
 * existing outlet the backend ATTACHES this recce to it (no duplicate outlet); otherwise a
 * provisional outlet is created and the real Outlet ID is finalized by HO at approval.
 */
export interface ManualRecceInput {
  /** Optional Outlet ID — when it matches an existing outlet the recce attaches to it. */
  outletId?: string;
  /** REQUIRED outlet name (backend returns 400 if blank). */
  outletName: string;
  outletAddress?: string;
  outletPhone?: string;
  /** Optional postal PIN code (max 20, as the outlet master). Saved only on a NEW outlet. */
  outletPincode?: string;
  /** Optional beat name (max 120, as the outlet master). Saved only on a NEW outlet. */
  outletBeatName?: string;
  posms: CapturedReccePosm[];
}

/**
 * Submit a field-typed MANUAL recce. The outlet is provisioned-or-attached server-side; the
 * recce lands as `recceMode=MANUAL, status=SUBMITTED, hoReviewStatus=PENDING` and goes straight
 * to HO (no ASM). Optional fields are omitted from the body when blank so the backend sees a
 * clean payload. Returns the created recce id/status (+ `recceMode`).
 */
export function submitManualRecce(input: ManualRecceInput) {
  const body: Record<string, unknown> = {
    outletName: input.outletName.trim(),
    posms: input.posms.map(toPosmBody),
  };
  const outletId = input.outletId?.trim();
  const outletAddress = input.outletAddress?.trim();
  const outletPhone = input.outletPhone?.trim();
  const outletPincode = input.outletPincode?.trim();
  const outletBeatName = input.outletBeatName?.trim();
  if (outletId) body.outletId = outletId;
  if (outletAddress) body.outletAddress = outletAddress;
  if (outletPhone) body.outletPhone = outletPhone;
  if (outletPincode) body.outletPincode = outletPincode;
  if (outletBeatName) body.outletBeatName = outletBeatName;
  return api.post<{ id: string; status: RecceStatus; recceMode?: RecceMode }>('/api/recce/manual', body);
}

// ── Pure workflow helpers (unit-tested) ───────────────────────────────────────

/**
 * The My Work group keys. A recce's lifecycle now has a Head-Office stage between ASM approval
 * and installation, so APPROVED splits in two: only an HO-approved recce is 'Ready to install';
 * an ASM-approved one still awaiting HO is read-only 'Awaiting HO approval'.
 *
 *   NEEDS_RECAPTURE    ← status REJECTED, re-capturable (HO sent it back)      — rep re-captures
 *   READY_TO_INSTALL   ← status APPROVED && hoReviewStatus APPROVED           — rep can start install
 *   AWAITING_HO        ← status APPROVED && hoReviewStatus !== APPROVED, OR   — read-only
 *                        a SUBMITTED recce already at HO (hoReviewStatus PENDING: a MANUAL recce, or
 *                        an HO-rejected re-capture that went straight back to HO)
 *   AWAITING_ASM       ← status SUBMITTED on an APP recce not yet at HO        — read-only
 *   ASM_REJECTED_FINAL ← the ASM-rejected APP recce itself (`asmRejectedFinal`, D6) — read-only;
 *                        the only action offered is a MANUAL recce at the outlet
 */
// 'INSTALLED' is a terminal classification for a recce that already has an installation submitted.
// It is intentionally NOT in RECCE_GROUP_ORDER, so groupRecces DROPS it from the My Work screen
// (the rep's install job is done; a second submit would 409).
export type RecceGroupKey =
  | 'NEEDS_RECAPTURE'
  | 'READY_TO_INSTALL'
  | 'AWAITING_HO'
  | 'AWAITING_ASM'
  | 'ASM_REJECTED_FINAL'
  | 'INSTALLED';

/**
 * Group order for the My Work list — action-priority first: re-capture needs the rep, then
 * ready-to-install is actionable, then the two read-only waiting states (HO before ASM, since an
 * awaiting-HO recce is further along).
 */
export const RECCE_GROUP_ORDER: RecceGroupKey[] = [
  'NEEDS_RECAPTURE',
  'READY_TO_INSTALL',
  'AWAITING_HO',
  'AWAITING_ASM',
  // Terminal + read-only (D6) — last: nothing to do in the app flow, but the rep must SEE it (the
  // outlet has left "Recce to do"), with a manual-recce path.
  'ASM_REJECTED_FINAL',
];

/** Short labels for each group (the My Work section headings). */
export const RECCE_GROUP_LABELS: Record<RecceGroupKey, string> = {
  NEEDS_RECAPTURE: 'Needs re-capture',
  READY_TO_INSTALL: 'Ready to install',
  AWAITING_HO: 'Awaiting HO approval',
  AWAITING_ASM: 'Awaiting ASM approval',
  ASM_REJECTED_FINAL: 'App recce rejected by ASM (final)',
  // Never rendered (not in RECCE_GROUP_ORDER) — present only to satisfy the exhaustive Record type.
  INSTALLED: 'Submitted for installation',
};

/** A non-empty group of recces sharing one work-group key. */
export interface RecceGroup {
  key: RecceGroupKey;
  recces: RecceListRow[];
}

/**
 * Classify a single recce into its My Work group. A recce is 'Ready to install' ONLY when BOTH
 * the ASM (status APPROVED) and HO (hoReviewStatus APPROVED) have signed off; an ASM-approved
 * recce whose HO decision is anything else (PENDING / NONE) is still 'Awaiting HO approval' and
 * must NOT offer the install action. A SUBMITTED recce is still 'Awaiting ASM' on the APP path,
 * but a MANUAL recce skips ASM entirely (D4) and is 'Awaiting Head-Office' from submit. A REJECTED
 * recce (ASM or HO sent it back, APP or MANUAL alike) needs re-capture. Pure — unit-tested.
 */
export function classifyRecce(
  r: Pick<RecceListRow, 'status' | 'hoReviewStatus' | 'recceMode'> & {
    installStatus?: string | null;
    asmRejectedFinal?: boolean;
  },
): RecceGroupKey {
  if (r.status === 'REJECTED') return r.asmRejectedFinal === true ? 'ASM_REJECTED_FINAL' : 'NEEDS_RECAPTURE';
  if (r.status === 'APPROVED') {
    if (r.hoReviewStatus === 'APPROVED') {
      // Already submitted for installation → DONE for the rep (a second submit 409s). Classify it
      // 'INSTALLED' so groupRecces drops it from My Work instead of offering "Start installation".
      return r.installStatus ? 'INSTALLED' : 'READY_TO_INSTALL';
    }
    return 'AWAITING_HO';
  }
  // SUBMITTED: a manual recce has no ASM stage, and an HO-rejected re-capture goes straight back to
  // HO (hoReviewStatus PENDING) — both wait on Head-Office, not the ASM.
  return r.recceMode === 'MANUAL' || r.hoReviewStatus === 'PENDING' ? 'AWAITING_HO' : 'AWAITING_ASM';
}

/**
 * Group recces into the action-priority order, dropping empty groups and preserving each group's
 * incoming order (the list is already newest-first). Pure — unit-tested.
 */
export function groupRecces(recces: RecceListRow[]): RecceGroup[] {
  return RECCE_GROUP_ORDER
    .map((key) => ({ key, recces: recces.filter((r) => classifyRecce(r) === key) }))
    .filter((g) => g.recces.length > 0);
}

/**
 * The most relevant existing recce for a site (there is at most one live recce per site).
 * Pure — unit-tested. Returns undefined when the site has no recce yet.
 *
 * NOTE: valid only for the APP path (one app recce per outlet). A manual outlet can carry several
 * recces, so install selection groups by outlet via `groupInstallableByOutlet` instead.
 */
export function findSiteRecce(recces: RecceListRow[], siteId: string): RecceListRow | undefined {
  return recces.find((r) => r.site.id === siteId);
}

/** An outlet and its ready-to-install recces, for the install picker entry on My Work. */
export interface InstallableOutlet {
  site: RecceSiteLite;
  recces: RecceListRow[];
}

/**
 * Collapse a flat list of ready-to-install recces into one entry PER OUTLET, preserving first-seen
 * order (the list is newest-first). An outlet with a single installable recce links straight to
 * that recce's install capture (unchanged app behaviour); an outlet with several (only possible
 * for manual recces) routes to the recce picker so the exec chooses which to install. Pure —
 * unit-tested.
 */
export function groupInstallableByOutlet(recces: RecceListRow[]): InstallableOutlet[] {
  const order: string[] = [];
  const bySite = new Map<string, InstallableOutlet>();
  for (const r of recces) {
    const existing = bySite.get(r.site.id);
    if (existing) {
      existing.recces.push(r);
    } else {
      order.push(r.site.id);
      bySite.set(r.site.id, { site: r.site, recces: [r] });
    }
  }
  return order.map((id) => bySite.get(id)!);
}

const REJECT_LABELS: Record<RejectReasonCode, string> = {
  BLURRY: 'Photo was blurry',
  WRONG_SITE: 'Wrong outlet',
  POSM_NOT_VISIBLE: 'Element not visible in the photo',
  GEO_MISMATCH: 'Location did not match the outlet',
  DUPLICATE_PHOTO: 'Duplicate photo',
  WRONG_POSM: 'Wrong Element',
  DIMENSIONS_MISMATCH: 'Dimensions did not match',
  OTHER: 'Other',
};

/** A human-friendly label for a reject-reason code (pure — unit-tested). */
export function rejectionLabel(code: RejectReasonCode | null | undefined): string | null {
  if (!code) return null;
  return REJECT_LABELS[code] ?? 'Other';
}
