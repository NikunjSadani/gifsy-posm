import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

// Mock the report API so the screen mounts without a network call. One empty page keeps the
// table in its empty state while the filter row still renders (what we assert on).
const fetchOutletReport = vi.fn();
const downloadOutletReportXlsx = vi.fn();
const downloadOutletReportPptx = vi.fn();
vi.mock('@/lib/reports/outlet-execution', () => ({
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
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 2, mode: 'recce' });

    fireEvent.change(screen.getByPlaceholderText('Town'), { target: { value: 'Pune' } });
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, town: 'Pune' });
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, town: 'Pune' }));
  }, 15000);

  it('switching the report variant returns to page 1 and refetches with the new mode', async () => {
    render(<RecceReportScreen />);
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await screen.findByText('Page 2 of 3', undefined, { timeout: 5000 });

    const installedTab = screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'false')!;
    fireEvent.click(installedTab);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await screen.findByText('Page 1 of 3', undefined, { timeout: 5000 });
    expect(lastQuery()).toMatchObject({ page: 1, mode: 'installed' });
    expect(fetchOutletReport).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, mode: 'installed' }));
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
