import { describe, it, expect } from 'vitest';
import {
  distanceBand,
  maxDistanceFromRecce,
  unknownDistanceCount,
  DEFAULT_FENCE_RADIUS_METERS,
} from '@/lib/audit/api';

describe('distanceBand — colour band of a recce↔install distance by the geofence radius R', () => {
  it('≤ R → near; ≤ 2R → warn; > 2R → far (boundaries inclusive)', () => {
    expect(distanceBand(0, 50)).toBe('near');
    expect(distanceBand(50, 50)).toBe('near');
    expect(distanceBand(51, 50)).toBe('warn');
    expect(distanceBand(100, 50)).toBe('warn');
    expect(distanceBand(101, 50)).toBe('far');
  });

  it('bands on the ROUNDED metres shown ("100 m" at R = 100 is green)', () => {
    expect(distanceBand(100.4, 100)).toBe('near'); // displays "100 m"
    expect(distanceBand(100.5, 100)).toBe('warn'); // displays "101 m"
    expect(distanceBand(50.1, 50)).toBe('near');
  });

  it('null / undefined / NaN distance → unknown', () => {
    expect(distanceBand(null, 50)).toBe('unknown');
    expect(distanceBand(undefined, 50)).toBe('unknown');
    expect(distanceBand(Number.NaN, 50)).toBe('unknown');
  });

  it('an absent / invalid radius falls back to the fixed 100 m default', () => {
    expect(DEFAULT_FENCE_RADIUS_METERS).toBe(100);
    expect(distanceBand(100, undefined)).toBe('near');
    expect(distanceBand(150, null)).toBe('warn');
    expect(distanceBand(201, 0)).toBe('far');
  });
});

describe('maxDistanceFromRecce — the worst element', () => {
  it('returns the largest known distance, ignoring unknowns', () => {
    expect(
      maxDistanceFromRecce([{ distanceFromRecce: 12 }, { distanceFromRecce: null }, { distanceFromRecce: 340 }]),
    ).toBe(340);
  });

  it('null when no element has a known distance (or there are no elements)', () => {
    expect(maxDistanceFromRecce([{ distanceFromRecce: null }])).toBeNull();
    expect(maxDistanceFromRecce([])).toBeNull();
  });
});

describe('unknownDistanceCount', () => {
  it('counts elements with no known distance', () => {
    expect(unknownDistanceCount([{ distanceFromRecce: 12 }, { distanceFromRecce: null }, { distanceFromRecce: Number.NaN }])).toBe(2);
    expect(unknownDistanceCount([{ distanceFromRecce: 12 }])).toBe(0);
  });
});
