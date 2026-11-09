import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the mount-time locate no longer flips state
// inside the effect (geoState starts 'locating'; "unsupported" is derived from the device), and the
// data load's spinner step moved into the Retry handler. Pin the location states + the retry chip.

vi.mock('next/dynamic', () => ({ default: () => () => <div data-testid="map" /> }));
vi.mock('@/components/field/site-sheet', () => ({ SiteSheet: () => null }));

const { fetchAllSitesMock, fetchAllMyReccesMock } = vi.hoisted(() => ({
  fetchAllSitesMock: vi.fn(),
  fetchAllMyReccesMock: vi.fn(),
}));
vi.mock('@/lib/field/sites', async (orig) => ({
  ...(await orig<typeof import('@/lib/field/sites')>()),
  fetchAllSites: (q: unknown) => fetchAllSitesMock(q),
}));
vi.mock('@/lib/field/recce-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/field/recce-api')>()),
  fetchAllMyRecces: () => fetchAllMyReccesMock(),
}));

import NearbyPage from '../page';

type GeoCb = { ok: PositionCallback; err: PositionErrorCallback };
let pending: GeoCb[] = [];
const realGeo = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
function setGeolocation(value: unknown) {
  Object.defineProperty(navigator, 'geolocation', { value, configurable: true });
}

beforeEach(() => {
  pending = [];
  setGeolocation({
    getCurrentPosition: (ok: PositionCallback, err: PositionErrorCallback) => pending.push({ ok, err }),
  });
  fetchAllSitesMock.mockReset().mockResolvedValue({ success: true, data: { sites: [], total: 0 } });
  fetchAllMyReccesMock.mockReset().mockResolvedValue({ success: true, data: { recces: [] } });
});
afterEach(() => {
  cleanup();
  if (realGeo) Object.defineProperty(navigator, 'geolocation', realGeo);
  else delete (navigator as unknown as Record<string, unknown>).geolocation;
});

const locateButton = () => screen.getByRole('button', { name: 'Center on my location' });
const isSpinning = () => !!locateButton().querySelector('.animate-spin');

describe('Nearby — device location states', () => {
  it('requests a fix on mount (spinner), then settles when the fix arrives', async () => {
    await act(async () => {
      render(<NearbyPage />);
    });
    expect(pending).toHaveLength(1);
    expect(isSpinning()).toBe(true);

    act(() => pending[0].ok({ coords: { latitude: 19, longitude: 72 } } as GeolocationPosition));
    expect(isSpinning()).toBe(false);
    expect(screen.queryByText('Location off — showing outlets only')).toBeNull();
  });

  it('a denied fix shows the "location off" note; tapping locate re-requests with the spinner', async () => {
    await act(async () => {
      render(<NearbyPage />);
    });
    act(() => pending[0].err({} as GeolocationPositionError));
    expect(await screen.findByText('Location off — showing outlets only')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);

    fireEvent.click(locateButton());
    expect(isSpinning()).toBe(true);
    expect(pending).toHaveLength(2);
  });

  it('no geolocation API → "not supported", and no request is made', async () => {
    setGeolocation(undefined);
    await act(async () => {
      render(<NearbyPage />);
    });
    expect(screen.getByText('Location not supported on this device')).toBeInTheDocument();
    expect(isSpinning()).toBe(false);
    fireEvent.click(locateButton());
    expect(screen.getByText('Location not supported on this device')).toBeInTheDocument();
  });
});

describe('Nearby — failed work-set retry', () => {
  it('the "couldn’t load" chip reloads the sets', async () => {
    fetchAllMyReccesMock.mockResolvedValueOnce({ success: false, error: 'nope' });
    await act(async () => {
      render(<NearbyPage />);
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Install' }));
    const retry = await screen.findByRole('button', { name: /Couldn’t load — tap to retry/ });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(fetchAllMyReccesMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('0 ready to install')).toBeInTheDocument();
  });
});
