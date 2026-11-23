import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  istDateStamp,
  reportMediaSrc,
  gpsMapsUrl,
  downloadOutletReportPptx,
  downloadOutletReportXlsx,
  fetchOutletReport,
  xlsxFileStem,
  PPTX_MAX_OUTLETS,
  PHOTO_COLUMN_KEYS,
  isSortableColumn,
  nextSort,
  reportCountLabel,
} from '../outlet-execution';
import { api } from '@/lib/api-client';

// ─── istDateStamp (IST, not UTC — matches the dates shown in the report) ──────────────────────
describe('istDateStamp', () => {
  it('formats YYYY-MM-DD in Asia/Kolkata', () => {
    // 2026-08-28T02:30:00Z == 08:00 IST 28th.
    expect(istDateStamp(new Date('2026-08-28T02:30:00Z'))).toBe('2026-08-28');
  });

  it('uses the IST calendar day, not UTC, for a late-evening-IST instant (the bug fixed)', () => {
    // 2026-08-28T20:00:00Z == 01:30 IST on the 29th. toISOString() would stamp the 28th (UTC);
    // istDateStamp must stamp the 29th (IST).
    const d = new Date('2026-08-28T20:00:00Z');
    expect(d.toISOString().slice(0, 10)).toBe('2026-08-28'); // the old UTC behaviour
    expect(istDateStamp(d)).toBe('2026-08-29'); // the IST stamp now used for the filename
  });
});

// ─── reportMediaSrc (browser <img src> on the /api proxy surface) ─────────────────────────────
describe('reportMediaSrc', () => {
  it('remaps /v1 → /api, keeps /api, prefixes bare + rooted paths, and blanks empty', () => {
    expect(reportMediaSrc('/v1/media/view?key=k')).toBe('/api/media/view?key=k');
    expect(reportMediaSrc('/api/media/view?key=k')).toBe('/api/media/view?key=k');
    expect(reportMediaSrc('/media/view?key=k')).toBe('/api/media/view?key=k');
    expect(reportMediaSrc('media/view?key=k')).toBe('/api/media/view?key=k');
    expect(reportMediaSrc('')).toBe('');
  });
});

describe('gpsMapsUrl', () => {
  it('builds a Google Maps query link', () => {
    expect(gpsMapsUrl(19.1, 72.8)).toBe('https://www.google.com/maps?q=19.1,72.8');
  });
});

// ─── downloadOutletReportPptx (1–20 outlet PowerPoint export) ─────────────────────────────────
const codesOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `A${i + 1}`);

describe('downloadOutletReportPptx', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('refuses 0 outlets and more than 20 WITHOUT fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(PPTX_MAX_OUTLETS).toBe(20);

    expect(await downloadOutletReportPptx([])).toMatch(/at least one outlet/i);
    expect(await downloadOutletReportPptx(codesOf(21))).toBe('PPT export is limited to 20 outlets.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts exactly 20 outlets (and 21 that de-dupe to 20) and fetches once each', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    expect(await downloadOutletReportPptx(codesOf(20))).toBeNull();
    expect(await downloadOutletReportPptx([...codesOf(20), 'A1'])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // (URL is stubbed above, so parse the query with URLSearchParams directly.)
    const query = (fetchMock.mock.calls[0][0] as string).split('?')[1];
    expect(new URLSearchParams(query).get('outletCodes')?.split(',')).toHaveLength(20);
    await new Promise((r) => setTimeout(r, 0));
  });

  it('fetches the .pptx for the de-duped selected codes and saves the blob', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const err = await downloadOutletReportPptx(['A8', 'A8', 'B2']); // duplicate collapses
    expect(err).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('/api/reports/outlet-execution.pptx?');
    // Codes are de-duped and passed as a single comma-joined param.
    expect(decodeURIComponent(url)).toContain('outletCodes=A8,B2');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'include' });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // Flush the deferred setTimeout(revokeObjectURL, 0) WHILE the URL stub is still live, so it does
    // not fire against the restored (jsdom) URL after afterEach.
    await new Promise((r) => setTimeout(r, 0));
  });

  it('passes mode=installed and names the file installation-report when exporting the installed variant', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    let savedName = '';
    const origDownload = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'download');
    Object.defineProperty(HTMLAnchorElement.prototype, 'download', {
      configurable: true,
      set(v: string) { savedName = v; },
      get() { return savedName; },
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const err = await downloadOutletReportPptx(['A8'], 'installed');
    expect(err).toBeNull();
    expect(decodeURIComponent(fetchMock.mock.calls[0][0] as string)).toContain('mode=installed');
    expect(savedName).toMatch(/^installation-report-/);

    if (origDownload) Object.defineProperty(HTMLAnchorElement.prototype, 'download', origDownload);
    await new Promise((r) => setTimeout(r, 0));
  });

  it('recce mode omits the mode param (default)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await downloadOutletReportPptx(['A8']);
    expect(fetchMock.mock.calls[0][0] as string).not.toContain('mode=');
    await new Promise((r) => setTimeout(r, 0));
  });

  it('all + recce both export the recce slide (no mode=installed) under the recce-report name', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await downloadOutletReportPptx(['A8'], 'all');
    await downloadOutletReportPptx(['A8'], 'recce');
    for (const call of fetchMock.mock.calls) expect(call[0] as string).not.toContain('mode=installed');
    await new Promise((r) => setTimeout(r, 0));
  });

  it('maps a backend 400 to the owner message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400 }));
    expect(await downloadOutletReportPptx(['A8'])).toBe('Select 1–20 outlets for a PPT export.');
  });

  it('maps a 403 to a not-allowed message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    expect(await downloadOutletReportPptx(['A8'])).toMatch(/not allowed/i);
  });
});

// ─── All | Recce | Installed → query param + xlsx filename ───────────────────────────────────
describe('report mode wiring', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('xlsxFileStem: all keeps recce-report, recce → recce-only-report, installed → installation-report', () => {
    expect(xlsxFileStem(undefined)).toBe('recce-report');
    expect(xlsxFileStem('all')).toBe('recce-report');
    expect(xlsxFileStem('recce')).toBe('recce-only-report');
    expect(xlsxFileStem('installed')).toBe('installation-report');
  });

  it.each([
    [undefined, null],
    ['all', null],
    ['recce', 'recce'],
    ['installed', 'installed'],
  ] as const)('fetchOutletReport mode=%s sends mode param %s', async (mode, expected) => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ success: true, data: {} } as never);
    await fetchOutletReport({ mode: mode ?? undefined, page: 2 });
    const url = get.mock.calls[0][0] as string;
    const q = new URLSearchParams(url.split('?')[1]);
    expect(q.get('mode')).toBe(expected);
    expect(q.get('page')).toBe('2');
  });

  it('downloadOutletReportXlsx sends the mode + names the file per mode', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    const names: string[] = [];
    const origDownload = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'download');
    Object.defineProperty(HTMLAnchorElement.prototype, 'download', {
      configurable: true,
      set(v: string) { names.push(v); },
      get() { return names.at(-1) ?? ''; },
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await downloadOutletReportXlsx({ mode: 'recce', town: 'Pune' });
    await downloadOutletReportXlsx({});
    const q0 = new URLSearchParams((fetchMock.mock.calls[0][0] as string).split('?')[1]);
    const q1 = new URLSearchParams((fetchMock.mock.calls[1][0] as string).split('?')[1]);
    expect(q0.get('mode')).toBe('recce');
    expect(q0.get('town')).toBe('Pune');
    expect(q1.get('mode')).toBeNull();
    expect(names[0]).toMatch(/^recce-only-report-\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(names[1]).toMatch(/^recce-report-\d{4}-\d{2}-\d{2}\.xlsx$/);

    if (origDownload) Object.defineProperty(HTMLAnchorElement.prototype, 'download', origDownload);
    await new Promise((r) => setTimeout(r, 0));
  });
});

// ─── click-to-sort → query params (list + xlsx) ──────────────────────────────────────────────
describe('report sort wiring', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('every column is sortable EXCEPT the 4 photo columns (mirrors the API whitelist)', () => {
    expect([...PHOTO_COLUMN_KEYS]).toEqual(['el1RecceImage', 'el2RecceImage', 'el1InstallImage', 'el2InstallImage']);
    for (const k of ['region', 'beatName', 'address', 'pincode', 'recceStatus', 'el1Type', 'el2InstallVar', 'asmApprovalDate', 'remarks', 'lat']) {
      expect(isSortableColumn(k)).toBe(true);
    }
    for (const k of PHOTO_COLUMN_KEYS) expect(isSortableColumn(k)).toBe(false);
    expect(isSortableColumn('')).toBe(false);
  });

  it('reportCountLabel shows rows AND outlets (Indian digit grouping), singular-aware, rows-only fallback', () => {
    expect(reportCountLabel(1812, 1503)).toBe('1,812 rows · 1,503 outlets');
    expect(reportCountLabel(1, 1)).toBe('1 row · 1 outlet');
    expect(reportCountLabel(0, 0)).toBe('0 rows · 0 outlets');
    expect(reportCountLabel(150000, 120000)).toBe('1,50,000 rows · 1,20,000 outlets');
    expect(reportCountLabel(7, undefined)).toBe('7 rows');
  });

  it('nextSort cycles asc → desc → default; a new column starts at asc', () => {
    const a = nextSort(null, 'region');
    expect(a).toEqual({ by: 'region', dir: 'asc' });
    const d = nextSort(a, 'region');
    expect(d).toEqual({ by: 'region', dir: 'desc' });
    expect(nextSort(d, 'region')).toBeNull();
    expect(nextSort(d, 'vendor')).toEqual({ by: 'vendor', dir: 'asc' });
  });

  it('fetchOutletReport sends sortBy/sortDir only when sorted', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ success: true, data: {} } as never);
    await fetchOutletReport({ sortBy: 'vendor', sortDir: 'desc' });
    await fetchOutletReport({ sortBy: 'region' });
    await fetchOutletReport({ sortDir: 'desc' });
    const qs = get.mock.calls.map((c) => new URLSearchParams((c[0] as string).split('?')[1]));
    expect(qs[0].get('sortBy')).toBe('vendor');
    expect(qs[0].get('sortDir')).toBe('desc');
    expect(qs[1].get('sortDir')).toBe('asc');
    expect(qs[2].get('sortBy')).toBeNull();
    expect(qs[2].get('sortDir')).toBeNull();
  });

  it('fetchOutletReport sends fresh=1 ONLY when asked (Refresh); the .xlsx never sends it', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ success: true, data: {} } as never);
    await fetchOutletReport({ fresh: true, page: 2 });
    await fetchOutletReport({ page: 2 });
    const qs = get.mock.calls.map((c) => new URLSearchParams((c[0] as string).split('?')[1]));
    expect(qs[0].get('fresh')).toBe('1');
    expect(qs[1].get('fresh')).toBeNull();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await downloadOutletReportXlsx({ fresh: true, sortBy: 'remarks' });
    expect(new URLSearchParams((fetchMock.mock.calls[0][0] as string).split('?')[1]).get('fresh')).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
  });

  it('downloadOutletReportXlsx carries the sort', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() } as never);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await downloadOutletReportXlsx({ sortBy: 'outletUploadDate', sortDir: 'desc', mode: 'installed' });
    const q = new URLSearchParams((fetchMock.mock.calls[0][0] as string).split('?')[1]);
    expect(q.get('sortBy')).toBe('outletUploadDate');
    expect(q.get('sortDir')).toBe('desc');
    expect(q.get('mode')).toBe('installed');
    await new Promise((r) => setTimeout(r, 0));
  });
});
