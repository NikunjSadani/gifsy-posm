import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

// The Nearby map loads ONE server-side nearby query per (location, radius) — never a fleet drain —
// and all three tabs filter that single payload. Pins: request count per load/tab, the debounce,
// the stale-response guard, the capped note, the radius chips, the friendly error path, and the
// device-location states.

// The Leaflet map can't run in jsdom, so the dynamic import is replaced by a stub that RECORDS the
// props the page hands it (ring centre / radius / fit trigger / user-move callback). What these tests
// pin is the page's own logic producing those props — nothing of that is mocked.
type MapProps = {
  userLocation: { lat: number; lng: number } | null;
  ringCenter: { lat: number; lng: number } | null;
  radiusMeters: number;
  recenterKey: number;
  onUserMove: () => void;
  onSelect: (s: unknown) => void;
};
type SheetProps = { site: { id: string } | null; action?: { label: string; href: string } };
const { mapProps, sheetProps } = vi.hoisted(() => ({
  mapProps: { current: null as null | MapProps },
  sheetProps: { current: null as null | SheetProps },
}));
vi.mock('next/dynamic', () => ({
  default: () => (props: MapProps) => {
    mapProps.current = props;
    return <div data-testid="map" />;
  },
}));
// The sheet itself is unit-tested in components/field/__tests__/site-sheet.test.tsx; here we only
// record which site + primary action the page hands it.
vi.mock('@/components/field/site-sheet', () => ({
  SiteSheet: (props: SheetProps) => {
    sheetProps.current = props;
    return null;
  },
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { fetchNearbyMock, fetchAllSitesMock, fetchAllMyReccesMock, signals } = vi.hoisted(() => ({
  fetchNearbyMock: vi.fn(),
  fetchAllSitesMock: vi.fn(),
  fetchAllMyReccesMock: vi.fn(),
  signals: [] as (AbortSignal | undefined)[],
}));
vi.mock('@/lib/field/sites', async (orig) => ({
  ...(await orig<typeof import('@/lib/field/sites')>()),
  fetchNearbySites: (at: unknown, r: unknown, opts?: { signal?: AbortSignal }) => {
    signals.push(opts?.signal);
    return fetchNearbyMock(at, r);
  },
  fetchAllSites: (q: unknown) => fetchAllSitesMock(q),
}));
vi.mock('@/lib/field/recce-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/field/recce-api')>()),
  fetchAllMyRecces: () => fetchAllMyReccesMock(),
}));

import NearbyPage from '../page';

const DEBOUNCE = 400;

type GeoCb = { ok: PositionCallback; err: PositionErrorCallback };
let pending: GeoCb[] = [];
let watchers: PositionCallback[] = [];
let watchErrs: PositionErrorCallback[] = [];
const realGeo = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
function setGeolocation(value: unknown) {
  Object.defineProperty(navigator, 'geolocation', { value, configurable: true });
}

function nearbySite(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, code: id, name: id, phone: null, lat: '19.0', lng: '72.8', town: null, rsCode: null, rsName: null,
    beatName: null, pincode: null, vendorId: 'v1', asmUserId: null, gsbAllowed: false, status: 'ACTIVE',
    distanceMeters: 10, recceToDo: false, readyToInstall: false, stage: 'RECCE_PENDING', ...extra,
  };
}
const okResult = (sites: unknown[], extra: Record<string, unknown> = {}) => ({
  success: true,
  data: { sites, total: sites.length, truncated: false, radiusKm: 2, limit: 500, ...extra },
});
const pos = (lat: number, lng: number, accuracy = 10) =>
  ({ coords: { latitude: lat, longitude: lng, accuracy } }) as GeolocationPosition;
const geoErr = (code: number) => ({ code, message: '' }) as GeolocationPositionError;
const PERMISSION_DENIED = 1;
const TIMEOUT = 3;
/** Geolocation with BOTH a one-shot fix and a watch (the real mount path). */
function withWatch() {
  setGeolocation({
    getCurrentPosition: (ok: PositionCallback, err: PositionErrorCallback) => pending.push({ ok, err }),
    watchPosition: (ok: PositionCallback, err: PositionErrorCallback) => { watchers.push(ok); watchErrs.push(err); return 1; },
    clearWatch: () => {},
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  watchers = [];
  watchErrs = [];
  signals.length = 0;
  mapProps.current = null;
  setGeolocation({
    getCurrentPosition: (ok: PositionCallback, err: PositionErrorCallback) => pending.push({ ok, err }),
  });
  try { window.localStorage.clear(); } catch { /* ignore */ }
  fetchNearbyMock.mockReset().mockResolvedValue(okResult([]));
  fetchAllSitesMock.mockReset();
  fetchAllMyReccesMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (realGeo) Object.defineProperty(navigator, 'geolocation', realGeo);
  else delete (navigator as unknown as Record<string, unknown>).geolocation;
});

const locateButton = () => screen.getByRole('button', { name: 'Center on my location' });
const isSpinning = () => !!locateButton().querySelector('.animate-spin');

async function mount() {
  await act(async () => {
    render(<NearbyPage />);
  });
}
/** Resolve the pending fix `i` and let the debounce elapse + the request resolve. */
async function fix(i: number, lat = 19, lng = 72.8) {
  act(() => pending[i].ok(pos(lat, lng)));
  await act(async () => {
    vi.advanceTimersByTime(DEBOUNCE);
  });
}

describe('Nearby — one nearby request feeds every tab', () => {
  it('first fix → exactly ONE nearby request (default 2 km); tab switches make NO more requests; never drains the fleet', async () => {
    fetchNearbyMock.mockResolvedValue(okResult([
      nearbySite('a', { recceToDo: true }),
      nearbySite('b', { readyToInstall: true }),
      nearbySite('c'),
    ]));
    await mount();
    expect(fetchNearbyMock).not.toHaveBeenCalled(); // no location yet → no request
    await fix(0);
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(fetchNearbyMock).toHaveBeenCalledWith({ lat: 19, lng: 72.8 }, 2);
    expect(screen.getByText('3 outlets within 2 km')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Recce to do' }));
    expect(screen.getByText('1 outlet needs a recce within 2 km')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Install' }));
    expect(screen.getByText('1 ready to install within 2 km')).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(DEBOUNCE * 3);
    });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(fetchAllSitesMock).not.toHaveBeenCalled();
    expect(fetchAllMyReccesMock).not.toHaveBeenCalled();
  });

  it('rapid locate presses are debounced into ONE refresh request', async () => {
    await mount();
    await fix(0);
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= 3; i += 1) {
      fireEvent.click(locateButton());
      act(() => pending[i].ok(pos(19, 72.8)));
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
    }
    await act(async () => {
      vi.advanceTimersByTime(DEBOUNCE);
    });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
  });

  it('a superseded in-flight request is ABORTED (and its late response still ignored)', async () => {
    fetchNearbyMock.mockImplementationOnce(() => new Promise(() => {})); // never resolves
    await mount();
    await fix(0); // request #1 in flight
    expect(signals[0]?.aborted).toBe(false);
    fireEvent.click(locateButton());
    act(() => pending[1].ok(pos(19.5, 73)));
    expect(signals[0]?.aborted).toBe(true);
  });

  it('a superseded (stale) response is ignored', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    fetchNearbyMock
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(okResult([nearbySite('new1'), nearbySite('new2')]));
    await mount();
    await fix(0); // request #1 in flight (unresolved)
    fireEvent.click(locateButton());
    await fix(1, 19.5, 73); // request #2 resolves with 2 outlets
    expect(screen.getByText('2 outlets within 2 km')).toBeInTheDocument();
    await act(async () => {
      resolveFirst(okResult([nearbySite('old')]));
    });
    expect(screen.getByText('2 outlets within 2 km')).toBeInTheDocument(); // old result dropped
  });

  it('shows the capped note when the server truncated the set', async () => {
    fetchNearbyMock.mockResolvedValue(okResult([nearbySite('a'), nearbySite('b')], { total: 812, truncated: true }));
    await mount();
    await fix(0);
    expect(screen.getByText('Showing the 2 nearest of 812 — pick a smaller radius or move to see others')).toBeInTheDocument();
  });

  it('a radius chip → one new request at that radius, remembered on the device', async () => {
    await mount();
    await fix(0);
    fireEvent.click(screen.getByRole('button', { name: '5 km' }));
    fireEvent.click(screen.getByRole('button', { name: '10 km' })); // quick change → debounced away
    await act(async () => {
      vi.advanceTimersByTime(DEBOUNCE);
    });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
    expect(fetchNearbyMock).toHaveBeenLastCalledWith({ lat: 19, lng: 72.8 }, 10);
    expect(screen.getByRole('button', { name: '10 km' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem('posm.nearby.radiusKm')).toBe('10');
  });

  it('uses the remembered radius on the next visit', async () => {
    window.localStorage.setItem('posm.nearby.radiusKm', '5');
    await mount();
    await fix(0);
    expect(fetchNearbyMock).toHaveBeenCalledWith({ lat: 19, lng: 72.8 }, 5);
  });

  it('device movement refetches only once it moved meaningfully (watchPosition)', async () => {
    withWatch();
    await mount();
    await fix(0);
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    // ~55 m north — under the 500 m threshold (25% of 2 km) → no request
    act(() => watchers[0](pos(19.0005, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    // ~1.1 km north → refetch
    act(() => watchers[0](pos(19.01, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
  });

  it('a TRUNCATED long-radius load refetches once the rep leaves the area it actually covers (not 25% of the full ring)', async () => {
    window.localStorage.setItem('posm.nearby.radiusKm', '50');
    withWatch();
    // Nearest-3 (limit) all within 4 km of a 50 km ring; the rep's own ready outlet 40 km away must NOT
    // stretch the coverage. Coverage = 4 km → threshold max(200 m, 1 km) = 1 km (vs 12.5 km before).
    fetchNearbyMock.mockResolvedValue(okResult(
      [
        nearbySite('n1', { distanceMeters: 1000 }),
        nearbySite('n2', { distanceMeters: 2000 }),
        nearbySite('n3', { distanceMeters: 4000 }),
        nearbySite('own', { distanceMeters: 40_000, readyToInstall: true }),
      ],
      { total: 9000, truncated: true, radiusKm: 50, limit: 3 },
    ));
    await mount();
    await fix(0);
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(fetchNearbyMock).toHaveBeenLastCalledWith({ lat: 19, lng: 72.8 }, 50);
    // ~555 m → still inside the covered area → no request
    act(() => watchers[0](pos(19.005, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    // ~1.1 km → past 25% of the 4 km covered → refetch (the old 12.5 km rule would not)
    act(() => watchers[0](pos(19.01, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
  });

  it('a COMPLETE (untruncated) long-radius load keeps the 25%-of-radius rule (no refetch churn)', async () => {
    window.localStorage.setItem('posm.nearby.radiusKm', '50');
    withWatch();
    fetchNearbyMock.mockResolvedValue(okResult(
      [nearbySite('n1', { distanceMeters: 1000 }), nearbySite('n2', { distanceMeters: 4000 })],
      { truncated: false, radiusKm: 50, limit: 3 },
    ));
    await mount();
    await fix(0);
    // ~1.1 km (and ~5.5 km) are well under 12.5 km → no refetch
    act(() => watchers[0](pos(19.01, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    act(() => watchers[0](pos(19.05, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
  });

  it('the six radius chips keep ≥44 px targets and fit a 360 px phone (grow from a 44 px floor, no wrap, scroll fallback)', async () => {
    await mount();
    const group = screen.getByRole('group', { name: 'Search radius' });
    const chips = Array.from(group.querySelectorAll('button'));
    expect(chips.map((c) => c.textContent)).toEqual(['1 km', '2 km', '5 km', '10 km', '25 km', '50 km']);
    expect(group.className).toContain('overflow-x-auto');
    expect(group.className).toContain('gap-0.5');
    for (const c of chips) {
      expect(c.className).toContain('min-h-[44px]');
      expect(c.className).toContain('min-w-[44px]');
      expect(c.className).toContain('whitespace-nowrap');
      expect(c.className).toContain('flex-1');
    }
  });

  it('a failed load (e.g. the friendly 429 line) shows Retry, which refetches once', async () => {
    fetchNearbyMock.mockResolvedValueOnce({ success: false, error: 'Too many requests right now — please wait a minute and try again.', status: 429 });
    await mount();
    await fix(0);
    expect(screen.getByText('Too many requests right now — please wait a minute and try again.')).toBeInTheDocument();
    expect(screen.queryByText(/ThrottlerException/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });
});

describe('Nearby — device location states', () => {
  it('requests a fix on mount (spinner), then settles when the fix arrives', async () => {
    await mount();
    expect(pending).toHaveLength(1);
    expect(isSpinning()).toBe(true);
    expect(screen.getByText('Finding your location…')).toBeInTheDocument();
    await fix(0);
    expect(isSpinning()).toBe(false);
    expect(screen.queryByText(/Location off/)).toBeNull();
  });

  it('a denied fix explains location is needed (no request); tapping locate re-requests with the spinner', async () => {
    await mount();
    act(() => pending[0].err(geoErr(PERMISSION_DENIED)));
    expect(screen.getByText('Location off — turn it on to see outlets near you')).toBeInTheDocument();
    expect(screen.getByText('Turn on location to see nearby outlets')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);
    expect(fetchNearbyMock).not.toHaveBeenCalled();

    fireEvent.click(locateButton());
    expect(isSpinning()).toBe(true);
    expect(pending).toHaveLength(2);
  });

  // M2: the mount getCurrentPosition can TIME OUT after the watch already delivered a fix — that must
  // never flip a working map to "Location off".
  it('race: watch fix first, then the one-shot fix times out → stays OK (no "Location off"), data shown', async () => {
    withWatch();
    fetchNearbyMock.mockResolvedValue(okResult([nearbySite('a')]));
    await mount();
    act(() => watchers[0](pos(19, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    act(() => pending[0].err(geoErr(TIMEOUT)));
    expect(screen.queryByText(/Location off/)).toBeNull();
    expect(screen.getByText('1 outlet within 2 km')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);
  });

  it('a timeout with no fix yet is "couldn\'t get your location" (retryable), NOT "Location off"', async () => {
    await mount();
    act(() => pending[0].err(geoErr(TIMEOUT)));
    expect(screen.queryByText(/Location off/)).toBeNull();
    expect(screen.getByText('Couldn’t get your location — tap locate to try again')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);
  });

  it('after a denial, a later successful watch fix resets to OK and loads', async () => {
    withWatch();
    await mount();
    act(() => pending[0].err(geoErr(PERMISSION_DENIED)));
    expect(screen.getByText(/Location off/)).toBeInTheDocument();
    act(() => watchers[0](pos(19, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(screen.queryByText(/Location off/)).toBeNull();
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
  });

  it('no geolocation API → "not supported", and no request is made', async () => {
    setGeolocation(undefined);
    await mount();
    expect(screen.getByText('Location not supported on this device')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);
    fireEvent.click(locateButton());
    expect(screen.getByText('Location not supported on this device')).toBeInTheDocument();
    expect(fetchNearbyMock).not.toHaveBeenCalled();
  });
});

describe('Nearby — ring = loaded area, and fitting', () => {
  it('L2: watch fix + one-shot fix on mount at the same place → ONE request and ONE fit', async () => {
    withWatch();
    await mount();
    act(() => watchers[0](pos(19, 72.8)));
    act(() => pending[0].ok(pos(19.0001, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(mapProps.current!.recenterKey).toBe(1);
  });

  it('L1: the ring stays at the anchor the data was loaded for while the dot drifts (sub-threshold)', async () => {
    withWatch();
    await mount();
    await fix(0);
    expect(mapProps.current!.ringCenter).toEqual({ lat: 19, lng: 72.8 });
    expect(mapProps.current!.radiusMeters).toBe(2000);
    act(() => watchers[0](pos(19.001, 72.8))); // ~110 m — under the refetch threshold
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(mapProps.current!.userLocation).toEqual({ lat: 19.001, lng: 72.8 }); // dot follows
    expect(mapProps.current!.ringCenter).toEqual({ lat: 19, lng: 72.8 }); // ring = loaded area
  });

  it('L1: a very inaccurate watch fix (> 500 m) never re-anchors / refetches', async () => {
    withWatch();
    await mount();
    await fix(0);
    act(() => watchers[0](pos(19.05, 72.8, 2000))); // ~5.5 km away, accuracy 2 km
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(mapProps.current!.ringCenter).toEqual({ lat: 19, lng: 72.8 });
  });

  it('a radius change: ring keeps the LOADED radius until the new data lands, then grows + fits once', async () => {
    let release: (v: unknown) => void = () => {};
    await mount();
    await fix(0);
    expect(mapProps.current!.recenterKey).toBe(1);
    fetchNearbyMock.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    fireEvent.click(screen.getByRole('button', { name: '5 km' }));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(mapProps.current!.radiusMeters).toBe(2000); // not loaded yet
    expect(screen.getByText('0 outlets within 2 km')).toBeInTheDocument(); // label = loaded radius
    await act(async () => { release(okResult([nearbySite('a')], { radiusKm: 5 })); });
    expect(mapProps.current!.radiusMeters).toBe(5000);
    expect(mapProps.current!.recenterKey).toBe(2);
    expect(screen.getByText('1 outlet within 5 km')).toBeInTheDocument();
  });

  it('a watch-driven refresh never re-fits; a pan before the first load cancels its auto-fit; locate re-fits', async () => {
    withWatch();
    await mount();
    act(() => pending[0].ok(pos(19, 72.8)));
    act(() => mapProps.current!.onUserMove()); // rep drags the map while the first load is pending
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(1);
    expect(mapProps.current!.recenterKey).toBe(0); // no yank after the pan
    act(() => watchers[0](pos(19.01, 72.8))); // ~1.1 km → refetch, but no fit
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenCalledTimes(2);
    expect(mapProps.current!.recenterKey).toBe(0);
    expect(mapProps.current!.ringCenter).toEqual({ lat: 19.01, lng: 72.8 });
    fireEvent.click(locateButton());
    act(() => pending[1].ok(pos(19.01, 72.8)));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(mapProps.current!.recenterKey).toBe(1);
  });

  it('M3: radius chips are ≥ 44px tap targets', async () => {
    await mount();
    for (const km of [1, 2, 5, 10, 25, 50]) {
      expect(screen.getByRole('button', { name: `${km} km` }).className).toMatch(/min-h-\[44px\]/);
    }
  });
});

describe('Nearby — honest per-tab counts, errors, and empty state', () => {
  it('H1/M1: tab labels use the server pre-cap counts + radius; per-tab capped note; "+N farther" → My Work', async () => {
    fetchNearbyMock.mockResolvedValue(okResult(
      [nearbySite('a', { recceToDo: true }), nearbySite('b', { readyToInstall: true }), nearbySite('c')],
      { total: 900, truncated: true, counts: { all: 900, recceToDo: 40, readyToInstall: 1 }, readyToInstallOutside: 3 },
    ));
    await mount();
    await fix(0);
    expect(screen.getByText('900 outlets within 2 km')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Recce to do' }));
    expect(screen.getByText('40 outlets need a recce within 2 km')).toBeInTheDocument();
    expect(screen.getByText('Showing the 1 nearest of 40 — pick a smaller radius or move to see others')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Install' }));
    expect(screen.getByText('1 ready to install within 2 km')).toBeInTheDocument();
    expect(screen.queryByText(/Showing the/)).toBeNull();
    expect(screen.getByRole('link', { name: /\+3 more ready to install farther away — see the Installation tab/ }))
      .toHaveAttribute('href', '/field/work');
  });

  it('M4: a failed REFRESH keeps the last good data + count and shows an error note (never "0 outlets")', async () => {
    fetchNearbyMock
      .mockResolvedValueOnce(okResult([nearbySite('a'), nearbySite('b')]))
      .mockResolvedValueOnce({ success: false, error: 'Network error' });
    await mount();
    await fix(0);
    fireEvent.click(locateButton());
    await fix(1);
    expect(screen.getByText('2 outlets within 2 km')).toBeInTheDocument();
    expect(screen.getByText(/Couldn’t refresh — showing earlier results\. Network error/)).toBeInTheDocument();
    expect(mapProps.current).not.toBeNull();
    expect(screen.queryByText(/^0 outlets/)).toBeNull();
  });

  it('M4: a failed FIRST load says it could not load (never "0 outlets")', async () => {
    fetchNearbyMock.mockResolvedValueOnce({ success: false, error: 'Network error' });
    await mount();
    await fix(0);
    expect(screen.getByText('Couldn’t load nearby outlets')).toBeInTheDocument();
    expect(screen.queryByText(/0 outlets/)).toBeNull();
  });

  it('L4: an empty result suggests the next larger radius chip, which loads it', async () => {
    await mount();
    await fix(0);
    fireEvent.click(screen.getByRole('button', { name: 'Try 5 km' }));
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE); });
    expect(fetchNearbyMock).toHaveBeenLastCalledWith({ lat: 19, lng: 72.8 }, 5);
  });
});

// The legend: All = exactly the 4 execution stages (no Active / Inactive / Selected); the category
// tabs keep their single category entry. Pin colours per stage are pinned in nearby-pins.test.ts.
describe('Nearby — execution-stage legend', () => {
  const legendTexts = () =>
    Array.from(document.querySelectorAll('[data-testid^="legend-"]')).map((el) => el.textContent);

  it('All tab shows exactly the 4 stage labels with the stage colours; no Active / Inactive / Selected', async () => {
    fetchNearbyMock.mockResolvedValue(okResult([
      nearbySite('a', { stage: 'RECCE_PENDING' }),
      nearbySite('b', { stage: 'IN_REVIEW' }),
      nearbySite('c', { stage: 'INSTALLATION_PENDING' }),
      nearbySite('d', { stage: 'INSTALLED' }),
    ]));
    await mount();
    await fix(0);
    expect(legendTexts()).toEqual(['Recce pending', 'In review', 'Installation pending', 'Installed']);
    expect(screen.queryByText('Active')).toBeNull();
    expect(screen.queryByText('Inactive')).toBeNull();
    expect(screen.queryByText('Selected')).toBeNull();
    const swatch = (key: string) =>
      (screen.getByTestId(`legend-${key}`).querySelector('span') as HTMLElement).style.backgroundColor;
    expect(swatch('RECCE_PENDING')).toBe('rgb(245, 158, 11)');
    expect(swatch('IN_REVIEW')).toBe('rgb(147, 51, 234)');
    expect(swatch('INSTALLATION_PENDING')).toBe('rgb(21, 128, 61)');
    expect(swatch('INSTALLED')).toBe('rgb(15, 23, 42)');
    // The map gets each row's server stage (it colours the pin from it).
    const props = mapProps.current as unknown as { sites: { id: string; stage: string }[]; filter: string };
    expect(props.filter).toBe('all');
    expect(props.sites.map((s) => [s.id, s.stage])).toEqual([
      ['a', 'RECCE_PENDING'], ['b', 'IN_REVIEW'], ['c', 'INSTALLATION_PENDING'], ['d', 'INSTALLED'],
    ]);
  });

  it('Recce-to-do and Install tabs keep their single category legend (unchanged colours), no Selected', async () => {
    fetchNearbyMock.mockResolvedValue(okResult([nearbySite('a', { recceToDo: true }), nearbySite('b', { readyToInstall: true })]));
    await mount();
    await fix(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Recce to do' }));
    expect(legendTexts()).toEqual(['Recce to do']);
    expect((screen.getByTestId('legend-recce').querySelector('span') as HTMLElement).style.backgroundColor).toBe('rgb(217, 119, 6)');
    fireEvent.click(screen.getByRole('tab', { name: 'Install' }));
    expect(legendTexts()).toEqual(['Ready to install']);
    expect((screen.getByTestId('legend-install').querySelector('span') as HTMLElement).style.backgroundColor).toBe('rgb(22, 163, 74)');
    expect(screen.queryByText('Selected')).toBeNull();
  });
});

// A pin's sheet: "Start installation" → the per-outlet install route (forwards to capture for one
// recce, picker for several) for a READY outlet on the Install and All tabs; "Start recce" (the
// sheet's default) otherwise, and always on the Recce-to-do tab.
describe('Nearby — pin sheet action per tab', () => {
  const INSTALL = { label: 'Start installation', href: '/field/install/select/s1' };

  it('Install tab → "Start installation" → /field/install/select/:siteId', async () => {
    const ready = nearbySite('s1', { readyToInstall: true });
    fetchNearbyMock.mockResolvedValue(okResult([ready]));
    await mount();
    await fix(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Install' }));
    act(() => mapProps.current!.onSelect(ready));
    expect(sheetProps.current?.site?.id).toBe('s1');
    expect(sheetProps.current?.action).toMatchObject(INSTALL);
  });

  it('All tab: a ready outlet → "Start installation"; a not-ready outlet → default "Start recce"', async () => {
    const ready = nearbySite('s1', { readyToInstall: true });
    const todo = nearbySite('s2', { recceToDo: true });
    const plain = nearbySite('s3');
    fetchNearbyMock.mockResolvedValue(okResult([ready, todo, plain]));
    await mount();
    await fix(0);

    act(() => mapProps.current!.onSelect(ready));
    expect(sheetProps.current?.action).toMatchObject(INSTALL);
    act(() => mapProps.current!.onSelect(todo));
    expect(sheetProps.current?.site?.id).toBe('s2');
    expect(sheetProps.current?.action).toBeUndefined();
    act(() => mapProps.current!.onSelect(plain));
    expect(sheetProps.current?.action).toBeUndefined();
  });

  it('an outlet that is BOTH recce-to-do and ready: All → install; Recce-to-do tab → recce', async () => {
    const both = nearbySite('s1', { recceToDo: true, readyToInstall: true });
    fetchNearbyMock.mockResolvedValue(okResult([both]));
    await mount();
    await fix(0);

    act(() => mapProps.current!.onSelect(both));
    expect(sheetProps.current?.action).toMatchObject(INSTALL);

    act(() => mapProps.current!.onSelect(null));
    fireEvent.click(screen.getByRole('tab', { name: 'Recce to do' }));
    act(() => mapProps.current!.onSelect(both));
    expect(sheetProps.current?.site?.id).toBe('s1');
    expect(sheetProps.current?.action).toBeUndefined();
  });
});
