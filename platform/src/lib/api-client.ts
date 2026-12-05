/* ─── Central API Client ────────────────────────────────────────────────────
   Single fetch wrapper for all partner/admin pages.
   Consolidates the 3 duplicate authHeader() implementations in:
     - src/lib/banner.ts
     - src/lib/task-config.ts
     - src/lib/visibility-upload.ts

   Usage:
     import { api } from '@/lib/api-client'
     const result = await api.get<WalletBalance>('/api/wallet')
     if (result.success) { ... result.data ... }
─────────────────────────────────────────────────────────────────────────────── */

export type ApiResponse<T> =
  | { success: true; data: T }
  | { success: false; error: string; status?: number; details?: unknown };

/**
 * AF-6: auth is the httpOnly `token` cookie, which same-origin fetches send
 * automatically — the proxy reads it and injects the backend Bearer header. There
 * is no JS-readable token to attach, so this is now a no-op (kept for call-site
 * compatibility). Returns no headers.
 */
export function authHeader(): Record<string, string> {
  return {};
}

/** Shown for any HTTP 429 (the API's rate limit). */
export const TOO_MANY_REQUESTS_MESSAGE = 'Too many requests right now — please wait a minute and try again.';

/** Shown when the session refresh is temporarily unavailable for any reason OTHER than a 429. */
export const SERVICE_BUSY_MESSAGE = 'The service is busy or unreachable — please try again shortly.';

/** Shown instead of the busy copy when the browser reports it has no network (`navigator.onLine === false`). */
export const OFFLINE_MESSAGE = "You're offline — check your connection and try again.";

/**
 * The copy for an unavailable refresh: offline first (`navigator.onLine === false` — only a definite
 * "no network" counts; `true` is not proof of reachability, so it falls through), then the specific
 * rate-limit text only for a 429, else neutral.
 */
export function unavailableMessage(status: number | null | undefined): string {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return OFFLINE_MESSAGE;
  return status === 429 ? TOO_MANY_REQUESTS_MESSAGE : SERVICE_BUSY_MESSAGE;
}

async function request<T>(url: string, init: RequestInit = {}): Promise<ApiResponse<T>> {
  const method = init.method ?? 'GET';
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method);
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...authHeader(),
        ...(init.headers as Record<string, string> | undefined ?? {}),
      },
    });
    // A 204 No Content (or any empty 2xx body — e.g. a bodyless DELETE) has no JSON to
    // parse: res.json() throws on an empty body and would surface a real success as a
    // spurious error. Skip 204 outright, and tolerate an empty/unparseable body so a
    // bodyless 2xx is not mistaken for a failure.
    let body: { success?: boolean; data?: T; error?: string } | null = null;
    if (res.status !== 204) {
      try {
        body = (await res.json()) as { success?: boolean; data?: T; error?: string };
      } catch {
        body = null;
      }
    }
    if (!res.ok) {
      // RBAC Option-X P6: a 403 with no explicit body error gets a clear default
      // message instead of a bare "Forbidden" status text. The backend is the real
      // enforcement; this only improves how api.* consumers surface a denial.
      if (res.status === 403) {
        return { success: false, error: body?.error ?? "You don't have permission to do that", status: 403 };
      }
      // Rate-limited: never surface the raw "ThrottlerException: Too Many Requests" — one friendly,
      // actionable line for every api.* consumer, whatever the body says.
      if (res.status === 429) {
        return { success: false, error: TOO_MANY_REQUESTS_MESSAGE, status: 429 };
      }
      // `details` = the error envelope's optional machine-readable `data` (e.g. the 409 problem list of
      // POST /payments/reports). Only present when the server sent one.
      const details = (body as { data?: unknown } | null)?.data;
      return {
        success: false,
        error: body?.error ?? res.statusText,
        status: res.status,
        ...(details !== undefined ? { details } : {}),
      };
    }
    // A bodyless 2xx (204 / empty) is a success with no payload.
    if (body == null) return { success: true, data: undefined as T };
    return body as ApiResponse<T>;
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

export const api = {
  // `signal` (optional) lets a caller abort a superseded GET; an aborted call resolves to a failure.
  get:   <T>(url: string, opts?: { signal?: AbortSignal }) =>
    request<T>(url, opts?.signal ? { signal: opts.signal } : {}),
  post:  <T>(url: string, body: unknown) => request<T>(url, { method: 'POST',   body: JSON.stringify(body) }),
  put:   <T>(url: string, body: unknown) => request<T>(url, { method: 'PUT',    body: JSON.stringify(body) }),
  patch: <T>(url: string, body: unknown) => request<T>(url, { method: 'PATCH',  body: JSON.stringify(body) }),
  del:   <T>(url: string)                => request<T>(url, { method: 'DELETE' }),
};
