import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

const m = vi.hoisted(() => ({
  summary: vi.fn(),
  history: vi.fn(),
  vendors: vi.fn(),
}));

vi.mock('@/lib/payments/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/api')>()),
  paymentsApi: {
    summary: (...a: unknown[]) => m.summary(...a),
    history: () => m.history(),
    preview: vi.fn(),
    generate: vi.fn(),
  },
  downloadPaymentReport: vi.fn(),
}));
vi.mock('@/lib/element-rates/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/element-rates/api')>()),
  fetchVendorOptions: () => m.vendors(),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import AdminPaymentsPage from '../page';

const ROWS = [
  {
    vendorId: 'v1', vendorName: 'Acme', vendorCode: 'VEN1', posmTypeId: 'p1', elementName: 'Glow Board', unit: 'SQFT',
    unpaidCount: 2, unpaidQty: '40', unpaidPaise: '100000', paidCount: 5, paidQty: '100', paidPaise: '250000',
    held: { RATE_MISSING: 3 },
  },
  {
    vendorId: 'v2', vendorName: 'Beta', vendorCode: 'VEN2', posmTypeId: 'p2', elementName: 'Dangler', unit: 'PIECE',
    unpaidCount: 1, unpaidQty: '1', unpaidPaise: '5050', paidCount: 0, paidQty: '0', paidPaise: '0',
    held: { NO_STATE: 1, SIZE_MISSING: 2 },
  },
];

beforeEach(() => {
  m.vendors.mockResolvedValue({ success: true, data: [{ id: 'v1', code: 'VEN1', name: 'Acme' }] });
  m.history.mockResolvedValue({ success: true, data: [] });
  m.summary.mockResolvedValue({ success: true, data: { rows: ROWS } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('HO payments overview', () => {
  it('shows unpaid / paid / held per vendor × element with exact ₹ totals — and NO generate button', async () => {
    render(<AdminPaymentsPage />);
    expect(await screen.findByText('Glow Board')).toBeInTheDocument();
    expect(screen.getByTestId('total-unpaid')).toHaveTextContent('₹1,050.50');
    expect(screen.getByTestId('total-paid')).toHaveTextContent('₹2,500.00');
    expect(screen.getByTestId('total-held')).toHaveTextContent('6');
    expect(screen.getByText('Rate missing: 3')).toBeInTheDocument();
    expect(screen.getByText('Size missing: 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generate/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Payment report history' })).toBeInTheDocument();
  });

  it('prefers the server totals and labels a vendor-less row honestly', async () => {
    m.summary.mockResolvedValue({
      success: true,
      data: {
        rows: [{ ...ROWS[0], vendorId: null, vendorCode: null, vendorName: '' }],
        totals: { unpaidCount: 9, unpaidPaise: 123456700, paidCount: 1, paidPaise: 100, heldCount: 7, held: { RATE_MISSING: 7 }, notPayableCount: 5 },
      },
    });
    render(<AdminPaymentsPage />);
    expect(await screen.findByText('No vendor (installer or outlet)')).toBeInTheDocument();
    expect(screen.getByTestId('total-unpaid')).toHaveTextContent('₹12,34,567.00');
    expect(screen.getByTestId('total-held')).toHaveTextContent('7');
    expect(screen.getByText(/5 installed, not audit-approved yet/)).toBeInTheDocument();
  });

  it('filters the summary by vendor', async () => {
    render(<AdminPaymentsPage />);
    await screen.findByText('Glow Board');
    await screen.findByRole('option', { name: 'Acme (VEN1)' });
    fireEvent.change(screen.getByLabelText('Filter by vendor'), { target: { value: 'v1' } });
    await waitFor(() => expect(m.summary).toHaveBeenLastCalledWith('v1'));
  });

  it('error and empty states', async () => {
    m.summary.mockResolvedValue({ success: false, error: 'Summary unavailable' });
    render(<AdminPaymentsPage />);
    expect(await screen.findByText('Summary unavailable')).toBeInTheDocument();
    cleanup();
    m.summary.mockResolvedValue({ success: true, data: { rows: [] } });
    render(<AdminPaymentsPage />);
    expect(await screen.findByText('No costs yet')).toBeInTheDocument();
    expect(await screen.findByText('No payment reports yet')).toBeInTheDocument();
  });
});
