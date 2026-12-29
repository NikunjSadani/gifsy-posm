/* ─── User activity log — types + API (GET /v1/users/activity, plan §6b) ───────
   Mirrors api/src/users/user-activity.ts. Admin-only (CLIENT_ADMIN / GIFSY_ADMIN). Never carries a
   password value or hash — a reset appears only as `{ field: 'password', to: 'reset' }`.
─────────────────────────────────────────────────────────────────────────────── */

import { api } from '@/lib/api-client';

export const USER_ACTIVITY_ACTIONS = [
  'USER_CREATED',
  'ROLE_CHANGED',
  'VENDOR_CHANGED',
  'PASSWORD_RESET',
  'USER_ACTIVATED',
  'USER_DEACTIVATED',
  'DETAILS_CHANGED',
  'BULK_UPLOAD',
  'BULK_DEACTIVATE',
  'SESSIONS_LOGGED_OUT',
  // The user set their OWN password — via the emailed reset link OR "Change password" (forced or
  // voluntary). One action for both; the row's summary/change says which ("reset via email link" / "changed").
  'PASSWORD_CHANGED_BY_USER',
] as const;
export type UserActivityAction = (typeof USER_ACTIVITY_ACTIONS)[number];

export const ACTION_LABELS: Record<UserActivityAction, string> = {
  USER_CREATED: 'User created',
  ROLE_CHANGED: 'Role changed',
  VENDOR_CHANGED: 'Vendor changed',
  PASSWORD_RESET: 'Password reset',
  USER_ACTIVATED: 'Reactivated',
  USER_DEACTIVATED: 'Deactivated',
  DETAILS_CHANGED: 'Details changed',
  BULK_UPLOAD: 'Bulk upload',
  BULK_DEACTIVATE: 'Bulk deactivate',
  SESSIONS_LOGGED_OUT: 'Logged out everywhere',
  PASSWORD_CHANGED_BY_USER: 'Changed own password',
};

export interface ActivityChange {
  field: string;
  label: string;
  from: string | null;
  to: string | null;
}

export interface UserActivityItem {
  id: string;
  at: string;
  action: UserActivityAction;
  actions: UserActivityAction[];
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  targetUserId: string | null;
  targetName: string | null;
  targetEmail: string | null;
  summary: string;
  changes: ActivityChange[];
  sensitive: boolean;
  source: string | null;
}

export interface UserActivityPage {
  items: UserActivityItem[];
  total: number;
  page: number;
  limit: number;
  truncated: boolean;
}

export interface UserActivityFilters {
  page?: number;
  limit?: number;
  action?: UserActivityAction | '';
  /** YYYY-MM-DD (IST day, inclusive). */
  from?: string;
  to?: string;
  targetUserId?: string;
  actorId?: string;
}

/** Query string for the filters (blank values omitted). */
export function activityQuery(f: UserActivityFilters): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const userActivityApi = {
  list: (f: UserActivityFilters, opts?: { signal?: AbortSignal }) =>
    api.get<UserActivityPage>(`/api/users/activity${activityQuery(f)}`, opts),
};

/** "05 Dec 2026, 11:30" in India time. */
export function formatActivityTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
