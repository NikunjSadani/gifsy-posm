import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { Suspense } from 'react';

// API truth (recce-ho-review.service.ts reject + recce.service.ts resubmit): an HO rejection sends
// the recce back to the field to re-capture and resubmit — it is NOT final. The HO detail page must
// therefore open the reject dialog with the HO wording, never the ASM "Rejecting is final" warning.

const { fetchHoRecceMock } = vi.hoisted(() => ({ fetchHoRecceMock: vi.fn() }));
vi.mock('@/lib/recce-ho-review/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/recce-ho-review/api')>()),
  fetchHoRecce: (id: string) => fetchHoRecceMock(id),
  approveHoRecce: vi.fn(),
  rejectHoRecce: vi.fn(),
}));
vi.mock('@/lib/field/sites', () => ({ lookupSiteByOutletId: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import RecceHoReviewDetailPage from '../[id]/page';

const ITEM = {
  id: 'r1', status: 'APPROVED', version: 1,
  site: { id: 's1', code: 'KW-1', name: 'Outlet 1', town: 'Pune', lat: null, lng: null },
  submittedBy: null, capturedAt: null, receivedAt: null,
  integrity: { geoFenceOk: true, distanceMeters: null, captureAccuracy: null, captureLat: null, captureLng: null, duplicatePhoto: false },
  posms: [],
  hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
  recceMode: 'APP', outletId: 'KW-1',
};

beforeEach(() => {
  fetchHoRecceMock.mockReset().mockResolvedValue({ success: true, data: ITEM });
});
afterEach(cleanup);

describe('HO recce detail — reject dialog uses the HO (send-back) wording', () => {
  it('shows the send-back warning, not the ASM "final" warning', async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <RecceHoReviewDetailPage params={Promise.resolve({ id: 'r1' })} />
        </Suspense>,
      );
    });
    fireEvent.click(await screen.findByRole('button', { name: /Reject/ }));
    const warning = await screen.findByTestId('reject-sendback-warning');
    expect(warning).toHaveTextContent('The recce goes back to the field team to re-capture and resubmit');
    expect(screen.queryByTestId('reject-final-warning')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Reject recce' })).not.toHaveTextContent(/Rejecting is final/);
  });
});
