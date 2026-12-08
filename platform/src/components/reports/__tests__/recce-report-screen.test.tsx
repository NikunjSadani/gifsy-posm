import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

// Mock the report API so the screen mounts without a network call. One empty page keeps the
// table in its empty state while the filter row still renders (what we assert on).
const fetchOutletReport = vi.fn();
const downloadOutletReportXlsx = vi.fn();
const downloadOutletReportPptx = vi.fn();
vi.mock('@/lib/reports/outlet-execution', async (importOriginal) => ({
  // Pure helpers (sortable-column whitelist + click cycle) stay real; only the network calls are mocked.
  ...(await importOriginal<typeof import('@/lib/reports/outlet-execution')>()),
  fetchOutletReport: (...a: unknown[]) => fetchOutletReport(...a),
  downloadOutletReportXlsx: (...a: unknown[]) => downloadOutletReportXlsx(...a),
  downloadOutletReportPptx: (...a: unknown[]) => downloadOutletReportPptx(...a),
  PPTX_MAX_OUTLETS: 20,
}));

// The vendors-master list is admin-only — assert it is fetched for the admin mount and NOT for
// the vendor mount.
const vendorsList = vi.fn();
vi.mock('@/lib/admin/api', () => ({
  vendorsApi: { list: (...a: unknown[]) => vendorsList(...a) },
}));

// The Auditor Admin's vendor filter reads the rates vendor list instead (the master is HO-only).
const fetchVendorOptions = vi.fn();
vi.mock('@/lib/element-rates/api', () => ({
  fetchVendorOptions: (...a: unknown[]) => fetchVendorOptions(...a),
}));

vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { RecceReportScreen } from '../recce-report-screen';

beforeEach(() => {
  fetchOutletReport.mockResolvedValue({
    success: true,
    data: { columns: [], rows: [], total: 0, page: 1, limit: 50 },
  });
  vendorsList.mockResolvedValue({ success: true, data: [] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// A refetch keeps the table mounted (dimmed + overlay spinner), so the old rows / page label stay on
// screen until the new page lands. Wait for every "Loading" spinner to go before asserting on a result.
const settled = () =>
  waitFor(() => expect(screen.queryAllByLabelText('Loading')).toHaveLength(0), { timeout: 5000 });

describe('RecceReportScreen (shared, role-agnostic)', () => {
  it('admin mount shows the vendor filter and fetches the vendors-master list', async () => {
    render(<RecceReportScreen />);
    // Shared heading renders for both mounts.
    expect(screen.getByRole('heading', { name: 'Recce Report' })).toBeInTheDocument();
    // The vendor filter dropdown is present (its "All vendors" option).
    expect(screen.getByText('All vendors')).toBeInTheDocument();
    await waitFor(() => expect(vendorsList).toHaveBeenCalledTimes(1));
    // The report itself is fetched (server-scoped).
    await waitFor(() => expect(fetchOutletReport).toHaveBeenCalled());
  });

  it('vendor mount (showVendorFilter=false) hides the vendor filter and never fetches the vendors-master list', async () => {
    render(<RecceReportScreen showVendorFilter={false} />);
    expect(screen.getByRole('heading', { name: 'Recce Report' })).toBeInTheDocument();
    // No vendor dropdown for a single-fleet vendor.
    expect(screen.queryByText('All vendors')).toBeNull();
    // The admin-only vendors-master endpoint is never called.
    await waitFor(() => expect(fetchOutletReport).toHaveBeenCalled());
    expect(vendorsList).not.toHaveBeenCalled();
  });

  it('Auditor Admin mount (vendorSource="rates") fills the vendor filter from /element-rates/vendors', async () => {
    fetchVendorOptions.mockResolvedValue({ success: true, data: [{ id: 'v1', code: 'VEN1', name: 'Acme' }] });
    render(<RecceReportScreen vendorSource="rates" />);
    expect(await screen.findByRole('option', { name: 'Acme' })).toBeInTheDocument();
    expect(vendorsList).not.toHaveBeenCalled();
  });

  it('every filter has an accessible label', async () => {
    render(<RecceReportScreen />);
    for (const name of ['Outlet code', 'Town', 'Region', 'State']) {
      expect(screen.getByLabelText(name)).toHaveProperty('tagName', 'INPUT');
    }
    expect(screen.getByLabelText('Vendor')).toHaveProperty('tagName', 'SELECT');
    await waitFor(() => expect(fetchOutletReport).toHaveBeenCalled());
  });

  it.each([
    ['HO (vendors master)', undefined],
    ['Auditor Admin (rates vendors)', 'rates' as const],
  ])('%s: a failed vendor list says "Couldn\'t load vendors" (not a silent "All vendors" only)', async (_label, source) => {
    vendorsList.mockResolvedValue({ success: false, error: 'boom', status: 500 });
    fetchVendorOptions.mockResolvedValue({ success: false, error: 'boom', status: 500 });
    render(<RecceReportScreen vendorSource={source} />);
    expect(await screen.findByText(/Couldn't load vendors/)).toBeInTheDocument();
  });
});

// Lint-fix regression (react-hooks/set-state-in-effect): the page-1 reset and the loading flip moved
// from effects to render-time adjustment. Paging behaviour must be unchanged.
describe('RecceReportScreen paging + loading', () => {
  const pageOf = (page: number) => ({
    success: true,
    data: {
      columns: [],
      rows: [{ id: `r${page}`, outletCode: `P${page}`, outletName: `Outlet p${page}` }],
      total: 120, // 3 pages of 50
      page,
      limit: 50,
    },
  });
  const lastQuery = () => fetchOutletReport.mock.calls.at(-1)?.[0] as Record<string, unknown>;

  beforeEach(() => {
    fetchOutletReport.mockImplementation((q: { page: number }) => Promise.resolve(pageOf(q.page)));
  });

  it('Next fetches page 2; a filter change returns to page 1 (never page 2 with the new filter)', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await settled();
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select outlet P2 for PPT export' })).toBeInTheDocument();
    expect(lastQuery()).toMatchObject({ page: 2, mode: 'all' });

    fireEvent.change(screen.getByPlaceholderText('Town'), { target: { value: 'Pune' } });
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await settled();
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    expect(lastQuery()).toMatchObject({ page: 1, town: 'Pune' });
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, town: 'Pune' }));
  }, 15000);

  it('switching the report variant returns to page 1 and refetches with the new mode', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });

    fireEvent.click(screen.getByRole('tab', { name: 'Installed' }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await settled();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, mode: 'installed' });
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, mode: 'installed' }));
  }, 15000);

  it('Recce tab: page 2 → switching to Recce returns to page 1 with mode=recce', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });

    fireEvent.click(screen.getByRole('tab', { name: 'Recce' }));
    await settled();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, mode: 'recce' });
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, mode: 'recce' }));
    expect(screen.getByRole('tab', { name: 'Recce' })).toHaveAttribute('aria-selected', 'true');
  }, 15000);
});

describe('RecceReportScreen — All | Recce | Installed toggle', () => {
  it('renders 3 tabs in order with All selected by default, and the first fetch uses mode=all', async () => {
    render(<RecceReportScreen />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['All', 'Recce', 'Installed']);
    expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Recce' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: 'Installed' })).toHaveAttribute('aria-selected', 'false');
    await waitFor(() => expect(fetchOutletReport).toHaveBeenCalled());
    expect(fetchOutletReport.mock.calls[0][0]).toMatchObject({ mode: 'all', page: 1 });
  });

  it('honest empty state per mode', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('No outlets yet', undefined, { timeout: 5000 });
    await settled();
    fireEvent.click(screen.getByRole('tab', { name: 'Recce' }));
    await settled();
    expect(screen.getByText('No outlets with a recce yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Installed' }));
    await settled();
    expect(screen.getByText('No installed outlets yet')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Town'), { target: { value: 'Pune' } });
    await settled();
    expect(screen.getByText('No installed outlets match your filters')).toBeInTheDocument();
  }, 15000);

  it('the xlsx download + PPT export carry the selected mode', async () => {
    fetchOutletReport.mockResolvedValue({
      success: true,
      data: { columns: [], rows: [{ id: 'r1', outletCode: 'A1', outletName: 'O1' }], total: 1, page: 1, limit: 50 },
    });
    downloadOutletReportXlsx.mockResolvedValue(null);
    downloadOutletReportPptx.mockResolvedValue(null);
    render(<RecceReportScreen />);
    await screen.findByRole('checkbox', { name: 'Select outlet A1 for PPT export' }, { timeout: 5000 });
    await settled();
    fireEvent.click(screen.getByRole('tab', { name: 'Recce' }));
    await settled();
    const box = await screen.findByRole('checkbox', { name: 'Select outlet A1 for PPT export' }, { timeout: 5000 });
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: /Download \.xlsx/ }));
    fireEvent.click(screen.getByRole('button', { name: /Export PPT \(1\)/ }));
    await waitFor(() => expect(downloadOutletReportXlsx).toHaveBeenCalledWith(expect.objectContaining({ mode: 'recce' })));
    await waitFor(() => expect(downloadOutletReportPptx).toHaveBeenCalledWith(['A1'], 'recce'));
  }, 15000);
});

describe('RecceReportScreen — provisional (MAN-) outlet codes', () => {
  it('renders a MAN- Outlet Code cell as a "Provisional" pill and names its checkbox readably; real codes unchanged', async () => {
    const MAN = 'MAN-d966530a-d8ac-4c1e-9b1a-1234567890ab';
    const columns = [
      { key: 'outletCode', label: 'Outlet Code', group: 'outlet', pinned: true },
      { key: 'outletName', label: 'Outlet Name', group: 'outlet', pinned: true },
    ];
    const rows = [
      { id: 'r1', outletCode: 'A1', outletName: 'Real Outlet', cells: { outletCode: { t: 'text', v: 'A1' }, outletName: { t: 'text', v: 'Real Outlet' } } },
      // The API sends the cell already relabelled; the row's raw outletCode stays the MAN- key.
      { id: 'r2', outletCode: MAN, outletName: 'Walk-in', cells: { outletCode: { t: 'text', v: 'Provisional — Outlet ID pending · ref d966530a' }, outletName: { t: 'text', v: 'Walk-in' } } },
      { id: 'r3', outletCode: 'MAN-0rphan00-x', outletName: 'Merged walk-in', cells: { outletCode: { t: 'text', v: 'Provisional walk-in (inactive) · ref 0rphan00' }, outletName: { t: 'text', v: 'Merged walk-in' } } },
    ];
    fetchOutletReport.mockResolvedValue({ success: true, data: { columns, rows, total: 3, page: 1, limit: 50 } });
    render(<RecceReportScreen />);

    await screen.findByText('Real Outlet', undefined, { timeout: 10000 });
    expect(screen.getByText('A1')).toBeInTheDocument();
    expect(screen.getByText('Provisional')).toBeInTheDocument(); // active walk-in → pill
    expect(screen.queryByText(MAN)).toBeNull();
    // An inactive orphan shows the honest text (no Outlet ID is pending for it), not the pill.
    expect(screen.getByText('Provisional walk-in (inactive) · ref 0rphan00')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select outlet A1 for PPT export' })).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'Select outlet Walk-in (Provisional — Outlet ID pending) for PPT export' }),
    ).toBeInTheDocument();
  }, 15000);
});

describe('RecceReportScreen — click-to-sort (every non-photo column, server-side)', () => {
  const columns = [
    { key: 'outletCode', label: 'Outlet Code', group: 'outlet', pinned: true },
    { key: 'outletName', label: 'Outlet Name', group: 'outlet', pinned: true },
    { key: 'region', label: 'Region', group: 'outlet' },
    { key: 'beatName', label: 'Beat Name', group: 'outlet' },
    { key: 'outletStatus', label: 'Outlet Status', group: 'location' },
    { key: 'address', label: 'Address', group: 'location' },
    { key: 'pincode', label: 'Pincode', group: 'location' },
    { key: 'vendor', label: 'Vendor', group: 'location' },
    { key: 'recceStatus', label: 'Recce Status', group: 'profile' },
    { key: 'recceDoneBy', label: 'Recce Done By', group: 'profile' },
    { key: 'el1Type', label: 'Element 1 Recce', group: 'element1' },
    { key: 'el1RecceDate', label: 'Element 1 Recce Date', group: 'element1' },
    { key: 'installStatus', label: 'Installation Status', group: 'install' },
    { key: 'installDoneBy', label: 'Installation Done By', group: 'install' },
    { key: 'el1InstallVar', label: 'Element 1 Installation Variation Distance', group: 'install' },
    { key: 'remarks', label: 'Remarks', group: 'overall' },
    { key: 'el1RecceImage', label: 'Element 1 Recce Image', group: 'element1' },
    { key: 'el2RecceImage', label: 'Element 2 Recce Image', group: 'element2' },
    { key: 'el1InstallImage', label: 'Element 1 Install Image', group: 'install' },
    { key: 'el2InstallImage', label: 'Element 2 Install Image', group: 'install' },
  ];
  const pageOf = (page: number) => ({
    success: true,
    data: {
      columns,
      rows: [{ id: `r${page}`, outletCode: `P${page}`, outletName: `Outlet p${page}`, cells: {} }],
      total: 120,
      totalOutlets: 97,
      page,
      limit: 50,
    },
  });
  const lastQuery = () => fetchOutletReport.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  const th = (label: string) => screen.getByRole('columnheader', { name: new RegExp(label) });
  const sortBtn = (label: string) => screen.getByRole('button', { name: new RegExp(`^Sort by ${label} `) });

  beforeEach(() => {
    fetchOutletReport.mockImplementation((q: { page: number }) => Promise.resolve(pageOf(q.page)));
  });

  it('arrows/buttons on EVERY non-photo column; none on the 4 photo columns (aria-sort absent there)', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    const photoKeys = ['el1RecceImage', 'el2RecceImage', 'el1InstallImage', 'el2InstallImage'];
    for (const c of columns.filter((col) => !photoKeys.includes(col.key))) {
      expect(screen.getByTestId(`sort-icon-${c.key}`)).toBeInTheDocument();
      const btn = screen.getByRole('button', { name: `Sort by ${c.label} (ascending)` });
      expect(btn.closest('th')).toHaveAttribute('aria-sort', 'none');
    }
    for (const c of columns.filter((col) => photoKeys.includes(col.key))) {
      expect(screen.queryByTestId(`sort-icon-${c.key}`)).toBeNull();
      expect(screen.queryByRole('button', { name: new RegExp(`^Sort by ${c.label} `) })).toBeNull();
      const header = screen.getAllByRole('columnheader').find((h) => h.textContent === c.label);
      expect(header).toBeDefined();
      expect(header).not.toHaveAttribute('aria-sort');
    }
    // The first fetch carries no sort (server default order).
    expect(fetchOutletReport.mock.calls[0][0]).not.toHaveProperty('sortBy');
  }, 15000);

  it('the header shows rows AND outlets; a per-row column sorts server-side, resets to page 1, cycles to default', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(screen.getByTestId('report-count')).toHaveTextContent('120 rows · 97 outlets');

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    expect(lastQuery()).toMatchObject({ page: 2 });

    const dateBtn = () => screen.getByRole('button', { name: /^Sort by Element 1 Recce Date / });
    fireEvent.click(dateBtn());
    await settled();
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'el1RecceDate', sortDir: 'asc' });
    expect(dateBtn().closest('th')).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(dateBtn());
    await settled();
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'el1RecceDate', sortDir: 'desc' });
    fireEvent.click(dateBtn());
    await settled();
    expect(lastQuery()).not.toHaveProperty('sortBy');
    expect(dateBtn().closest('th')).toHaveAttribute('aria-sort', 'none');

    fireEvent.click(screen.getByRole('button', { name: /^Sort by Remarks / }));
    await settled();
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'remarks', sortDir: 'asc' });
  }, 15000);

  it('Refresh sends fresh (bypasses the server\'s cached row order); page turns / sorts never do', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(fetchOutletReport.mock.calls[0][0]).not.toHaveProperty('fresh');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settled();
    expect(lastQuery()).toMatchObject({ page: 1, fresh: true });

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    expect(lastQuery()).toMatchObject({ page: 2 });
    expect(lastQuery()).not.toHaveProperty('fresh');

    fireEvent.click(screen.getByRole('button', { name: /^Sort by Region / }));
    await settled();
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'region' });
    expect(lastQuery()).not.toHaveProperty('fresh');
  }, 15000);

  it('SCREEN order (2026-11-23): checkbox, then the 4 photos, Outlet Code, Outlet Name, then the rest; groups contiguous', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    const [groupRow, colRow] = Array.from(document.querySelectorAll('thead tr'));
    const colLabels = Array.from(colRow.querySelectorAll('th')).map((h) => h.textContent ?? '');
    expect(colLabels.slice(0, 8)).toEqual([
      'Element 1 Recce Image', 'Element 1 Install Image', 'Element 2 Recce Image', 'Element 2 Install Image',
      'Outlet Code', 'Outlet Name', 'Region', 'Beat Name',
    ]);
    // Every column appears exactly once.
    expect([...colLabels].sort()).toEqual(columns.map((c) => c.label).sort());
    // Row 1: the PPT checkbox header first, then one contiguous span per group whose colSpans add up.
    const groupThs = Array.from(groupRow.querySelectorAll('th'));
    expect(groupThs[0]).toHaveAttribute('aria-label', 'Select for PPT export');
    const spans = groupThs.slice(1).map((h) => [h.textContent, Number(h.getAttribute('colspan'))]);
    expect(spans).toEqual([
      ['Photos', 4], ['Outlet', 4], ['Location', 4], ['Profile', 2], ['Element 1', 2], ['Installation', 3], ['Overall', 1],
    ]);
    expect(spans.reduce((n, [, s]) => n + (s as number), 0)).toBe(colLabels.length);
    // The rows still lead with the PPT checkbox, and Done-By columns are sortable + follow their status.
    const firstRowCells = document.querySelector('tbody tr')!.querySelectorAll('td');
    expect(firstRowCells[0].querySelector('input[type="checkbox"]')).not.toBeNull();
    expect(colLabels.indexOf('Recce Done By')).toBe(colLabels.indexOf('Recce Status') + 1);
    expect(colLabels.indexOf('Installation Done By')).toBe(colLabels.indexOf('Installation Status') + 1);
    fireEvent.click(sortBtn('Installation Done By'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'installDoneBy', sortDir: 'asc' }));
    expect(th('Installation Done By')).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.getByTestId('report-count')).toHaveTextContent('120 rows · 97 outlets');
  }, 15000);

  it('Beat Name / Address / Pincode render in server order within their groups and sort server-side', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent ?? '');
    const idx = (l: string) => headers.findIndex((t) => t.includes(l));
    expect(idx('Beat Name')).toBeGreaterThan(idx('Region'));
    expect(idx('Outlet Status')).toBeGreaterThan(idx('Beat Name'));
    expect(idx('Address')).toBe(idx('Outlet Status') + 1);
    expect(idx('Pincode')).toBe(idx('Address') + 1);
    expect(idx('Vendor')).toBeGreaterThan(idx('Pincode'));
    fireEvent.click(sortBtn('Pincode'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'pincode', sortDir: 'asc' }));
    expect(th('Pincode')).toHaveAttribute('aria-sort', 'ascending');
    await settled();
    fireEvent.click(sortBtn('Beat Name'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'beatName', sortDir: 'asc' }));
    await settled();
    fireEvent.click(sortBtn('Address'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'address', sortDir: 'asc' }));
  }, 15000);

  it('click cycles asc → desc → default, sets aria-sort, and every change resets to page 1', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });

    fireEvent.click(sortBtn('Region'));
    await settled();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'region', sortDir: 'asc' });
    expect(th('Region')).toHaveAttribute('aria-sort', 'ascending');
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, sortBy: 'region' }));

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await settled();
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 2, sortBy: 'region', sortDir: 'asc' }); // sort kept while paging

    fireEvent.click(sortBtn('Region'));
    await settled();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, sortBy: 'region', sortDir: 'desc' });
    expect(th('Region')).toHaveAttribute('aria-sort', 'descending');

    fireEvent.click(sortBtn('Region'));
    await settled();
    expect(lastQuery()).not.toHaveProperty('sortBy');
    expect(th('Region')).toHaveAttribute('aria-sort', 'none');

    // Clicking a different column starts at asc on that column (the old one goes back to none).
    fireEvent.click(sortBtn('Vendor'));
    await settled();
    expect(lastQuery()).toMatchObject({ sortBy: 'vendor', sortDir: 'asc' });
    expect(th('Vendor')).toHaveAttribute('aria-sort', 'ascending');
    expect(th('Region')).toHaveAttribute('aria-sort', 'none');
  }, 20000);

  it('the sort persists across the mode toggle + filters, and the xlsx download carries it', async () => {
    downloadOutletReportXlsx.mockResolvedValue(null);
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    fireEvent.click(sortBtn('Outlet Name'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ sortBy: 'outletName', sortDir: 'asc' }));
    await settled();
    fireEvent.click(sortBtn('Outlet Name'));
    await waitFor(() => expect(lastQuery()).toMatchObject({ sortDir: 'desc' }));
    await settled();

    fireEvent.click(screen.getByRole('tab', { name: 'Installed' }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ mode: 'installed', sortBy: 'outletName', sortDir: 'desc' }));
    await settled();
    fireEvent.change(screen.getByPlaceholderText('Town'), { target: { value: 'Pune' } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ town: 'Pune', sortBy: 'outletName', sortDir: 'desc', page: 1 }));
    await settled();

    fireEvent.click(screen.getByRole('button', { name: /Download \.xlsx/ }));
    await waitFor(() =>
      expect(downloadOutletReportXlsx).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'installed', town: 'Pune', sortBy: 'outletName', sortDir: 'desc' }),
      ),
    );
  }, 20000);

  it('sort buttons are keyboard-reachable buttons inside the th (Enter/Space via native button)', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    const btn = sortBtn('Region');
    expect(btn.tagName).toBe('BUTTON');
    expect(btn).toHaveAttribute('type', 'button');
    expect(th('Region')).toContainElement(btn);
  }, 15000);

  it('a sort click keeps the table mounted: same button element stays in the DOM + focused, aria-sort updates, table region aria-busy while refetching', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    await settled();
    const btn = sortBtn('Region');
    // The horizontal scroll container: it must be the SAME node after the refetch (a remount is what
    // reset scrollLeft to 0). jsdom has no layout, so assert node identity rather than a pixel value.
    const scroller = btn.closest('.overflow-auto') as HTMLElement;
    btn.focus();
    fireEvent.click(btn);

    // Mid-refetch: the old table is still on screen (dimmed, busy) — not swapped for a spinner.
    const region = screen.getByTestId('report-table-region');
    expect(region).toHaveAttribute('aria-busy', 'true');
    expect(btn).toBeInTheDocument();
    expect(document.activeElement).toBe(btn);
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(th('Region')).toHaveAttribute('aria-sort', 'ascending');

    await settled();
    // Same DOM node, still focused, horizontal scroll kept, busy cleared.
    expect(sortBtn('Region')).toBe(btn);
    expect(document.activeElement).toBe(btn);
    expect(scroller.isConnected).toBe(true);
    expect(sortBtn('Region').closest('.overflow-auto')).toBe(scroller);
    expect(region).not.toHaveAttribute('aria-busy');
    expect(btn).not.toHaveAttribute('aria-disabled');
    expect(lastQuery()).toMatchObject({ sortBy: 'region', sortDir: 'asc' });
  }, 15000);

  it('a click while a refetch is in flight is a no-op (no extra cycle step)', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    await settled();
    fireEvent.click(sortBtn('Region'));
    fireEvent.click(sortBtn('Region')); // ignored while loading (aria-disabled)
    await settled();
    expect(th('Region')).toHaveAttribute('aria-sort', 'ascending');
    expect(lastQuery()).toMatchObject({ sortBy: 'region', sortDir: 'asc' });
  }, 15000);
});

describe('RecceReportScreen — first load + toolbar', () => {
  it('first load (no data yet) still shows the full spinner and no table', async () => {
    let resolve: (v: unknown) => void = () => {};
    fetchOutletReport.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<RecceReportScreen />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByTestId('report-table-region')).toBeNull();
    await waitFor(() => expect(fetchOutletReport).toHaveBeenCalled());
    resolve({ success: true, data: { columns: [], rows: [{ id: 'r1', outletCode: 'A1' }], total: 1, page: 1, limit: 50 } });
    await settled();
    expect(screen.getByRole('table')).toBeInTheDocument();
  }, 15000);

  it('the toolbar wraps on narrow screens (flex-wrap)', async () => {
    render(<RecceReportScreen />);
    await settled();
    const toolbar = screen.getByRole('tablist', { name: 'Report variant' }).parentElement as HTMLElement;
    expect(toolbar.className).toMatch(/\bflex-wrap\b/);
    expect(toolbar).toContainElement(screen.getByRole('button', { name: /Download \.xlsx/ }));
  });
});

describe('RecceReportScreen — PPT picks hidden by the current view', () => {
  it('says how many selected outlets are not in the current view; selection persists and all are exported', async () => {
    fetchOutletReport.mockImplementation((q: { mode: string }) =>
      Promise.resolve({
        success: true,
        data: {
          columns: [],
          rows: q.mode === 'installed'
            ? [{ id: 'r2', outletCode: 'B2' }]
            : [{ id: 'r1', outletCode: 'A1' }, { id: 'r2', outletCode: 'B2' }],
          total: q.mode === 'installed' ? 1 : 2,
          page: 1,
          limit: 50,
        },
      }),
    );
    downloadOutletReportPptx.mockResolvedValue(null);
    render(<RecceReportScreen />);
    await screen.findByRole('checkbox', { name: 'Select outlet A1 for PPT export' }, { timeout: 5000 });
    await settled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select outlet A1 for PPT export' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select outlet B2 for PPT export' }));
    // Both visible → no note.
    expect(screen.queryByTestId('ppt-hidden-note')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Installed' }));
    await settled();
    expect(screen.queryByRole('checkbox', { name: 'Select outlet A1 for PPT export' })).toBeNull();
    expect(screen.getByTestId('ppt-hidden-note')).toHaveTextContent('2 selected (1 not in this view, still exported)');

    fireEvent.click(screen.getByRole('button', { name: /Export PPT \(2\)/ }));
    await waitFor(() => expect(downloadOutletReportPptx).toHaveBeenCalledWith(['A1', 'B2'], 'installed'));

    // Back to All: both visible again → the note goes away (selection kept).
    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    await settled();
    expect(screen.queryByTestId('ppt-hidden-note')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select outlet A1 for PPT export' })).toBeChecked();
  }, 15000);
});

describe('RecceReportScreen PPT selection cap (20 outlets)', () => {
  it('lets the user pick 20 outlets, then disables the 21st and exports exactly the 20', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({ id: `r${i + 1}`, outletCode: `A${i + 1}`, outletName: `Outlet ${i + 1}` }));
    fetchOutletReport.mockResolvedValue({
      success: true,
      data: { columns: [], rows, total: rows.length, page: 1, limit: 50 },
    });
    downloadOutletReportPptx.mockResolvedValue(null);
    render(<RecceReportScreen />);

    const box = (code: string) => screen.getByRole('checkbox', { name: `Select outlet ${code} for PPT export` });
    await screen.findByRole('checkbox', { name: 'Select outlet A1 for PPT export' }, { timeout: 10000 });

    for (let i = 1; i <= 20; i++) fireEvent.click(box(`A${i}`));

    // At the cap: the 21st is disabled, the copy names the new limit, the button counts 20.
    expect(box('A20')).toBeChecked();
    expect(box('A21')).toBeDisabled();
    expect(box('A21')).not.toBeChecked();
    expect(screen.getByText(/PPT export is limited to 20 outlets/)).toBeInTheDocument();
    expect(box('A21')).toHaveAttribute('title', 'PPT export is limited to 20 outlets');

    fireEvent.click(screen.getByRole('button', { name: /Export PPT \(20\)/ }));
    await waitFor(() => expect(downloadOutletReportPptx).toHaveBeenCalledTimes(1));
    const [codes] = downloadOutletReportPptx.mock.calls[0] as [string[]];
    expect(codes).toHaveLength(20);
    expect(codes).not.toContain('A21');
  }, 15000);
});
