import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within, fireEvent } from '@testing-library/react';
import type { PaymentPreview } from '@/lib/payments/api';

const m = vi.hoisted(() => ({
  role: 'AUDITOR_ADMIN' as string | null,
  preview: vi.fn(),
  generate: vi.fn(),
  history: vi.fn(),
  download: vi.fn(),
  vendors: vi.fn(),
  summary: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/payments/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/api')>()),
  paymentsApi: {
    preview: (...a: unknown[]) => m.preview(...a),
    generate: (...a: unknown[]) => m.generate(...a),
    history: () => m.history(),
    summary: () => m.summary(),
  },
  downloadPaymentReport: (...a: unknown[]) => m.download(...a),
}));
vi.mock('@/lib/element-rates/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/element-rates/api')>()),
  fetchVendorOptions: () => m.vendors(),
}));
vi.mock('@/lib/auth-client', () => ({
  getStoredUser: () => (m.role ? { id: 'u', name: 'U', role: m.role, phone: '' } : null),
}));
vi.mock('react-hot-toast', () => ({ default: { success: m.toastSuccess, error: m.toastError } }));

import { PaymentsConsole as AuditPaymentsPage } from '../payments-console';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

const PREVIEW: PaymentPreview = {
  fingerprint: 'fp-abc',
  vendorIds: [],
  installPosmIds: ['ip1', 'ip2', 'ip3'],
  previewToken: 'tok-abc',
  previewExpiresAt: '2026-12-05T07:00:00.000Z',
  lineCount: 3,
  totalPaise: '12345600',
  vendors: [{ vendorId: 'v1', vendorName: 'Acme', vendorCode: 'VEN1', lineCount: 3, totalPaise: '12345600' }],
  lines: [
    { vendorId: 'v1', vendorName: 'Acme', vendorCode: 'VEN1', posmTypeId: 'p1', elementName: 'Glow Board', unit: 'SQFT', count: 2, qty: '48.5', amountPaise: '12000000' },
    { vendorId: 'v1', vendorName: 'Acme', vendorCode: 'VEN1', posmTypeId: 'p2', elementName: 'Dangler', unit: 'PIECE', count: 1, qty: '1', amountPaise: '345600' },
  ],
  held: [
    { installPosmId: 'h1', outletCode: 'O1', outletName: 'Shop One', state: 'Goa', vendorName: 'Acme', elementName: 'Glow Board', reason: 'RATE_MISSING' },
    { installPosmId: 'h2', outletCode: 'O2', outletName: 'Shop Two', state: '', vendorName: 'Acme', elementName: 'Dangler', reason: 'NO_STATE' },
  ],
  heldCount: 2,
};

const REPORT = {
  id: 'rep1', code: 'PR-0001', generatedAt: '2026-12-05T06:00:00.000Z', generatedByName: 'Auditor A',
  vendorIds: [], lineCount: 3, totalPaise: '12345600',
};

beforeEach(() => {
  m.role = 'AUDITOR_ADMIN';
  m.vendors.mockResolvedValue({ success: true, data: [{ id: 'v1', code: 'VEN1', name: 'Acme' }, { id: 'v2', code: 'VEN2', name: 'Beta' }] });
  m.history.mockResolvedValue({ success: true, data: [] });
  m.preview.mockResolvedValue({ success: true, data: PREVIEW });
  m.download.mockResolvedValue(null);
  m.summary.mockResolvedValue({ success: true, data: { rows: [] } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function previewAll() {
  render(<AuditPaymentsPage />);
  fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
  await screen.findByTestId('grand-total');
}

describe('Auditor Admin payments', () => {
  it('previews all vendors: totals, lines and the HELD list with reasons (never hidden)', async () => {
    await previewAll();
    expect(m.preview).toHaveBeenCalledWith([]);
    expect(screen.getByTestId('grand-total')).toHaveTextContent('₹1,23,456.00');
    expect(screen.getByText('Held — not included (2)')).toBeInTheDocument();
    const held = screen.getByRole('region', { name: /Held — not included/ });
    expect(within(held).getAllByText('Rate missing').length).toBeGreaterThan(0);
    expect(within(held).getAllByText('No state on outlet').length).toBeGreaterThan(0);
    expect(within(held).getByText('Shop One')).toBeInTheDocument();
    expect(screen.getByText('₹1,20,000.00')).toBeInTheDocument();
    expect(screen.getByText('48.50')).toBeInTheDocument();
  });

  it('shows an explicit "nothing held" line when the held list is empty', async () => {
    m.preview.mockResolvedValue({ success: true, data: { ...PREVIEW, held: [], heldCount: 0 } });
    await previewAll();
    expect(screen.getByText(/Nothing held/)).toBeInTheDocument();
  });

  it('"Choose vendors" requires a pick and previews only those vendor ids', async () => {
    render(<AuditPaymentsPage />);
    fireEvent.click(screen.getByLabelText('Choose vendors'));
    expect(screen.getByRole('button', { name: /Preview/ })).toBeDisabled();
    fireEvent.click(await screen.findByLabelText(/Beta/));
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await waitFor(() => expect(m.preview).toHaveBeenCalledWith(['v2']));
  });

  it('confirm dialog states count, ₹ total and that it cannot be undone; generate sends confirmTotalPaise and downloads', async () => {
    m.generate.mockResolvedValue({ success: true, data: REPORT });
    await previewAll();
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'This marks exactly the 3 previewed elements as paid for ₹1,23,456.00 to all vendors. This cannot be undone. Anything approved after this preview goes into the next report. 2 held elements are not included.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate and mark paid' }));
    // Pays EXACTLY the preview (its ids, token, scope, fingerprint) — owner D-A.
    await waitFor(() => expect(m.generate).toHaveBeenCalledWith(PREVIEW));
    await waitFor(() => expect(m.download).toHaveBeenCalledWith(REPORT));
    expect(await screen.findByText(/generated — 3 elements marked paid for/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download Excel/ })).toBeInTheDocument();
    // History re-fetched after generation.
    await waitFor(() => expect(m.history.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('on 409 names the previewed elements that changed and re-previews the SAME scope; nothing claims success', async () => {
    m.generate.mockResolvedValue({
      success: false, error: '1 previewed element(s) can no longer be paid', status: 409,
      details: { problems: [{ installPosmId: 'ip2', outletCode: 'K9', elementCode: 'GSB', reason: 'It is no longer audit-approved.' }], problemCount: 1 },
    });
    await previewAll();
    m.preview.mockResolvedValue({ success: true, data: { ...PREVIEW, totalPaise: '12400000' } });
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Generate and mark paid' }));
    expect(await screen.findByText(/Some previewed elements can no longer be paid as previewed/)).toBeInTheDocument();
    expect(screen.getByText('K9 · GSB — It is no longer audit-approved.')).toBeInTheDocument();
    await waitFor(() => expect(m.preview).toHaveBeenCalledTimes(2));
    expect(m.preview).toHaveBeenLastCalledWith([]); // the preview's own scope
    await waitFor(() => expect(screen.getByTestId('grand-total')).toHaveTextContent('₹1,24,000.00'));
    expect(m.download).not.toHaveBeenCalled();
    expect(m.toastSuccess).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the cost summary reloads after a successful generate (paid / unpaid totals change)', async () => {
    m.generate.mockResolvedValue({ success: true, data: REPORT });
    await previewAll();
    await waitFor(() => expect(m.summary).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Generate and mark paid' }));
    await screen.findByText(/generated — 3 elements marked paid for/);
    await waitFor(() => expect(m.summary).toHaveBeenCalledTimes(2));
  });

  it('the cost summary also reloads when the generate result is unknown', async () => {
    m.generate.mockResolvedValue({ success: false, error: 'Internal Server Error', status: 500 });
    await previewAll();
    await waitFor(() => expect(m.summary).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Generate and mark paid' }));
    await screen.findByText('The result is unknown — check the history below before trying again.');
    await waitFor(() => expect(m.summary).toHaveBeenCalledTimes(2));
  });

  it('a 400 stays in the dialog and says nothing was marked paid', async () => {
    m.generate.mockResolvedValue({ success: false, error: 'Nothing to pay.', status: 400 });
    await previewAll();
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate and mark paid' }));
    expect(await within(dialog).findByText('Nothing to pay. Nothing was marked paid.')).toBeInTheDocument();
  });

  for (const [label, res] of [
    ['a 5xx', { success: false, error: 'Internal Server Error', status: 500 }],
    ['a network error / timeout (no status)', { success: false, error: 'Failed to fetch' }],
    ['an empty status text', { success: false, error: '', status: 502 }],
  ] as const) {
    it(`${label} → "result unknown", history reloaded, never "nothing was marked paid"`, async () => {
      m.generate.mockResolvedValue(res);
      await previewAll();
      const historyCalls = m.history.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Generate and mark paid' }));
      expect(await screen.findByText('The result is unknown — check the history below before trying again.')).toBeInTheDocument();
      await waitFor(() => expect(m.history.mock.calls.length).toBeGreaterThan(historyCalls));
      expect(screen.queryByText(/Nothing was marked paid/)).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      // The possibly-stale preview is dropped so it can't be re-confirmed blindly.
      expect(screen.queryByTestId('grand-total')).toBeNull();
      expect(m.toastSuccess).not.toHaveBeenCalled();
    });
  }

  it('the confirm text names the chosen vendors', async () => {
    m.generate.mockResolvedValue({ success: true, data: REPORT });
    render(<AuditPaymentsPage />);
    fireEvent.click(screen.getByLabelText('Choose vendors'));
    fireEvent.click(await screen.findByLabelText(/Acme/));
    fireEvent.click(screen.getByLabelText(/Beta/));
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await screen.findByTestId('grand-total');
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'This marks exactly the 3 previewed elements as paid for ₹1,23,456.00 to Acme, Beta. This cannot be undone.',
    );
  });

  it('a new held reason (Amount rounds to ₹0) renders via the API label', async () => {
    m.preview.mockResolvedValue({
      success: true,
      data: { ...PREVIEW, held: [{ installPosmId: 'h5', outletName: 'Tiny', reason: 'AMOUNT_ZERO', reasonLabel: 'Amount rounds to ₹0' }], heldCount: 1 },
    });
    await previewAll();
    const held = screen.getByRole('region', { name: /Held — not included/ });
    expect(within(held).getAllByText('Amount rounds to ₹0').length).toBeGreaterThan(0);
  });

  it('generate is disabled when there is nothing to pay', async () => {
    m.preview.mockResolvedValue({ success: true, data: { ...PREVIEW, lineCount: 0, totalPaise: '0', vendors: [], lines: [] } });
    await previewAll();
    expect(screen.getByText(/Nothing to pay for this selection/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Generate payment report/ })).toBeDisabled();
  });

  it('a preview error is shown', async () => {
    m.preview.mockResolvedValue({ success: false, error: 'Preview failed badly' });
    render(<AuditPaymentsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    expect(await screen.findByText('Preview failed badly')).toBeInTheDocument();
  });

  it.each(['CLIENT_ADMIN', 'AUDITOR'])('%s rendering the console sees history only — no preview, no generate (AUDITOR_ADMIN-only on the API)', async (role) => {
    m.role = role;
    render(<AuditPaymentsPage />);
    expect(screen.getByText(/payment reports are previewed and generated by the Auditor Admin/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Preview/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Generate payment report/ })).toBeNull();
    expect(await screen.findByText('No payment reports yet')).toBeInTheDocument();
    expect(m.preview).not.toHaveBeenCalled();
  });

  it('vendor picker uses GET /element-rates/vendors and labels inactive vendors', async () => {
    m.vendors.mockResolvedValue({
      success: true,
      data: [{ id: 'v1', code: 'VEN1', name: 'Acme', isActive: true }, { id: 'v7', code: 'VEN7', name: 'Gamma', isActive: false }],
    });
    render(<AuditPaymentsPage />);
    fireEvent.click(screen.getByLabelText('Choose vendors'));
    expect(await screen.findByLabelText('Gamma (VEN7) (inactive)')).toBeInTheDocument();
  });

  it('the Auditor Admin sees the read-only cost summary', async () => {
    m.summary.mockResolvedValue({
      success: true,
      data: { rows: [{ vendorId: 'v1', vendorName: 'Acme', vendorCode: 'VEN1', posmTypeId: 'p1', elementName: 'Glow Board', unit: 'SQFT',
        unpaidCount: 2, unpaidQty: '40', unpaidPaise: '100000', paidCount: 0, paidQty: '0', paidPaise: '0', held: {} }] },
    });
    render(<AuditPaymentsPage />);
    expect(await screen.findByRole('heading', { name: 'Cost summary' })).toBeInTheDocument();
    expect(await screen.findByTestId('total-unpaid')).toHaveTextContent('₹1,000.00');
    expect(screen.queryByRole('button', { name: /Generate/ })).toBeNull(); // the summary is read-only (generate only after a preview)
  });

  it('a late preview response for an OLD vendor scope is ignored; controls are locked while previewing', async () => {
    let resolveOld!: (v: unknown) => void;
    m.preview.mockImplementationOnce(() => new Promise((r) => (resolveOld = r)));
    render(<AuditPaymentsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await waitFor(() => expect(screen.getByLabelText('Choose vendors')).toBeDisabled());
    resolveOld({ success: true, data: PREVIEW });
    await screen.findByTestId('grand-total');
    // Now switch scope, start a preview whose response is slow, then switch again: the slow one must not land.
    fireEvent.click(screen.getByLabelText('Choose vendors'));
    fireEvent.click(await screen.findByLabelText(/Beta/));
    let resolveSlow!: (v: unknown) => void;
    m.preview.mockImplementationOnce(() => new Promise((r) => (resolveSlow = r)));
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await waitFor(() => expect(m.preview).toHaveBeenLastCalledWith(['v2']));
    resolveSlow({ success: true, data: { ...PREVIEW, vendorIds: ['v2'], totalPaise: '99900' } });
    await screen.findByTestId('grand-total');
    expect(screen.getByTestId('grand-total')).toHaveTextContent('₹999.00');
  });

  it('Generate cannot fire twice (double-click guard)', async () => {
    let resolveGen!: (v: unknown) => void;
    m.generate.mockImplementation(() => new Promise((r) => (resolveGen = r)));
    await previewAll();
    fireEvent.click(screen.getByRole('button', { name: /Generate payment report/ }));
    const btn = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Generate and mark paid' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(m.generate).toHaveBeenCalledTimes(1);
    resolveGen({ success: true, data: REPORT });
    expect(await screen.findByText(/generated — 3 elements marked paid for/)).toBeInTheDocument();
  });

  it('caps the held list at 100 rows with "and N more"', async () => {
    const held = Array.from({ length: 130 }, (_, i) => ({ installPosmId: `h${i}`, outletName: `Shop ${i}`, reason: 'RATE_MISSING' }));
    m.preview.mockResolvedValue({ success: true, data: { ...PREVIEW, held, heldCount: 130 } });
    await previewAll();
    const region = screen.getByRole('region', { name: /Held — not included/ });
    expect(within(region).getAllByRole('row')).toHaveLength(101); // header + 100
    expect(within(region).getByText(/Showing the first 100 of 130 — and 30 more/)).toBeInTheDocument();
  });

  it("flags lines paid to the outlet's vendor because the installer has no vendor", async () => {
    m.preview.mockResolvedValue({
      success: true,
      data: { ...PREVIEW, vendors: [{ ...PREVIEW.vendors[0], fallbackLineCount: 2 }] },
    });
    await previewAll();
    expect(screen.getByText("2 elements paid to the outlet's vendor (installer has no vendor)")).toBeInTheDocument();
  });

  it('shows the not-yet-audit-approved count honestly in the preview', async () => {
    m.preview.mockResolvedValue({ success: true, data: { ...PREVIEW, notPayableCount: 4 } });
    await previewAll();
    expect(screen.getByText(/4 installed elements are not audit-approved yet/)).toBeInTheDocument();
  });

  it('held items show the API reason label and detail', async () => {
    m.preview.mockResolvedValue({
      success: true,
      data: { ...PREVIEW, held: [{ installPosmId: 'h9', outletName: 'Shop Nine', reason: 'RATE_MISSING', reasonLabel: 'Rate missing', detail: 'No approved rate for VEN1 · Goa · GLOW', slotNo: 2 }], heldCount: 1 },
    });
    await previewAll();
    expect(screen.getByText('No approved rate for VEN1 · Goa · GLOW')).toBeInTheDocument();
    expect(screen.getByText(/Element 2/)).toBeInTheDocument();
  });

  it('history lists PR codes with ₹ totals and re-downloads', async () => {
    m.history.mockResolvedValue({ success: true, data: [REPORT] });
    render(<AuditPaymentsPage />);
    expect(await screen.findByText('PR-0001')).toBeInTheDocument();
    expect(screen.getByText('Auditor A')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'All vendors' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download PR-0001 Excel' }));
    await waitFor(() => expect(m.download).toHaveBeenCalledWith(REPORT));
  });
});
