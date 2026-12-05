import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// The cost / payment columns are SERVER-DRIVEN (admin/auditor callers only). The screen must render a
// money column right-aligned when the server flags `align: 'right'`, and the Payment Status `status`
// cell as a chip — without adding any column client-side.
const fetchOutletReport = vi.fn();
vi.mock('@/lib/reports/outlet-execution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/outlet-execution')>()),
  fetchOutletReport: (...a: unknown[]) => fetchOutletReport(...a),
  downloadOutletReportXlsx: vi.fn(),
  downloadOutletReportPptx: vi.fn(),
}));
vi.mock('@/lib/admin/api', () => ({ vendorsApi: { list: () => Promise.resolve({ success: true, data: [] }) } }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { RecceReportScreen } from '../recce-report-screen';

beforeEach(() => {
  fetchOutletReport.mockResolvedValue({
    success: true,
    data: {
      columns: [
        { key: 'outletCode', label: 'Outlet Code', group: 'outlet', pinned: true },
        { key: 'el1Cost', label: 'Element 1 Cost', group: 'cost' },
        { key: 'installCost', label: 'Installation Cost', group: 'cost' },
        { key: 'paymentStatus', label: 'Payment Status', group: 'cost' },
      ],
      rows: [
        {
          id: 'r1', outletCode: 'O1', outletName: 'Shop',
          cells: {
            outletCode: { t: 'text', v: 'O1' },
            el1Cost: { t: 'text', v: '₹1,250.00' },
            installCost: { t: 'text', v: '₹1,250.00' },
            paymentStatus: { t: 'status', v: 'Paid PR-0001', tone: 'approved' },
          },
        },
      ],
      total: 1,
      page: 1,
      limit: 50,
    },
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Recce Report — server-driven cost columns', () => {
  it('right-aligns money columns and renders Payment Status as a chip', async () => {
    render(<RecceReportScreen />);
    const chip = await screen.findByText('Paid PR-0001');
    expect(chip.className).toMatch(/rounded-full/);
    expect(screen.getByText('Element 1 Cost').closest('th')?.className).toMatch(/text-right/);
    const moneyCells = screen.getAllByText('₹1,250.00');
    expect(moneyCells).toHaveLength(2);
    for (const c of moneyCells) expect(c.closest('td')?.className).toMatch(/text-right/);
    expect(screen.getByText('Payment Status').closest('th')?.className).not.toMatch(/text-right/);
    // The API's 'cost' group gets its own labelled header span.
    expect(screen.getByText('Cost & payment')).toBeInTheDocument();
    // Cost columns are NOT sortable server-side (REPORT_SORT_KEYS excludes them → 400): no sort buttons.
    expect(screen.queryByRole('button', { name: /Sort by Element 1 Cost/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Sort by Payment Status/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Sort by Outlet Code/ })).toBeInTheDocument();
  });
});
