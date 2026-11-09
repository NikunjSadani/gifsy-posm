import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression: the "spinner + clear error" step for Refresh / Try again moved from the
// fetch effect into the click handler. Pin that a retry still shows the spinner and drops the error.

const { fetchAuditQueueMock } = vi.hoisted(() => ({ fetchAuditQueueMock: vi.fn() }));
vi.mock('@/lib/audit/api', () => ({ fetchAuditQueue: (q: unknown) => fetchAuditQueueMock(q) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import AuditDashboard from '../page';

beforeEach(() => fetchAuditQueueMock.mockReset());
afterEach(cleanup);

describe('Audit dashboard', () => {
  it('Try again shows the spinner (error cleared) and then the refreshed count', async () => {
    fetchAuditQueueMock.mockResolvedValueOnce({ success: false, error: 'Boom' });
    render(<AuditDashboard />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('Boom')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchAuditQueueMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(screen.queryByText('Boom')).toBeNull();
    expect(fetchAuditQueueMock).toHaveBeenCalledTimes(2);

    resolve({ success: true, data: { items: [], total: 7 } });
    expect(await screen.findByText('7')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });
});
