'use client';

/**
 * Field-capture geolocation — a thin, honest wrapper around the W3C Geolocation API
 * (`navigator.geolocation.watchPosition`) for the recce/install photo flows.
 *
 * `useGeo().capture()` resolves to a {@link GeoFix} (`{ lat, lng, accuracy?, capturedAt }`) — the
 * exact per-photo geotag the backend `photo.geo` submission field (GeoDto: lat/lng/accuracy?/
 * capturedAt?) expects. Permission-denied, position-unavailable and a 15 s no-fix timeout are
 * surfaced as typed {@link GeoError}s so the UI can show honest, actionable copy.
 *
 * ONE shared, ref-counted high-accuracy watch (module-level) feeds every hook instance:
 *   - PRE-WARM: `useGeo({ prewarm: true })` subscribes while the capture screen is mounted — but
 *     ONLY when location permission is already `granted` (Permissions API), so the permission prompt
 *     still appears on the camera tap, never on screen open. If permission is denied (the watch is
 *     dropped) and later re-granted while mounted, the watch restarts. The watch is cleared when the
 *     last subscriber leaves (and the kept fix is dropped with it).
 *   - CLOCK-INDEPENDENT freshness: a fix's age is the time since it was RECEIVED; the position
 *     timestamp is never used for freshness or ordering (a phone with a wrong clock must not break
 *     capture). It is only passed through as `capturedAt`.
 *   - POSSIBLY-CACHED fixes: the FIRST fix each watch delivers (also the first after the page was
 *     hidden ≥ {@link GEO_RESUME_RESET_MS}, or after a > {@link GEO_FRESHNESS_MS} gap counting visible
 *     time only — a native-camera round-trip does not reset it), and every result of the one-shot
 *     nudge, may be the device's cached position (e.g. from the previous outlet). They are NEVER
 *     instant-accepted, only used as a fallback; a live fix is always preferred over them.
 *   - Best fix: within {@link GEO_FRESHNESS_MS} the tightest accuracy wins (live over possibly-cached);
 *     a best older than that is replaced by any newer fix (the rep may have walked).
 *   - `capture()` holds its own subscription for its duration (so it works without pre-warm):
 *       1. a fresh, LIVE fix at or under the accept threshold already in hand → resolves at once.
 *          The threshold is min({@link GEO_ACCEPT_ACCURACY_M}, `acceptAccuracyM` option) — callers pass
 *          the tenant's GPS-accuracy cap so the app never instant-accepts a fix the server would reject;
 *       2. else it waits for one; at {@link GEO_ACQUIRE_MAX_MS} it settles for the best usable fix;
 *       3. with no usable fix it keeps waiting for the first fix of ANY kind, up to
 *          {@link GEO_TIMEOUT_MS}, then rejects with `timeout` (or `unavailable` if the platform
 *          reported the position unavailable).
 *     A "usable" fix is the best fix received during this capture, or a fresh (≤ 10 s) pre-warm fix
 *     — so a capture that keeps receiving fixes can never time out. Any error first resolves a usable
 *     fix if one exists; with none, permission denied rejects at once while any other platform error
 *     keeps waiting to the deadline. Callbacks with non-finite lat/lng are ignored.
 *   - `trustFirstFix: true` (unfenced screens only — nearest-first sort, ad-hoc task GPS) lets THAT
 *     hook's captures instant-accept a possibly-cached fix too; it never changes the shared best, so a
 *     fenced recce/install capture on the same watch still never instant-accepts one.
 *
 * IMPORTANT — no spoof/mock detection: a browser PWA CANNOT read Android's
 * `isFromMockProvider()`; this hook makes NO claim about a fix being "real" or
 * "verified". It only reports the coordinates the platform hands it. The backend is the
 * sole authority on the geo-fence verdict (and on its own accuracy cap).
 */

import { useState, useCallback, useRef, useEffect } from 'react';

/** A single shutter-time GPS fix — matches the backend `photo.geo` (GeoDto) contract. */
export interface GeoFix {
  lat: number;
  lng: number;
  /** Reported horizontal accuracy in metres (omitted when the platform gives none). */
  accuracy?: number;
  /** ISO-8601 fix time (the position timestamp), sent as `geo.capturedAt`. */
  capturedAt: string;
}

export type GeoErrorCode = 'unsupported' | 'permission_denied' | 'unavailable' | 'timeout';

export interface GeoError {
  code: GeoErrorCode;
  message: string;
}

/** Overall deadline (ms): no usable fix at all within this rejects `capture()`. */
export const GEO_TIMEOUT_MS = 15_000;
/** Early-accept accuracy ceiling (m): a fresh, live fix at or under this (or a tighter caller
 *  threshold) resolves `capture()` immediately. */
export const GEO_ACCEPT_ACCURACY_M = 50;
/** Once a usable fix exists, `capture()` waits at most this long (ms, from its start) for a better one. */
export const GEO_ACQUIRE_MAX_MS = 5_000;
/** Freshness window (ms, by RECEIVE time) for the shared best fix — older fixes are never
 *  instant-accepted and are replaced by any newer fix. */
export const GEO_FRESHNESS_MS = 10_000;
/** Max age (ms) of a cached device fix the platform may hand us (`maximumAge`): a position this
 *  recent arrives quickly instead of re-acquiring GPS — the big win for back-to-back captures. */
export const GEO_MAX_AGE_MS = 20_000;
/** A page hidden at least this long (ms) treats its next fix as possibly cached again (screen locked
 *  while moving). Shorter hides — the native-camera round-trip of every photo — do not. */
export const GEO_RESUME_RESET_MS = 60_000;

/** Human, actionable copy for each failure mode (pure — unit-tested). */
export function geoErrorMessage(code: GeoErrorCode): string {
  switch (code) {
    case 'unsupported':
      return 'This device or browser cannot provide a location. Open the app in Chrome with location enabled.';
    case 'permission_denied':
      return 'Location permission is blocked. Enable location for this site in your browser settings, then retry.';
    case 'unavailable':
      return 'Could not get a location fix. Move to an open area (away from tall buildings/roof) and retry.';
    case 'timeout':
      return 'Getting your location took too long. Check that GPS/location is on, then retry.';
    default:
      return 'Could not get your location. Please retry.';
  }
}

/** Map a W3C GeolocationPositionError code to our typed code (pure — unit-tested). */
export function mapPositionError(err: { code?: number } | null | undefined): GeoErrorCode {
  // 1 = PERMISSION_DENIED, 2 = POSITION_UNAVAILABLE, 3 = TIMEOUT
  switch (err?.code) {
    case 1:
      return 'permission_denied';
    case 3:
      return 'timeout';
    case 2:
    default:
      return 'unavailable';
  }
}

/**
 * Format a fix for display, e.g. `19.07600, 72.87770` (pure — unit-tested). The raw accuracy
 * is intentionally NOT shown to the field user (it's still captured + submitted in the geo data
 * and used server-side for the fence/quality checks — the rep just doesn't need the ±N m number).
 */
export function formatFix(fix: { lat: number; lng: number; accuracy?: number }): string {
  return `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)}`;
}

// ── Shared, ref-counted watcher ──────────────────────────────────────────────

interface Sample {
  fix: GeoFix;
  /** Wall-clock receive time (ms) — the ONLY basis for freshness and ordering. */
  receivedAt: number;
  /** First fix of a watch, or a one-shot nudge result: may be the device's cached position. */
  possiblyCached: boolean;
}

interface Listener {
  onFix: (s: Sample) => void;
  onError: (code: GeoErrorCode) => void;
}

const WATCH_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  maximumAge: GEO_MAX_AGE_MS,
  // No platform `timeout` on the WATCH: on a long-lived (pre-warmed) watch it would fire TIMEOUT
  // errors. `capture()` enforces GEO_TIMEOUT_MS with its own timer instead.
};

/** The one-shot nudge `capture()` may issue: same options, bounded by the overall deadline. */
const ONE_SHOT_OPTIONS: PositionOptions = { ...WATCH_OPTIONS, timeout: GEO_TIMEOUT_MS };

const shared: {
  refs: number;
  watchId: number | null;
  /** Whether the current watch has delivered its first (possibly cached) fix yet. Reset on a new
   *  watch, on page resume (visibilitychange → visible) and after a > GEO_FRESHNESS_MS gap. */
  watchDelivered: boolean;
  /** Monotonic time the last fix was received (null = none yet on this watch). Restarted at
   *  visible after a short hide, so it measures visible time only. */
  lastReceivedAt: number | null;
  /** Monotonic time the page went hidden (null = visible / unknown). */
  hiddenAt: number | null;
  /** Bumped whenever the watch is stopped — a callback from an older generation is ignored. */
  gen: number;
  best: Sample | null;
  listeners: Set<Listener>;
  /** Whether the page-visibility listener is attached (once, while anyone is subscribed). */
  visibilityAttached: boolean;
} = {
  refs: 0,
  watchId: null,
  watchDelivered: false,
  lastReceivedAt: null,
  hiddenAt: null,
  gen: 0,
  best: null,
  listeners: new Set(),
  visibilityAttached: false,
};

function hasGeolocation(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.geolocation;
}

/** Monotonic milliseconds (immune to wall-clock jumps); falls back to Date.now() if unavailable. */
function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isFresh(s: Sample | null, now = nowMs()): s is Sample {
  return s !== null && now - s.receivedAt <= GEO_FRESHNESS_MS;
}

/**
 * Page hidden → visible. A SHORT hide (< GEO_RESUME_RESET_MS — e.g. the native-camera round-trip that
 * every photo capture makes) keeps the watch's "first fix" state, and restarts the gap clock at
 * visible so hidden time never counts toward the > GEO_FRESHNESS_MS gap rule. A LONG hide (screen
 * locked while moving) means the next fix may be a cached one again.
 */
function onVisibilityChange(): void {
  if (typeof document === 'undefined') return;
  const now = nowMs();
  if (document.visibilityState === 'hidden') {
    shared.hiddenAt = now;
    return;
  }
  if (document.visibilityState !== 'visible') return;
  const hiddenFor = shared.hiddenAt === null ? 0 : now - shared.hiddenAt;
  shared.hiddenAt = null;
  if (hiddenFor >= GEO_RESUME_RESET_MS) {
    shared.watchDelivered = false;
  } else if (shared.lastReceivedAt !== null) {
    shared.lastReceivedAt = now; // count only VISIBLE time toward the gap rule
  }
}

function attachVisibility(): void {
  if (shared.visibilityAttached || typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', onVisibilityChange);
  shared.visibilityAttached = true;
}

function detachVisibility(): void {
  if (!shared.visibilityAttached || typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  shared.visibilityAttached = false;
}

/** True when `a` is a better fix than `b` (both fresh): live beats possibly-cached; then a fix WITH
 *  accuracy beats one without; then the tighter accuracy wins. Ties keep `b`. */
function isBetter(a: Sample, b: Sample): boolean {
  if (a.possiblyCached !== b.possiblyCached) return !a.possiblyCached;
  const aa = a.fix.accuracy;
  const ba = b.fix.accuracy;
  if (aa == null) return false;
  if (ba == null) return true;
  return aa < ba;
}

/** Build a sample from a platform position, or null for unusable coordinates (ignored). */
function toSample(pos: GeolocationPosition, possiblyCached: boolean): Sample | null {
  const lat = pos?.coords?.latitude;
  const lng = pos?.coords?.longitude;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const acc = pos.coords.accuracy;
  const ts = pos.timestamp;
  return {
    fix: {
      lat,
      lng,
      accuracy: Number.isFinite(acc) ? acc : undefined,
      // Passed through as reported (wall-clock receive time if missing) — never used for freshness.
      capturedAt: new Date(Number.isFinite(ts) && ts > 0 ? ts : Date.now()).toISOString(),
    },
    receivedAt: nowMs(),
    possiblyCached,
  };
}

function sharedOnSample(sample: Sample): void {
  shared.lastReceivedAt = sample.receivedAt;
  const best = shared.best;
  // Receive order + accuracy only: a stale best is replaced by any newer fix; within the window the
  // better fix (live over possibly-cached, then tighter) wins.
  if (best === null || !isFresh(best, sample.receivedAt) || isBetter(sample, best)) {
    shared.best = sample;
  }
  for (const l of [...shared.listeners]) l.onFix(sample);
}

function sharedOnError(e: { code?: number } | null | undefined): void {
  if (shared.refs === 0) return;
  const code = mapPositionError(e);
  if (code === 'permission_denied') {
    // The platform stops a denied watch — drop it so the next subscriber starts (and re-asks) afresh.
    stopWatch();
  }
  for (const l of [...shared.listeners]) l.onError(code);
}

function stopWatch(): void {
  if (shared.watchId !== null && hasGeolocation()) {
    try {
      navigator.geolocation.clearWatch(shared.watchId);
    } catch {
      /* best-effort cleanup */
    }
  }
  shared.watchId = null;
  shared.gen += 1;
}

/** Start the shared watch if someone is subscribed and none is live (e.g. after a permission denial
 *  dropped it). Returns true when a watch was started by this call. */
function startWatchIfNeeded(): boolean {
  if (shared.refs === 0 || shared.watchId !== null || !hasGeolocation()) return false;
  const gen = shared.gen;
  try {
    shared.watchDelivered = false;
    shared.lastReceivedAt = null;
    shared.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (gen !== shared.gen || shared.refs === 0) return;
        // A gap longer than the freshness window (the watch went quiet, e.g. backgrounded) means the
        // next fix may be a cached one again.
        if (shared.lastReceivedAt !== null && nowMs() - shared.lastReceivedAt > GEO_FRESHNESS_MS) {
          shared.watchDelivered = false;
        }
        // The first fix of each watch (or after resume / a gap) may be the device's cached position.
        const sample = toSample(pos, !shared.watchDelivered);
        if (sample === null) return; // non-finite lat/lng — ignore entirely
        shared.watchDelivered = true;
        sharedOnSample(sample);
      },
      (err) => {
        if (gen === shared.gen) sharedOnError(err);
      },
      WATCH_OPTIONS,
    );
    return true;
  } catch {
    shared.watchId = null;
    return false;
  }
}

/**
 * Subscribe to the shared watch (starting it if needed). Returns `[release, startedNow]` — `release`
 * is idempotent; when the last subscriber releases, the watch is cleared and the kept fix dropped.
 */
function subscribe(listener?: Listener): [() => void, boolean] {
  shared.refs += 1;
  if (listener) shared.listeners.add(listener);
  attachVisibility();
  const startedNow = startWatchIfNeeded();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (listener) shared.listeners.delete(listener);
    shared.refs = Math.max(0, shared.refs - 1);
    if (shared.refs === 0) {
      stopWatch();
      detachVisibility();
      shared.best = null;
    }
  };
  return [release, startedNow];
}

/** Test-only: reset the shared watcher between tests (never call from app code). */
export function __resetGeoWatcherForTests(): void {
  stopWatch();
  detachVisibility();
  shared.hiddenAt = null;
  shared.refs = 0;
  shared.best = null;
  shared.listeners.clear();
}

// ── Hook ─────────────────────────────────────────────────────────────────────

export interface UseGeoOptions {
  /** Start the shared high-accuracy watch while this component is mounted (capture screens only).
   *  Only takes effect once location permission is already granted. */
  prewarm?: boolean;
  /** Early-accept threshold (m). Clamped to at most {@link GEO_ACCEPT_ACCURACY_M}; pass the tenant's
   *  GPS-accuracy cap so a fix the server would reject is never instantly accepted. */
  acceptAccuracyM?: number | null;
  /** Let THIS hook's captures instant-accept a possibly-cached fix (a watch's first fix / the nudge
   *  result) like a live one. Only for screens the server does NOT geofence (nearest-first sort,
   *  ad-hoc task GPS). Never changes the shared best other subscribers see. Default false. */
  trustFirstFix?: boolean;
}

export interface UseGeoResult {
  /** The most recent successful fix, or null. */
  coords: GeoFix | null;
  /** The most recent failure, or null. */
  error: GeoError | null;
  /** True while a `capture()` is in flight. */
  loading: boolean;
  /** Get a high-accuracy fix. Resolves with the fix or rejects with a GeoError. */
  capture: () => Promise<GeoFix>;
}

/** The instant-accept threshold: omitted → 50 m; `null` (e.g. the tenant cap is still loading or could
 *  not be read) → null = NO instant accept (the 5 s best / 15 s deadline still apply); a number →
 *  min(50 m, it). */
function effectiveAcceptM(v: number | null | undefined): number | null {
  if (v === undefined) return GEO_ACCEPT_ACCURACY_M;
  if (v === null || !Number.isFinite(v) || v <= 0) return null;
  return Math.min(GEO_ACCEPT_ACCURACY_M, v);
}

export function useGeo(options: UseGeoOptions = {}): UseGeoResult {
  const prewarm = options.prewarm === true;
  const acceptM = effectiveAcceptM(options.acceptAccuracyM);
  const [coords, setCoords] = useState<GeoFix | null>(null);
  const [error, setError] = useState<GeoError | null>(null);
  const [loading, setLoading] = useState(false);

  // Unmount safety: a `capture()` holds a watch subscription + timers that can fire after the
  // component is gone. `mountedRef` gates every state write so we never setState on an
  // unmounted component (React warning), and `activeCleanupsRef` holds each in-flight
  // capture's teardown so the unmount effect can release the subscription + timers.
  const mountedRef = useRef(true);
  const activeCleanupsRef = useRef<Set<() => void>>(new Set());
  // The accept threshold read at evaluation time, so `capture` stays referentially stable.
  const acceptRef = useRef(acceptM);
  const trustFirst = options.trustFirstFix === true;
  const trustFirstRef = useRef(trustFirst);
  useEffect(() => {
    acceptRef.current = acceptM;
    trustFirstRef.current = trustFirst;
  }, [acceptM, trustFirst]);

  useEffect(() => {
    mountedRef.current = true;
    const active = activeCleanupsRef.current;
    return () => {
      mountedRef.current = false;
      // Deliberately leaves an in-flight capture() promise UNSETTLED: rejecting here would surface
      // as an error toast on whatever screen the rep navigated to next.
      for (const c of [...active]) c();
      active.clear();
    };
  }, []);

  // Pre-warm: hold a subscription to the shared watch while mounted — only once location permission
  // is already granted (or becomes granted while mounted). 'prompt' / 'denied' / no Permissions API
  // → no pre-warm, so the permission prompt stays on the camera tap.
  useEffect(() => {
    if (!prewarm) return;
    let disposed = false;
    let release: (() => void) | null = null;
    let status: PermissionStatus | null = null;
    const start = () => {
      if (!disposed && release === null) [release] = subscribe();
    };
    const onChange = () => {
      if (status?.state !== 'granted') {
        // Permission withdrawn / reset: the platform watch is dead — clear it so a later re-grant
        // really starts a live one (startWatchIfNeeded only starts when no watchId is held).
        if (release !== null) stopWatch();
        return;
      }
      // Subscribe if not yet; if already subscribed (e.g. denied → watch dropped → re-granted),
      // make sure a live watch is running again.
      if (release === null) start();
      else startWatchIfNeeded();
    };
    try {
      const perms = typeof navigator !== 'undefined' ? navigator.permissions : undefined;
      const q = perms?.query?.({ name: 'geolocation' as PermissionName });
      if (q && typeof q.then === 'function') {
        q.then(
          (s) => {
            if (disposed) return;
            status = s;
            if (s.state === 'granted') start();
            s.addEventListener?.('change', onChange);
          },
          () => {
            /* unsupported → no pre-warm */
          },
        );
      }
    } catch {
      /* Permissions API unsupported / threw → no pre-warm */
    }
    return () => {
      disposed = true;
      (status as PermissionStatus | null)?.removeEventListener?.('change', onChange);
      (release as (() => void) | null)?.();
    };
  }, [prewarm]);

  const capture = useCallback((): Promise<GeoFix> => {
    return new Promise<GeoFix>((resolve, reject) => {
      if (!hasGeolocation()) {
        const err: GeoError = { code: 'unsupported', message: geoErrorMessage('unsupported') };
        if (mountedRef.current) {
          setError(err);
          setLoading(false);
        }
        reject(err);
        return;
      }

      if (mountedRef.current) {
        setLoading(true);
        setError(null);
      }

      let settled = false;
      let active = true; // false once settled or torn down (unmount)
      let graceOver = false;
      let lastError: GeoErrorCode | null = null;
      /** The best fix RECEIVED during this capture (same ranking as the shared best, no expiry).
       *  Defensive: with a 10 s freshness window and a 5 s settle it normally equals the shared best,
       *  but it guarantees a capture that has received any fix can never fall through to a timeout. */
      let captureBest: Sample | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      let release: (() => void) | null = null;

      /** The fix to use at/after the 5 s mark: the better of the best received during this capture
       *  and a fresh (≤ 10 s) shared best. Never null once this capture has received any fix. */
      const usableSample = (): Sample | null => {
        const sharedBest = isFresh(shared.best) ? shared.best : null;
        if (captureBest && sharedBest) return isBetter(sharedBest, captureBest) ? sharedBest : captureBest;
        return captureBest ?? sharedBest;
      };
      const usable = (): GeoFix | null => usableSample()?.fix ?? null;
      /** A fresh fix tight enough to accept without waiting: LIVE only, unless this hook trusts a
       *  possibly-cached fix (unfenced screens); never when the threshold is unknown (null).
       *  Read-only — never alters the shared best. */
      const isGoodNow = (s: Sample | null): s is Sample => {
        const threshold = acceptRef.current;
        return (
          threshold !== null &&
          isFresh(s) &&
          (!s.possiblyCached || trustFirstRef.current) &&
          s.fix.accuracy != null &&
          s.fix.accuracy <= threshold
        );
      };
      const freshGood = (incoming?: Sample): GeoFix | null => {
        if (isGoodNow(shared.best)) return shared.best.fix;
        // A trusting capture may also take the incoming possibly-cached fix when the shared best is
        // a (looser) live fix that the ranking prefers.
        if (trustFirstRef.current && incoming && isGoodNow(incoming)) return incoming.fix;
        return null;
      };

      const cleanup = () => {
        active = false;
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (hardTimer !== null) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        release?.();
        release = null;
        activeCleanupsRef.current.delete(cleanup);
      };

      const settleSuccess = (fix: GeoFix) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (mountedRef.current) {
          setCoords(fix);
          setLoading(false);
        }
        resolve(fix);
      };

      const settleError = (code: GeoErrorCode) => {
        if (settled) return;
        settled = true;
        cleanup();
        const err: GeoError = { code, message: geoErrorMessage(code) };
        if (mountedRef.current) {
          setError(err);
          setLoading(false);
        }
        reject(err);
      };

      const listener: Listener = {
        onFix: (s) => {
          if (settled) return;
          if (captureBest === null || isBetter(s, captureBest)) captureBest = s;
          const good = freshGood(s);
          if (good) return settleSuccess(good);
          // Past the 5 s wait: any usable fix ends the capture.
          if (graceOver) {
            const u = usable();
            if (u) settleSuccess(u);
          }
        },
        onError: (code) => {
          if (settled) return;
          const u = usableSample();
          if (code === 'permission_denied') {
            // The watch is dead: hand up any usable fix (server geofence stays the authority),
            // else the denial is final.
            return u ? settleSuccess(u.fix) : settleError(code);
          }
          // Transient (unavailable / timeout): resolve early only with a LIVE usable fix (or a trusted
          // one on unfenced screens). A possibly-cached fix waits for the 5 s fallback; with nothing
          // usable, keep waiting until the overall deadline.
          lastError = code;
          if (u && (!u.possiblyCached || trustFirstRef.current)) settleSuccess(u.fix);
        },
      };

      // Let an unmount release this in-flight capture's subscription + timers.
      activeCleanupsRef.current.add(cleanup);
      const [rel, startedNow] = subscribe(listener);
      release = rel;

      // A good, fresh, live fix already in hand (pre-warm or a concurrent capture) → no wait at all.
      const ready = freshGood();
      if (ready) {
        settleSuccess(ready);
        return;
      }

      graceTimer = setTimeout(() => {
        graceTimer = null;
        graceOver = true;
        const u = usable();
        if (u) settleSuccess(u);
      }, GEO_ACQUIRE_MAX_MS);

      hardTimer = setTimeout(() => {
        hardTimer = null;
        const u = usable();
        if (u) settleSuccess(u);
        else settleError(lastError === 'unavailable' ? 'unavailable' : 'timeout');
      }, GEO_TIMEOUT_MS);

      // The watch was already running (pre-warm) but holds no fresh live good fix: a running watch
      // may stay silent while the device is still, so ask once for a position too. Its result is
      // possibly cached (never instant-accepted, fallback only) and is ignored if it arrives after
      // this capture ended or after the watcher was torn down (generation changed).
      if (!startedNow && shared.watchId !== null) {
        const gen = shared.gen;
        const current = () => active && !settled && gen === shared.gen && shared.refs > 0;
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              if (!current()) return;
              const sample = toSample(pos, true);
              if (sample) sharedOnSample(sample);
            },
            (err) => {
              if (current()) listener.onError(mapPositionError(err));
            },
            ONE_SHOT_OPTIONS,
          );
        } catch {
          /* the watch remains the source */
        }
      }
    });
  }, []);

  return { coords, error, loading, capture };
}
