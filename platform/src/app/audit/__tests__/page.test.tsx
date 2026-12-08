import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// Auditor dashboard (multi-auditor): an AUDITOR sees "Assigned to you", and "Oldest waiting" runs from
// when the item was (last) given to them (assignedAt), falling back to receivedAt. Items waiting with
// HO are not theirs to act on, so they never drive "Oldest waiting".

const m = vi.hoisted(() => ({ fetchAuditQueue: vi.fn(), role: 'AUDITOR' as string }));
vi.mock('@/lib/audit/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/api')>()),
  fetchAuditQueue: (q: unknown) => m.fetchAuditQueue(q),
}));
vi.mock('@/lib/auth-client', () => ({
  getStoredUser: () => ({ id: 'a1', name: 'Asha', role: m.role, phone: '' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import AuditDashboard from '../page';

const HOUR = 3_600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const item = (id: string, receivedAgo: number, assignedAgo: number | null, reclassifyStatus = 'NONE') => ({
  id,
  reclassifyStatus,
  receivedAt: iso(receivedAgo),
  assignedAt: assignedAgo === null ? null : iso(assignedAgo),
});

beforeEach(() => {
  m.role = 'AUDITOR';
  m.fetchAuditQueue.mockReset();
});
afterEach(cleanup);

describe('Audit dashboard', () => {
  it('AUDITOR: "Assigned to you", oldest waiting from assignedAt (received 10 days ago, given 3 h ago)', async () => {
    m.fetchAuditQueue.mockResolvedValue({
      success: true,
      data: { items: [item('i1', 240 * HOUR, 3 * HOUR), item('i2', 5 * HOUR, 2 * HOUR)], total: 2, page: 1, limit: 200 },
    });
    render(<AuditDashboard />);
    expect(await screen.findByText('Assigned to you')).toBeInTheDocument();
    const oldest = screen.getByText(/Oldest waiting/);
    expect(oldest).toHaveTextContent('3 hrs ago');
    expect(oldest).not.toHaveTextContent(/wk|day/); // not the 10-day-old receivedAt
  });

  it('AUDITOR: falls back to receivedAt when assignedAt is missing; HO-held items do not count as oldest', async () => {
    m.fetchAuditQueue.mockResolvedValue({
      success: true,
      data: {
        items: [item('i1', 100 * HOUR, 90 * HOUR, 'PENDING'), item('i2', 6 * HOUR, null)],
        total: 2, page: 1, limit: 200,
      },
    });
    render(<AuditDashboard />);
    expect(await screen.findByText(/Oldest waiting/)).toHaveTextContent('6 hrs ago');
    expect(screen.getByText(/1 is with Head Office/)).toBeInTheDocument();
  });

  it('HO keeps the "Awaiting audit" label', async () => {
    m.role = 'CLIENT_ADMIN';
    m.fetchAuditQueue.mockResolvedValue({ success: true, data: { items: [item('i1', 2 * HOUR, null)], total: 1, page: 1, limit: 1 } });
    render(<AuditDashboard />);
    expect(await screen.findByText('Awaiting audit')).toBeInTheDocument();
    expect(screen.queryByText('Assigned to you')).toBeNull();
  });
});
