/* ─── Outlet-map clustering — pure helpers (no React, no Leaflet) ─────────────────
   The admin / vendor-HO execution map plots up to 50,000 outlets. Rendering one DOM marker per
   outlet freezes the browser, so points are clustered CLIENT-SIDE with `supercluster`: the index
   is built once per data set, and on every (debounced) pan/zoom only the clusters/pins inside the
   viewport are asked for — no network. Each cluster carries per-stage counts (map/reduce) so its
   bubble can draw a donut of the stage mix, keeping coverage gaps visible when zoomed out.
   See docs/plans/ADMIN-MAP-CLUSTERING-PLAN.md.
─────────────────────────────────────────────────────────────────────────────── */

import Supercluster from 'supercluster';
import { STAGE_COLORS, STAGE_ORDER, type FurthestStage, type GeoPoint } from './api';

/** Clusters are generated up to this zoom; above it every outlet is its own pin. */
export const CLUSTER_MAX_ZOOM = 16;
/**
 * Cluster radius in screen pixels. Must be well above the largest bubble (60 px, see clusterSize):
 * supercluster places a cluster at its points' weighted centre, so two neighbouring clusters can sit
 * closer than the radius — at 60 px the bubbles visibly overlapped and hid each other's counts.
 */
export const CLUSTER_RADIUS = 100;

/** Per-point properties held in the index. */
export interface PinProps {
  siteId: string;
  stage: FurthestStage;
}

/**
 * Per-cluster accumulated properties: one FLAT numeric count per stage. Flat (not an array) on
 * purpose — supercluster only SHALLOW-clones cluster props between zoom levels, so a nested array
 * mutated in `reduce` would corrupt the lower-zoom cluster it was copied from.
 */
export type StageCounts = Record<FurthestStage, number>;

export type ClusterIndex = Supercluster<PinProps, StageCounts>;
export type ClusterOrPin = Supercluster.ClusterFeature<StageCounts> | Supercluster.PointFeature<PinProps>;

export function emptyCounts(): StageCounts {
  return { NONE: 0, RECCED: 0, ASM_APPROVED: 0, HO_APPROVED: 0, INSTALLED: 0, AUDITED: 0 };
}

/** supercluster `map`: a single point → counts with a 1 in its own stage. Always a NEW object. */
export function mapStageCounts(p: PinProps): StageCounts {
  const c = emptyCounts();
  c[p.stage in c ? p.stage : 'NONE'] = 1;
  return c;
}

/** supercluster `reduce`: fold `props` into `acc` (mutates `acc`, per the supercluster contract). */
export function reduceStageCounts(acc: StageCounts, props: Readonly<StageCounts>): void {
  for (const s of STAGE_ORDER) acc[s] += props[s] ?? 0;
}

/** Build the clustering index for one data set (call once per points array). */
export function buildClusterIndex(points: GeoPoint[]): ClusterIndex {
  const index = new Supercluster<PinProps, StageCounts>({
    radius: CLUSTER_RADIUS,
    maxZoom: CLUSTER_MAX_ZOOM,
    map: mapStageCounts,
    reduce: reduceStageCounts,
  });
  index.load(
    points.map((p) => ({
      type: 'Feature' as const,
      properties: { siteId: p.siteId, stage: p.furthestStage },
      geometry: { type: 'Point' as const, coordinates: [p.lng, p.lat] },
    })),
  );
  return index;
}

export function isCluster(f: ClusterOrPin): f is Supercluster.ClusterFeature<StageCounts> {
  return (f.properties as { cluster?: boolean }).cluster === true;
}

/** Bounding box `[west, south, east, north]` of the points, or null for an empty set. */
export function pointsBounds(points: GeoPoint[]): [number, number, number, number] | null {
  if (points.length === 0) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const p of points) {
    if (p.lng < w) w = p.lng;
    if (p.lng > e) e = p.lng;
    if (p.lat < s) s = p.lat;
    if (p.lat > n) n = p.lat;
  }
  return [w, s, e, n];
}

// ─── Labels ────────────────────────────────────────────────────────────────────

/** Bubble count text: "1,240" up to 9,999; compact above ("12.4k", "124k", "1.2M"). */
export function formatClusterCount(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-US');
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k < 100 ? (Math.floor(k * 10) / 10).toString() : Math.floor(k).toString()}k`;
  }
  return `${(Math.floor(n / 100_000) / 10).toString()}M`;
}

/** Stage words for screen-reader cluster labels ("800 recced"). */
const STAGE_WORDS: Record<FurthestStage, string> = {
  NONE: 'not started',
  RECCED: 'recced',
  ASM_APPROVED: 'ASM approved',
  HO_APPROVED: 'HO approved',
  INSTALLED: 'installed',
  AUDITED: 'audited',
};

/** e.g. "1,240 outlets: 800 recced, 440 not started. Zoom in" — stages in STAGE_ORDER, zeros omitted. */
export function clusterAriaLabel(counts: StageCounts, total: number): string {
  const parts = STAGE_ORDER.filter((s) => counts[s] > 0).map(
    (s) => `${counts[s].toLocaleString('en-US')} ${STAGE_WORDS[s]}`,
  );
  const head = `${total.toLocaleString('en-US')} outlet${total === 1 ? '' : 's'}`;
  return `${parts.length ? `${head}: ${parts.join(', ')}` : head}. Zoom in`;
}

// ─── Donut geometry ────────────────────────────────────────────────────────────

export interface DonutSegment {
  stage: FurthestStage;
  count: number;
  /** Share of the cluster, 0..1. */
  fraction: number;
  /** Stroke length along the ring (same unit as `circumference`). */
  length: number;
  /** Distance along the ring where the segment starts (from 12 o'clock, clockwise). */
  offset: number;
}

/**
 * Proportional ring segments for a cluster's stage mix, in STAGE_ORDER, zero stages omitted.
 * Lengths sum to `circumference`. The denominator is the sum of the counts (not the cluster's
 * point_count) so the ring always closes exactly.
 */
export function donutSegments(counts: StageCounts, circumference: number): DonutSegment[] {
  const sum = STAGE_ORDER.reduce((a, s) => a + Math.max(0, counts[s] ?? 0), 0);
  if (sum <= 0) return [];
  const out: DonutSegment[] = [];
  let offset = 0;
  for (const s of STAGE_ORDER) {
    const count = Math.max(0, counts[s] ?? 0);
    if (count === 0) continue;
    const fraction = count / sum;
    const length = fraction * circumference;
    out.push({ stage: s, count, fraction, length, offset });
    offset += length;
  }
  return out;
}

/** Bubble diameter in px — never under 44 (minimum tap target), larger for bigger clusters. */
export function clusterSize(total: number): number {
  if (total < 100) return 44;
  if (total < 1000) return 52;
  return 60;
}

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/**
 * The cluster bubble's HTML: an SVG donut (one stroked arc per stage) around a white disc with
 * the count, plus visually-hidden text so the (Leaflet-focusable, role=button) icon has an
 * accessible name. Built as a string because Leaflet divIcons take HTML.
 */
export function clusterIconHtml(counts: StageCounts, total: number): string {
  const size = clusterSize(total);
  const stroke = size >= 60 ? 9 : 8;
  const r = (size - stroke) / 2;
  const c = size / 2;
  const circ = 2 * Math.PI * r;
  const segs = donutSegments(counts, circ)
    .map(
      (g) =>
        `<circle cx="${c}" cy="${c}" r="${r.toFixed(2)}" fill="none" stroke="${STAGE_COLORS[g.stage]}" stroke-width="${stroke}" ` +
        `stroke-dasharray="${g.length.toFixed(3)} ${(circ - g.length).toFixed(3)}" stroke-dashoffset="${(-g.offset).toFixed(3)}" ` +
        `data-stage="${g.stage}"/>`,
    )
    .join('');
  const label = escapeXml(clusterAriaLabel(counts, total));
  const text = escapeXml(formatClusterCount(total));
  return (
    `<span class="sr-only">${label}</span>` +
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))">` +
    `<circle cx="${c}" cy="${c}" r="${(c - 0.5).toFixed(2)}" fill="#fff"/>` +
    `<g transform="rotate(-90 ${c} ${c})">${segs}</g>` +
    `<text x="${c}" y="${c}" text-anchor="middle" dominant-baseline="central" font-family="system-ui,sans-serif" ` +
    `font-size="${size >= 60 ? 12 : 11}" font-weight="700" fill="#111827">${text}</text>` +
    `</svg>`
  );
}
