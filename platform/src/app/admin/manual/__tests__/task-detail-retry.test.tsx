import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression: the spinner step moved out of the fetch function (called from the effect)
// into the event-driven load(). Pin that Retry still shows the spinner before the refetch lands.

const { getTaskMock, listVendorsMock } = vi.hoisted(() => ({
  getTaskMock: vi.fn(),
  listVendorsMock: vi.fn(),
}));
vi.mock('@/lib/manual/admin-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/manual/admin-api')>()),
  manualApi: {
    getTask: (id: string) => getTaskMock(id),
    listVendors: () => listVendorsMock(),
    updateTask: vi.fn(),
  },
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 't1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import ManualTaskDetailPage from '../[id]/page';

beforeEach(() => {
  getTaskMock.mockReset();
  listVendorsMock.mockReset().mockResolvedValue({ success: true, data: [] });
});
afterEach(cleanup);

describe('Manual task detail — Retry', () => {
  it('shows the spinner again on Retry, then the (new) outcome', async () => {
    getTaskMock.mockResolvedValueOnce({ success: false, error: 'First failure' });
    render(<ManualTaskDetailPage />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('First failure')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    getTaskMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(getTaskMock).toHaveBeenCalledTimes(2);

    resolve({ success: false, error: 'Second failure' });
    expect(await screen.findByText('Second failure')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });
});
