import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

// Auditor installation detail: (a) a page-top "Farthest from recce" summary (worst element) so a
// far install is visible without scrolling; (b) an installation closed because HO rejected the
// auditor's element change reads as a FINAL rejection (owner decision 2026-11-07).

const { fetchInstallationMock } = vi.hoisted(() => ({ fetchInstallationMock: vi.fn() }));

vi.mock('@/lib/audit/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/audit/api')>();
  return {
    ...actual,
    fetchInstallation: (id: string) => fetchInstallationMock(id),
    fetchElementTypes: () => Promise.resolve({ success: true, data: [] }),
    approveInstallation: vi.fn(),
    rejectInstallation: vi.fn(),
    reclassifyInstallation: vi.fn(),
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import AuditDetailPage from '../[id]/page';

const el = (slotNo: number, distanceFromRecce: number | null) => ({
  installPosmId: `ip${slotNo}`, reccePosmId: `rp${slotNo}`, slotNo,
  posmType: { id: `t${slotNo}`, code: 'BOARD', name: `Board ${slotNo}` },
  proposedPosmType: null, dimensions: null, reccePhoto: null, installPhoto: null, recceMarkup: null,
  installGeo: { lat: null, lng: null }, geoFenceOk: true, distanceFromRecce,
  beforeAfterDiffOk: true, qualityFlags: null,
});

const item = {
  id: 'i1',
  status: 'SUBMITTED',
  reclassifyStatus: 'NONE',
  hoReviewStatus: 'NONE',
  hoRejectionReason: null,
  reclassifyRejectedFinal: false,
  fenceRadiusMeters: 50,
  version: 1,
  site: { id: 's1', code: 'S1', name: 'Shop One', town: null, lat: null, lng: null },
  submittedBy: { id: 'v1', name: 'Rep' },
  capturedAt: null,
  receivedAt: '2026-11-07T10:00:00.000Z',
  recceGeo: { lat: null, lng: null, accuracy: null, geoFenceOk: true },
  compare: [el(1, 12), el(2, 90)],
};

// `use(params)` suspends until the params promise resolves — flush that inside act so the page and
// its load effects mount before we query.
async function renderPage() {
  await act(async () => {
    render(<AuditDetailPage params={Promise.resolve({ id: 'i1' })} />);
  });
}

beforeEach(() => fetchInstallationMock.mockReset());
afterEach(cleanup);

describe('Auditor detail — distance prominence', () => {
  it('a top summary line shows the MAX element distance with the worst band', async () => {
    fetchInstallationMock.mockResolvedValue({ success: true, data: item });
    await renderPage();
    const line = await screen.findByTestId('farthest-from-recce', undefined, { timeout: 3000 });
    expect(line).toHaveTextContent('Farthest from recce: 90 m');
    expect(line).toHaveAttribute('data-band', 'warn'); // 90 ≤ 2 × 50
    // …and it precedes the first element card in the document (visible without scrolling).
    const firstCard = screen.getAllByTestId('element-header')[0];
    expect(line.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Each element card carries its own pill.
    expect(screen.getAllByTestId('distance-pill')).toHaveLength(2);
  });

  it('absent fenceRadiusMeters (older API) → colours by the 100 m default', async () => {
    fetchInstallationMock.mockResolvedValue({ success: true, data: { ...item, fenceRadiusMeters: undefined } });
    await renderPage();
    const line = await screen.findByTestId('farthest-from-recce', undefined, { timeout: 3000 });
    expect(line).toHaveAttribute('data-band', 'near'); // 90 ≤ 100
  });
});

describe('Auditor detail — "looks very similar to the recce photo" badge', () => {
  it('shows the similarity badge (honest hint copy) on a near-identical element only', async () => {
    fetchInstallationMock.mockResolvedValue({
      success: true,
      data: {
        ...item,
        compare: [{ ...el(1, 12), beforeAfterDiffOk: false, qualityFlags: { beforeAfterHamming: 2 } }, el(2, 90)],
      },
    });
    await renderPage();
    const badges = await screen.findAllByTestId('similar-to-recce-badge', undefined, { timeout: 3000 });
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveTextContent('Looks very similar to the recce photo');
    expect(badges[0]).toHaveTextContent(/not proof of reuse/);
  });

  it('a legacy row (beforeAfterDiffOk false, no measured hamming) shows NO similarity badge', async () => {
    fetchInstallationMock.mockResolvedValue({
      success: true,
      data: { ...item, compare: [{ ...el(1, 12), beforeAfterDiffOk: false, qualityFlags: null }, el(2, 90)] },
    });
    await renderPage();
    await screen.findByTestId('farthest-from-recce', undefined, { timeout: 3000 });
    expect(screen.queryByTestId('similar-to-recce-badge')).toBeNull();
    expect(screen.queryByText('Before/after not verified')).toBeNull();
  });

  it('is hidden when no element is flagged', async () => {
    fetchInstallationMock.mockResolvedValue({ success: true, data: item });
    await renderPage();
    await screen.findByTestId('farthest-from-recce', undefined, { timeout: 3000 });
    expect(screen.queryByTestId('similar-to-recce-badge')).toBeNull();
  });
});

describe('Auditor detail — terminal HO-rejected element change', () => {
  it('reads as a final rejection with HO remarks (not "already audited")', async () => {
    fetchInstallationMock.mockResolvedValue({
      success: true,
      data: {
        ...item,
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
    expect(screen.queryByRole('button', { name: /^Approve$/ })).toBeNull();
    // A final rejection reads as a rejection: red X, not the neutral grey check.
    expect(screen.getByTestId('terminal-icon-rejected')).toBeInTheDocument();
  });

  it('the reclassify panel explains an HO reject is final', async () => {
    fetchInstallationMock.mockResolvedValue({ success: true, data: item });
    await renderPage();
    expect(
      await screen.findByText(/If HO rejects it, the installation is rejected \(final\)/, undefined, { timeout: 3000 }),
    ).toBeInTheDocument();
  });
});
