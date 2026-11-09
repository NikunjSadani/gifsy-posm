'use client';

/**
 * Execution-funnel All / App / Manual state (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md D8).
 *
 * - The selected mode lives in the page URL (`?mode=all|app|manual`; missing/unknown → ALL; ALL
 *   drops the param). Changing it is a `router.replace` (no history spam, no scroll jump).
 * - The mode's funnel data is fetched per mode. A response is tagged with the request key
 *   (`mode#refreshToken`); the effect cleanup marks a superseded request stale, so a slow response
 *   for a mode the user already toggled away from is DROPPED (no out-of-order overwrite).
 * - No flash of wrong numbers: while the selected mode loads, the previously shown data stays on
 *   screen (snapshotted at the moment of the toggle / refresh), tagged with ITS mode so the rows,
 *   N/A rules and drill-downs stay consistent with the numbers actually shown; `loading` lets the
 *   card dim itself.
 * - Optional `base`: when the page already holds the ALL data (the admin/vendor plain summary that
 *   also feeds KPI tiles), ALL reuses it instead of a duplicate request.
 *
 * `fetchFor` MUST be referentially stable (a module-level function) — it is an effect dependency.
 */

import { useCallback, useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { ApiResponse } from '@/lib/api-client';
import { parseRecceModeParam, recceModeUrlValue, type RecceModeFilter } from './recce-mode';

/** Read/write the `?mode=` URL param. Must be rendered under a Suspense boundary (useSearchParams). */
export function useRecceModeParam(): readonly [RecceModeFilter, (next: RecceModeFilter) => void] {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const mode = parseRecceModeParam(searchParams.get('mode'));

  const setMode = useCallback(
    (next: RecceModeFilter) => {
      const params = new URLSearchParams(searchParams.toString());
      const v = recceModeUrlValue(next);
      if (v) params.set('mode', v);
      else params.delete('mode');
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  return [mode, setMode] as const;
}

export interface FunnelModeBase<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  /** Reload the page's ALL data (used by `retry` while the mode is ALL). */
  onRetry?: () => void;
}

export interface FunnelModeState<T> {
  /** The selected mode (from the URL) — drives the toggle. */
  mode: RecceModeFilter;
  /** Change the mode (snapshots the shown data so it stays visible while the new mode loads). */
  setMode: (next: RecceModeFilter) => void;
  /** The data on screen: the selected mode's, or — while it loads — the previously shown data. */
  data: T | null;
  /** The recce mode `data` was computed for (drives row rules + the drill-down's mode). */
  dataMode: RecceModeFilter;
  /** True while the selected mode's data has not arrived yet. */
  loading: boolean;
  /** The selected mode's load error (null while loading / on success). */
  error: string | null;
  /** Re-fetch the mode-scoped data (no-op while the mode is served by `base`). */
  refresh: () => void;
  /** Retry after an error: the base reload under ALL-with-base, else `refresh`. */
  retry: () => void;
}

interface Resp<T> {
  key: string;
  data: T | null;
  error: string | null;
}

export function useFunnelMode<T>(
  fetchFor: (mode: RecceModeFilter) => Promise<ApiResponse<T>>,
  base?: FunnelModeBase<T>,
): FunnelModeState<T> {
  const [mode, setUrlMode] = useRecceModeParam();
  const [token, setToken] = useState(0);
  const [resp, setResp] = useState<Resp<T> | null>(null);
  const [fallback, setFallback] = useState<{ mode: RecceModeFilter; data: T } | null>(null);

  const useBase = !!base && mode === 'ALL';
  const key = useBase ? null : `${mode}#${token}`;

  useEffect(() => {
    if (key == null) return;
    let alive = true;
    void fetchFor(mode).then((res) => {
      // Race guard: a newer mode / refresh superseded this request → drop its response.
      if (!alive) return;
      setResp(
        res.success
          ? { key, data: res.data, error: null }
          : { key, data: null, error: res.error || 'Could not load the funnel.' },
      );
    });
    return () => {
      alive = false;
    };
  }, [key, mode, fetchFor]);

  const freshData: T | null = useBase ? (base?.data ?? null) : resp?.key === key ? resp.data : null;
  const loading = useBase ? !!base?.loading : resp?.key !== key;
  const error = useBase ? (base?.error ?? null) : resp?.key === key ? resp.error : null;

  const showFallback = freshData == null && loading && fallback != null;
  const data = freshData ?? (showFallback ? fallback.data : null);
  const dataMode: RecceModeFilter = showFallback ? fallback.mode : mode;

  const snapshot = () => {
    if (data != null) setFallback({ mode: dataMode, data });
  };

  const setMode = (next: RecceModeFilter) => {
    if (next === mode) return;
    snapshot();
    setUrlMode(next);
  };

  const refresh = () => {
    if (useBase) return;
    snapshot();
    setToken((t) => t + 1);
  };

  const retry = () => {
    if (useBase) base?.onRetry?.();
    else refresh();
  };

  return { mode, setMode, data, dataMode, loading, error, refresh, retry };
}
