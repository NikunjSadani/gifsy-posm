'use client';

/**
 * Leaflet/OpenStreetMap execution map — CLIENT-ONLY (Leaflet touches `window` at import).
 * NEVER import this directly from a page; load it through `GeoMap` which wraps it in
 * `next/dynamic` with `ssr:false`.
 *
 * Built for 13k–50k outlets (ADMIN-MAP-CLUSTERING-PLAN.md): the points are clustered in the
 * browser with `supercluster`. The index is built ONCE per data set; on every pan/zoom (debounced)
 * only the clusters / pins inside the (padded) viewport are fetched from it and rendered — there is
 * never a React element or DOM node per hidden outlet, and no network call.
 *   - Zoomed out → numbered bubbles drawn as a donut of the cluster's stage mix; tap → zoom to the
 *     cluster's expansion zoom.
 *   - Above CLUSTER_MAX_ZOOM → one pin per outlet coloured by its furthest stage; tap → `onPinSelect`.
 * Bubbles and pins are Leaflet-focusable (role=button, tabindex 0) with an accessible name, and
 * Enter / Space activate them like a tap.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, TileLayer, Marker, useMap, useMapEvents } from 'react-leaflet';
import { MapSizeSync } from '@/components/map/map-size-sync';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { stageColor, STAGE_LABELS, type FurthestStage, type GeoPoint } from '@/lib/analytics/api';
import {
  buildClusterIndex,
  clusterIconHtml,
  clusterSize,
  isCluster,
  pointsBounds,
  CLUSTER_MAX_ZOOM,
  type ClusterIndex,
  type StageCounts,
} from '@/lib/analytics/geo-cluster';

/** India centroid — fallback centre before/without any plotted points. */
const INDIA_CENTER: [number, number] = [22.5937, 78.9629];
/** Debounce for recomputing clusters after a pan/zoom settles. */
const VIEW_DEBOUNCE_MS = 60;
const SR_ONLY =
  'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';

const pinIconCache = new Map<string, L.DivIcon>();

/**
 * The individual outlet pin (same teardrop as before), cached per stage. The selected highlight is
 * applied to the live element (see PinMarker), NOT by swapping the icon — a swap replaces the DOM
 * node and would drop keyboard focus from the pin the user just activated.
 */
function pinIcon(stage: FurthestStage): L.DivIcon {
  const hit = pinIconCache.get(stage);
  if (hit) return hit;
  const label = `Outlet — ${STAGE_LABELS[stage] ?? stage}. Show details`;
  const icon = L.divIcon({
    className: 'analytics-pin',
    html:
      `<span style="${SR_ONLY}">${label}</span>` +
      `<span data-pin aria-hidden="true" style="
      display:block;width:16px;height:16px;border-radius:50% 50% 50% 0;
      background:${stageColor(stage)};transform:rotate(-45deg);transition:transform .15s;
      border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,0.4);"></span>`,
    iconSize: [16, 16],
    iconAnchor: [8, 16],
  });
  pinIconCache.set(stage, icon);
  return icon;
}

interface View {
  bbox: [number, number, number, number];
  zoom: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * The viewport (padded 25% so a small pan doesn't reveal un-rendered edges) + integer zoom. Longitudes
 * are NOT clamped: a pan across the antimeridian yields e.g. 170..200, and clamping that to 170..180
 * (or a fully wrapped 190..250 to 180..180) used to blank the map. supercluster's `getClusters`
 * normalises an unclamped bbox itself (splitting at ±180, or the whole world when ≥ 360° wide), and
 * {@link toViewLng} draws each result on the visible world copy. Latitude stays clamped (Mercator).
 */
function readView(map: L.Map): View {
  const b = map.getBounds().pad(0.25);
  return {
    bbox: [b.getWest(), clamp(b.getSouth(), -85, 85), b.getEast(), clamp(b.getNorth(), -85, 85)],
    zoom: Math.floor(map.getZoom()),
  };
}

/** Shift a [-180,180] longitude by ±360 onto the world copy the viewport is showing. */
function toViewLng(lng: number, bbox: View['bbox']): number {
  const [west, , east] = bbox;
  if (east - west >= 360) return lng;
  let out = lng;
  while (out < west) out += 360;
  while (out > east) out -= 360;
  return out < west ? lng : out; // not inside after shifting (padding edge) → leave as-is
}

function isActivationKey(e: L.LeafletKeyboardEvent): boolean {
  const k = e.originalEvent.key;
  return k === 'Enter' || k === ' ' || k === 'Spacebar';
}

function ClusterMarker({
  lat,
  lng,
  count,
  counts,
  onActivate,
}: {
  lat: number;
  lng: number;
  count: number;
  counts: StageCounts;
  onActivate: (fromKeyboard: boolean) => void;
}) {
  // Key the icon on its HTML so a re-render with equal counts never swaps the DOM node (which would
  // drop keyboard focus mid-pan).
  const html = clusterIconHtml(counts, count);
  const size = clusterSize(count);
  const icon = useMemo(
    () => L.divIcon({ className: 'analytics-cluster', html, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
    [html, size],
  );
  return (
    <Marker
      position={[lat, lng]}
      icon={icon}
      eventHandlers={{
        click: () => onActivate(false),
        keydown: (e) => {
          if (!isActivationKey(e)) return;
          e.originalEvent.preventDefault();
          onActivate(true);
        },
      }}
    />
  );
}

function PinMarker({
  point,
  displayLng,
  selected,
  onActivate,
}: {
  point: GeoPoint;
  /** Longitude to DRAW at (the visible world copy); `point.lng` stays the real one for callbacks. */
  displayLng?: number;
  selected: boolean;
  onActivate?: (p: GeoPoint) => void;
}) {
  const ref = useRef<L.Marker | null>(null);
  const icon = pinIcon(point.furthestStage);
  // Re-applied when the ICON changes too: a new stage → Marker.setIcon replaces the pin's DOM node,
  // which would otherwise silently drop the selected highlight. (The Marker child's own icon update
  // runs before this parent effect, so the fresh node is the one styled.)
  useEffect(() => {
    const el = ref.current?.getElement();
    const pin = el?.querySelector<HTMLElement>('[data-pin]');
    if (!pin) return;
    pin.style.borderColor = selected ? '#111827' : '#fff';
    pin.style.transform = selected ? 'rotate(-45deg) scale(1.4)' : 'rotate(-45deg)';
    el?.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }, [selected, icon]);
  return (
    <Marker
      ref={ref}
      position={[point.lat, displayLng ?? point.lng]}
      icon={icon}
      zIndexOffset={selected ? 1000 : 0}
      eventHandlers={
        onActivate
          ? {
              click: () => onActivate(point),
              keydown: (e) => {
                if (!isActivationKey(e)) return;
                e.originalEvent.preventDefault();
                onActivate(point);
              },
            }
          : undefined
      }
    />
  );
}

/** Renders ONLY the clusters / pins intersecting the viewport, recomputed on (debounced) moveend. */
function ClusterLayer({
  points,
  index,
  selectedSiteId,
  onPinSelect,
}: {
  points: GeoPoint[];
  index: ClusterIndex;
  selectedSiteId?: string | null;
  onPinSelect?: (p: GeoPoint) => void;
}) {
  const map = useMap();
  const [view, setView] = useState<View>(() => readView(map));
  const timer = useRef<{ id: ReturnType<typeof setTimeout> | null }>({ id: null });

  useMapEvents({
    moveend: () => {
      const t = timer.current;
      if (t.id) clearTimeout(t.id);
      t.id = setTimeout(() => {
        t.id = null;
        setView(readView(map));
      }, VIEW_DEBOUNCE_MS);
    },
  });

  useEffect(() => {
    const t = timer.current;
    return () => {
      if (t.id) clearTimeout(t.id);
    };
  }, []);

  // Fit every outlet in view once per data set (first load + stage toggle). The resulting moveend
  // recomputes the visible clusters. Also re-run by MapSizeSync when the map first gets a real size
  // (a fit against a 0-px container picks a useless zoom and leaves the map blank).
  const fit = useCallback(() => {
    const b = pointsBounds(points);
    if (!b) return;
    const [w, s, e, n] = b;
    if (w === e && s === n) map.setView([s, w], 14);
    else map.fitBounds([[s, w], [n, e]], { padding: [30, 30], maxZoom: 14 });
  }, [points, map]);
  useEffect(() => {
    fit();
  }, [fit]);

  const features = useMemo(() => index.getClusters(view.bbox, view.zoom), [index, view]);

  return (
    <>
      <MapSizeSync onBecameVisible={fit} />
      {features.map((f) => {
        const [rawLng, lat] = f.geometry.coordinates;
        // Draw on the world copy in view (a pan across the antimeridian); callbacks keep the real lng.
        const lng = toViewLng(rawLng, view.bbox);
        if (isCluster(f)) {
          const p = f.properties;
          const id = p.cluster_id;
          return (
            <ClusterMarker
              key={`c${id}`}
              lat={lat}
              lng={lng}
              count={p.point_count}
              counts={p}
              onActivate={(fromKeyboard) => {
                const zoom = Math.min(index.getClusterExpansionZoom(id), CLUSTER_MAX_ZOOM + 1);
                map.setView([lat, lng], Math.max(zoom, map.getZoom() + 1));
                // The bubble is gone after the zoom — park keyboard focus on the map, not <body>.
                if (fromKeyboard) map.getContainer().focus();
              }}
            />
          );
        }
        const pin = f.properties;
        return (
          <PinMarker
            key={`p${pin.siteId}`}
            point={{ siteId: pin.siteId, lat, lng: rawLng, furthestStage: pin.stage }}
            displayLng={lng}
            selected={pin.siteId === selectedSiteId}
            onActivate={onPinSelect}
          />
        );
      })}
    </>
  );
}

export interface GeoMapInnerProps {
  points: GeoPoint[];
  /** A single outlet pin was tapped / activated. */
  onPinSelect?: (point: GeoPoint) => void;
  /** The outlet whose details are open (its pin is highlighted). */
  selectedSiteId?: string | null;
}

export default function GeoMapInner({ points, onPinSelect, selectedSiteId }: GeoMapInnerProps) {
  // Built once per data set — the expensive step (≈ tens of ms at 40k points).
  const index = useMemo(() => buildClusterIndex(points), [points]);
  const center: [number, number] = useMemo(() => {
    const b = pointsBounds(points);
    return b ? [(b[1] + b[3]) / 2, (b[0] + b[2]) / 2] : INDIA_CENTER;
  }, [points]);

  return (
    // `isolate relative z-0` gives the map its OWN stacking context. Leaflet assigns very high
    // z-indexes internally (panes 400, controls 1000); without an isolated context those escape
    // and render above page modals (the drill-down sheet). Containing them here is the root fix.
    <MapContainer
      center={center}
      zoom={points.length ? 11 : 5}
      maxZoom={19}
      scrollWheelZoom
      // Panning past ±180° jumps back onto the main world copy, so the view (and its bbox) stays
      // near [-180, 180]; readView/toViewLng cover the remaining overlap at the edges.
      worldCopyJump
      className="h-full w-full isolate relative z-0"
      style={{ height: '100%', width: '100%' }}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        maxZoom={19}
      />
      <ClusterLayer points={points} index={index} selectedSiteId={selectedSiteId} onPinSelect={onPinSelect} />
    </MapContainer>
  );
}
