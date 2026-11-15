'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * One delayed retry for an auth-gated `<img>` (`/api/media/view?key=…`).
 *
 * WHY: a photo grid fires one GET per thumbnail; a transient failure (a 429 burst, a cold instance,
 * a 401 that SessionExpiryGuard is about to heal — `<img>` loads bypass the patched fetch) leaves a
 * permanently broken image. On the FIRST error we wait {@link IMAGE_RETRY_DELAY_MS} and re-request
 * once with a `retry=1` query param (a distinct URL, so neither the browser's cached error nor the
 * same in-flight request is reused; the API ignores the extra param). A second error is final
 * (`failed`) — no loops.
 */
export const IMAGE_RETRY_DELAY_MS = 1_500;

/** `src` with a `retry=1` query param appended. */
export function withRetryParam(src: string): string {
  return `${src}${src.includes('?') ? '&' : '?'}retry=1`;
}

export function useImageRetry(src: string): { src: string; failed: boolean; onError: () => void } {
  // Attempt state is tied to the src it was recorded for, so a new src starts fresh (derived — no
  // setState-in-effect reset).
  const [state, setState] = useState<{ for: string; attempt: 0 | 1 | 2 }>({ for: src, attempt: 0 });
  const attempt = state.for === src ? state.attempt : 0;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const onError = useCallback(() => {
    if (attempt === 0) {
      if (timer.current) clearTimeout(timer.current); // (re)schedule for THIS src only
      timer.current = setTimeout(() => {
        timer.current = null;
        setState({ for: src, attempt: 1 });
      }, IMAGE_RETRY_DELAY_MS);
    } else if (attempt === 1) {
      setState({ for: src, attempt: 2 });
    }
  }, [attempt, src]);

  return { src: attempt === 0 ? src : withRetryParam(src), failed: attempt === 2, onError };
}
