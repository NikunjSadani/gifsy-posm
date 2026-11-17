'use client';

/**
 * Leaflet + OpenStreetMap map (free tiles, no API key). CLIENT-ONLY — `window`/Leaflet are
 * touched at module import, so the Nearby page must load this via `next/dynamic` with
 * `ssr:false`.
 *
 * Renders one colour-coded pin per geotagged site (green = active, gray = inactive) plus a
 * blue device-location dot and a dashed range ring around the point + radius the shown data was
 * LOADED for (the map fits to it only when the page asks: first load / locate / radius change, never
 * after the rep has panned). Tapping a pin calls
 * `onSelect` so the page can open the shared site sheet, and the tapped pin is highlighted
 * (brand red, enlarged) so the rep can see which outlet is open. Sites without a geotag are
 * simply not plotted.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { MapContainer, TileLayer, Marker, Circle, useMap, useMapEvents } from 'react-leaflet';
import { MapSizeSync } from '@/components/map/map-size-sync';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  siteCoords,
  statusPinColor,
  RECCE_TODO_PIN_COLOR,
  READY_INSTALL_PIN_COLOR,
  type Site,
} from '@/lib/field/sites';
import type { NearbyFilter } from '@/lib/field/nearby-filter';

/** India centroid — fallback centre before/without a device fix. */
const INDIA_CENTER: [number, number] = [22.5937, 78.9629];

/** Default range ring (2 km) when the page doesn't pass the selected radius. */
const DEFAULT_RANGE_RING_METERS = 2000;
/** Highlight colour for the currently-selected pin — mirrors --brand-primary (#E3000F), hard-coded
 *  because a Leaflet DivIcon's inline style can't reliably resolve a CSS custom property. */
const SELECTED_PIN_COLOR = '#E3000F';

function pinIcon(color: string, selected = false): L.DivIcon {
  // The selected pin is enlarged + ringed so it reads as "the one you tapped" at a glance.
  const size = selected ? 26 : 18;
  const border = selected ? '3px solid #fff' : '2px solid #fff';
  const shadow = selected ? '0 2px 8px rgba(0,0,0,0.5)' : '0 1px 3px rgba(0,0,0,0.4)';
  return L.divIcon({
    className: 'posm-pin',
    html: `<span style="
      display:block;width:${size}px;height:${size}px;border-radius:50% 50% 50% 0;
      background:${color};transform:rotate(-45deg);
      border:${border};box-shadow:${shadow};"></span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size],
  });
}

/**
 * Imperatively fits the map to the ring ONLY when the page bumps `trigger` (the first load, or a load
 * the rep explicitly asked for — locate / radius chip) — not on every render, not on a radius/centre
 * prop change alone. The map is otherwise the user's to pan/zoom — re-fitting on each render (e.g.
 * when a pin is selected) would yank the map back and throw the just-tapped pin out of view.
 */
function FitToRadius({ center, radiusMeters, trigger }: { center: [number, number] | null; radiusMeters: number; trigger: number }) {
  const map = useMap();
  const lastTrigger = useRef<number | null>(null);
  // A square of side 2r around the ring centre = the ring's bounds.
  const fit = useCallback(() => {
    if (!center || trigger === 0) return; // 0 = no fit requested yet
    map.fitBounds(L.latLng(center[0], center[1]).toBounds(radiusMeters * 2), { padding: [16, 16] });
  }, [center, radiusMeters, trigger, map]);
  useEffect(() => {
    if (!center || trigger === 0) return;
    if (lastTrigger.current === trigger) return; // already fitted for this request
    lastTrigger.current = trigger;
    fit();
  }, [center, trigger, fit]);
  // If the map mounted before its box had a size, the fit above was computed against 0 px (max zoom,
  // off-centre) — redo the requested fit once the box gets a real size.
  return <MapSizeSync onBecameVisible={fit} />;
}

/** Reports a USER pan (drag) so the page can cancel a pending automatic fit. */
function UserMoveListener({ onUserMove }: { onUserMove?: () => void }) {
  useMapEvents({ dragstart: () => onUserMove?.() });
  return null;
}

/** Fraction of the map height to lift the selected pin above centre, so it clears the ~45% bottom
 *  sheet. Centre sits at 50%; offsetting the view this far down lands the pin near the top ~20%. */
const SELECT_PAN_OFFSET_FRACTION = 0.3;

/**
 * Pans the map so the just-SELECTED pin sits in the UPPER portion, clear of the bottom sheet that
 * opens over the lower ~45%. Selection-driven and SEPARATE from {@link Recenter} (which is keyed to
 * the device-fix nonce) so the two never fight. We do NOT pan on deselect — only when a pin becomes
 * selected (or a different one does); re-selecting the same pin pans again (the key resets on
 * deselect). The vertical offset is applied in SCREEN space via project/unproject so it holds at any
 * zoom, keeping the current zoom (panTo), never yanking it.
 */
function PanToSelected({ target }: { target: { lat: number; lng: number } | null }) {
  const map = useMap();
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (!target) {
      lastKey.current = null; // deselected: no pan, and allow re-selecting the same pin to pan again
      return;
    }
    const key = `${target.lat},${target.lng}`;
    if (lastKey.current === key) return; // already panned to this pin
    lastKey.current = key;
    const zoom = map.getZoom();
    const size = map.getSize();
    // New view centre = a point `offset` px BELOW the pin, so the pin rises into the upper portion.
    const pinPt = map.project([target.lat, target.lng], zoom);
    const newCenterPt = pinPt.add([0, size.y * SELECT_PAN_OFFSET_FRACTION]);
    map.panTo(map.unproject(newCenterPt, zoom), { animate: true });
  }, [target, map]);
  return null;
}

export interface NearbyMapProps {
  sites: Site[];
  userLocation: { lat: number; lng: number } | null;
  onSelect: (site: Site) => void;
  /** The currently-open outlet (its pin is highlighted); null when the sheet is closed. */
  selectedId?: string | null;
  /** Bumped by the page when the map should fit to the ring (first load / locate / radius change). */
  recenterKey?: number;
  /**
   * Where the shown data was LOADED for — the dashed ring is drawn (and the map fits) here, so the ring
   * always equals the loaded area even after the device dot has drifted. Falls back to `userLocation`.
   */
  ringCenter?: { lat: number; lng: number } | null;
  /** The rep started dragging the map (the page cancels a pending automatic fit). */
  onUserMove?: () => void;
  /**
   * The active category filter. The page has already narrowed `sites` to the matching set; this
   * only drives pin COLOUR so a filtered map reads as its category (amber = recce to do, green =
   * ready to install) instead of the All-view's status colours. Defaults to 'all'.
   */
  filter?: NearbyFilter;
  /** The LOADED search radius (m): the dashed range ring is drawn at it and the map fits to it. */
  radiusMeters?: number;
}

export default function NearbyMap({
  sites, userLocation, onSelect, selectedId, recenterKey = 0, filter = 'all', radiusMeters = DEFAULT_RANGE_RING_METERS,
  ringCenter, onUserMove,
}: NearbyMapProps) {
  const ring = ringCenter ?? userLocation;
  const plotted = useMemo(
    () => sites.map((s) => ({ site: s, c: siteCoords(s) })).filter((x): x is { site: Site; c: { lat: number; lng: number } } => !!x.c),
    [sites],
  );

  // Share one icon instance per status (and one for the selection) instead of minting a fresh
  // DivIcon per marker on every render — otherwise react-leaflet re-runs setIcon on up to 200 pins
  // each time anything (a selection) re-renders. The selected pin gets the distinct highlight icon.
  const activeIcon = useMemo(() => pinIcon(statusPinColor('ACTIVE')), []);
  const inactiveIcon = useMemo(() => pinIcon(statusPinColor('INACTIVE')), []);
  const recceIcon = useMemo(() => pinIcon(RECCE_TODO_PIN_COLOR), []);
  const installIcon = useMemo(() => pinIcon(READY_INSTALL_PIN_COLOR), []);
  const selectedIcon = useMemo(() => pinIcon(SELECTED_PIN_COLOR, true), []);

  // Screen coords of the selected pin (within the currently-plotted set), feeding the pan-on-select
  // effect. Null when nothing is selected OR the selection is filtered out of the plotted set.
  const selectedCoords = useMemo(() => {
    if (!selectedId) return null;
    return plotted.find((p) => p.site.id === selectedId)?.c ?? null;
  }, [selectedId, plotted]);

  const center: [number, number] = userLocation
    ? [userLocation.lat, userLocation.lng]
    : plotted.length
      ? [plotted[0].c.lat, plotted[0].c.lng]
      : INDIA_CENTER;

  return (
    <MapContainer
      center={center}
      zoom={userLocation ? 14 : plotted.length ? 12 : 5}
      scrollWheelZoom
      zoomControl={false}
      className="h-full w-full"
      style={{ height: '100%', width: '100%' }}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />
      <FitToRadius center={ring ? [ring.lat, ring.lng] : null} radiusMeters={radiusMeters} trigger={recenterKey} />
      <PanToSelected target={selectedCoords} />
      <UserMoveListener onUserMove={onUserMove} />

      {/* Range ring at the LOADED search radius + centre — exactly the area whose outlets are shown.
          Dashed + faintly filled so it reads as a deliberate range guide, not a rendering artifact.
          Drawn first so it sits UNDER the device dot. */}
      {ring && (
        <Circle
          center={[ring.lat, ring.lng]}
          radius={radiusMeters}
          pathOptions={{ color: '#2563eb', weight: 1.5, opacity: 0.6, dashArray: '6 6', fillColor: '#3b82f6', fillOpacity: 0.08 }}
        />
      )}
      {userLocation && (
        <Circle
          center={[userLocation.lat, userLocation.lng]}
          radius={40}
          pathOptions={{ color: '#2563eb', fillColor: '#3b82f6', fillOpacity: 0.9, weight: 2 }}
        />
      )}

      {plotted.map(({ site, c }) => {
        const isSelected = !!selectedId && site.id === selectedId;
        // In a filtered view every shown pin reads as that category; the All view keeps the
        // status colours. The selected pin always wins with the brand-red highlight.
        const categoryIcon =
          filter === 'recce'
            ? recceIcon
            : filter === 'install'
              ? installIcon
              : site.status === 'ACTIVE'
                ? activeIcon
                : inactiveIcon;
        return (
          <Marker
            key={site.id}
            position={[c.lat, c.lng]}
            icon={isSelected ? selectedIcon : categoryIcon}
            // Lift the selected pin above its neighbours so the highlight is never hidden.
            zIndexOffset={isSelected ? 1000 : 0}
            eventHandlers={{ click: () => onSelect(site) }}
          />
        );
      })}
    </MapContainer>
  );
}
