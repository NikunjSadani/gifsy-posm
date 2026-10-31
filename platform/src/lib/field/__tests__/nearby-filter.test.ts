import { describe, it, expect } from 'vitest';
import { filterNearbySites, readyToInstallSiteIds, type NearbyFilter } from '@/lib/field/nearby-filter';
import type { Site } from '@/lib/field/sites';
import type { RecceListRow } from '@/lib/field/recce-api';

/** Minimal geotagged-site factory (only the fields the filter touches). */
function site(id: string, extra: Partial<Site> = {}): Site {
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
    ...extra,
  };
}

/** Minimal recce-row factory mirroring the recce-api test fixture. */
function row(partial: Partial<RecceListRow> & Pick<RecceListRow, 'id' | 'status'>): RecceListRow {
  return {
    recceMode: 'APP',
    hoReviewStatus: 'NONE',
    version: 1,
    site: { id: `site-${partial.id}`, code: `C${partial.id}`, name: `Site ${partial.id}`, town: null },
    posmCount: 1,
    geoFenceOk: true,
    distanceMeters: 0,
    capturedAt: null,
    receivedAt: '2026-01-01T00:00:00.000Z',
    rejectionReasonCode: null,
    hoRejectionReasonCode: null,
    installStatus: null,
    ...partial,
  };
}

describe('readyToInstallSiteIds', () => {
  it('tolerates a null/garbage recce row without throwing (does not blank the whole set)', () => {
    const recces = [
      row({ id: '1', status: 'APPROVED', hoReviewStatus: 'APPROVED', site: { id: 's1', code: 'C1', name: 'A', town: null } }),
      null as unknown as RecceListRow, // malformed payload row
      { id: 'x' } as unknown as RecceListRow, // missing status
    ];
    const ids = readyToInstallSiteIds(recces);
    expect(ids.has('s1')).toBe(true);
    expect(ids.size).toBe(1);
  });

  it('returns only the site ids of HO-approved, not-yet-installed recces (READY_TO_INSTALL)', () => {
    const recces = [
      row({ id: '1', status: 'APPROVED', hoReviewStatus: 'APPROVED', site: { id: 's1', code: 'C1', name: 'A', town: null } }), // ready
      row({ id: '2', status: 'APPROVED', hoReviewStatus: 'PENDING', site: { id: 's2', code: 'C2', name: 'B', town: null } }), // awaiting HO
      row({ id: '3', status: 'SUBMITTED', site: { id: 's3', code: 'C3', name: 'C', town: null } }), // awaiting ASM
      row({ id: '4', status: 'REJECTED', site: { id: 's4', code: 'C4', name: 'D', town: null } }), // needs re-capture
      row({ id: '5', status: 'APPROVED', hoReviewStatus: 'APPROVED', installStatus: 'SUBMITTED', site: { id: 's5', code: 'C5', name: 'E', town: null } }), // already installed → dropped
    ];
    const ids = readyToInstallSiteIds(recces);
    expect([...ids].sort()).toEqual(['s1']);
  });

  it('is empty when no recce is ready to install', () => {
    expect(readyToInstallSiteIds([]).size).toBe(0);
    expect(readyToInstallSiteIds([row({ id: '1', status: 'SUBMITTED' })]).size).toBe(0);
  });

  it('collapses multiple ready recces at the same outlet to one id', () => {
    const recces = [
      row({ id: '1', status: 'APPROVED', hoReviewStatus: 'APPROVED', site: { id: 's1', code: 'C1', name: 'A', town: null } }),
      row({ id: '2', status: 'APPROVED', hoReviewStatus: 'APPROVED', site: { id: 's1', code: 'C1', name: 'A', town: null } }),
    ];
    expect([...readyToInstallSiteIds(recces)]).toEqual(['s1']);
  });
});

describe('filterNearbySites', () => {
  const sites = [site('a'), site('b'), site('c')];
  const recceIds = new Set(['a']);
  const installIds = new Set(['b', 'z' /* not plotted → dropped silently */]);

  it('"all" returns every plotted site unchanged', () => {
    expect(filterNearbySites(sites, 'all', recceIds, installIds)).toEqual(sites);
  });

  it('"recce" keeps only sites in the recce-to-do set', () => {
    expect(filterNearbySites(sites, 'recce', recceIds, installIds).map((s) => s.id)).toEqual(['a']);
  });

  it('"install" keeps only sites in the install set, ignoring ids that are not plotted', () => {
    expect(filterNearbySites(sites, 'install', recceIds, installIds).map((s) => s.id)).toEqual(['b']);
  });

  it('returns an empty list when the filter matches no plotted site', () => {
    expect(filterNearbySites(sites, 'recce', new Set(), installIds)).toEqual([]);
  });

  it('never mutates the input array', () => {
    const copy = [...sites];
    filterNearbySites(sites, 'install', recceIds, installIds);
    expect(sites).toEqual(copy);
  });

  it('covers the NearbyFilter union', () => {
    const filters: NearbyFilter[] = ['all', 'recce', 'install'];
    expect(filters).toHaveLength(3);
  });
});
