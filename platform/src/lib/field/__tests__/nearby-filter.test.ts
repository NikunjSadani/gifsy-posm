import { describe, it, expect } from 'vitest';
import { filterNearbySites, type NearbyFilter } from '@/lib/field/nearby-filter';
import type { NearbySite } from '@/lib/field/sites';

/** Minimal nearby-row factory (only the fields the filter touches). */
function site(id: string, extra: Partial<NearbySite> = {}): NearbySite {
  return {
    id,
    code: `C${id}`,
    name: `Site ${id}`,
    phone: null,
    lat: '19.0',
    lng: '72.8',
    town: null,
    rsCode: null,
    rsName: null,
    beatName: null,
    pincode: null,
    vendorId: null,
    asmUserId: null,
    gsbAllowed: true,
    status: 'ACTIVE',
    distanceMeters: 0,
    recceToDo: false,
    readyToInstall: false,
    stage: 'RECCE_PENDING',
    ...extra,
  };
}

describe('filterNearbySites (flags from the single nearby payload)', () => {
  const sites = [site('a', { recceToDo: true }), site('b', { readyToInstall: true }), site('c')];

  it('"all" returns every site unchanged', () => {
    expect(filterNearbySites(sites, 'all')).toEqual(sites);
  });

  it('"recce" keeps only recceToDo rows', () => {
    expect(filterNearbySites(sites, 'recce').map((s) => s.id)).toEqual(['a']);
  });

  it('"install" keeps only readyToInstall rows', () => {
    expect(filterNearbySites(sites, 'install').map((s) => s.id)).toEqual(['b']);
  });

  it('returns an empty list when nothing matches', () => {
    expect(filterNearbySites([site('x')], 'recce')).toEqual([]);
  });

  it('never mutates the input array', () => {
    const copy = [...sites];
    filterNearbySites(sites, 'install');
    expect(sites).toEqual(copy);
  });

  it('covers the NearbyFilter union', () => {
    const filters: NearbyFilter[] = ['all', 'recce', 'install'];
    expect(filters).toHaveLength(3);
  });
});
