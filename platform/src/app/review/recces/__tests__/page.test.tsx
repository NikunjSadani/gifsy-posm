import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the spinner/clear-error step moved out of
// the fetch (called from an effect) into render-time adjustment (filters/page) and the Retry
// handler. Pin: Try again re-shows the spinner; applying filters refetches page 1 with them.

const { fetchQueueMock } = vi.hoisted(() => ({ fetchQueueMock: vi.fn() }));
vi.mock('@/lib/review/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/review/api')>()),
  fetchQueue: (q: unknown) => fetchQueueMock(q),
  bulkApproveRecces: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import RecceQueuePage from '../page';

const empty = { success: true, data: { items: [], total: 0 } };
const lastQuery = () => fetchQueueMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;

beforeEach(() => {
  fetchQueueMock.mockReset();
  fetchQueueMock.mockResolvedValue(empty);
});
afterEach(cleanup);

describe('ASM recce queue — bulk approve copy is honest about the HO stage', () => {
  // API truth: ApprovalService.bulkApprove sets hoReviewStatus PENDING; installation unlocks only on
  // HO approval (InstallationService requires status APPROVED && hoReviewStatus APPROVED).
  it('the confirm dialog says the recces go to Head Office, not that installation unlocks', async () => {
    fetchQueueMock.mockResolvedValue({
      success: true,
      data: {
        items: [{
          id: 'r1', status: 'SUBMITTED', version: 1,
          site: { id: 's1', code: 'KW-1', name: 'Outlet 1', town: 'Pune', lat: null, lng: null },
          submittedBy: null, capturedAt: null, receivedAt: null,
          integrity: { geoFenceOk: true, distanceMeters: null, captureAccuracy: null, captureLat: null, captureLng: null, duplicatePhoto: false },
          posms: [],
        }],
        total: 1,
      },
    });
    render(<RecceQueuePage />);
    fireEvent.click(await screen.findByLabelText('Select KW-1 for bulk approval'));
    fireEvent.click(screen.getByRole('button', { name: /Approve selected/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'This sends it to Head Office for review — installation unlocks only after Head Office approves.',
    );
    expect(dialog).not.toHaveTextContent(/unlocks installation for those outlets/);
  });
});

describe('ASM recce queue — loading/refetch', () => {
  it('Try again shows the spinner (error cleared) and refetches', async () => {
    fetchQueueMock.mockResolvedValueOnce({ success: false, error: 'Queue down' });
    render(<RecceQueuePage />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('Queue down')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchQueueMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(screen.queryByText('Queue down')).toBeNull();

    resolve(empty);
    await screen.findByRole('button', { name: /Filter/ });
    expect(fetchQueueMock).toHaveBeenCalledTimes(2);
  });

  it('applying filters refetches page 1 with the trimmed values and shows the spinner', async () => {
    render(<RecceQueuePage />);
    await screen.findByRole('button', { name: /Filter/ });
    expect(screen.queryByLabelText('Loading')).toBeNull();

    fireEvent.change(screen.getByLabelText('Outlet code'), { target: { value: '  KW-1 ' } });
    fireEvent.click(screen.getByRole('button', { name: /Filter/ }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await vi.waitFor(() => expect(lastQuery()).toMatchObject({ siteCode: 'KW-1', page: 1 }));
  });
});
