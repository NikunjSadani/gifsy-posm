'use client';

/**
 * Keeps a Leaflet map's cached size in step with its container. Leaflet measures the container ONCE
 * when it mounts; if the map mounts while its box is still 0 px (a dynamic import resolving before
 * layout settles, a tab/section revealed later, a flex/grid parent still sizing) it draws no tiles
 * until something calls `invalidateSize()` — users saw an empty grey map until they resized the window.
 *
 * Render this INSIDE a `<MapContainer>`. It re-measures on the next frame and whenever the container
 * resizes (ResizeObserver), keeping the view centred. If it MOUNTED at 0 px, `onBecameVisible` runs
 * once, the first time the box gets a real size, so the caller can redo a fit computed against the
 * 0-px box (later hide/show or resizes only re-measure — the user's pan/zoom is kept).
 */

import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';

export function MapSizeSync({ onBecameVisible }: { onBecameVisible?: () => void }) {
  const map = useMap();
  const cbRef = useRef(onBecameVisible);
  useEffect(() => {
    cbRef.current = onBecameVisible;
  }, [onBecameVisible]);

  useEffect(() => {
    const el = map.getContainer();
    const isEmpty = () => el.clientWidth === 0 || el.clientHeight === 0;
    // Re-fit ONLY the first time the box gets a real size (a fit made against 0 px is useless). Later
    // hide/show or resizes just re-measure — never throw away the user's own pan/zoom.
    let needsFit = isEmpty();
    const sync = () => {
      if (isEmpty()) return;
      // Default `pan: true` keeps the CENTRE fixed while the size changes (pan:false would pin the
      // top-left corner and slide the content off-centre).
      map.invalidateSize();
      if (needsFit) {
        needsFit = false;
        cbRef.current?.();
      }
    };
    const raf = requestAnimationFrame(sync);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => sync()) : null;
    ro?.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [map]);

  return null;
}

export default MapSizeSync;
