/* ─── Payments — typed API client ─────────────────────────────────────────────────────────────
   Mirrors `api/src/payments/payments.controller.ts` (plan §5, `docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md`).
   Costs come from APPROVED rates × installed (audit-approved) elements, paid to the INSTALLING vendor
   (owner decision; falls back to the outlet's vendor when the installer has none — flagged per vendor). The AUDITOR previews and then
   generates a payment report (FINAL — no undo); everything in it is marked paid. HO views a cost
   summary + the report history + downloads. Held work (Rate missing / No state on outlet / Size
   missing) is ALWAYS listed with its reason, never hidden.

   The API wraps payloads (`{ report }`, `{ reports }`) and nests preview elements per vendor; the
   helpers here unwrap / flatten them so the screens get display-ready shapes. Money is INTEGER PAISE
   (JSON numbers) — see `@/lib/money`. Quantities are 2-dp numbers.
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';
import { downloadFile } from '@/lib/download-file';
import { formatPaise, toPaiseBigInt, type Paise } from '@/lib/money';
import type { RateUnit } from '@/lib/element-rates/api';

/** Why a payable element is held out of a report (api `CostIssue`). */
export type HeldReason = 'RATE_MISSING' | 'NO_STATE' | 'SIZE_MISSING' | 'AMOUNT_ZERO';

export const HELD_REASON_LABEL: Record<HeldReason, string> = {
  RATE_MISSING: 'Rate missing',
  AMOUNT_ZERO: 'Amount rounds to ₹0',
  NO_STATE: 'No state on outlet',
  SIZE_MISSING: 'Size missing',
};

export function heldReasonLabel(r: string): string {
  return (HELD_REASON_LABEL as Record<string, string>)[r] ?? r;
}

/** `HeldItem` (api/src/payments). */
export interface HeldItem {
  installPosmId?: string;
  installationId?: string;
  recceId?: string;
  siteId?: string;
  outletCode?: string | null;
  outletName?: string | null;
  vendorId?: string | null;
  vendorCode?: string | null;
  vendorName?: string | null;
  state?: string | null;
  slotNo?: number;
  posmTypeId?: string;
  elementCode?: string | null;
  elementName?: string | null;
  reason: HeldReason | string;
  reasonLabel?: string;
  /** Plain-language detail (e.g. which rate is missing). */
  detail?: string | null;
}

// ── Raw API shapes ────────────────────────────────────────────────────────────

interface RawPreviewElement {
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  unit: RateUnit;
  lineCount: number;
  qty: number;
  totalPaise: Paise;
}
interface RawPreviewVendor {
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  lineCount: number;
  totalPaise: Paise;
  /** Lines paid to the OUTLET's vendor because the installer has no vendor. */
  fallbackLineCount?: number;
  elements: RawPreviewElement[];
}
interface RawPreview {
  /** Opaque digest of exactly what this preview contains — echoed back on generate. */
  fingerprint: string;
  /** The previewed elements — generate pays EXACTLY these (owner D-A). */
  installPosmIds?: string[];
  /** Signed proof of the preview (30 min; tenant + auditor + vendor scope). */
  previewToken?: string;
  previewExpiresAt?: string;
  vendorIds: string[];
  lineCount: number;
  totalPaise: Paise;
  vendors: RawPreviewVendor[];
  heldCount: number;
  held: HeldItem[];
  notPayableCount: number;
}
interface RawSummaryRow {
  vendorId: string | null;
  vendorCode: string | null;
  vendorName: string;
  posmTypeId: string;
  elementCode: string;
  elementName: string;
  unit: RateUnit;
  unpaidCount: number;
  unpaidQty: number;
  unpaidAmountPaise: Paise;
  paidCount: number;
  paidQty: number;
  paidAmountPaise: Paise;
  held: Partial<Record<HeldReason, number>>;
  heldCount: number;
  notPayableCount: number;
}
interface RawSummary {
  rows: RawSummaryRow[];
  totals?: {
    unpaidCount: number;
    unpaidAmountPaise: Paise;
    paidCount: number;
    paidAmountPaise: Paise;
    heldCount: number;
    held: Partial<Record<HeldReason, number>>;
    notPayableCount: number;
  };
}

// ── Display shapes (what the screens use) ─────────────────────────────────────

/** Per vendor × element line of a preview (flattened from the API's vendors[].elements[]). */
export interface PreviewLine {
  vendorId: string;
  vendorName?: string | null;
  vendorCode?: string | null;
  posmTypeId?: string;
  elementName: string;
  unit: RateUnit | string;
  /** Elements counted. */
  count: number;
  /** Total quantity (sq ft or pieces), 2 dp. */
  qty: string | number;
  amountPaise: Paise;
}

export interface PreviewVendorTotal {
  vendorId: string;
  vendorName?: string | null;
  vendorCode?: string | null;
  lineCount: number;
  totalPaise: Paise;
  /** Lines paid to the OUTLET's vendor because the installer has no vendor (payee = installing vendor). */
  fallbackLineCount?: number;
}

export interface PaymentPreview {
  /** The preview's fingerprint; generate MUST send the one from the preview the auditor saw. */
  fingerprint: string;
  /** The vendor scope this preview was made for (empty = all) — generate uses THIS, never the live picker. */
  vendorIds: string[];
  /** The exact elements this preview pays (owner D-A). */
  installPosmIds: string[];
  previewToken: string;
  previewExpiresAt: string | null;
  /** Number of elements (payment lines) the report would mark paid. */
  lineCount: number;
  totalPaise: Paise;
  vendors: PreviewVendorTotal[];
  lines: PreviewLine[];
  held: HeldItem[];
  heldCount?: number;
  /** Installed but not yet audit-approved — not payable and not "held". */
  notPayableCount?: number;
}

/** `PaymentReportDto`. */
export interface PaymentReport {
  id: string;
  code: string;
  number?: number;
  generatedAt: string;
  generatedById?: string;
  generatedByName?: string | null;
  /** Vendor scope; empty = all vendors. */
  vendorIds: string[];
  vendors?: Array<{ id: string; code: string; name: string }>;
  lineCount: number;
  totalPaise: Paise;
  heldCount?: number;
}

export interface SummaryRow {
  /** null = outlets without a vendor. */
  vendorId: string | null;
  vendorName?: string | null;
  vendorCode?: string | null;
  posmTypeId?: string;
  elementName: string;
  unit: RateUnit | string;
  unpaidCount: number;
  unpaidQty: string | number;
  unpaidPaise: Paise;
  paidCount: number;
  paidQty: string | number;
  paidPaise: Paise;
  /** Held counts by reason (missing key = 0). */
  held: Partial<Record<HeldReason, number>>;
  notPayableCount?: number;
}

export interface PaymentSummary {
  rows: SummaryRow[];
  totals?: {
    unpaidCount: number;
    unpaidPaise: Paise;
    paidCount: number;
    paidPaise: Paise;
    heldCount: number;
    held: Partial<Record<HeldReason, number>>;
    notPayableCount: number;
  };
}

// ── Normalisers ───────────────────────────────────────────────────────────────

export function normalisePreview(d: RawPreview): PaymentPreview {
  const vendors = d?.vendors ?? [];
  return {
    lineCount: d?.lineCount ?? 0,
    totalPaise: d?.totalPaise ?? 0,
    vendors: vendors.map((v) => ({
      vendorId: v.vendorId,
      vendorName: v.vendorName,
      vendorCode: v.vendorCode,
      lineCount: v.lineCount,
      totalPaise: v.totalPaise,
      fallbackLineCount: v.fallbackLineCount ?? 0,
    })),
    lines: vendors.flatMap((v) =>
      (v.elements ?? []).map((e) => ({
        vendorId: v.vendorId,
        vendorName: v.vendorName,
        vendorCode: v.vendorCode,
        posmTypeId: e.posmTypeId,
        elementName: e.elementName,
        unit: e.unit,
        count: e.lineCount,
        qty: e.qty,
        amountPaise: e.totalPaise,
      })),
    ),
    held: d?.held ?? [],
    heldCount: d?.heldCount,
    notPayableCount: d?.notPayableCount,
    fingerprint: d?.fingerprint ?? '',
    vendorIds: d?.vendorIds ?? [],
    installPosmIds: d?.installPosmIds ?? [],
    previewToken: d?.previewToken ?? '',
    previewExpiresAt: d?.previewExpiresAt ?? null,
  };
}

/** A previewed element generate could not pay as previewed (409 `data.problems`). */
export interface PreviewProblem {
  installPosmId: string;
  outletCode: string | null;
  elementCode: string | null;
  reason: string;
}

/** The problem list from a generate 409, if the server sent one. */
export function previewProblems(details: unknown): { problems: PreviewProblem[]; count: number } {
  const d = (details ?? {}) as { problems?: PreviewProblem[]; problemCount?: number };
  const problems = Array.isArray(d.problems) ? d.problems : [];
  return { problems, count: Math.max(d.problemCount ?? 0, problems.length) };
}

export function normaliseSummary(d: RawSummary): PaymentSummary {
  return {
    rows: (d?.rows ?? []).map((r) => ({
      vendorId: r.vendorId,
      vendorName: r.vendorName,
      vendorCode: r.vendorCode,
      posmTypeId: r.posmTypeId,
      elementName: r.elementName,
      unit: r.unit,
      unpaidCount: r.unpaidCount,
      unpaidQty: r.unpaidQty,
      unpaidPaise: r.unpaidAmountPaise,
      paidCount: r.paidCount,
      paidQty: r.paidQty,
      paidPaise: r.paidAmountPaise,
      held: r.held ?? {},
      notPayableCount: r.notPayableCount,
    })),
    totals: d?.totals
      ? {
          unpaidCount: d.totals.unpaidCount,
          unpaidPaise: d.totals.unpaidAmountPaise,
          paidCount: d.totals.paidCount,
          paidPaise: d.totals.paidAmountPaise,
          heldCount: d.totals.heldCount,
          held: d.totals.held ?? {},
          notPayableCount: d.totals.notPayableCount,
        }
      : undefined,
  };
}

/** Note for a preview vendor whose lines include installer-has-no-vendor fallbacks. */
export function fallbackNote(n: number): string {
  return `${n.toLocaleString('en-IN')} element${n === 1 ? '' : 's'} paid to the outlet's vendor (installer has no vendor)`;
}

function mapOk<A, B>(res: ApiResponse<A>, fn: (a: A) => B): ApiResponse<B> {
  return res.success ? { success: true, data: fn(res.data) } : res;
}

export const paymentsApi = {
  summary: async (vendorId?: string) =>
    mapOk(
      await api.get<RawSummary>(`/api/payments/summary${vendorId ? `?vendorId=${encodeURIComponent(vendorId)}` : ''}`),
      normaliseSummary,
    ),
  /** No writes — what a report would contain right now. Empty vendorIds = all vendors. */
  preview: async (vendorIds: string[]) =>
    mapOk(await api.post<RawPreview>('/api/payments/preview', { vendorIds }), normalisePreview),
  /**
   * Generate (FINAL) — pays EXACTLY the previewed elements (owner D-A): sends the preview's vendor scope,
   * element ids, signed token, fingerprint, total and count. 409 when a previewed element can no longer
   * be paid as previewed (`details.problems`) or the preview is invalid / older than 30 min → re-preview.
   */
  generate: async (p: PaymentPreview) => {
    const total = toPaiseBigInt(p.totalPaise);
    if (!p.fingerprint || !p.previewToken || p.installPosmIds.length === 0) {
      return { success: false, error: 'This preview can’t be generated — preview again.', status: 400 } as ApiResponse<PaymentReport>;
    }
    if (total === null || total > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { success: false, error: 'The previewed total is not a valid amount — preview again.' } as ApiResponse<PaymentReport>;
    }
    return mapOk(
      await api.post<{ report: PaymentReport }>('/api/payments/reports', {
        vendorIds: p.vendorIds,
        installPosmIds: p.installPosmIds,
        previewToken: p.previewToken,
        fingerprint: p.fingerprint,
        confirmTotalPaise: Number(total),
        confirmLineCount: p.lineCount,
      }),
      (d) => d.report,
    );
  },
  history: async () => mapOk(await api.get<{ reports: PaymentReport[] }>('/api/payments/reports'), (d) => d?.reports ?? []),
};

export function reportXlsxUrl(id: string): string {
  return `/api/payments/reports/${encodeURIComponent(id)}.xlsx`;
}

/** Download a payment report's Excel (rebuilt server-side from its stored snapshot lines). */
export function downloadPaymentReport(r: Pick<PaymentReport, 'id' | 'code'>): Promise<string | null> {
  return downloadFile(reportXlsxUrl(r.id), `payment-report-${r.code}.xlsx`);
}

/** The generator's display name. */
export function generatedByName(r: PaymentReport): string {
  return r.generatedByName || '—';
}

/** Shown after a 409 on generate: a PREVIEWED element can no longer be paid as previewed. */
export const CHANGED_SINCE_PREVIEW_MESSAGE =
  'Some previewed elements can no longer be paid as previewed, so nothing was generated. The preview has been refreshed — check it and confirm again.';

/** The vendor scope in words: "all vendors", or the chosen vendors' names joined with ", ". */
export function scopeText(vendorNames: string[]): string {
  return vendorNames.length === 0 ? 'all vendors' : vendorNames.join(', ');
}

/** The generate confirm sentence — exact count + amount + payee scope + irreversibility (plan D3). */
export function confirmDescription(
  p: Pick<PaymentPreview, 'lineCount' | 'totalPaise'>,
  heldCount: number,
  vendorNames: string[] = [],
): string {
  const n = p.lineCount;
  const held = heldCount > 0 ? ` ${heldCount.toLocaleString('en-IN')} held element${heldCount === 1 ? ' is' : 's are'} not included.` : '';
  return `This marks exactly the ${n.toLocaleString('en-IN')} previewed element${n === 1 ? '' : 's'} as paid for ${formatPaise(p.totalPaise)} to ${scopeText(vendorNames)}. This cannot be undone. Anything approved after this preview goes into the next report.${held}`;
}

/** Shown for any generate failure other than a 400/409: the server may or may not have generated it. */
export const UNKNOWN_RESULT_MESSAGE = 'The result is unknown — check the history below before trying again.';

/** Re-export for screens that only need the envelope type. */
export type { ApiResponse };
