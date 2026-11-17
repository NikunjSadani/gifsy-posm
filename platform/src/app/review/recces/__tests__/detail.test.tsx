import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// API truth (api/src/approval/approval.service.ts approve): ASM approve sets status APPROVED +
// hoReviewStatus PENDING — it hands the recce to Head Office. Installation unlocks only when HO
// approves (installation.service.ts requires status APPROVED && hoReviewStatus APPROVED). The ASM
// approve dialog + toast must say so and never claim installation is unlocked.

const { fetchRecceMock, approveRecceMock, toastSuccess, push } = vi.hoisted(() => ({
  fetchRecceMock: vi.fn(),
  approveRecceMock: vi.fn(),
  toastSuccess: vi.fn(),
  push: vi.fn(),
}));
vi.mock('@/lib/review/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/review/api')>()),
  fetchRecce: (id: string) => fetchRecceMock(id),
  approveRecce: (id: string) => approveRecceMock(id),
  rejectRecce: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ default: { success: toastSuccess, error: vi.fn() } }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'r1' }),
  useRouter: () => ({ push }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import RecceDetailPage from '../[id]/page';

const ITEM = {
  id: 'r1', status: 'SUBMITTED', version: 1,
  site: { id: 's1', code: 'KW-1', name: 'Outlet 1', town: 'Pune', lat: null, lng: null },
  submittedBy: null, capturedAt: null, receivedAt: null,
  integrity: { geoFenceOk: true, distanceMeters: null, captureAccuracy: null, captureLat: null, captureLng: null, duplicatePhoto: false },
  posms: [],
};

beforeEach(() => {
  fetchRecceMock.mockReset().mockResolvedValue({ success: true, data: ITEM });
  approveRecceMock.mockReset().mockResolvedValue({ success: true, data: { ...ITEM, status: 'APPROVED' } });
  toastSuccess.mockReset();
  push.mockReset();
});
afterEach(cleanup);

describe('ASM recce detail — approve copy is honest about the HO stage', () => {
  it('dialog + toast say it goes to Head Office; neither claims installation is unlocked', async () => {
    render(<RecceDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'Approving Outlet 1 (KW-1) sends it to Head Office for review. Installation unlocks only after Head Office approves.',
    );
    expect(dialog).not.toHaveTextContent(/unlocks installation for this outlet/);

    fireEvent.click(screen.getAllByRole('button', { name: /^Approve$/ }).at(-1)!);
    await vi.waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Recce approved and sent to Head Office for review. Installation unlocks once Head Office approves.',
      ),
    );
    expect(push).toHaveBeenCalledWith('/review/recces');
  });
});
