import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the spinner step moved from the fetch
// (called from the mount effect) into the Retry/Refresh handler. Pin that Retry re-shows it.

const { fetchMyTasksMock } = vi.hoisted(() => ({ fetchMyTasksMock: vi.fn() }));
vi.mock('@/lib/manual/field-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/manual/field-api')>()),
  fetchMyTasks: () => fetchMyTasksMock(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import TasksPage from '../page';

beforeEach(() => fetchMyTasksMock.mockReset());
afterEach(cleanup);

describe('Field tasks — Retry', () => {
  it('shows the spinner again on Retry, then the reloaded state', async () => {
    fetchMyTasksMock.mockResolvedValueOnce({ success: false, status: 500, error: 'Tasks down' });
    render(<TasksPage />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('Tasks down')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchMyTasksMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();

    resolve({ success: false, status: 403, error: 'x' });
    expect(await screen.findByText(/Tasks are not available for your account/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });
});
