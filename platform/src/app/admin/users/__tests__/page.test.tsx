import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';

// Multi-auditor rule 5: taking an auditor off the team (deactivate, Edit role away from Auditor, bulk
// deactivate) says what happens to their waiting work — never silently.

const m = vi.hoisted(() => ({ fetchTeamStats: vi.fn(), list: vi.fn() }));
vi.mock('@/lib/admin/api', () => ({
  usersApi: {
    list: () => m.list(),
    deactivate: vi.fn(),
    reactivate: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    bulkUpload: vi.fn(),
    bulkDeactivate: vi.fn(),
    bulkDeactivateTemplateUrl: '/x',
  },
  vendorsApi: { list: () => Promise.resolve({ success: true, data: [] }) },
}));
vi.mock('@/lib/audit/team-stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/team-stats')>()),
  fetchTeamStats: () => m.fetchTeamStats(),
}));
vi.mock('@/components/users/user-activity-tab', () => ({
  UserActivityTab: () => null,
  EMPTY_ACTIVITY_FILTERS: {},
}));

import UsersPage from '../page';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

const user = (id: string, name: string, role: string, isActive = true) => ({
  id, clientId: 'c1', phone: null, name, role, email: `${id}@k.in`, vendorId: null, promoterCode: null, asmIdCode: null,
  isActive, createdAt: '', updatedAt: '',
});
const auditorStat = (id: string, isActive: boolean, pendingNow: number) => ({
  id, name: id, isActive, assigned: 0, approved: 0, rejected: 0, elementChangesProposed: 0, pendingNow, waitingOnHo: 0,
  avgHoursToDecide: null, oldestPendingHours: null, overruledByHo: 0, daily: [],
});

beforeEach(() => {
  m.list.mockResolvedValue({ success: true, data: [user('a1', 'Asha', 'AUDITOR'), user('a2', 'Bala', 'AUDITOR'), user('s1', 'Sam', 'ASM')] });
  m.fetchTeamStats.mockResolvedValue({
    success: true,
    data: { from: '', to: '', unassignedPending: 0, auditors: [auditorStat('a1', true, 6), auditorStat('a2', true, 1)] },
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openDeactivate(name: string) {
  render(<UsersPage />);
  const row = (await screen.findByText(name)).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: /Deactivate/ }));
  return screen.findByRole('dialog');
}

describe('Users — what happens to an auditor’s waiting work', () => {
  it('deactivating an auditor names their waiting count and that it is shared out', async () => {
    const dialog = await openDeactivate('Asha');
    expect(await within(dialog).findByText('Their 6 waiting installations will be shared out between the other auditors.')).toBeInTheDocument();
  });

  it('the last active auditor: their work waits with no auditor', async () => {
    m.fetchTeamStats.mockResolvedValue({
      success: true,
      data: { from: '', to: '', unassignedPending: 0, auditors: [auditorStat('a1', true, 3)] },
    });
    const dialog = await openDeactivate('Asha');
    expect(await within(dialog).findByText('3 installations will wait with no auditor until you add or re-activate one.')).toBeInTheDocument();
  });

  it('a failed lookup says so plainly instead of leaving it out', async () => {
    m.fetchTeamStats.mockResolvedValue({ success: false, status: 500, error: 'boom' });
    const dialog = await openDeactivate('Asha');
    expect(
      await within(dialog).findByText("Couldn't check their waiting work — it will be shared out between the other auditors."),
    ).toBeInTheDocument();
  });

  it('a non-auditor deactivation shows no auditor note and makes no lookup', async () => {
    const dialog = await openDeactivate('Sam');
    expect(within(dialog).queryByText(/waiting/)).toBeNull();
    expect(m.fetchTeamStats).not.toHaveBeenCalled();
  });

  it('Edit: changing an active auditor’s role away from Auditor shows the note', async () => {
    render(<UsersPage />);
    const row = (await screen.findByText('Asha')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: /Edit/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/will be shared out/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('combobox', { name: /Role/ }));
    fireEvent.click(await screen.findByRole('option', { name: /^ASM/ }));
    expect(await within(dialog).findByText('Their 6 waiting installations will be shared out between the other auditors.')).toBeInTheDocument();
  });

  it('Bulk upload help says passwords apply to NEW users only (existing users keep theirs)', async () => {
    render(<UsersPage />);
    await screen.findByText('Asha');
    fireEvent.click(screen.getByRole('button', { name: /New user/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: /Bulk upload/ }));
    expect(
      await within(dialog).findByText(/A password in the file is set for NEW users only — existing users keep their current password/),
    ).toBeInTheDocument();
  });

  it('Bulk deactivate explains what happens to any auditor in the file', async () => {
    render(<UsersPage />);
    await screen.findByText('Asha');
    fireEvent.click(screen.getByRole('button', { name: /Bulk deactivate/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/waiting installations are shared out between the other active auditors/)).toBeInTheDocument();
    expect(within(dialog).getByText(/wait with no auditor until you add or re-activate one/)).toBeInTheDocument();
  });
});
