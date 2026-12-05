/* ─── Element rates — typed API client ──────────────────────────────────────────────────────────
   Mirrors `api/src/element-rates/element-rates.controller.ts` (plan §5,
   `docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md`). A rate is per vendor × state × element type. The
   AUDITOR enters/edits DRAFT rates and submits them; HO (CLIENT_ADMIN / GIFSY_ADMIN) approves → the rate
   is LOCKED, sends a submitted rate back, or unlocks an approved one. The last APPROVED amount stays in
   force (costs + payment reports use it) while a re-edited draft waits for approval.

   The API wraps payloads (`{ rates }`, `{ rate }`, `{ succeeded, failed }`, `{ rate, events }`); the
   helpers here unwrap them so screens get plain values. Money is INTEGER PAISE (JSON numbers) — see
   `@/lib/money`. All calls go to same-origin `/api/element-rates…` (proxied to `/v1/element-rates…`).
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import type { BulkUploadResult } from '@/lib/admin/types';
import type { Paise } from '@/lib/money';

/** DRAFT (auditor-editable) → SUBMITTED (waiting for HO) → APPROVED (locked). */
export type RateStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED';

/** Follows the element type's measurement: DIMENSION → per sq ft, UNIT → per piece. */
export type RateUnit = 'SQFT' | 'PIECE';

export type RateEventAction =
  | 'CREATED'
  | 'EDITED'
  | 'SUBMITTED'
  | 'APPROVED'
  | 'SENT_BACK'
  | 'UNLOCKED'
  | 'UPLOADED';

/** `ElementRateDto` (api/src/element-rates/element-rates.service.ts). */
export interface ElementRate {
  id: string;
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  /** The state as first entered (display). Matching is case/space-insensitive server-side. */
  state: string;
  stateKey?: string;
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  /** The element type's CURRENT measurement (DIMENSION | UNIT). */
  measurement?: string;
  unit: RateUnit;
  /** The auditor's working amount (paise); null when never entered. */
  draftPaise: Paise | null;
  /** The amount IN FORCE (last approved, paise); null when never approved. */
  approvedPaise: Paise | null;
  /** The unit the amount in force was approved in (never the draft's unit); null when never approved. */
  approvedUnit?: RateUnit | null;
  /** 0 = never approved; +1 per approval. */
  approvedVersion: number;
  status: RateStatus;
  /** The draft differs from the amount in force (e.g. after an unlock + edit). */
  hasPendingChange?: boolean;
  submittedAt?: string | null;
  submittedByName?: string | null;
  approvedAt?: string | null;
  approvedByName?: string | null;
  updatedAt?: string | null;
  updatedByName?: string | null;
  createdAt?: string;
}

/** `ElementRateEventDto` — returned OLDEST first by the API. */
export interface RateEvent {
  id: string;
  action: RateEventAction;
  fromPaise: Paise | null;
  toPaise: Paise | null;
  reason: string | null;
  actorId?: string;
  actorName?: string | null;
  actorRole?: string | null;
  createdAt: string;
}

export interface RateFilters {
  vendorId?: string;
  state?: string;
  posmTypeId?: string;
  status?: RateStatus;
}

export interface RateUpsert {
  vendorId: string;
  state: string;
  posmTypeId: string;
  /** Rupees with ≤ 2 dp (validated client-side by `parseRupeeAmount`); the API stores integer paise. */
  amount: number;
}

/** PUT result: the saved draft + an optional warning (e.g. no outlet of that vendor has that state). */
export interface RateUpsertResult {
  rate: ElementRate;
  warning: string | null;
}

/** Bulk submit / approve outcome — per-id failures are listed, never silently dropped. */
export interface BulkRateResult {
  succeeded: ElementRate[];
  failed: Array<{ id: string; error: string }>;
}

/** Upload result: the shared BulkUploadResult plus the rates-specific counters. */
export interface RateUploadResult extends BulkUploadResult {
  created?: number;
  updated?: number;
  unchanged?: number;
  warningCount?: number;
}

export const RATE_UPLOAD_HEADERS = ['vendor_code', 'state', 'element_code', 'unit', 'rate'] as const;
export const RATE_TEMPLATE_URL = '/api/element-rates/template.xlsx';

function q(f: RateFilters): string {
  const p = new URLSearchParams();
  if (f.vendorId) p.set('vendorId', f.vendorId);
  if (f.state?.trim()) p.set('state', f.state.trim());
  if (f.posmTypeId) p.set('posmTypeId', f.posmTypeId);
  if (f.status) p.set('status', f.status);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Map a successful envelope's payload; failures pass through unchanged. */
function mapOk<A, B>(res: ApiResponse<A>, fn: (a: A) => B): ApiResponse<B> {
  return res.success ? { success: true, data: fn(res.data) } : res;
}

const enc = encodeURIComponent;

export const ratesApi = {
  list: async (f: RateFilters = {}) =>
    mapOk(await api.get<{ rates: ElementRate[] }>(`/api/element-rates${q(f)}`), (d) => d?.rates ?? []),
  /** Create or edit a DRAFT (409 when the rate is SUBMITTED / APPROVED). */
  upsert: async (body: RateUpsert) =>
    mapOk(await api.put<RateUpsertResult>('/api/element-rates', body), (d) => ({ rate: d.rate, warning: d.warning ?? null })),
  submit: async (id: string) =>
    mapOk(await api.post<{ rate: ElementRate }>(`/api/element-rates/${enc(id)}/submit`, {}), (d) => d.rate),
  submitMany: async (ids: string[]) =>
    mapOk(await api.post<BulkRateResult>('/api/element-rates/submit', { ids }), normaliseBulk),
  /**
   * Approve exactly the amount HO saw: `expectedDraftPaise` is the draft on screen; if the draft changed
   * since, the API 409s (never approves an amount nobody looked at).
   */
  approve: async (id: string, expectedDraftPaise: number) =>
    mapOk(
      await api.post<{ rate: ElementRate }>(`/api/element-rates/${enc(id)}/approve`, { expectedDraftPaise }),
      (d) => d.rate,
    ),
  /** Bulk approve — each item carries the amount HO saw; mismatches come back in `failed`. */
  approveMany: async (items: Array<{ id: string; expectedDraftPaise: number }>) =>
    mapOk(await api.post<BulkRateResult>('/api/element-rates/approve', { items }), normaliseBulk),
  sendBack: async (id: string, reason: string) =>
    mapOk(await api.post<{ rate: ElementRate }>(`/api/element-rates/${enc(id)}/send-back`, { reason }), (d) => d.rate),
  unlock: async (id: string, reason: string) =>
    mapOk(await api.post<{ rate: ElementRate }>(`/api/element-rates/${enc(id)}/unlock`, { reason }), (d) => d.rate),
  /** Rate history, NEWEST first (the API returns oldest first). */
  history: async (id: string) =>
    mapOk(await api.get<{ rate: ElementRate; events: RateEvent[] }>(`/api/element-rates/${enc(id)}/history`), (d) =>
      [...(d?.events ?? [])].reverse(),
    ),
  upload: (file: File) => uploadRates(file),
  templateUrl: RATE_TEMPLATE_URL,
};

function normaliseBulk(d: BulkRateResult): BulkRateResult {
  return { succeeded: d?.succeeded ?? [], failed: d?.failed ?? [] };
}

/** Multipart upload (field `file`) → BulkUploadResult (+ created / updated / unchanged / warnings). */
export async function uploadRates(file: File): Promise<ApiResponse<RateUploadResult>> {
  const form = new FormData();
  form.append('file', file);
  try {
    const res = await fetch('/api/element-rates/upload', { method: 'POST', body: form });
    type Envelope = { success?: boolean; data?: RateUploadResult; error?: string };
    let body: Envelope | null = null;
    try {
      body = (await res.json()) as Envelope;
    } catch {
      body = null;
    }
    if (!res.ok) {
      return { success: false, error: body?.error ?? res.statusText ?? 'Upload failed', status: res.status };
    }
    if (body && typeof body.success === 'boolean') return body as ApiResponse<RateUploadResult>;
    if (body) return { success: true, data: body as unknown as RateUploadResult };
    return { success: false, error: 'Empty response from server' };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

// ── Lookups (vendor picker) ─────────────────────────────────────────────────────

export interface VendorOption {
  id: string;
  code: string;
  name: string;
  /** false = an inactive vendor that already has a rate (still listed so its rates stay filterable). */
  isActive?: boolean;
}

/**
 * Vendor options for every rate / payment picker: `GET /api/element-rates/vendors` (AUDITOR + HO) →
 * `{ vendors }`, sorted by name — ACTIVE vendors plus any inactive vendor that already has a rate.
 */
export async function fetchVendorOptions(): Promise<ApiResponse<VendorOption[]>> {
  return mapOk(await api.get<{ vendors: VendorOption[] }>('/api/element-rates/vendors'), (d) => d?.vendors ?? []);
}

/** Picker label: "Acme (VEN1)", with " (inactive)" for an inactive vendor. */
export function vendorOptionLabel(v: VendorOption): string {
  return `${v.name} (${v.code})${v.isActive === false ? ' (inactive)' : ''}`;
}

// ── Display helpers ────────────────────────────────────────────────────────────

export const RATE_STATUS_LABEL: Record<RateStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Waiting for HO',
  APPROVED: 'Approved',
};

export const RATE_EVENT_LABEL: Record<RateEventAction, string> = {
  CREATED: 'Created',
  EDITED: 'Edited',
  SUBMITTED: 'Submitted for approval',
  APPROVED: 'Approved (locked)',
  SENT_BACK: 'Sent back',
  UNLOCKED: 'Unlocked',
  UPLOADED: 'Uploaded from Excel',
};

export function unitLabel(unit: RateUnit | string | null | undefined): string {
  if (unit === 'SQFT') return 'per sq ft';
  if (unit === 'PIECE') return 'per piece';
  return '—';
}

/** Rate unit implied by an element type's measurement (DIMENSION → SQFT, UNIT → PIECE). */
export function unitForMeasurement(m: string | null | undefined): RateUnit {
  return m === 'UNIT' ? 'PIECE' : 'SQFT';
}
