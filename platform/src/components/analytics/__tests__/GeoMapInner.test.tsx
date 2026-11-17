import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import L from 'leaflet';
import type { ReactNode } from 'react';
import type { GeoPoint } from '@/lib/analytics/api';

// ─── react-leaflet boundary ────────────────────────────────────────────────────
// A fake map with a controllable viewport; a Marker renders its divIcon HTML inside a
// role=button (as Leaflet does for keyboard-enabled markers) and forwards click / keydown.

const view = { south: 0, west: 0, north: 0, east: 0, zoom: 5 };
const moveHandlers: Array<() => void> = [];
const fakeMap = {
  getBounds: () => L.latLngBounds([view.south, view.west], [view.north, view.east]),
  getZoom: () => view.zoom,
  setView: vi.fn(),
  fitBounds: vi.fn(),
  getContainer: () => document.body,
  invalidateSize: vi.fn(),
};

type Handlers = Record<string, (e?: unknown) => void> | undefined;

const mapContainerProps: Record<string, unknown> = {};

vi.mock('react-leaflet', async () => {
  const React = await vi.importActual<typeof import('react')>('react');
  return {
    MapContainer: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => {
      Object.assign(mapContainerProps, rest);
      return <div data-testid="map">{children}</div>;
    },
    TileLayer: () => null,
    useMap: () => fakeMap,
    useMapEvents: (h: { moveend?: () => void }) => {
      if (h.moveend) moveHandlers.push(h.moveend);
      return fakeMap;
    },
    // Like Leaflet, a new icon REPLACES the marker's inner DOM (innerHTML) and the marker exposes
    // `getElement()` through its ref; the position is surfaced for the antimeridian test.
    Marker: function Marker({
      icon,
      eventHandlers,
      position,
      ref,
    }: {
      icon: L.DivIcon;
      eventHandlers?: Handlers;
      position: [number, number];
      ref?: React.Ref<{ getElement: () => HTMLElement | null }>;
    }) {
      const el = React.useRef<HTMLDivElement>(null);
      React.useImperativeHandle(ref, () => ({ getElement: () => el.current }));
      return (
        <div
          ref={el}
          role="button"
          tabIndex={0}
          data-kind={icon.options.className}
          data-lng={position[1]}
          onClick={() => eventHandlers?.click?.()}
          onKeyDown={(e) => eventHandlers?.keydown?.({ originalEvent: e.nativeEvent })}
          dangerouslySetInnerHTML={{ __html: String(icon.options.html) }}
        />
      );
    },
  };
});
vi.mock('leaflet/dist/leaflet.css', () => ({}));

import GeoMapInner from '../GeoMapInner';

const setViewport = (south: number, west: number, north: number, east: number, zoom: number) =>
  Object.assign(view, { south, west, north, east, zoom });

// Two dense groups (Mumbai, Delhi) + one far outlet (Chennai).
const pts: GeoPoint[] = [
  { siteId: 'm1', lat: 19.07, lng: 72.87, furthestStage: 'RECCED' },
  { siteId: 'm2', lat: 19.0702, lng: 72.8702, furthestStage: 'RECCED' },
  { siteId: 'm3', lat: 19.0704, lng: 72.8704, furthestStage: 'AUDITED' },
  { siteId: 'd1', lat: 28.61, lng: 77.2, furthestStage: 'NONE' },
  { siteId: 'd2', lat: 28.6102, lng: 77.2002, furthestStage: 'NONE' },
  { siteId: 'c1', lat: 13.08, lng: 80.27, furthestStage: 'INSTALLED' },
];

beforeEach(() => {
  moveHandlers.length = 0;
  fakeMap.setView.mockReset();
  fakeMap.fitBounds.mockReset();
});
afterEach(cleanup);

describe('GeoMapInner — clustered rendering', () => {
  it('zoomed out: one donut bubble per group, labelled with its count + stage mix', async () => {
    setViewport(5, 65, 35, 95, 4);
    render(<GeoMapInner points={pts} />);
    expect(await screen.findByRole('button', { name: '3 outlets: 2 recced, 1 audited. Zoom in' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 outlets: 2 not started. Zoom in' })).toBeInTheDocument();
    // The lone outlet is a pin, not a "1" bubble.
    expect(screen.getByRole('button', { name: 'Outlet — Installed. Show details' })).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });

  it('fits the data set into view on first load', () => {
    setViewport(5, 65, 35, 95, 4);
    render(<GeoMapInner points={pts} />);
    expect(fakeMap.fitBounds).toHaveBeenCalledWith(
      [
        [13.08, 72.87],
        [28.6102, 80.27],
      ],
      { padding: [30, 30], maxZoom: 14 },
    );
  });

  it('tapping a bubble zooms to its expansion zoom (and Enter does the same)', async () => {
    setViewport(5, 65, 35, 95, 4);
    render(<GeoMapInner points={pts} />);
    const bubble = await screen.findByRole('button', { name: /^3 outlets/ });
    fireEvent.click(bubble);
    expect(fakeMap.setView).toHaveBeenCalledTimes(1);
    const [center, zoom] = fakeMap.setView.mock.calls[0];
    expect(center[0]).toBeCloseTo(19.0702, 3);
    expect(zoom).toBeGreaterThan(4);
    fireEvent.keyDown(bubble, { key: 'Enter' });
    expect(fakeMap.setView).toHaveBeenCalledTimes(2);
  });

  it('street level: individual pins, ONLY those inside the viewport', async () => {
    // Viewport around Mumbai only, above the cluster max zoom.
    setViewport(19.069, 72.869, 19.071, 72.871, 18);
    const onPinSelect = vi.fn();
    render(<GeoMapInner points={pts} onPinSelect={onPinSelect} />);
    const pins = await screen.findAllByRole('button', { name: /^Outlet — / });
    expect(pins).toHaveLength(3); // m1..m3; Delhi/Chennai are not rendered at all
    expect(screen.queryByRole('button', { name: /outlets:/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Outlet — Audited. Show details' }));
    expect(onPinSelect).toHaveBeenCalledWith({ siteId: 'm3', lat: 19.0704, lng: 72.8704, furthestStage: 'AUDITED' });

    fireEvent.keyDown(screen.getAllByRole('button', { name: 'Outlet — Recce. Show details' })[0], { key: ' ' });
    expect(onPinSelect).toHaveBeenCalledTimes(2);
  });

  it('recomputes visible clusters after a (debounced) move — no new data needed', async () => {
    vi.useFakeTimers();
    try {
      setViewport(5, 65, 35, 95, 4);
      render(<GeoMapInner points={pts} />);
      expect(screen.getAllByRole('button')).toHaveLength(3);

      setViewport(28.6, 77.19, 28.62, 77.21, 18); // pan/zoom into Delhi
      act(() => moveHandlers.forEach((h) => h()));
      expect(screen.getAllByRole('button')).toHaveLength(3); // still debounced
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.getAllByRole('button', { name: 'Outlet — Not started. Show details' })).toHaveLength(2);
      expect(screen.getAllByRole('button')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the selected pin keeps its highlight when its stage (icon) changes', () => {
    setViewport(19.069, 72.869, 19.071, 72.871, 18);
    const one = (stage: GeoPoint['furthestStage']): GeoPoint[] => [{ siteId: 'm1', lat: 19.07, lng: 72.87, furthestStage: stage }];
    const { rerender } = render(<GeoMapInner points={one('RECCED')} selectedSiteId="m1" />);
    const pinEl = () => screen.getByRole('button', { name: /^Outlet — / }).querySelector<HTMLElement>('[data-pin]')!;
    expect(pinEl().style.transform).toContain('scale(1.4)');
    // A refresh moves the same outlet to Audited → a new icon replaces the pin DOM; highlight re-applied.
    rerender(<GeoMapInner points={one('AUDITED')} selectedSiteId="m1" />);
    expect(screen.getByRole('button', { name: 'Outlet — Audited. Show details' })).toBeInTheDocument();
    expect(pinEl().style.transform).toContain('scale(1.4)');
    expect(screen.getByRole('button', { name: /^Outlet — / })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a view panned across the antimeridian still renders the outlets (no blank map)', async () => {
    // Viewport over the date line, expressed past +180 as Leaflet does on a wrapped pan.
    setViewport(-10, 170, 10, 200, 18);
    const fiji: GeoPoint[] = [{ siteId: 'f1', lat: 0, lng: -175, furthestStage: 'RECCED' }];
    render(<GeoMapInner points={fiji} />);
    const pin = await screen.findByRole('button', { name: 'Outlet — Recce. Show details' });
    // Drawn on the visible world copy (−175 + 360 = 185), inside the 170..200 viewport.
    expect(Number(pin.getAttribute('data-lng'))).toBeCloseTo(185, 6);
    // The map wraps panning back onto the main world copy.
    expect(mapContainerProps.worldCopyJump).toBe(true);
  });

  it('keeps the DOM bounded at 40,000 outlets (only visible clusters render)', async () => {
    const many: GeoPoint[] = Array.from({ length: 40_000 }, (_, i) => ({
      siteId: `x${i}`,
      lat: 8 + ((i * 7919) % 2400) / 100,
      lng: 68 + ((i * 104729) % 2600) / 100,
      furthestStage: (['NONE', 'RECCED', 'AUDITED'] as const)[i % 3],
    }));
    setViewport(5, 65, 35, 95, 4);
    render(<GeoMapInner points={many} />);
    const buttons = await screen.findAllByRole('button');
    expect(buttons.length).toBeLessThan(400);
    // Every outlet is still accounted for across the bubbles.
    const total = buttons.reduce((a, b) => {
      const m = /^([\d,]+) outlets?:/.exec(b.textContent ?? '');
      return a + (m ? Number(m[1].replace(/,/g, '')) : 1);
    }, 0);
    expect(total).toBe(40_000);
  });
});
