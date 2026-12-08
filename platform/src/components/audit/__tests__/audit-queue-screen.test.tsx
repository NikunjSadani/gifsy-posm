import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

// Multi-auditor (plan §4.5): HO / Auditor Admin queues show "Assigned to" + an assignee filter that
// includes "Unassigned"; the auditor's own queue shows neither (the API returns only their items).

const m = vi.hoisted(() => ({ fetchAuditQueue: vi.fn(), fetchTeamStats: vi.fn() }));
vi.mock('@/lib/audit/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/api')>()),
  fetchAuditQueue: (q: unknown) => m.fetchAuditQueue(q),
}));
vi.mock('@/lib/audit/team-stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/team-stats')>()),
  fetchTeamStats: () => m.fetchTeamStats(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { AuditQueueScreen } from '../audit-queue-screen';

const row = (id: string, assignedAuditor: { id: string; name: string } | null) => ({
  id,
  status: 'SUBMITTED',
  reclassifyStatus: 'NONE',
  version: 1,
  site: { id: `s${id}`, code: `C${id}`, name: `Shop ${id}`, town: null, lat: null, lng: null },
  submittedBy: { id: 'v', name: 'Rep' },
  assignedAuditor,
  capturedAt: null,
  receivedAt: new Date(Date.now() - 3_600_000).toISOString(),
  recceGeo: { lat: null, lng: null, accuracy: null, geoFenceOk: true },
  compare: [],
});

beforeEach(() => {
  m.fetchAuditQueue.mockReset();
  m.fetchTeamStats.mockReset();
  m.fetchAuditQueue.mockResolvedValue({
    success: true,
    data: { items: [row('1', { id: 'a1', name: 'Asha' }), row('2', null)], total: 2, page: 1, limit: 50 },
  });
  m.fetchTeamStats.mockResolvedValue({
    success: true,
    data: {
      from: '', to: '', unassignedPending: 1,
      auditors: [
        { id: 'a1', name: 'Asha', isActive: true },
        { id: 'a3', name: 'Chitra', isActive: false },
      ],
    },
  });
});
afterEach(cleanup);

describe('AuditQueueScreen', () => {
  it('HO / Auditor Admin: "Assigned to" per row, and the filter sends an auditor id or "unassigned"', async () => {
    render(<AuditQueueScreen detailBase="/auditor-admin/queues" showAssignee readOnly />);
    expect(await screen.findByText('Shop 1', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getAllByText('Assigned to').length).toBeGreaterThan(0);
    expect(screen.getByText('Asha', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('No auditor')).toBeInTheDocument();
    expect(screen.getByText(/View only/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Shop 1/ })).toHaveAttribute('href', '/auditor-admin/queues/1');

    const select = screen.getByLabelText('Assigned to');
    await screen.findByRole('option', { name: 'Chitra (inactive)' });
    fireEvent.change(select, { target: { value: 'unassigned' } });
    await waitFor(() => expect(m.fetchAuditQueue).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAuditorId: 'unassigned', page: 1 })), { timeout: 3000 });
    fireEvent.change(select, { target: { value: 'a1' } });
    await waitFor(() => expect(m.fetchAuditQueue).toHaveBeenLastCalledWith(expect.objectContaining({ assignedAuditorId: 'a1' })), { timeout: 3000 });
  });

  it('the auditor queue has no assignee column or filter and never sends one', async () => {
    render(<AuditQueueScreen />);
    expect(await screen.findByText('Shop 1', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText('Assigned to')).toBeNull();
    expect(screen.queryByLabelText('Assigned to')).toBeNull();
    expect(m.fetchTeamStats).not.toHaveBeenCalled();
    expect(m.fetchAuditQueue.mock.calls[0][0]).not.toHaveProperty('assignedAuditorId');
    expect(screen.getByRole('link', { name: /Shop 1/ })).toHaveAttribute('href', '/audit/installations/1');
  });

  it('un-assumed Gifsy operator: the auditor list says "platform view" (not a load failure)', async () => {
    m.fetchTeamStats.mockResolvedValue({ success: false, status: 400, error: 'Assume a tenant before viewing the team snapshot.' });
    render(<AuditQueueScreen showAssignee />);
    expect(await screen.findByText(/not available in platform view/i, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/Could not load the auditor list/)).toBeNull();
    expect(screen.getByRole('option', { name: 'Unassigned (no auditor)' })).toBeInTheDocument();
  });

  it('an item waiting with HO carries a "With HO" tag (auditor and HO views)', async () => {
    m.fetchAuditQueue.mockResolvedValue({
      success: true,
      data: { items: [{ ...row('1', { id: 'a1', name: 'Asha' }), reclassifyStatus: 'PENDING' }, row('2', null)], total: 2, page: 1, limit: 50 },
    });
    render(<AuditQueueScreen />);
    const link1 = await screen.findByRole('link', { name: /Shop 1/ }, { timeout: 3000 });
    expect(link1).toHaveTextContent('With HO');
    expect(screen.getByRole('link', { name: /Shop 2/ })).not.toHaveTextContent('With HO');
  });

  it('says so when the auditor list cannot load, and still offers Unassigned', async () => {
    m.fetchTeamStats.mockResolvedValue({ success: false, error: 'nope', status: 500 });
    render(<AuditQueueScreen showAssignee />);
    expect(await screen.findByText(/Could not load the auditor list/, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Unassigned (no auditor)' })).toBeInTheDocument();
  });
});
