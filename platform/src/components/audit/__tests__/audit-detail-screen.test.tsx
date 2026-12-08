import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

// Multi-auditor (plan §4.5): the Auditor Admin's view-only detail, the "Assigned to" line, and the
// AUDITOR's 409 "moved to another auditor" → exact message + back to the (reloading) queue.

const m = vi.hoisted(() => ({
  fetchInstallation: vi.fn(),
  fetchElementTypes: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  push: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@/lib/audit/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/api')>()),
  fetchInstallation: (id: string) => m.fetchInstallation(id),
  fetchElementTypes: () => m.fetchElementTypes(),
  approveInstallation: (id: string) => m.approve(id),
  rejectInstallation: (id: string, b: unknown) => m.reject(id, b),
  reclassifyInstallation: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { success: m.toastSuccess, error: m.toastError } }));

import { AuditDetailScreen } from '../audit-detail-screen';
import { MOVED_TO_ANOTHER_AUDITOR_MESSAGE } from '@/lib/audit/api';

const item = {
  id: 'i1',
  status: 'SUBMITTED',
  reclassifyStatus: 'NONE',
  hoReviewStatus: 'NONE',
  version: 1,
  site: { id: 's1', code: 'S1', name: 'Shop One', town: null, lat: null, lng: null },
  submittedBy: { id: 'v1', name: 'Rep' },
  assignedAuditor: { id: 'a2', name: 'Bala' },
  capturedAt: null,
  receivedAt: new Date(Date.now() - 3_600_000).toISOString(),
  recceGeo: { lat: null, lng: null, accuracy: null, geoFenceOk: true },
  compare: [],
};

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.fetchInstallation.mockResolvedValue({ success: true, data: item });
  m.fetchElementTypes.mockResolvedValue({ success: true, data: [] });
});
afterEach(cleanup);

describe('AuditDetailScreen — read-only (Auditor Admin)', () => {
  it('shows the evidence and who it is assigned to, with NO approve / reject / reclassify', async () => {
    render(<AuditDetailScreen id="i1" backHref="/auditor-admin/queues" readOnly showAssignee />);
    expect(await screen.findByText('Shop One', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText('Bala')).toBeInTheDocument();
    expect(screen.getByText(/View only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Propose reclassification/ })).toBeNull();
    expect(m.fetchElementTypes).not.toHaveBeenCalled();
    for (const a of screen.getAllByRole('link', { name: /Back to queue/ })) expect(a).toHaveAttribute('href', '/auditor-admin/queues');
  });

  it('an unassigned installation says so', async () => {
    m.fetchInstallation.mockResolvedValue({ success: true, data: { ...item, assignedAuditor: null } });
    render(<AuditDetailScreen id="i1" readOnly showAssignee />);
    expect(await screen.findByText('No auditor assigned', undefined, { timeout: 3000 })).toBeInTheDocument();
  });
});

describe('AuditDetailScreen — read-only, element change waiting with HO', () => {
  const pending = {
    ...item,
    reclassifyStatus: 'PENDING',
    compare: [
      {
        installPosmId: 'ip1', reccePosmId: 'rp1', slotNo: 1,
        posmType: { id: 't1', code: 'GB', name: 'Glow Board' }, proposedPosmType: { id: 't2', code: 'DG', name: 'Dangler' },
        dimensions: null, reccePhoto: null, installPhoto: null, recceMarkup: null, installGeo: { lat: null, lng: null },
        geoFenceOk: null, distanceFromRecce: null, beforeAfterDiffOk: true, qualityFlags: null,
      },
    ],
  };

  it('shows the "Awaiting HO approval" block read-only (no "You proposed", no controls)', async () => {
    m.fetchInstallation.mockResolvedValue({ success: true, data: pending });
    render(<AuditDetailScreen id="i1" readOnly showAssignee />);
    expect(await screen.findByText('Awaiting HO approval', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/An element change for this installation is with Head Office/)).toBeInTheDocument();
    expect(screen.queryByText(/You proposed/)).toBeNull();
    expect(screen.getAllByText('Dangler').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Approve|Reject|Propose/ })).toBeNull();
  });
});

describe('AuditDetailScreen — an AUDITOR opening an item that is not theirs', () => {
  it('assigned to another auditor: says so up front, with NO action buttons', async () => {
    render(<AuditDetailScreen id="i1" currentAuditorId="a1" />);
    expect(await screen.findByText('Assigned to another auditor', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Propose reclassification/ })).toBeNull();
  });

  it('unassigned: "Not assigned to you", no action buttons', async () => {
    m.fetchInstallation.mockResolvedValue({ success: true, data: { ...item, assignedAuditor: null } });
    render(<AuditDetailScreen id="i1" currentAuditorId="a1" />);
    expect(await screen.findByText('Not assigned to you', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('their own item keeps the decision buttons', async () => {
    render(<AuditDetailScreen id="i1" currentAuditorId="a2" />);
    expect(await screen.findByRole('button', { name: /Approve/ }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText('Assigned to another auditor')).toBeNull();
  });
});

describe('AuditDetailScreen — auditor, item moved to another auditor', () => {
  it('approve → 409 moved: shows the exact message and returns to the queue (which reloads)', async () => {
    m.approve.mockResolvedValue({ success: false, status: 409, error: MOVED_TO_ANOTHER_AUDITOR_MESSAGE });
    render(<AuditDetailScreen id="i1" />);
    expect(screen.queryByText('Bala')).toBeNull(); // auditors don't see the assignee line
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }, { timeout: 3000 }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Approve$/ }));
    await waitFor(() => expect(m.toastError).toHaveBeenCalledWith(MOVED_TO_ANOTHER_AUDITOR_MESSAGE));
    expect(m.push).toHaveBeenCalledWith('/audit/installations');
  });

  it('a different 409 (already audited) keeps the old "no longer awaiting audit" handling', async () => {
    m.approve.mockResolvedValue({ success: false, status: 409, error: 'Installation is already AUDIT_APPROVED and can no longer be audited' });
    render(<AuditDetailScreen id="i1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }, { timeout: 3000 }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Approve$/ }));
    expect(await screen.findByText('No longer awaiting audit')).toBeInTheDocument();
    expect(m.push).not.toHaveBeenCalled();
  });
});
