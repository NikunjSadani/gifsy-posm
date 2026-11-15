import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url) } }));

import {
  decodeGeo,
  fetchGeo,
  fetchGeoSite,
  geoTruncationNote,
  STAGE_ORDER,
  type GeoPoint,
  type GeoWire,
} from '../api';
import {
  buildClusterIndex,
  clusterAriaLabel,
  clusterIconHtml,
  clusterSize,
  donutSegments,
  emptyCounts,
  formatClusterCount,
  isCluster,
  mapStageCounts,
  pointsBounds,
  reduceStageCounts,
  CLUSTER_MAX_ZOOM,
} from '../geo-cluster';

beforeEach(() => {
  apiGet.mockReset();
});

const WORLD: [number, number, number, number] = [-180, -85, 180, 85];

// ─── decodeGeo ─────────────────────────────────────────────────────────────────

describe('decodeGeo — compact payload → typed points', () => {
  it('maps each [siteId, lat, lng, stageIndex] tuple through the stages table', () => {
    const wire: GeoWire = {
      stages: [...STAGE_ORDER],
      points: [
        ['a', 19.07, 72.87, 0],
        ['b', 28.61, 77.2, 1],
        ['c', 12.97, 77.59, 5],
      ],
      total: 3,
      truncated: false,
    };
    expect(decodeGeo(wire)).toEqual({
      points: [
        { siteId: 'a', lat: 19.07, lng: 72.87, furthestStage: 'NONE' },
        { siteId: 'b', lat: 28.61, lng: 77.2, furthestStage: 'RECCED' },
        { siteId: 'c', lat: 12.97, lng: 77.59, furthestStage: 'AUDITED' },
      ],
      total: 3,
      truncated: false,
    });
  });

  it('honours a stages table in a different order than STAGE_ORDER', () => {
    const r = decodeGeo({ stages: ['AUDITED', 'NONE'], points: [['a', 1, 2, 0], ['b', 1, 2, 1]], total: 2, truncated: false });
    expect(r.points.map((p) => p.furthestStage)).toEqual(['AUDITED', 'NONE']);
  });

  it('falls back to NONE for an unknown / out-of-range stage index', () => {
    const r = decodeGeo({ stages: ['RECCED', 'MYSTERY'], points: [['a', 1, 2, 1], ['b', 1, 2, 7], ['c', 1, 2, -1]], total: 3, truncated: false });
    expect(r.points.map((p) => p.furthestStage)).toEqual(['NONE', 'NONE', 'NONE']);
  });

  it('drops tuples that cannot be plotted (bad coords / blank id)', () => {
    const r = decodeGeo({
      stages: ['NONE'],
      points: [
        ['ok', 10, 20, 0],
        ['', 10, 20, 0],
        ['nan', Number.NaN, 20, 0],
        ['far', 95, 20, 0],
        ['lng', 10, 200, 0],
      ] as GeoWire['points'],
      total: 5,
      truncated: false,
    });
    expect(r.points.map((p) => p.siteId)).toEqual(['ok']);
    expect(r.total).toBe(5);
  });

  it('carries total + truncated through (total never below the decoded count)', () => {
    expect(decodeGeo({ stages: [], points: [], total: 61_204, truncated: true })).toMatchObject({ total: 61_204, truncated: true });
    expect(decodeGeo({ stages: ['NONE'], points: [['a', 1, 1, 0]], total: 0, truncated: false }).total).toBe(1);
  });
});

describe('fetchGeo / fetchGeoSite', () => {
  it('fetchGeo requests the stage lens and returns DECODED points', async () => {
    apiGet.mockResolvedValue({ success: true, data: { stages: ['NONE', 'RECCED'], points: [['s1', 19, 72, 1]], total: 1, truncated: false } });
    const res = await fetchGeo('install');
    expect(apiGet).toHaveBeenCalledWith('/api/analytics/geo?stage=install');
    expect(res).toEqual({ success: true, data: { points: [{ siteId: 's1', lat: 19, lng: 72, furthestStage: 'RECCED' }], total: 1, truncated: false } });
  });

  it('fetchGeo passes an error straight through', async () => {
    apiGet.mockResolvedValue({ success: false, error: 'nope', status: 500 });
    expect(await fetchGeo('recce')).toEqual({ success: false, error: 'nope', status: 500 });
  });

  it('fetchGeoSite hits the per-site endpoint (id encoded) and normalises nullable fields', async () => {
    apiGet.mockResolvedValue({ success: true, data: { siteId: 'a/b', code: 'K1', name: 'Shop', furthestStage: 'INSTALLED' } });
    const res = await fetchGeoSite('a/b');
    expect(apiGet).toHaveBeenCalledWith('/api/analytics/geo/site/a%2Fb');
    expect(res).toEqual({
      success: true,
      data: { siteId: 'a/b', code: 'K1', name: 'Shop', town: null, vendorName: null, latestStatus: null, latestStatusLabel: null, furthestStage: 'INSTALLED' },
    });
  });
});

describe('geoTruncationNote — only past the cap', () => {
  it('is null when not truncated, or when nothing is actually missing', () => {
    expect(geoTruncationNote(13_000, 13_000, false)).toBeNull();
    expect(geoTruncationNote(50_000, 50_000, true)).toBeNull();
    expect(geoTruncationNote(50_000, 61_204, undefined)).toBeNull();
  });
  it('names shown vs total when the backend capped the set', () => {
    expect(geoTruncationNote(50_000, 61_204, true)).toBe('Showing 50,000 of 61,204 outlets');
  });
});

// ─── clustering ────────────────────────────────────────────────────────────────

const pt = (siteId: string, lat: number, lng: number, furthestStage: GeoPoint['furthestStage']): GeoPoint => ({
  siteId,
  lat,
  lng,
  furthestStage,
});

describe('cluster map/reduce — per-stage counts', () => {
  it('map gives a fresh one-hot object per point', () => {
    const a = mapStageCounts({ siteId: 'x', stage: 'RECCED' });
    const b = mapStageCounts({ siteId: 'y', stage: 'RECCED' });
    expect(a).toEqual({ ...emptyCounts(), RECCED: 1 });
    expect(a).not.toBe(b);
  });

  it('reduce sums stage-wise into the accumulator', () => {
    const acc = { ...emptyCounts(), RECCED: 2, AUDITED: 1 };
    reduceStageCounts(acc, { ...emptyCounts(), RECCED: 3, NONE: 4 });
    expect(acc).toEqual({ ...emptyCounts(), RECCED: 5, AUDITED: 1, NONE: 4 });
  });

  it('a real supercluster index yields clusters whose stage counts add up, at every zoom', () => {
    // 3 tight groups across India, mixed stages.
    const pts: GeoPoint[] = [];
    const stages = STAGE_ORDER;
    let i = 0;
    for (const [lat, lng] of [[19.07, 72.87], [28.61, 77.2], [12.97, 77.59]]) {
      for (let k = 0; k < 40; k++) pts.push(pt(`s${i}`, lat + k * 0.0005, lng + k * 0.0005, stages[i++ % stages.length]));
    }
    const expectTotals = emptyCounts();
    for (const p of pts) expectTotals[p.furthestStage] += 1;

    const index = buildClusterIndex(pts);
    for (const zoom of [0, 3, 6, 10, 14]) {
      const feats = index.getClusters(WORLD, zoom);
      const got = emptyCounts();
      let n = 0;
      for (const f of feats) {
        if (isCluster(f)) {
          const sum = STAGE_ORDER.reduce((a, s) => a + f.properties[s], 0);
          expect(sum).toBe(f.properties.point_count); // a cluster's mix always matches its size
          for (const s of STAGE_ORDER) got[s] += f.properties[s];
          n += f.properties.point_count;
        } else {
          got[f.properties.stage] += 1;
          n += 1;
        }
      }
      expect(n).toBe(pts.length);
      expect(got).toEqual(expectTotals);
    }
  });

  it('zoomed fully out a single tight group is one cluster with the exact mix', () => {
    const pts = [pt('a', 19, 72, 'RECCED'), pt('b', 19.0001, 72, 'RECCED'), pt('c', 19, 72.0001, 'AUDITED')];
    const [f] = buildClusterIndex(pts).getClusters(WORLD, 2);
    expect(isCluster(f)).toBe(true);
    if (!isCluster(f)) return;
    expect(f.properties.point_count).toBe(3);
    expect(f.properties.RECCED).toBe(2);
    expect(f.properties.AUDITED).toBe(1);
    expect(f.properties.NONE).toBe(0);
  });

  it('above CLUSTER_MAX_ZOOM every outlet is its own pin', () => {
    const pts = [pt('a', 19, 72, 'RECCED'), pt('b', 19.0005, 72, 'NONE')];
    const feats = buildClusterIndex(pts).getClusters(WORLD, CLUSTER_MAX_ZOOM + 1);
    expect(feats.every((f) => !isCluster(f))).toBe(true);
    expect(feats.map((f) => (f.properties as { siteId: string }).siteId).sort()).toEqual(['a', 'b']);
  });

  it('pointsBounds is [west, south, east, north] and null when empty', () => {
    expect(pointsBounds([])).toBeNull();
    expect(pointsBounds([pt('a', 10, 70, 'NONE'), pt('b', 20, 80, 'NONE'), pt('c', 15, 75, 'NONE')])).toEqual([70, 10, 80, 20]);
  });
});

describe('donutSegments — proportional ring', () => {
  it('segment lengths are proportional to stage counts and close the ring', () => {
    const circ = 100;
    const segs = donutSegments({ ...emptyCounts(), NONE: 1, RECCED: 3, AUDITED: 6 }, circ);
    expect(segs.map((s) => s.stage)).toEqual(['NONE', 'RECCED', 'AUDITED']); // STAGE_ORDER, zeros omitted
    const close = (got: number[], want: number[]) => {
      expect(got).toHaveLength(want.length);
      got.forEach((g, i) => expect(g).toBeCloseTo(want[i], 9));
    };
    close(segs.map((s) => s.length), [10, 30, 60]);
    close(segs.map((s) => s.offset), [0, 10, 40]);
    close(segs.map((s) => s.fraction), [0.1, 0.3, 0.6]);
    expect(segs.reduce((a, s) => a + s.length, 0)).toBeCloseTo(circ);
  });

  it('a single-stage cluster is one full ring; an empty one has no segments', () => {
    expect(donutSegments({ ...emptyCounts(), INSTALLED: 9 }, 50)).toEqual([
      { stage: 'INSTALLED', count: 9, fraction: 1, length: 50, offset: 0 },
    ]);
    expect(donutSegments(emptyCounts(), 50)).toEqual([]);
  });

  it('the icon HTML draws one stroked arc per non-zero stage with the count text', () => {
    const html = clusterIconHtml({ ...emptyCounts(), RECCED: 800, NONE: 440 }, 1240);
    expect(html.match(/data-stage="/g)).toHaveLength(2);
    expect(html).toContain('data-stage="NONE"');
    expect(html).toContain('data-stage="RECCED"');
    expect(html).toContain('>1,240</text>');
    expect(html).toContain('1,240 outlets: 440 not started, 800 recced. Zoom in');
  });
});

describe('labels', () => {
  it('formatClusterCount: grouped up to 9,999, compact above', () => {
    expect(formatClusterCount(7)).toBe('7');
    expect(formatClusterCount(1240)).toBe('1,240');
    expect(formatClusterCount(9999)).toBe('9,999');
    expect(formatClusterCount(12_480)).toBe('12.4k');
    expect(formatClusterCount(40_000)).toBe('40k');
    expect(formatClusterCount(124_000)).toBe('124k');
    expect(formatClusterCount(1_250_000)).toBe('1.2M');
  });

  it('clusterAriaLabel names every non-zero stage', () => {
    expect(clusterAriaLabel({ ...emptyCounts(), RECCED: 800, AUDITED: 40, NONE: 400 }, 1240)).toBe(
      '1,240 outlets: 400 not started, 800 recced, 40 audited. Zoom in',
    );
  });

  it('bubbles are never smaller than a 44px tap target', () => {
    expect(clusterSize(2)).toBeGreaterThanOrEqual(44);
    expect(clusterSize(500)).toBeGreaterThanOrEqual(44);
    expect(clusterSize(40_000)).toBeGreaterThanOrEqual(44);
  });
});
