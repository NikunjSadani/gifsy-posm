import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the network edge so we can assert the exact URLs the fetch helpers build.
const { get } = vi.hoisted(() => ({
  get: vi.fn<(url: string, opts?: { signal?: AbortSignal }) => Promise<unknown>>(() => Promise.resolve({ success: true, data: {} })),
}));
vi.mock('@/lib/api-client', () => ({ api: { get, post: vi.fn() } }));

import {
  fetchSites, fetchRsCodes, fetchBeats, fetchAllSites, fetchNearbySites, SITES_PAGE_SIZE, FETCH_ALL_MAX_PAGES,
} from '@/lib/field/sites';

describe('fetchSites — query building', () => {
  beforeEach(() => get.mockClear());
  const urlOf = () => get.mock.calls[0][0] as string;

  it('sends each selected beat as a repeated beatNames param', () => {
    void fetchSites({ rsCode: 'RS1', beatNames: ['Beat A', 'Beat B'], pendingRecce: true });
    const url = urlOf();
    expect(url).toContain('rsCode=RS1');
    expect(url).toContain('beatNames=Beat+A');
    expect(url).toContain('beatNames=Beat+B');
    expect(url).toContain('pendingRecce=true');
  });

  it('omits beatNames when none set (empty or absent)', () => {
    void fetchSites({ rsCode: 'RS1', beatNames: [] });
    expect(urlOf()).not.toContain('beatNames=');
    get.mockClear();
    void fetchSites({ rsCode: 'RS1' });
    expect(urlOf()).not.toContain('beatNames=');
  });

  it('no longer sends the legacy single beatName param', () => {
    void fetchSites({ rsCode: 'RS1', beatNames: ['Beat A'] });
    expect(urlOf()).not.toContain('beatName=Beat');
  });
});

describe('fetchAllSites — drains every page before returning', () => {
  beforeEach(() => get.mockReset());

  const fakeSite = (id: string) => ({ id, code: id, name: id, lat: null, lng: null });

  it('pages through until the server runs out, merging all rows', async () => {
    // Page 1 is full (SITES_PAGE_SIZE rows) → another fetch; page 2 is short → stop.
    const pageFull = Array.from({ length: SITES_PAGE_SIZE }, (_, i) => fakeSite(`p1-${i}`));
    const pageTail = [fakeSite('p2-0'), fakeSite('p2-1')];
    const total = SITES_PAGE_SIZE + pageTail.length;
    get.mockImplementation((url: string) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      const sites = page === 1 ? pageFull : pageTail;
      return Promise.resolve({ success: true, data: { sites, total, page, limit: SITES_PAGE_SIZE } });
    });

    const res = await fetchAllSites({ rsCode: 'RS1' });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.sites).toHaveLength(total);
      expect(res.data.total).toBe(total);
    }
    expect(get).toHaveBeenCalledTimes(2); // page 1 (full) + page 2 (short → stop)
  });

  it('stops after one page when the first page already covers the total', async () => {
    const sites = [fakeSite('a'), fakeSite('b')];
    get.mockResolvedValue({ success: true, data: { sites, total: 2, page: 1, limit: SITES_PAGE_SIZE } });
    const res = await fetchAllSites({ rsCode: 'RS1' });
    expect(get).toHaveBeenCalledTimes(1);
    if (res.success) expect(res.data.sites).toHaveLength(2);
  });

  it('short-circuits to the error when a page fails (no partial sort)', async () => {
    get.mockResolvedValue({ success: false, error: 'boom', status: 500 });
    const res = await fetchAllSites({ rsCode: 'RS1' });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toBe('boom');
  });

  it(`is bounded: at most ${FETCH_ALL_MAX_PAGES} requests, then an honest "narrow the filter" error (no storm)`, async () => {
    const full = Array.from({ length: SITES_PAGE_SIZE }, (_, i) => fakeSite(`x-${i}`));
    get.mockResolvedValue({ success: true, data: { sites: full, total: 99_999, page: 1, limit: SITES_PAGE_SIZE } });
    const res = await fetchAllSites({ rsCode: 'RS1' });
    expect(get).toHaveBeenCalledTimes(FETCH_ALL_MAX_PAGES);
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toMatch(/narrow the RS\/Beat filter/);
  });
});

describe('fetchNearbySites — the single nearby request', () => {
  beforeEach(() => get.mockClear());

  it('sends near=<lat>,<lng> + radiusKm and nothing paginated', () => {
    void fetchNearbySites({ lat: 19.0760123456, lng: 72.8777 }, 5);
    const url = new URL(get.mock.calls[0][0] as string, 'http://x');
    expect(url.pathname).toBe('/api/sites');
    expect(url.searchParams.get('near')).toBe('19.076012,72.877700');
    expect(url.searchParams.get('radiusKm')).toBe('5');
    expect(url.searchParams.get('page')).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('passes an AbortSignal through so a superseded request can be cancelled', () => {
    const ctrl = new AbortController();
    void fetchNearbySites({ lat: 19, lng: 72 }, 2, { signal: ctrl.signal });
    expect(get.mock.calls[0][1]).toEqual({ signal: ctrl.signal });
  });
});

describe('fetchRsCodes / fetchBeats — filter-option endpoints', () => {
  beforeEach(() => get.mockClear());

  it('fetchRsCodes hits the rs-codes endpoint', () => {
    void fetchRsCodes();
    expect(get).toHaveBeenCalledWith('/api/sites/filter-options/rs-codes');
  });

  it('fetchBeats url-encodes the rsCode', () => {
    void fetchBeats('RS/1 A');
    expect(get).toHaveBeenCalledWith('/api/sites/filter-options/beats?rsCode=RS%2F1%20A');
  });
});
