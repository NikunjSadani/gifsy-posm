import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Site } from '@/lib/admin/types';

// ── Mocks ─────────────────────────────────────────────────────────────────────
const { sitesListMock } = vi.hoisted(() => ({ sitesListMock: vi.fn() }));
vi.mock('@/lib/admin/api', () => ({
  sitesApi: {
    list: (f: unknown) => sitesListMock(f),
    create: vi.fn(),
    update: vi.fn(),
    deactivate: vi.fn(),
    reactivate: vi.fn(),
    bulkUpload: vi.fn(),
    bulkDeactivate: vi.fn(),
  },
  vendorsApi: { list: () => Promise.resolve({ success: true, data: [] }) },
  usersApi: { list: () => Promise.resolve({ success: true, data: [] }) },
}));
// Bulk-job polling + panels are out of scope here.
vi.mock('@/lib/admin/use-bulk-jobs', () => ({
  useBulkJobs: () => ({ dismissFinished: vi.fn() }),
}));
vi.mock('@/components/admin/background-bulk-panel', () => ({ BackgroundBulkPanel: () => null }));
vi.mock('@/components/admin/recent-bulk-jobs', () => ({ RecentBulkJobs: () => null }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import SitesPage from '../page';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

const MAN = 'MAN-d966530a-d8ac-4c1e-9b1a-1234567890ab';

function makeSite(over: Partial<Site> = {}): Site {
  return {
    id: 's1',
    code: 'OUT-001',
    name: 'Real Outlet',
    phone: null,
    lat: null,
    lng: null,
    region: null,
    state: null,
    cluster: null,
    town: 'Pune',
    rsCode: null,
    rsName: null,
    asmIdCode: null,
    beatName: null,
    channel: null,
    address: null,
    pincode: null,
    vendorId: null,
    asmUserId: null,
    gsbAllowed: false,
    status: 'ACTIVE',
    ...over,
  };
}

beforeEach(() => {
  sitesListMock.mockReset();
});
afterEach(cleanup);

async function renderPage(sites: Site[]) {
  sitesListMock.mockResolvedValue({ success: true, data: { sites, total: sites.length, page: 1, limit: 50 } });
  await act(async () => {
    render(<SitesPage />);
  });
  // The list load is debounced (300 ms) — wait for the rows.
  await screen.findByText(sites[0].name, undefined, { timeout: 3000 });
}

describe('SitesPage (admin Outlets) — provisional walk-in outlet codes', () => {
  it('shows a MAN- code as a "Provisional" pill (raw code only in the tooltip) and real codes as-is', async () => {
    await renderPage([
      makeSite(),
      makeSite({ id: 's2', code: MAN, name: 'Walk-in Kirana' }),
    ]);

    expect(screen.getByText('OUT-001')).toBeInTheDocument();
    expect(screen.getByText('Provisional')).toBeInTheDocument();
    expect(screen.queryByText(MAN)).toBeNull();
    const pill = screen.getByTestId('outlet-code-provisional');
    expect(pill.getAttribute('title')).toContain('Outlet ID will be assigned by Head Office at approval');
    expect(pill.getAttribute('title')).toContain(MAN);
  });

  it('keeps the raw code in the Edit form for a provisional outlet and explains it with a hint', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderPage([makeSite({ id: 's2', code: MAN, name: 'Walk-in Kirana' })]);

    await user.click(screen.getByRole('button', { name: /edit/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Code')).toHaveValue(MAN);
    expect(
      within(dialog).getByText(
        'Provisional walk-in outlet — Head Office assigns the real Outlet ID when approving its recce.',
      ),
    ).toBeInTheDocument();
  });

  it('shows no provisional hint when editing a real outlet', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderPage([makeSite()]);

    await user.click(screen.getByRole('button', { name: /edit/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Code')).toHaveValue('OUT-001');
    expect(within(dialog).queryByText(/Provisional walk-in outlet/)).toBeNull();
  });

  it('names a provisional outlet readably in the deactivate confirmation', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderPage([makeSite({ id: 's2', code: MAN, name: 'Walk-in Kirana' })]);

    // The row action (exact name) — not the page-level bulk-deactivate button.
    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    expect(
      await screen.findByText(/"Walk-in Kirana" \(Provisional — Outlet ID pending\) will be set to INACTIVE/),
    ).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(MAN))).toBeNull();
  });
});
