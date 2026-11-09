import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the spinner-on-refetch and the
// page-1-on-filter-change resets moved OUT of effects (adjusted during render). These pin that
// the visible behaviour is unchanged.

const { fetchHoQueueMock } = vi.hoisted(() => ({ fetchHoQueueMock: vi.fn() }));
vi.mock('@/lib/ho-review/api', () => ({
  fetchHoQueue: (q: unknown) => fetchHoQueueMock(q),
  kindLabel: (k: string) => k,
}));
vi.mock('@/lib/audit/api', () => ({ reasonLabel: (c: string) => c }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import HoReviewQueuePage from '../page';

const item = {
  id: 'i1',
  kind: 'AUDIT_REJECT',
  site: { name: 'Shop One', code: 'S1', town: null },
  submittedBy: null,
  auditedAt: null,
  reclassifyProposedBy: null,
  compare: [],
  auditRejection: { reasonCode: null, reason: null },
};

function ok(total: number) {
  return { success: true, data: { items: [item], total } };
}

beforeEach(() => {
  fetchHoQueueMock.mockReset();
});
afterEach(cleanup);

describe('HO review queue — loading/refetch behaviour', () => {
  it('shows the spinner again on Refresh until the refetch lands', async () => {
    fetchHoQueueMock.mockResolvedValue(ok(1));
    render(<HoReviewQueuePage />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('Shop One', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();

    let resolve!: (v: unknown) => void;
    fetchHoQueueMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    // Synchronously back to the loading state (rows hidden), before the debounced fetch fires.
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(screen.queryByText('Shop One')).toBeNull();

    await waitFor(() => expect(fetchHoQueueMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    resolve(ok(1));
    expect(await screen.findByText('Shop One')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('a filter change returns to page 1 (and shows the spinner)', async () => {
    fetchHoQueueMock.mockResolvedValue(ok(120)); // 3 pages of 50
    render(<HoReviewQueuePage />);
    await screen.findByText('Shop One', undefined, { timeout: 3000 });

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(
      () => expect(fetchHoQueueMock).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 })),
      { timeout: 3000 },
    );
    await screen.findByText('Page 2 of 3');

    fireEvent.change(screen.getByPlaceholderText('Search by outlet code…'), { target: { value: 'S9' } });
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await waitFor(
      () =>
        expect(fetchHoQueueMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 1, siteCode: 'S9' }),
        ),
      { timeout: 3000 },
    );
    // Never fetched page 2 with the new filter.
    expect(fetchHoQueueMock).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, siteCode: 'S9' }));
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument();
  });
});
