import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

// Owner decision 2026-11-07: HO rejecting an auditor's element change is FINAL — remarks are
// required and the installation becomes rejected. This pins the HO detail screen's behaviour.

const { fetchHoInstallationMock, rejectReclassifyMock, push } = vi.hoisted(() => ({
  fetchHoInstallationMock: vi.fn(),
  rejectReclassifyMock: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@/lib/ho-review/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/ho-review/api')>();
  return {
    ...actual,
    fetchHoInstallation: (id: string) => fetchHoInstallationMock(id),
    rejectReclassify: (id: string, body: unknown) => rejectReclassifyMock(id, body),
    approveReclassify: vi.fn(),
    approveHoInstallation: vi.fn(),
    rejectHoInstallation: vi.fn(),
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import HoReviewDetailPage from '../[id]/page';

const baseItem = {
  id: 'i1',
  kind: 'RECLASSIFY',
  status: 'SUBMITTED',
  hoReviewStatus: 'NONE',
  reclassifyStatus: 'PENDING',
  reclassifyRejectedFinal: false,
  version: 1,
  site: { id: 's1', code: 'S1', name: 'Shop One', town: null, lat: null, lng: null },
  submittedBy: { id: 'v1', name: 'Rep' },
  auditedBy: null,
  hoReviewedBy: null,
  reclassifyProposedBy: { id: 'a1', name: 'Auditor' },
  capturedAt: null,
  receivedAt: '2026-11-07T10:00:00.000Z',
  auditedAt: null,
  hoReviewedAt: null,
  auditRejection: { reasonCode: null, reason: null },
  hoRejectionReason: null,
  fenceRadiusMeters: 50,
  recceGeo: { lat: null, lng: null, accuracy: null, geoFenceOk: true },
  compare: [
    {
      installPosmId: 'ip1', reccePosmId: 'rp1', slotNo: 1,
      posmType: { id: 'old1', code: 'BOARD', name: 'Board' },
      proposedPosmType: { id: 'new1', code: 'GSB', name: 'Glow Sign Board' },
      dimensions: null, reccePhoto: null, installPhoto: null, recceMarkup: null,
      installGeo: { lat: null, lng: null }, geoFenceOk: true, distanceFromRecce: 340,
      beforeAfterDiffOk: true, qualityFlags: null,
    },
  ],
};

// `use(params)` suspends until the params promise resolves — flush that inside act so the page and
// its load effect mount before we query.
async function renderPage() {
  await act(async () => {
    render(<HoReviewDetailPage params={Promise.resolve({ id: 'i1' })} />);
  });
}

beforeEach(() => {
  fetchHoInstallationMock.mockReset();
  rejectReclassifyMock.mockReset();
  push.mockReset();
});
afterEach(cleanup);

describe('HO detail — rejecting an element change', () => {
  it('Reject opens a dialog that warns it is final and requires remarks before submitting', async () => {
    fetchHoInstallationMock.mockResolvedValue({ success: true, data: baseItem });
    rejectReclassifyMock.mockResolvedValue({ success: true, data: {} });
    await renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Reject change/ }, { timeout: 3000 }));
    expect(
      await screen.findByText('Rejecting the element change is final — the installation will be rejected.', undefined, { timeout: 10000 }),
    ).toBeInTheDocument();

    const submit = screen.getByRole('button', { name: /Reject installation/ });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Remarks/), { target: { value: ' Wrong element installed ' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(
      () => expect(rejectReclassifyMock).toHaveBeenCalledWith('i1', { reason: 'Wrong element installed' }),
      { timeout: 10000 },
    );
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ho-review'), { timeout: 10000 });
    // Generous per-test budget: this dialog flow takes ~0.4 s alone but ~6 s under full-suite CPU load
    // (the repo's known RTL suite-load flake class) — the default 5 s budget false-failed it.
  }, 20000);

  it('the proposal banner says rejecting is final (not "back to the auditor")', async () => {
    fetchHoInstallationMock.mockResolvedValue({ success: true, data: baseItem });
    await renderPage();
    expect(await screen.findByText(/Reject to discard the change and REJECT the installation/, undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it('a decided record closed by an HO-rejected element change shows the terminal state + HO remarks', async () => {
    fetchHoInstallationMock.mockResolvedValue({
      success: true,
      data: {
        ...baseItem,
        kind: 'AUDIT_REJECT',
        status: 'AUDIT_REJECTED',
        hoReviewStatus: 'REJECTED',
        reclassifyStatus: 'REJECTED',
        reclassifyRejectedFinal: true,
        hoRejectionReason: 'Wrong element installed',
      },
    });
    await renderPage();
    expect(
      await screen.findByText('Installation rejected — element change declined by HO (final)', undefined, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Wrong element installed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reject change/ })).toBeNull();
    // A final rejection reads as a rejection: red X, not the neutral grey check.
    expect(screen.getByTestId('terminal-icon-rejected')).toBeInTheDocument();
  });

  it('shows the "looks very similar to the recce photo" badge when the element is flagged', async () => {
    fetchHoInstallationMock.mockResolvedValue({
      success: true,
      data: {
        ...baseItem,
        compare: [{ ...baseItem.compare[0], beforeAfterDiffOk: false, qualityFlags: { beforeAfterHamming: 1 } }],
      },
    });
    await renderPage();
    const badge = await screen.findByTestId('similar-to-recce-badge', undefined, { timeout: 3000 });
    expect(badge).toHaveTextContent('Looks very similar to the recce photo');
    expect(badge).toHaveTextContent(/not proof of reuse/);
  });

  it('hides the similarity badge when the element is not flagged', async () => {
    fetchHoInstallationMock.mockResolvedValue({ success: true, data: baseItem });
    await renderPage();
    await screen.findByTestId('distance-pill', undefined, { timeout: 3000 });
    expect(screen.queryByTestId('similar-to-recce-badge')).toBeNull();
  });

  it('element cards carry the prominent distance pill coloured by the tenant radius', async () => {
    fetchHoInstallationMock.mockResolvedValue({ success: true, data: baseItem });
    await renderPage();
    const pill = await screen.findByTestId('distance-pill', undefined, { timeout: 3000 });
    expect(pill).toHaveTextContent('340 m from recce');
    expect(pill).toHaveAttribute('data-band', 'far'); // 340 > 2 × 50
  });
});
