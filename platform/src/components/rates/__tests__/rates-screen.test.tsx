import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within, fireEvent } from '@testing-library/react';
import type { ElementRate } from '@/lib/element-rates/api';

const m = vi.hoisted(() => ({
  role: 'AUDITOR' as string | null,
  list: vi.fn(),
  upsert: vi.fn(),
  submit: vi.fn(),
  submitMany: vi.fn(),
  approve: vi.fn(),
  approveMany: vi.fn(),
  sendBack: vi.fn(),
  unlock: vi.fn(),
  history: vi.fn(),
  upload: vi.fn(),
  vendors: vi.fn(),
  posmTypes: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastPlain: vi.fn(),
  summary: vi.fn(),
}));

vi.mock('@/lib/element-rates/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/element-rates/api')>()),
  ratesApi: {
    list: (...a: unknown[]) => m.list(...a),
    upsert: (...a: unknown[]) => m.upsert(...a),
    submit: (...a: unknown[]) => m.submit(...a),
    submitMany: (...a: unknown[]) => m.submitMany(...a),
    approve: (...a: unknown[]) => m.approve(...a),
    approveMany: (...a: unknown[]) => m.approveMany(...a),
    sendBack: (...a: unknown[]) => m.sendBack(...a),
    unlock: (...a: unknown[]) => m.unlock(...a),
    history: (...a: unknown[]) => m.history(...a),
    upload: (...a: unknown[]) => m.upload(...a),
    templateUrl: '/api/element-rates/template.xlsx',
  },
  fetchVendorOptions: () => m.vendors(),
}));
vi.mock('@/lib/admin/api', () => ({ posmTypesApi: { list: () => m.posmTypes() } }));
vi.mock('@/lib/auth-client', () => ({
  getStoredUser: () => (m.role ? { id: 'u', name: 'U', role: m.role, phone: '' } : null),
}));
vi.mock('@/lib/payments/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/api')>()),
  paymentsApi: { summary: () => m.summary() },
}));
vi.mock('react-hot-toast', () => ({
  default: Object.assign((...a: unknown[]) => m.toastPlain(...a), { success: m.toastSuccess, error: m.toastError }),
}));

import { RatesScreen } from '../rates-screen';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

function rate(over: Partial<ElementRate> = {}): ElementRate {
  return {
    id: 'r1',
    vendorId: 'v1',
    vendorCode: 'VEN1',
    vendorName: 'Acme',
    state: 'Maharashtra',
    posmTypeId: 'p1',
    elementCode: 'GLOW',
    elementName: 'Glow Board',
    unit: 'SQFT',
    draftPaise: '4550',
    approvedPaise: null,
    approvedVersion: 0,
    status: 'DRAFT',
    ...over,
  };
}

const DRAFT = rate();
const WAITING = rate({ id: 'r2', state: 'Goa', status: 'SUBMITTED' });
const LOCKED = rate({ id: 'r3', state: 'Kerala', status: 'APPROVED', approvedPaise: '6000', approvedVersion: 1 });

beforeEach(() => {
  m.role = 'AUDITOR';
  m.list.mockResolvedValue({ success: true, data: [DRAFT, WAITING, LOCKED] });
  m.vendors.mockResolvedValue({ success: true, data: [{ id: 'v1', code: 'VEN1', name: 'Acme' }] });
  m.posmTypes.mockResolvedValue({
    success: true,
    data: [
      { id: 'p1', code: 'GLOW', name: 'Glow Board', measurement: 'DIMENSION' },
      { id: 'p2', code: 'DANG', name: 'Dangler', measurement: 'UNIT' },
    ],
  });
  m.history.mockResolvedValue({ success: true, data: [] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const rowOf = (text: string) => screen.getByText(text).closest('tr') as HTMLElement;

describe('RatesScreen — auditor', () => {
  it('shows status chips, ₹ amounts and units; locked rows are not editable', async () => {
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    const locked = rowOf('Kerala');
    expect(within(locked).getByText('Ask Head Office to unlock')).toBeInTheDocument();
    expect(within(locked).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(locked).getByText('₹60.00')).toBeInTheDocument();
    expect(within(locked).getByLabelText('Approved — locked')).toBeInTheDocument();

    const waiting = rowOf('Goa');
    expect(within(waiting).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(waiting).queryByRole('button', { name: /Submit/ })).toBeNull();
    expect(within(waiting).getAllByText('Waiting for HO').length).toBeGreaterThan(0);

    const draft = rowOf('Maharashtra');
    expect(within(draft).getByText('₹45.50')).toBeInTheDocument();
    expect(within(draft).getByText('Not approved yet')).toBeInTheDocument();
    expect(within(draft).getAllByText('per sq ft').length).toBe(1);
    expect(within(draft).getByRole('button', { name: /^Edit/ })).toBeInTheDocument();
  });

  it('inline edit validates (> 0, ≤ 2 dp) before saving, then PUTs the amount', async () => {
    m.upsert.mockResolvedValue({ success: true, data: { rate: { ...DRAFT, draftPaise: 12525 }, warning: 'No outlet of VEN1 is in Maharashtra' } });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    fireEvent.click(within(rowOf('Maharashtra')).getByRole('button', { name: /^Edit/ }));
    const input = screen.getByLabelText(/Draft amount for Acme/);

    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft amount' }));
    expect(await screen.findByText(/more than ₹0/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '12.345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft amount' }));
    expect(await screen.findByText(/2 decimal places/)).toBeInTheDocument();
    expect(m.upsert).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '125.25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft amount' }));
    await waitFor(() =>
      expect(m.upsert).toHaveBeenCalledWith({ vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'p1', amount: 125.25 }),
    );
    expect(await screen.findByText('₹125.25')).toBeInTheDocument();
    // The API's state warning (likely typo) is surfaced, never swallowed.
    expect(m.toastPlain).toHaveBeenCalledWith('No outlet of VEN1 is in Maharashtra', expect.anything());
  });

  it('every vendor picker lists GET /element-rates/vendors, inactive ones labelled "(inactive)"', async () => {
    m.vendors.mockResolvedValue({
      success: true,
      data: [{ id: 'v1', code: 'VEN1', name: 'Acme', isActive: true }, { id: 'v9', code: 'VEN9', name: 'Zeta', isActive: false }],
    });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    const filter = screen.getByLabelText('Filter by vendor');
    expect(within(filter).getByRole('option', { name: 'Zeta (VEN9) (inactive)' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /Add rate/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Add rate/ }));
    const picker = screen.getByLabelText('Vendor');
    expect(within(picker).getByRole('option', { name: 'Acme (VEN1)' })).toBeInTheDocument();
    expect(within(picker).getByRole('option', { name: 'Zeta (VEN9) (inactive)' })).toBeInTheDocument();
    expect(screen.queryByText(/use the Excel upload/)).toBeNull();
    expect(m.summary).not.toHaveBeenCalled();
  });

  it('a vendor-list failure is shown and disables "Add rate"', async () => {
    m.vendors.mockResolvedValue({ success: false, error: 'boom', status: 500 });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    expect(await screen.findByText(/Could not load the vendor list/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add rate/ })).toBeDisabled();
  });

  it('shows a backend 409 on save in place', async () => {
    m.upsert.mockResolvedValue({ success: false, error: 'This rate is locked', status: 409 });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    fireEvent.click(within(rowOf('Maharashtra')).getByRole('button', { name: /^Edit/ }));
    fireEvent.change(screen.getByLabelText(/Draft amount for Acme/), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft amount' }));
    expect(await screen.findByText('This rate is locked')).toBeInTheDocument();
  });

  it('submits one draft, and bulk-submits selected drafts with an honest failure count', async () => {
    m.submit.mockResolvedValue({ success: true, data: { ...DRAFT, status: 'SUBMITTED' } });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    fireEvent.click(within(rowOf('Maharashtra')).getByRole('button', { name: /Submit/ }));
    await waitFor(() => expect(m.submit).toHaveBeenCalledWith('r1'));
    expect(m.toastSuccess).toHaveBeenCalledWith('Sent to Head Office for approval');

    cleanup();
    vi.clearAllMocks();
    const d2 = rate({ id: 'r4', state: 'Punjab' });
    m.list.mockResolvedValue({ success: true, data: [DRAFT, d2, LOCKED] });
    m.submitMany.mockResolvedValue({ success: true, data: { succeeded: [DRAFT], failed: [{ id: 'r4', error: 'Rate changed' }] } });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Punjab');
    // Locked rows have no checkbox.
    expect(within(rowOf('Kerala')).queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByLabelText('Select all drafts with an amount'));
    fireEvent.click(screen.getByRole('button', { name: /Submit selected \(2\)/ }));
    await waitFor(() => expect(m.submitMany).toHaveBeenCalledWith(['r1', 'r4']));
    await waitFor(() =>
      expect(m.toastError).toHaveBeenCalledWith(expect.stringContaining('1 of 2 submitted — 1 not submitted'), expect.anything()),
    );
    // The failure names WHICH rate (vendor · state · element) and why.
    const failures = await screen.findByRole('list', { name: 'Not submitted' });
    expect(failures).toHaveTextContent('Acme (VEN1) · Punjab · Glow Board — Rate changed');
  });

  it('Add rate: validates, shows the unit from the element type, and PUTs a draft', async () => {
    m.upsert.mockResolvedValue({ success: true, data: { rate: rate({ id: 'new' }), warning: null } });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    await waitFor(() => expect(screen.getByRole('button', { name: /Add rate/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Add rate/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Choose a vendor.')).toBeInTheDocument();
    expect(screen.getByText('Enter the state.')).toBeInTheDocument();
    expect(m.upsert).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Vendor'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: '  Tamil   Nadu ' } });
    fireEvent.change(screen.getByLabelText('Element'), { target: { value: 'p2' } });
    expect(screen.getByLabelText('Rate (₹ per piece)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Rate (₹ per piece)'), { target: { value: '250' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() =>
      expect(m.upsert).toHaveBeenCalledWith({ vendorId: 'v1', state: 'Tamil Nadu', posmTypeId: 'p2', amount: 250 }),
    );
  });

  it('Add rate refuses a combination that is already locked', async () => {
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    await waitFor(() => expect(screen.getByRole('button', { name: /Add rate/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Add rate/ }));
    fireEvent.change(screen.getByLabelText('Vendor'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'kerala' } });
    fireEvent.change(screen.getByLabelText('Element'), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^Rate \(₹/), { target: { value: '70' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText(/already has an approved \(locked\) rate/)).toBeInTheDocument();
    expect(m.upsert).not.toHaveBeenCalled();
  });

  it('upload dialog offers the template and reports the backend result + rejected rows', async () => {
    m.upload.mockResolvedValue({
      success: true,
      data: { batchId: 'b', rowCount: 3, successCount: 2, errorCount: 1, errorFileBase64: 'AAAA', successFileBase64: 'AAAA' },
    });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    fireEvent.click(screen.getByRole('button', { name: /Upload Excel/ }));
    expect(await screen.findByRole('button', { name: /Download template/ })).toBeInTheDocument();
    const file = new File(['x'], 'rates.xlsx');
    fireEvent.change(screen.getByLabelText('Choose an .xlsx or .xls file'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /^Upload$/ }));
    await waitFor(() => expect(m.upload).toHaveBeenCalledWith(file));
    expect(await screen.findByText('2 of 3 processed — 1 rejected.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download rejected rows/ })).toBeInTheDocument();
  });

  it('history drawer lists who / when / old → new / reason', async () => {
    m.history.mockResolvedValue({
      success: true,
      data: [
        { id: 'e1', action: 'UNLOCKED', fromPaise: '6000', toPaise: '6000', reason: 'Price revision', actorName: 'HO Admin', createdAt: '2026-12-01T10:00:00.000Z' },
      ],
    });
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Kerala');
    fireEvent.click(within(rowOf('Kerala')).getByRole('button', { name: /History for/ }));
    expect(await screen.findByText('Unlocked')).toBeInTheDocument();
    expect(screen.getByText('by HO Admin')).toBeInTheDocument();
    expect(screen.getByText('Reason: Price revision')).toBeInTheDocument();
    expect(m.history).toHaveBeenCalledWith('r3');
  });

  it('loading → error state, and the empty state', async () => {
    m.list.mockResolvedValue({ success: false, error: 'Server down' });
    render(<RatesScreen mode="auditor" />);
    expect(await screen.findByText('Server down')).toBeInTheDocument();
    cleanup();
    m.list.mockResolvedValue({ success: true, data: [] });
    render(<RatesScreen mode="auditor" />);
    expect(await screen.findByText('No rates yet')).toBeInTheDocument();
  });

  it('an admin viewing the auditor console is read-only', async () => {
    m.role = 'CLIENT_ADMIN';
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    expect(screen.getByText(/View only — rates are entered by the auditor/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add rate/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Upload Excel/ })).toBeNull();
    expect(within(rowOf('Maharashtra')).queryByRole('button', { name: /^Edit/ })).toBeNull();
  });

  it('the Auditor Admin enters rates like an auditor (multi-auditor decision 10)', async () => {
    m.role = 'AUDITOR_ADMIN';
    render(<RatesScreen mode="auditor" />);
    await screen.findByText('Maharashtra');
    expect(screen.queryByText(/View only — rates are entered/)).toBeNull();
    expect(screen.getByRole('button', { name: /Add rate/ })).toBeInTheDocument();
  });
});

describe('RatesScreen — HO', () => {
  beforeEach(() => {
    m.role = 'CLIENT_ADMIN';
  });

  it('defaults to "Waiting for HO" and approves a single rate (no edit controls)', async () => {
    m.approve.mockResolvedValue({ success: true, data: { ...WAITING, status: 'APPROVED', approvedPaise: '4550' } });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    expect(screen.queryByText('Maharashtra')).toBeNull(); // filtered to SUBMITTED
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add rate/ })).toBeNull();
    fireEvent.click(within(rowOf('Goa')).getByRole('button', { name: /Approve/ }));
    // A confirm shows exactly what is being approved — nothing is sent until confirmed.
    const dialog = await screen.findByRole('dialog');
    // Shows the amount IN FORCE → the new amount.
    expect(dialog).toHaveTextContent('Acme (VEN1) · Goa · Glow Board — not approved yet → ₹45.50 per sq ft');
    expect(m.approve).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve and lock' }));
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith('r2', 4550));
    expect(m.toastSuccess).toHaveBeenCalledWith('Rate approved and locked');
  });

  it('a 409 on approve (draft changed) shows the server error and refreshes the list', async () => {
    m.approve.mockResolvedValue({ success: false, error: 'The draft amount changed — review it again', status: 409 });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    expect(m.list).toHaveBeenCalledTimes(1);
    fireEvent.click(within(rowOf('Goa')).getByRole('button', { name: /Approve/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve and lock' }));
    await waitFor(() =>
      expect(m.toastError).toHaveBeenCalledWith('The draft amount changed — review it again', expect.anything()),
    );
    await waitFor(() => expect(m.list).toHaveBeenCalledTimes(2));
    expect(m.toastSuccess).not.toHaveBeenCalled();
  });

  it('bulk approve confirms first, then sends the selected ids', async () => {
    const w2 = rate({ id: 'r5', state: 'Assam', status: 'SUBMITTED' });
    m.list.mockResolvedValue({ success: true, data: [WAITING, w2] });
    m.approveMany.mockResolvedValue({ success: true, data: { succeeded: [WAITING, w2], failed: [] } });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Assam');
    fireEvent.click(screen.getByLabelText('Select all rates waiting for approval'));
    fireEvent.click(screen.getByRole('button', { name: /Approve selected \(2\)/ }));
    expect(await screen.findByText('Approve 2 rates?')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Rates to approve' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).toHaveTextContent('Acme (VEN1) · Goa · Glow Boardnot approved yet → ₹45.50 per sq ft');
    expect(list).toHaveTextContent('Acme (VEN1) · Assam · Glow Boardnot approved yet → ₹45.50 per sq ft');
    fireEvent.click(screen.getByRole('button', { name: 'Approve 2' }));
    await waitFor(() =>
      expect(m.approveMany).toHaveBeenCalledWith([
        { id: 'r2', expectedDraftPaise: 4550 },
        { id: 'r5', expectedDraftPaise: 4550 },
      ]),
    );
  });

  it('bulk approve per-item failures are reported and the list refreshes', async () => {
    const w2 = rate({ id: 'r5', state: 'Assam', status: 'SUBMITTED' });
    m.list.mockResolvedValue({ success: true, data: [WAITING, w2] });
    m.approveMany.mockResolvedValue({ success: true, data: { succeeded: [WAITING], failed: [{ id: 'r5', error: 'Amount changed' }] } });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Assam');
    fireEvent.click(screen.getByLabelText('Select all rates waiting for approval'));
    fireEvent.click(screen.getByRole('button', { name: /Approve selected \(2\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve 2' }));
    await waitFor(() =>
      expect(m.toastError).toHaveBeenCalledWith('1 approved — 1 not approved (listed below)', expect.anything()),
    );
    expect(await screen.findByRole('list', { name: 'Not approved' })).toHaveTextContent('Acme (VEN1) · Assam · Glow Board — Amount changed');
    await waitFor(() => expect(m.list).toHaveBeenCalledTimes(2));
  });

  it('approve dialog shows in-force → new; "In force" uses approvedUnit; empty HO queue says "Nothing waiting for approval"', async () => {
    const unlockedEdited = rate({ id: 'r9', state: 'Bihar', status: 'SUBMITTED', approvedPaise: 4000, approvedUnit: 'SQFT', draftPaise: 4500, approvedVersion: 1 });
    m.list.mockResolvedValue({ success: true, data: [unlockedEdited] });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Bihar');
    fireEvent.click(within(rowOf('Bihar')).getByRole('button', { name: /Approve/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('₹40.00 per sq ft → ₹45.00 per sq ft');
    expect(within(rowOf('Bihar')).getByText('₹40.00')).toBeInTheDocument();
    cleanup();
    m.list.mockResolvedValue({ success: true, data: [] });
    render(<RatesScreen mode="ho" />);
    expect(await screen.findByText('Nothing waiting for approval')).toBeInTheDocument();
  });

  it('the reason dialog cannot be dismissed mid-request, and shows a failure inside it', async () => {
    let resolve!: (v: unknown) => void;
    m.sendBack.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    fireEvent.click(within(rowOf('Goa')).getByRole('button', { name: /Send back/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Too high' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send back' }));
    await waitFor(() => expect(m.sendBack).toHaveBeenCalled());
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    resolve({ success: false, error: 'Rate is no longer waiting for HO', status: 409 });
    expect(await within(screen.getByRole('dialog')).findByText('Rate is no longer waiting for HO')).toBeInTheDocument();
  });

  it('send back requires a reason', async () => {
    m.sendBack.mockResolvedValue({ success: true, data: { ...WAITING, status: 'DRAFT' } });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    fireEvent.click(within(rowOf('Goa')).getByRole('button', { name: /Send back/ }));
    const dialog = await screen.findByRole('dialog');
    // Multi-auditor: several auditors + the Auditor Admin enter rates — never "the auditor".
    expect(dialog).toHaveTextContent('Send back to the auditor team?');
    expect(dialog).toHaveTextContent('The rate returns to Draft so the auditors or the Auditor Admin can correct it and submit again.');
    const confirm = within(dialog).getByRole('button', { name: 'Send back' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: '  Too high  ' } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(m.sendBack).toHaveBeenCalledWith('r2', 'Too high'));
  });

  it('HO copy never speaks of a single "the auditor"', async () => {
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    expect(document.body.textContent).not.toMatch(/the auditor(?!s| team| admin)/i);
    cleanup();
    m.list.mockResolvedValue({ success: true, data: [] });
    render(<RatesScreen mode="ho" />);
    await screen.findByText(/Nothing waiting for approval|No rates yet/);
    expect(document.body.textContent).not.toMatch(/the auditor(?!s| team| admin)/i);
  });

  it('unlock explains the approved amount stays in force, and requires a reason', async () => {
    m.unlock.mockResolvedValue({ success: true, data: { ...LOCKED, status: 'DRAFT' } });
    render(<RatesScreen mode="ho" />);
    await screen.findByText('Goa');
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'APPROVED' } });
    fireEvent.click(within(rowOf('Kerala')).getByRole('button', { name: /Unlock/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'The auditors and the Auditor Admin will be able to edit it again. The approved amount ₹60.00 stays in force for costs and payment reports until a new amount is approved.',
    );
    const confirm = within(dialog).getByRole('button', { name: 'Unlock rate' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Revision' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(m.unlock).toHaveBeenCalledWith('r3', 'Revision'));
  });
});
