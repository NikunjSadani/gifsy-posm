/* ─── HO/Admin escalation console — typed API client ──────────────────────────
   Wraps the backend HO lane (`/v1/ho-review/*`, via the same-origin `/api/*` proxy).
   HO/Admin reviews installations the Auditor REJECTED (owner decision 2026-09-30):
     - GET  /api/ho-review/installations         → the escalation queue (AUDIT_REJECTED + PENDING)
     - GET  /api/ho-review/installations/:id      → one scoped installation (any ho status)
     - POST /api/ho-review/installations/:id/approve → PENDING → APPROVED (overrides the reject)
     - POST /api/ho-review/installations/:id/reject  → PENDING → REJECTED (terminal, upholds it)

   Reuses the auditor console's CompareRow + presentation helpers (same before/after payload).
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import type { CompareRow, RejectReasonCode } from '@/lib/audit/api';

export type HoReviewStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

/**
 * Which review this HO item needs — the two kinds share the queue but never collide (they sit on
 * separate fields + mutually-exclusive installation statuses):
 *   - 'AUDIT_REJECT' — the auditor rejected; HO overrides or upholds.
 *   - 'RECLASSIFY'   — the auditor proposed a new element type; HO applies it (returning the install
 *                      to the auditor) or rejects the change — which is FINAL: the installation is
 *                      rejected (owner decision 2026-11-07). Workstream C.
 */
export type HoReviewKind = 'AUDIT_REJECT' | 'RECLASSIFY';

/** One installation in the HO console — the auditor compare payload + escalation context. */
export interface HoQueueItem {
  id: string;
  /** Discriminator telling the two HO review kinds apart (see HoReviewKind). */
  kind: HoReviewKind;
  status: string; // installation status — AUDIT_REJECTED (escalation) or SUBMITTED (reclassify)
  hoReviewStatus: HoReviewStatus;
  /** PENDING while an auditor-proposed element reclassification awaits HO review (Workstream C). */
  reclassifyStatus: HoReviewStatus;
  version: number;
  site: {
    id: string;
    code: string;
    name: string;
    town: string | null;
    lat: number | null;
    lng: number | null;
  };
  submittedBy: { id: string; name: string } | null;
  auditedBy: { id: string; name: string } | null;
  hoReviewedBy: { id: string; name: string } | null;
  /** The auditor who proposed the reclassification (null on an audit-reject item). */
  reclassifyProposedBy: { id: string; name: string } | null;
  capturedAt: string | null;
  receivedAt: string;
  auditedAt: string | null;
  hoReviewedAt: string | null;
  /** WHY it escalated — the auditor's controlled reason + optional note. */
  auditRejection: { reasonCode: RejectReasonCode | null; reason: string | null };
  hoRejectionReason: string | null;
  /**
   * Owner decision 2026-11-07: true when HO REJECTED the auditor's element change — the installation
   * is then rejected and terminal (status AUDIT_REJECTED + HO REJECTED, HO remarks in hoRejectionReason).
   */
  reclassifyRejectedFinal?: boolean;
  /** Tenant geofence radius R (metres) for the distance pills; absent on an older API → 100 m default. */
  fenceRadiusMeters?: number;
  recceGeo: {
    lat: number | null;
    lng: number | null;
    accuracy: number | null;
    geoFenceOk: boolean | null;
  };
  compare: CompareRow[];
}

export interface HoQueueResult {
  items: HoQueueItem[];
  total: number;
  page: number;
  limit: number;
}

export interface HoQueueFilters {
  siteCode?: string;
  town?: string;
  page?: number;
  limit?: number;
}

/** Body for the HO reject endpoint — an optional free-text note (HO upholds the audit reason). */
export interface HoRejectBody {
  reason?: string;
}

/** Fetch one page of the HO escalation queue. */
export function fetchHoQueue(filters: HoQueueFilters = {}): Promise<ApiResponse<HoQueueResult>> {
  const params = new URLSearchParams();
  if (filters.siteCode?.trim()) params.set('siteCode', filters.siteCode.trim());
  if (filters.town?.trim()) params.set('town', filters.town.trim());
  params.set('page', String(filters.page ?? 1));
  params.set('limit', String(filters.limit ?? 50));
  return api.get<HoQueueResult>(`/api/ho-review/installations?${params.toString()}`);
}

/** Fetch one installation by id for the HO detail view (any ho status; cross-tenant → 404). */
export function fetchHoInstallation(id: string): Promise<ApiResponse<HoQueueItem>> {
  return api.get<HoQueueItem>(`/api/ho-review/installations/${encodeURIComponent(id)}`);
}

/** HO approve — override the audit reject (PENDING → APPROVED). */
export function approveHoInstallation(id: string): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/ho-review/installations/${encodeURIComponent(id)}/approve`, {});
}

/** HO reject — uphold the audit reject (PENDING → REJECTED, terminal). */
export function rejectHoInstallation(id: string, body: HoRejectBody): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/ho-review/installations/${encodeURIComponent(id)}/reject`, body);
}

/**
 * Workstream C — HO APPLIES an auditor's element reclassification: commit the proposed type(s),
 * auto-clear dimensions, and return the installation to the auditor (reclassifyStatus
 * PENDING → APPROVED; the installation stays SUBMITTED). Separate from the audit-reject approve.
 */
export function approveReclassify(id: string): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/ho-review/installations/${encodeURIComponent(id)}/reclassify/approve`, {});
}

/** Body for rejecting an element change — HO's remarks are REQUIRED (owner decision 2026-11-07). */
export interface HoReclassifyRejectBody {
  reason: string;
}

/**
 * HO REJECTS an auditor's element reclassification — FINAL (owner decision 2026-11-07): the proposal
 * is discarded (no type change) AND the installation is rejected, terminal. Remarks are required
 * (the API 400s on blank); sent trimmed.
 */
export function rejectReclassify(id: string, body: HoReclassifyRejectBody): Promise<ApiResponse<unknown>> {
  return api.post<unknown>(`/api/ho-review/installations/${encodeURIComponent(id)}/reclassify/reject`, {
    reason: body.reason.trim(),
  });
}

/**
 * The honest terminal / decided outcome of an installation for the "no longer awaiting review"
 * state of the HO + auditor consoles. null while it is still live (nothing final to say).
 */
export function installOutcome(inst: {
  status: string;
  hoReviewStatus?: string | null;
  reclassifyRejectedFinal?: boolean;
}): string | null {
  if (inst.reclassifyRejectedFinal) return 'Installation rejected — element change declined by HO (final)';
  if (inst.status === 'AUDIT_REJECTED' && inst.hoReviewStatus === 'REJECTED') {
    return 'Installation rejected — audit rejection upheld by HO (final)';
  }
  if (inst.status === 'AUDIT_REJECTED' && inst.hoReviewStatus === 'APPROVED') {
    return 'Approved by HO (audit rejection overridden)';
  }
  if (inst.status === 'AUDIT_REJECTED') return 'Audit rejected — awaiting HO review';
  if (inst.status === 'AUDIT_APPROVED') return 'Audit approved';
  return null;
}

/**
 * True when a decided installation ended in a FINAL rejection (HO declined an element change, or
 * upheld the audit rejection) — the terminal screen then shows a red reject icon, not a grey check.
 */
export function isFinalInstallRejection(inst: {
  status: string;
  hoReviewStatus?: string | null;
  reclassifyRejectedFinal?: boolean;
}): boolean {
  return !!inst.reclassifyRejectedFinal || (inst.status === 'AUDIT_REJECTED' && inst.hoReviewStatus === 'REJECTED');
}

/** Short badge label distinguishing the two HO review kinds. */
export function kindLabel(kind: HoReviewKind): string {
  return kind === 'RECLASSIFY' ? 'Element change' : 'Audit rejection';
}

/** Human label for the HO decision state. */
export function hoStatusLabel(s: HoReviewStatus): string {
  switch (s) {
    case 'PENDING': return 'Awaiting HO review';
    case 'APPROVED': return 'HO approved (override)';
    case 'REJECTED': return 'HO rejected';
    default: return 'Not escalated';
  }
}
