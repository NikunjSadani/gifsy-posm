import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  geoErrorMessage,
  mapPositionError,
  formatFix,
  useGeo,
  __resetGeoWatcherForTests,
  GEO_ACCEPT_ACCURACY_M,
  GEO_ACQUIRE_MAX_MS,
  GEO_FRESHNESS_MS,
  GEO_MAX_AGE_MS,
  GEO_TIMEOUT_MS,
  GEO_RESUME_RESET_MS,
  type GeoErrorCode,
  type GeoFix,
} from '@/lib/field/geo';

describe('mapPositionError — W3C code → typed code', () => {
  it('maps PERMISSION_DENIED (1)', () => {
    expect(mapPositionError({ code: 1 })).toBe('permission_denied');
  });
  it('maps POSITION_UNAVAILABLE (2)', () => {
    expect(mapPositionError({ code: 2 })).toBe('unavailable');
  });
  it('maps TIMEOUT (3)', () => {
    expect(mapPositionError({ code: 3 })).toBe('timeout');
  });
  it('falls back to unavailable for unknown/missing code', () => {
    expect(mapPositionError({ code: 99 })).toBe('unavailable');
    expect(mapPositionError(null)).toBe('unavailable');
    expect(mapPositionError(undefined)).toBe('unavailable');
  });
});

describe('geoErrorMessage — every code has honest, non-empty copy', () => {
  const codes: GeoErrorCode[] = ['unsupported', 'permission_denied', 'unavailable', 'timeout'];
  it('returns a non-empty message for each code', () => {
    for (const c of codes) {
      expect(geoErrorMessage(c).length).toBeGreaterThan(0);
    }
  });
  it('makes no "verified"/"real"/anti-spoof claim', () => {
    for (const c of codes) {
      expect(geoErrorMessage(c).toLowerCase()).not.toMatch(/verified|spoof|mock|genuine/);
    }
  });
});

describe('formatFix — display of a GPS fix', () => {
  it('shows lat/lng only — accuracy is NOT displayed to the field user', () => {
    expect(formatFix({ lat: 19.076, lng: 72.8777, accuracy: 12.4 })).toBe('19.07600, 72.87770');
  });
  it('shows lat/lng when accuracy is absent', () => {
    expect(formatFix({ lat: 19.076, lng: 72.8777 })).toBe('19.07600, 72.87770');
  });
  it('shows lat/lng when accuracy is non-finite', () => {
    expect(formatFix({ lat: 1, lng: 2, accuracy: NaN })).toBe('1.00000, 2.00000');
  });
});

/** Fake the monotonic clock (`performance.now`) too — geo ages fixes by it, not by Date. */
const FAKE_TIMERS = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as const,
} as unknown as Parameters<typeof vi.useFakeTimers>[0];

/** Flip the page visibility (camera intent / screen lock) and fire `visibilitychange`. */
function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

type Coords = { latitude: number; longitude: number; accuracy?: number };
type PermState = 'granted' | 'prompt' | 'denied';

/**
 * Harness: a controllable `navigator.geolocation` (watchPosition + one-shot getCurrentPosition) and
 * `navigator.permissions` so a test can emit fixes / errors on demand and observe teardown.
 * A fix's `timestamp` defaults to "now" (the fake clock); pass an older one to model a cached fix.
 */
function installGeoMock(opts: { permission?: PermState | 'unsupported' | 'throws' } = {}) {
  let successCb: ((pos: unknown) => void) | null = null;
  let errorCb: ((err: unknown) => void) | null = null;
  let gcpSuccess: ((pos: unknown) => void) | null = null;
  let gcpError: ((err: unknown) => void) | null = null;
  const clearWatch = vi.fn();
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const watchPosition = vi.fn((s: (pos: unknown) => void, e: (err: unknown) => void, _opts?: PositionOptions) => {
    successCb = s;
    errorCb = e;
    return 123;
  });
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const getCurrentPosition = vi.fn((s: (pos: unknown) => void, e: (err: unknown) => void, _opts?: PositionOptions) => {
    gcpSuccess = s;
    gcpError = e;
  });

  Object.defineProperty(globalThis.navigator, 'geolocation', {
    value: { watchPosition, clearWatch, getCurrentPosition },
    configurable: true,
    writable: true,
  });

  // Permissions API — a live PermissionStatus-like object whose state the test can flip.
  const listeners = new Set<() => void>();
  const status = {
    state: (opts.permission ?? 'granted') as PermState,
    addEventListener: vi.fn((_t: string, fn: () => void) => listeners.add(fn)),
    removeEventListener: vi.fn((_t: string, fn: () => void) => listeners.delete(fn)),
  };
  const query =
    opts.permission === 'throws'
      ? vi.fn(() => {
          throw new Error('not supported');
        })
      : vi.fn(() => Promise.resolve(status));
  Object.defineProperty(globalThis.navigator, 'permissions', {
    value: opts.permission === 'unsupported' ? undefined : { query },
    configurable: true,
    writable: true,
  });

  return {
    watchPosition,
    clearWatch,
    getCurrentPosition,
    status,
    listeners,
    setPermission: (s: PermState) => {
      status.state = s;
      for (const fn of [...listeners]) fn();
    },
    emitPos: (coords: Coords, timestamp = Date.now()) => successCb?.({ coords, timestamp }),
    emitErr: (code: number) => errorCb?.({ code }),
    /** Answer the last one-shot getCurrentPosition request. */
    answerGcp: (coords: Coords, timestamp = Date.now()) => gcpSuccess?.({ coords, timestamp }),
    failGcp: (code: number) => gcpError?.({ code }),
  };
}

/** Track a promise's settlement synchronously-inspectably. */
function track<T>(p: Promise<T>) {
  const state: { status: 'pending' | 'resolved' | 'rejected'; value?: T; reason?: unknown } = { status: 'pending' };
  p.then(
    (v) => {
      state.status = 'resolved';
      state.value = v;
    },
    (r) => {
      state.status = 'rejected';
      state.reason = r;
    },
  );
  return state;
}

/** Flush resolved-promise callbacks under fake timers. */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

describe('useGeo — constants', () => {
  it('uses the owner-approved thresholds', () => {
    expect(GEO_ACCEPT_ACCURACY_M).toBe(50);
    expect(GEO_ACQUIRE_MAX_MS).toBe(5_000);
    expect(GEO_FRESHNESS_MS).toBe(10_000);
    expect(GEO_TIMEOUT_MS).toBe(15_000);
    expect(GEO_MAX_AGE_MS).toBe(20_000);
  });
});

describe('useGeo().capture — sampling robustness (audit #5 / #7)', () => {
  let geo: ReturnType<typeof installGeoMock>;

  beforeEach(() => {
    vi.useFakeTimers(FAKE_TIMERS);
    __resetGeoWatcherForTests();
    geo = installGeoMock();
  });

  afterEach(() => {
    __resetGeoWatcherForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('watches with high accuracy + the 20 s cached-fix reuse', () => {
    const { result } = renderHook(() => useGeo());
    act(() => {
      void result.current.capture().catch(() => {});
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    expect(geo.watchPosition.mock.calls[0][2]).toMatchObject({
      enableHighAccuracy: true,
      maximumAge: GEO_MAX_AGE_MS,
    });
  });

  it('a transient error AFTER a LIVE fix resolves with that fix at once (does not reject) — audit #5', async () => {
    const { result } = renderHook(() => useGeo());

    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });

    // First fix (possibly cached), then a live 80 m fix (looser than 50 m) → capture keeps waiting.
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 120 });
      geo.emitPos({ latitude: 19.076, longitude: 72.8777, accuracy: 80 });
    });
    // Transient POSITION_UNAVAILABLE under flaky signal — must hand up the live 80 m fix, not reject.
    act(() => {
      geo.emitErr(2);
    });

    await expect(p).resolves.toMatchObject({ lat: 19.076, lng: 72.8777, accuracy: 80 });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
  });

  it('a transient error with only a POSSIBLY-CACHED fix does NOT submit it at once — the 5 s fallback does (audit4 #1)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 10 }); // first of the watch (previous outlet?)
      geo.emitErr(2);
      geo.emitErr(3);
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2 });
  });

  it('trustFirstFix: a transient error with a possibly-cached fix resolves at once (unfenced)', async () => {
    const { result } = renderHook(() => useGeo({ trustFirstFix: true }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 120 }); // loose, so not instant-accepted
      geo.emitErr(2);
    });
    await expect(p).resolves.toMatchObject({ lat: 2 });
  });

  it('PERMISSION_DENIED with a possibly-cached usable fix still resolves with it (the watch is dead)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 120 });
      geo.emitErr(1);
    });
    await expect(p).resolves.toMatchObject({ lat: 2 });
  });

  it('acceptAccuracyM null (tenant policy unknown) → never instant, still resolves at 5 s (audit4 #3)', async () => {
    const { result } = renderHook(() => useGeo({ acceptAccuracyM: null }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 3 }); // live and very good
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 3 });
  });

  it('acceptAccuracyM 10 (tenant cap below 20 m) → a live 15 m fix is NOT instant', async () => {
    const { result } = renderHook(() => useGeo({ acceptAccuracyM: 10 }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 15 });
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 8 });
    });
    await expect(p).resolves.toMatchObject({ lat: 3 });
  });

  it('a backwards wall-clock jump does not keep an old best fresh (monotonic ages, audit4 #4)', async () => {
    __resetGeoWatcherForTests();
    const g = installGeoMock();
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      g.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      g.emitPos({ latitude: 5, longitude: 5, accuracy: 5 }); // live, precise
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    vi.setSystemTime(Date.now() - 60_000); // the phone's wall clock jumps back a minute
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
  });

  it('permission denied with NO prior fix rejects immediately', async () => {
    const { result } = renderHook(() => useGeo());

    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitErr(1); // PERMISSION_DENIED
    });

    await expect(p).rejects.toMatchObject({ code: 'permission_denied' });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
  });

  it('a NON-permission error with no fix does NOT reject early; a fix at 3 s resolves (audit #3)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitErr(2); // POSITION_UNAVAILABLE
      geo.emitErr(3); // TIMEOUT
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(3_000);
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 60 }); // first of the watch: possibly cached
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 30 }); // live, good
    });
    await expect(p).resolves.toMatchObject({ lat: 3 });
  });

  it('only unavailable errors and no fix until 15 s → rejects with `unavailable` (honest copy)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitErr(2);
    });
    act(() => {
      vi.advanceTimersByTime(GEO_TIMEOUT_MS);
    });
    await expect(p).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('capture without prewarm: a LIVE ≤50 m fix resolves at once and the watch is stopped afterwards', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitPos({ latitude: 9, longitude: 9, accuracy: 70 }); // first of the watch: possibly cached
      geo.emitPos({ latitude: 1, longitude: 2, accuracy: 45 }); // live
    });
    await expect(p).resolves.toMatchObject({ accuracy: 45 });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current.coords).toMatchObject({ accuracy: 45 });
    expect(result.current.loading).toBe(false);
  });

  it('acceptAccuracyM tightens the instant accept (e.g. tenant cap 30 m): a 45 m fix waits for 5 s', async () => {
    const { result } = renderHook(() => useGeo({ acceptAccuracyM: 30 }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 45 });
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 25 });
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 25 });
  });

  it('acceptAccuracyM can never LOOSEN the accept above 50 m', async () => {
    const { result } = renderHook(() => useGeo({ acceptAccuracyM: 500 }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 80 });
    });
    await flush();
    expect(s.status).toBe('pending');
  });

  it('loose fixes only → resolves at 5 s with the BEST (tightest) fix seen', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 120 });
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 });
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 90 });
    });
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS - 1);
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 70 });
  });

  it('a first fix arriving AFTER 5 s (any accuracy) resolves at once', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      vi.advanceTimersByTime(8_000);
    });
    act(() => {
      geo.emitPos({ latitude: 5, longitude: 6, accuracy: 300 });
    });
    await expect(p).resolves.toMatchObject({ lat: 5, accuracy: 300 });
  });

  it('no fix at all → still waits the full 15 s, then rejects with timeout', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      vi.advanceTimersByTime(GEO_TIMEOUT_MS - 1);
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await expect(p).rejects.toMatchObject({ code: 'timeout' });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    expect(result.current.error?.code).toBe('timeout');
  });

  it('a device-CACHED fix (old position timestamp) is not early-accepted; a newer looser fix replaces it (audit #1)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    // First callback: a precise fix the device cached 15 s ago (e.g. at the PREVIOUS outlet).
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 10 }, Date.now() - 15_000);
    });
    await flush();
    expect(s.status).toBe('pending');
    // A fresh, looser fix at the current outlet supersedes it as best.
    act(() => {
      geo.emitPos({ latitude: 9, longitude: 9, accuracy: 80 });
    });
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 9, accuracy: 80 });
  });

  // ── Clock-independent freshness (audit3): pos.timestamp is never used for freshness/ordering ──
  for (const skewMs of [-30_000, 30_000, -600_000, 600_000]) {
    const label = `${skewMs < 0 ? 'behind' : 'ahead'} by ${Math.abs(skewMs) / 1000} s`;

    it(`phone clock ${label}: a good LIVE second fix is accepted at once`, async () => {
      const { result } = renderHook(() => useGeo());
      let p!: Promise<GeoFix>;
      act(() => {
        p = result.current.capture();
      });
      const s = track(p);
      act(() => {
        geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 }, Date.now() + skewMs); // first: possibly cached
        geo.emitPos({ latitude: 6, longitude: 6, accuracy: 15 }, Date.now() + skewMs); // live, good
      });
      await flush();
      expect(s.status).toBe('resolved');
      expect(s.value).toMatchObject({ lat: 6, accuracy: 15 });
    });

    it(`phone clock ${label}: loose fixes only → best at 5 s, never a 15 s timeout`, async () => {
      const { result } = renderHook(() => useGeo());
      let p!: Promise<GeoFix>;
      act(() => {
        p = result.current.capture();
      });
      act(() => {
        geo.emitPos({ latitude: 1, longitude: 1, accuracy: 90 }, Date.now() + skewMs);
        vi.advanceTimersByTime(2_000);
        geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 }, Date.now() + skewMs);
      });
      act(() => {
        vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS - 2_000);
      });
      await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 70 });
    });

    it(`phone clock ${label}: fixes keep arriving while the best ages → still resolves at 5 s`, async () => {
      const { result } = renderHook(() => useGeo());
      let p!: Promise<GeoFix>;
      act(() => {
        p = result.current.capture();
      });
      act(() => {
        for (let i = 0; i < 5; i++) {
          geo.emitPos({ latitude: i, longitude: i, accuracy: 120 - i }, Date.now() + skewMs);
          vi.advanceTimersByTime(1_000);
        }
      });
      await expect(p).resolves.toMatchObject({ accuracy: 116 });
    });

    it(`phone clock ${label}: a pre-warmed good live fix is accepted at capture`, async () => {
      __resetGeoWatcherForTests();
      const g = installGeoMock();
      const { result } = renderHook(() => useGeo({ prewarm: true }));
      await flush();
      act(() => {
        g.emitPos({ latitude: 1, longitude: 1, accuracy: 80 }, Date.now() + skewMs); // first: possibly cached
        vi.advanceTimersByTime(1_000);
        g.emitPos({ latitude: 7, longitude: 7, accuracy: 25 }, Date.now() + skewMs); // live
        vi.advanceTimersByTime(2_000);
      });
      let p!: Promise<GeoFix>;
      act(() => {
        p = result.current.capture();
      });
      const s = track(p);
      await flush();
      expect(s.status).toBe('resolved');
      expect(s.value).toMatchObject({ lat: 7 });
    });
  }

  it('the FIRST fix of a watch (good accuracy, arriving after 3 s) is NOT instant — used at 5 s if it is the only one', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      vi.advanceTimersByTime(3_000);
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 5 });
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS - 3_000);
    });
    await expect(p).resolves.toMatchObject({ lat: 4, accuracy: 5 });
  });

  it('trustFirstFix (unfenced screens): a good FIRST fix of the watch is accepted at once', async () => {
    const { result } = renderHook(() => useGeo({ trustFirstFix: true }));
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 15 });
    });
    await flush();
    expect(s.status).toBe('resolved');
    expect(s.value).toMatchObject({ lat: 4, accuracy: 15 });
  });

  it('trustFirstFix on one capture does NOT let a concurrent fenced capture accept that first fix', async () => {
    const trusted = renderHook(() => useGeo({ trustFirstFix: true }));
    const fenced = renderHook(() => useGeo());
    let pt!: Promise<GeoFix>;
    let pf!: Promise<GeoFix>;
    act(() => {
      pt = trusted.result.current.capture();
      pf = fenced.result.current.capture();
    });
    const st = track(pt);
    const sf = track(pf);
    act(() => {
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 15 }); // first of the shared watch
    });
    await flush();
    expect(st.status).toBe('resolved');
    expect(sf.status).toBe('pending');
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    act(() => {
      geo.emitPos({ latitude: 5, longitude: 5, accuracy: 20 }); // live
    });
    await expect(pf).resolves.toMatchObject({ lat: 5 });
  });

  it('trustFirstFix: a good fresh possibly-cached fix already in hand is accepted at capture start', async () => {
    __resetGeoWatcherForTests();
    const g = installGeoMock();
    const warm = renderHook(() => useGeo({ prewarm: true }));
    const trusted = renderHook(() => useGeo({ trustFirstFix: true }));
    await flush();
    act(() => {
      g.emitPos({ latitude: 8, longitude: 8, accuracy: 12 }); // first of the watch only
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = trusted.result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('resolved');
    expect(s.value).toMatchObject({ lat: 8 });
    // The fenced (pre-warm) screen still would not accept it at once.
    let pw!: Promise<GeoFix>;
    act(() => {
      pw = warm.result.current.capture();
    });
    const sw = track(pw);
    await flush();
    expect(sw.status).toBe('pending');
  });

  it('a live fix is preferred over the possibly-cached first fix, even if looser', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 5 }); // possibly cached (previous outlet?)
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 90 }); // live
    });
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 90 });
  });

  it('a callback with non-finite lat/lng is ignored entirely (does not count as the first fix either)', async () => {
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: NaN, longitude: 72, accuracy: 5 });
      geo.emitPos({ latitude: 19, longitude: Infinity, accuracy: 5 });
    });
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: NaN }); // first real fix; NaN accuracy → undefined
    });
    await expect(p).resolves.toEqual(expect.objectContaining({ lat: 3, lng: 3, accuracy: undefined }));
  });

  it('a pre-warm fix received >10 s ago (by receive time) is not instant-accepted', async () => {
    __resetGeoWatcherForTests();
    const g = installGeoMock();
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      g.emitPos({ latitude: 6, longitude: 6, accuracy: 80 });
      g.emitPos({ latitude: 7, longitude: 7, accuracy: 25 });
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
  });

  it('a stale (>10 s) pre-warm best is NOT submitted while fresh capture fixes exist', async () => {
    __resetGeoWatcherForTests();
    const g = installGeoMock();
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      g.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      g.emitPos({ latitude: 5, longitude: 5, accuracy: 5 }); // precise, live — then the rep walks
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      g.emitPos({ latitude: 9, longitude: 9, accuracy: 90 });
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 9, accuracy: 90 });
  });

  it('unmount while a capture is in flight tears down the watch + timers and does not setState — audit #7', async () => {
    const { result, unmount } = renderHook(() => useGeo());

    act(() => {
      result.current.capture();
    });

    // A loose fix (>50 m) keeps the capture waiting (pending 5 s + 15 s timers).
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 2, accuracy: 80 });
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Unmount mid-capture: the in-flight watch + timers must be cleaned up.
    unmount();

    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    expect(vi.getTimerCount()).toBe(0);

    // A late platform callback after unmount must not trigger a setState-after-unmount warning.
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 2, accuracy: 10 });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("can't perform a React state update"),
    );

    errorSpy.mockRestore();
  });
});

describe('useGeo({ prewarm }) — shared ref-counted watch', () => {
  let geo: ReturnType<typeof installGeoMock>;

  beforeEach(() => {
    vi.useFakeTimers(FAKE_TIMERS);
    __resetGeoWatcherForTests();
    geo = installGeoMock();
  });

  afterEach(() => {
    __resetGeoWatcherForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts the watch on mount (pre-warm) when location permission is already granted', async () => {
    renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
  });

  it('useGeo() with no args does NOT pre-warm', async () => {
    renderHook(() => useGeo());
    await flush();
    expect(geo.watchPosition).not.toHaveBeenCalled();
  });

  it('two pre-warm subscribers share ONE watch; clearWatch only after both unmount', async () => {
    const a = renderHook(() => useGeo({ prewarm: true }));
    const b = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    a.unmount();
    expect(geo.clearWatch).not.toHaveBeenCalled();
    b.unmount();
    expect(geo.clearWatch).toHaveBeenCalledTimes(1);
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
  });

  it('pre-warmed fresh live ≤50 m fix → capture resolves immediately (no wait, no extra watch)', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 19, longitude: 72, accuracy: 60 }); // first of the watch: possibly cached
      geo.emitPos({ latitude: 19.1, longitude: 72.9, accuracy: 30 }); // live
    });
    act(() => {
      vi.advanceTimersByTime(3_000); // the rep fills in dimensions; fix is 3 s old (still fresh)
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('resolved');
    expect(s.value).toMatchObject({ lat: 19.1, accuracy: 30 });
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // The capture released only its own subscription — the pre-warm watch keeps running.
    expect(geo.clearWatch).not.toHaveBeenCalled();
  });

  it('a STALE (>10 s) good fix is NOT early-accepted; a fresh fix is used instead', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 10 });
    });
    act(() => {
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
    // The running watch may be silent while the device is still → capture asks once for a position.
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(geo.getCurrentPosition.mock.calls[0][2]).toMatchObject({
      enableHighAccuracy: true,
      maximumAge: GEO_MAX_AGE_MS,
      timeout: GEO_TIMEOUT_MS,
    });
    // The nudge result is possibly cached → never instant-accepted, even at 5 m; used at the 5 s mark.
    act(() => {
      geo.answerGcp({ latitude: 2, longitude: 2, accuracy: 5 });
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 5 });
  });

  it('a one-shot result arriving AFTER its capture settled / the watcher was torn down is ignored (audit #4)', async () => {
    const first = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 10 });
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    act(() => {
      void first.result.current.capture().catch(() => {});
    });
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    first.unmount(); // screen closed: the watcher is torn down
    // Next screen pre-warms afresh.
    const second = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    // The OLD one-shot answers late with a precise fix from the previous screen — must be ignored.
    act(() => {
      geo.answerGcp({ latitude: 50, longitude: 50, accuracy: 5 });
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = second.result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 6, longitude: 6, accuracy: 70 }); // first of the new watch
      geo.emitPos({ latitude: 7, longitude: 7, accuracy: 20 }); // live
    });
    await expect(p).resolves.toMatchObject({ lat: 7 });
  });

  it('a stale good fix + only a looser fresh fix → resolves at 5 s with the fresh one (recency rule)', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 8 });
    });
    act(() => {
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1);
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    // A newer, looser fix replaces the aged-out precise one (the rep may have walked).
    act(() => {
      geo.emitPos({ latitude: 9, longitude: 9, accuracy: 90 });
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 9, accuracy: 90 });
  });

  it('within the freshness window the tighter fix is kept over a newer looser one', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 70 });
      vi.advanceTimersByTime(1_000);
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 60 });
      vi.advanceTimersByTime(1_000);
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 95 });
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2, accuracy: 60 });
  });

  it('permission denied with no fix → rejects immediately; the next capture starts a new watch', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    act(() => {
      geo.emitErr(1);
    });
    await expect(p).rejects.toMatchObject({ code: 'permission_denied' });
    // The denied watch is dropped so a later capture starts (and re-asks) afresh.
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    act(() => {
      void result.current.capture().catch(() => {});
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
  });

  it('transient error with only a pre-warmed POSSIBLY-CACHED fix → not at once; it is the 5 s fallback', async () => {
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 85 }); // first of the watch
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitErr(2);
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 4, accuracy: 85 });
  });

  it('one unavailable error with two concurrent captures, then a fix at 3 s → BOTH resolve (audit #3)', async () => {
    const a = renderHook(() => useGeo({ prewarm: true }));
    const b = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    let pa!: Promise<GeoFix>;
    let pb!: Promise<GeoFix>;
    act(() => {
      pa = a.result.current.capture();
      pb = b.result.current.capture();
    });
    const sa = track(pa);
    const sb = track(pb);
    act(() => {
      geo.emitErr(2);
    });
    await flush();
    expect(sa.status).toBe('pending');
    expect(sb.status).toBe('pending');
    act(() => {
      vi.advanceTimersByTime(3_000);
      geo.emitPos({ latitude: 0, longitude: 0, accuracy: 70 }); // first of the watch
      geo.emitPos({ latitude: 8, longitude: 8, accuracy: 25 }); // live
    });
    await expect(pa).resolves.toMatchObject({ lat: 8 });
    await expect(pb).resolves.toMatchObject({ lat: 8 });
  });

  it('two overlapping captures (two cards) both resolve from the shared watch', async () => {
    const a = renderHook(() => useGeo({ prewarm: true }));
    const b = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    let pa!: Promise<GeoFix>;
    let pb!: Promise<GeoFix>;
    act(() => {
      pa = a.result.current.capture();
      pb = b.result.current.capture();
    });
    act(() => {
      geo.emitPos({ latitude: 0, longitude: 0, accuracy: 70 }); // first of the watch
      geo.emitPos({ latitude: 7, longitude: 7, accuracy: 20 }); // live
    });
    await expect(pa).resolves.toMatchObject({ lat: 7 });
    await expect(pb).resolves.toMatchObject({ lat: 7 });
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    expect(a.result.current.coords).toMatchObject({ lat: 7 });
    expect(b.result.current.coords).toMatchObject({ lat: 7 });
    a.unmount();
    b.unmount();
    expect(geo.clearWatch).toHaveBeenCalledTimes(1);
  });

  it('unmount mid-capture (pre-warmed) → watch cleared, timers cleared, no setState warning', async () => {
    const { result, unmount } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      void result.current.capture().catch(() => {});
    });
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 2, accuracy: 200 });
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    unmount();
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 2, accuracy: 5 });
      vi.advanceTimersByTime(GEO_TIMEOUT_MS);
    });
    await flush();
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("can't perform a React state update"));
    errorSpy.mockRestore();
  });

  it('the kept fix is dropped when the last subscriber leaves (no cross-screen reuse)', async () => {
    const first = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 10 });
    });
    first.unmount();
    const { result } = renderHook(() => useGeo());
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 15 }); // first fix of the new watch → fallback
      vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    });
    await expect(p).resolves.toMatchObject({ lat: 2 });
  });
});

describe('useGeo({ prewarm }) — only when location permission is already granted (audit #5)', () => {
  beforeEach(() => {
    vi.useFakeTimers(FAKE_TIMERS);
    __resetGeoWatcherForTests();
  });

  afterEach(() => {
    __resetGeoWatcherForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  for (const permission of ['prompt', 'denied', 'unsupported', 'throws'] as const) {
    it(`permission "${permission}" → NO pre-warm (the prompt stays on the camera tap)`, async () => {
      const geo = installGeoMock({ permission });
      renderHook(() => useGeo({ prewarm: true }));
      await flush();
      expect(geo.watchPosition).not.toHaveBeenCalled();
    });
  }

  it('permission flips to granted while mounted → pre-warm starts; listener removed on unmount', async () => {
    const geo = installGeoMock({ permission: 'prompt' });
    const { unmount } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(geo.watchPosition).not.toHaveBeenCalled();
    act(() => {
      geo.setPermission('granted');
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    unmount();
    expect(geo.listeners.size).toBe(0);
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
  });

  it('permission denied (watch dropped) then re-granted while mounted → the pre-warm watch restarts (audit2 #4)', async () => {
    const geo = installGeoMock({ permission: 'granted' });
    renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    act(() => {
      geo.setPermission('denied');
      geo.emitErr(1); // the platform kills the watch
    });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    act(() => {
      geo.setPermission('granted');
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
  });

  it('permission changes to denied/prompt → the (dead) watch is cleared; re-grant starts a live one (audit4 #5)', async () => {
    const geo = installGeoMock({ permission: 'granted' });
    renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    act(() => {
      geo.setPermission('prompt'); // no platform error delivered
    });
    expect(geo.clearWatch).toHaveBeenCalledWith(123);
    act(() => {
      geo.setPermission('granted');
    });
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
  });

  for (const hiddenMs of [8_000, 45_000]) {
    it(`native-camera round-trip (hidden ${hiddenMs / 1000} s) does NOT reset the first-fix rule — the next live fix is instant`, async () => {
      const geo = installGeoMock({ permission: 'granted' });
      const { result } = renderHook(() => useGeo({ prewarm: true }));
      await flush();
      act(() => {
        geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 }); // first
        geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 }); // live
      });
      setVisibility('hidden'); // camera app opens
      act(() => {
        vi.advanceTimersByTime(hiddenMs);
      });
      setVisibility('visible'); // back with the photo
      let p!: Promise<GeoFix>;
      act(() => {
        p = result.current.capture();
      });
      act(() => {
        geo.emitPos({ latitude: 3, longitude: 3, accuracy: 12 }); // the last-known / next callback on resume
      });
      const s = track(p);
      await flush();
      expect(s.status).toBe('resolved');
      expect(s.value).toMatchObject({ lat: 3, accuracy: 12 });
    });
  }

  it(`a long hide (≥ ${GEO_RESUME_RESET_MS / 1000} s, e.g. screen locked while moving) makes the next fix "possibly cached" again`, async () => {
    expect(GEO_RESUME_RESET_MS).toBe(60_000);
    const geo = installGeoMock({ permission: 'granted' });
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 }); // first
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 }); // live
    });
    setVisibility('hidden');
    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    setVisibility('visible');
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 10 }); // first after resume → possibly cached
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 12 }); // live
    });
    await expect(p).resolves.toMatchObject({ lat: 4 });
  });

  it('a VISIBLE gap > 10 s since the last fix makes the next fix "possibly cached" again (audit4 #2)', async () => {
    const geo = installGeoMock({ permission: 'granted' });
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 });
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 1); // the watch went silent (e.g. backgrounded)
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 10 });
    });
    await flush();
    expect(s.status).toBe('pending');
    act(() => {
      geo.emitPos({ latitude: 4, longitude: 4, accuracy: 12 });
    });
    await expect(p).resolves.toMatchObject({ lat: 4 });
  });

  it('a short hide restarts the gap clock at visible — a later > 10 s VISIBLE gap still resets', async () => {
    const geo = installGeoMock({ permission: 'granted' });
    const { result } = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    act(() => {
      geo.emitPos({ latitude: 1, longitude: 1, accuracy: 60 });
      geo.emitPos({ latitude: 2, longitude: 2, accuracy: 70 });
    });
    setVisibility('hidden');
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    setVisibility('visible');
    act(() => {
      vi.advanceTimersByTime(GEO_FRESHNESS_MS + 2_000); // 12 s visible with no fixes
    });
    let p!: Promise<GeoFix>;
    act(() => {
      p = result.current.capture();
    });
    const s = track(p);
    act(() => {
      geo.emitPos({ latitude: 3, longitude: 3, accuracy: 10 });
    });
    await flush();
    expect(s.status).toBe('pending');
  });

  it('the visibility listener is registered once while active and removed on teardown', async () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    installGeoMock({ permission: 'granted' });
    const a = renderHook(() => useGeo({ prewarm: true }));
    const b = renderHook(() => useGeo({ prewarm: true }));
    await flush();
    expect(add.mock.calls.filter((c) => c[0] === 'visibilitychange')).toHaveLength(1);
    a.unmount();
    expect(remove.mock.calls.filter((c) => c[0] === 'visibilitychange')).toHaveLength(0);
    b.unmount();
    expect(remove.mock.calls.filter((c) => c[0] === 'visibilitychange')).toHaveLength(1);
  });

  it('unmount before the permission query resolves → no watch is ever started', async () => {
    const geo = installGeoMock({ permission: 'granted' });
    const { unmount } = renderHook(() => useGeo({ prewarm: true }));
    unmount();
    await flush();
    expect(geo.watchPosition).not.toHaveBeenCalled();
    expect(geo.listeners.size).toBe(0);
  });
});
