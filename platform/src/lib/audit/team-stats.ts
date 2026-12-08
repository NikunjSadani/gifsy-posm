/* ─── Auditor team snapshot — typed API client ────────────────────────────────
   GET /api/audit/team-stats?from&to (→ /v1/audit/team-stats; docs/plans/MULTI-AUDITOR-PLAN.md §6).
   AUDITOR_ADMIN + HO (CLIENT_ADMIN / GIFSY_ADMIN). Dates are IST calendar days, inclusive.
─────────────────────────────────────────────────────────────────────────────── */

import { api, type ApiResponse } from '@/lib/api-client';

export interface TeamAuditorStats {
  id: string;
  name: string;
  /** false = deactivated (or no longer an auditor) but has activity in the range. */
  isActive: boolean;
  assigned: number;
  approved: number;
  rejected: number;
  elementChangesProposed: number;
  /** Waiting with this auditor right now (not limited to the date range). Excludes items with HO. */
  pendingNow: number;
  /** Assigned to them but waiting with Kwality HO (an element change awaiting HO) — not theirs to act on yet. */
  waitingOnHo: number;
  avgHoursToDecide: number | null;
  oldestPendingHours: number | null;
  /** Rejections HO overturned (auditor rejected, HO approved) in the range. */
  overruledByHo: number;
  daily: { date: string; decided: number }[];
}

export interface TeamStats {
  from: string;
  to: string;
  /** SUBMITTED installations with NO auditor assigned — shown as a red banner when > 0. */
  unassignedPending: number;
  auditors: TeamAuditorStats[];
}

export function fetchTeamStats(range: { from?: string; to?: string } = {}): Promise<ApiResponse<TeamStats>> {
  const params = new URLSearchParams();
  if (range.from) params.set('from', range.from);
  if (range.to) params.set('to', range.to);
  const qs = params.toString();
  return api.get<TeamStats>(`/api/audit/team-stats${qs ? `?${qs}` : ''}`);
}

const IST_OFFSET_MS = 5.5 * 3_600_000;

/** Today's (or `d`'s) IST calendar day as YYYY-MM-DD. */
export function istToday(d: Date = new Date()): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** A YYYY-MM-DD day shifted by `days` (calendar arithmetic, no time zone involved). */
export function shiftDay(day: string, days: number): string {
  const t = Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Inclusive day count between two YYYY-MM-DD days (0 when either is malformed or from > to). */
export function daySpan(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || a > b) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

export const MAX_RANGE_DAYS = 366;

/** "3.5 h", "2.1 days" or "—". */
export function formatHours(h: number | null): string {
  if (h == null || !Number.isFinite(h)) return '—';
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} days`;
}

/** Who is reading auditor-team copy: HO (can manage users) or the Auditor Admin (must ask HO). */
export type TeamViewer = 'HO' | 'AUDITOR_ADMIN';

/** What to do about missing auditors, in words that fit who is reading. */
export function addAuditorAction(viewer: TeamViewer = 'HO'): string {
  return viewer === 'AUDITOR_ADMIN'
    ? 'ask Head Office to add or re-activate an auditor'
    : 'add or re-activate an auditor';
}

/** The plain-words red-banner copy (plan §4.6). */
export function unassignedBannerText(n: number, viewer: TeamViewer = 'HO'): string {
  return `${n} installation${n === 1 ? ' is' : 's are'} waiting with no auditor assigned — ${addAuditorAction(viewer)}.`;
}

/** Shown instead of auditor figures when an un-assumed Gifsy operator opens a tenant-only screen. */
export const PLATFORM_VIEW_MESSAGE = 'Not available in platform view — assume a tenant to see auditor figures.';

/**
 * The team-stats API answers an un-assumed GIFSY_ADMIN with 400 "Assume a tenant …". That is "not
 * applicable here", not a failure — callers show {@link PLATFORM_VIEW_MESSAGE} (or nothing) instead of
 * an error with a retry that can never succeed.
 */
export function isPlatformViewError(res: { success: boolean; status?: number; error?: string }): boolean {
  return !res.success && res.status === 400 && /assume a tenant/i.test(res.error ?? '');
}

/**
 * Is this stored session a Gifsy operator in platform view (not working inside a tenant)? The platform
 * app has no assume-tenant switch, so a GIFSY_ADMIN session is platform view unless it says `assumed`.
 */
export function isPlatformViewSession(user: { role?: string | null; assumed?: boolean } | null | undefined): boolean {
  return user?.role === 'GIFSY_ADMIN' && user.assumed !== true;
}

/**
 * What happens to an auditor's waiting work when they leave (deactivated, or role changed away from
 * Auditor) — multi-auditor rule 5. `stats` is the team snapshot, or null when it could not be loaded.
 * HO-only copy (only HO manages users). Items with HO stay put; a re-check of one goes to another auditor.
 */
export function auditorLeaveText(stats: TeamStats | null, auditorId: string): string {
  if (!stats) {
    return "Couldn't check their waiting work — it will be shared out between the other auditors.";
  }
  const me = stats.auditors.find((a) => a.id === auditorId);
  const n = me?.pendingNow ?? 0;
  const withHo = me?.waitingOnHo ?? 0;
  const others = stats.auditors.filter((a) => a.isActive && a.id !== auditorId).length;
  const items = (k: number) => `${k} installation${k === 1 ? '' : 's'}`;
  let text: string;
  if (n === 0) text = 'They have no installations waiting for audit.';
  else if (others > 0) text = `Their ${n === 1 ? '1 waiting installation' : `${n} waiting installations`} will be shared out between the other auditors.`;
  else text = `${items(n)} will wait with no auditor until you add or re-activate one.`;
  if (withHo > 0) {
    text += ` ${items(withHo)} with Head Office ${withHo === 1 ? 'goes' : 'go'} to another auditor if ${withHo === 1 ? 'it comes' : 'they come'} back for audit.`;
  }
  return text;
}
