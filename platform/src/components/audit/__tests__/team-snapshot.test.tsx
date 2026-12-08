import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import {
  istToday,
  shiftDay,
  unassignedBannerText,
  auditorLeaveText,
  isPlatformViewError,
  isPlatformViewSession,
  PLATFORM_VIEW_MESSAGE,
} from '@/lib/audit/team-stats';

const { fetchTeamStatsMock } = vi.hoisted(() => ({ fetchTeamStatsMock: vi.fn() }));
vi.mock('@/lib/audit/team-stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/team-stats')>()),
  fetchTeamStats: (r: unknown) => fetchTeamStatsMock(r),
}));

import { TeamSnapshot } from '../team-snapshot';
import { NoAuditorBanner } from '../no-auditor-banner';

const today = istToday();
const days = (n: number) => Array.from({ length: n }, (_, i) => ({ date: shiftDay(today, i - n + 1), decided: i === n - 1 ? 3 : 0 }));

const STATS = {
  from: shiftDay(today, -29),
  to: today,
  unassignedPending: 4,
  auditors: [
    {
      id: 'a1', name: 'Asha', isActive: true, assigned: 12, approved: 8, rejected: 2, elementChangesProposed: 1,
      pendingNow: 5, waitingOnHo: 7, avgHoursToDecide: 3.25, oldestPendingHours: 50, overruledByHo: 1, daily: days(30),
    },
    {
      id: 'a3', name: 'Chitra', isActive: false, assigned: 0, approved: 1, rejected: 0, elementChangesProposed: 0,
      pendingNow: 0, waitingOnHo: 0, avgHoursToDecide: null, oldestPendingHours: null, overruledByHo: 0, daily: days(30),
    },
  ],
};

beforeEach(() => fetchTeamStatsMock.mockReset());
afterEach(cleanup);

describe('TeamSnapshot', () => {
  it('defaults to the last 30 days and shows one row per auditor with every figure', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot />);
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: /Auditor figures/ });
    expect(fetchTeamStatsMock).toHaveBeenCalledWith({ from: shiftDay(today, -29), to: today });

    const asha = within(table).getByRole('row', { name: /Asha/ });
    for (const v of ['12', '8', '2', '1', '5', '3.3 h', '2.1 days']) expect(within(asha).getAllByText(v).length).toBeGreaterThan(0);
    const chitra = within(table).getByRole('row', { name: /Chitra/ });
    expect(within(chitra).getByText('Inactive')).toBeInTheDocument();
    expect(within(chitra).getAllByText('—').length).toBe(2);

    // A per-day chart per auditor, with an accessible summary.
    expect(screen.getByRole('img', { name: /Asha: 3 decided over 30 days/ })).toBeInTheDocument();
  });

  it('shows the red no-auditor banner with the exact count (a polite status, not an alert)', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot />);
    const banner = await screen.findByText(unassignedBannerText(4));
    expect(banner.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByText('4 installations are waiting with no auditor assigned — add or re-activate an auditor.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the Auditor Admin is told to ask Head Office (they cannot add auditors)', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot viewer="AUDITOR_ADMIN" />);
    expect(
      await screen.findByText('4 installations are waiting with no auditor assigned — ask Head Office to add or re-activate an auditor.'),
    ).toBeInTheDocument();
    cleanup();
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 0, auditors: [] } });
    render(<TeamSnapshot viewer="AUDITOR_ADMIN" />);
    expect(await screen.findByText(/Ask Head Office to add or re-activate an auditor/)).toBeInTheDocument();
    expect(screen.queryByText(/Admin → Users/)).toBeNull();
  });

  it('no banner when nothing is unassigned; empty state with no auditors', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 0, auditors: [] } });
    render(<TeamSnapshot />);
    expect(await screen.findByText(/No auditors yet/)).toBeInTheDocument();
    expect(screen.queryByText(/waiting with no auditor assigned/)).toBeNull();
  });

  it('shows "Waiting on HO" per auditor and a footnote explaining Assigned / Oldest pending / bar scale', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot />);
    const table = await screen.findByRole('table', { name: /Auditor figures/ });
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).toContain('Waiting on HO');
    const cells = within(within(table).getByRole('row', { name: /Asha/ })).getAllByRole('cell').map((c) => c.textContent);
    expect(cells[headers.indexOf('Waiting on HO') - 1]).toBe('7'); // -1: the row header is a <th>
    expect(screen.getByText(/still hold/)).toBeInTheDocument();
    expect(screen.getByText(/approved \+ rejected can be more than Assigned/)).toBeInTheDocument();
    expect(screen.getByText(/\(last\) given to them/)).toBeInTheDocument();
    expect(screen.getByText(/scaled to that auditor/)).toBeInTheDocument();
  });

  it('daily chart scrolls sideways, has a per-day table in <details>, and no "Hover a bar" copy', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot />);
    await screen.findByRole('table', { name: /Auditor figures/ });
    expect(screen.queryByText(/Hover a bar/)).toBeNull();
    const chart = screen.getByRole('img', { name: /Asha: 3 decided over 30 days/ });
    expect(chart.closest('.overflow-x-auto')).not.toBeNull();
    const details = screen.getByText(/Show the numbers/).closest('details')!;
    expect(details).not.toBeNull();
    const perDay = within(details).getByRole('table', { name: /Decisions per day/ });
    expect(within(perDay).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Day', 'Asha', 'Chitra (inactive)']);
    expect(within(perDay).getAllByRole('row')).toHaveLength(31); // header + 30 days
    expect(within(perDay).getByRole('row', { name: new RegExp(today) })).toHaveTextContent('3');
  });

  it('a range over 60 days is bucketed per week (labelled "per week")', async () => {
    const long = { ...STATS, from: shiftDay(today, -89), auditors: [{ ...STATS.auditors[0], daily: days(90) }] };
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: long });
    render(<TeamSnapshot />);
    await screen.findByRole('table', { name: /Auditor figures/ });
    expect(screen.getByRole('heading', { name: /Decisions per week/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Asha: 3 decided over 90 days, shown per week/ })).toBeInTheDocument();
    const perWeek = within(screen.getByText(/Show the numbers/).closest('details')!).getByRole('table');
    expect(within(perWeek).getAllByRole('row')).toHaveLength(1 + 13); // ceil(90 / 7) weeks
    expect(within(perWeek).getAllByRole('columnheader')[0]).toHaveTextContent('Week starting');
  });

  it('an un-assumed Gifsy operator (400 "assume a tenant") sees a plain platform-view note — no error, no retry', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: false, status: 400, error: 'Assume a tenant before viewing the team snapshot.' });
    render(<TeamSnapshot />);
    expect(await screen.findByText(PLATFORM_VIEW_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
  });

  it('error state with Try again', async () => {
    fetchTeamStatsMock.mockResolvedValueOnce({ success: false, error: 'Server down', status: 500 });
    render(<TeamSnapshot />);
    expect(await screen.findByText('Server down')).toBeInTheDocument();
    fetchTeamStatsMock.mockResolvedValueOnce({ success: true, data: STATS });
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(await screen.findByRole('table', { name: /Auditor figures/ })).toBeInTheDocument();
  });

  it('a preset re-queries; an over-long or backwards range is refused on screen without a request', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: STATS });
    render(<TeamSnapshot />);
    await screen.findByRole('table', { name: /Auditor figures/ });

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(fetchTeamStatsMock).toHaveBeenLastCalledWith({ from: shiftDay(today, -6), to: today }));

    const calls = fetchTeamStatsMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: shiftDay(today, -400) } });
    expect(await screen.findByText(/366 days or fewer/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: shiftDay(today, 2) } });
    expect(await screen.findByText(/start date must be on or before/)).toBeInTheDocument();
    expect(fetchTeamStatsMock.mock.calls.length).toBe(calls);
  });
});

describe('NoAuditorBanner', () => {
  it('renders the banner only when installations are unassigned', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 1 } });
    render(<NoAuditorBanner />);
    expect(await screen.findByText(/1 installation is waiting with no auditor assigned/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 0 } });
    const { container } = render(<NoAuditorBanner />);
    await waitFor(() => expect(fetchTeamStatsMock).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('says so when the check itself fails (never silent), naming the "Auditor team page"', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: false, error: 'boom', status: 500 });
    render(<NoAuditorBanner />);
    expect(await screen.findByText(/Could not check whether every installation has an auditor/)).toBeInTheDocument();
    expect(screen.getByText(/Auditor team page/)).toBeInTheDocument();
  });

  it('renders nothing for an un-assumed Gifsy operator (the 400 "assume a tenant" is not applicable, not a failure)', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: false, status: 400, error: 'Assume a tenant before viewing the team snapshot.' });
    const { container } = render(<NoAuditorBanner />);
    await waitFor(() => expect(fetchTeamStatsMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('re-checks when the parent refreshKey changes (Analytics Refresh)', async () => {
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 0 } });
    const { rerender } = render(<NoAuditorBanner refreshKey={0} />);
    await waitFor(() => expect(fetchTeamStatsMock).toHaveBeenCalledTimes(1));
    fetchTeamStatsMock.mockResolvedValue({ success: true, data: { ...STATS, unassignedPending: 2 } });
    rerender(<NoAuditorBanner refreshKey={1} />);
    expect(await screen.findByText(/2 installations are waiting with no auditor assigned/)).toBeInTheDocument();
    expect(fetchTeamStatsMock).toHaveBeenCalledTimes(2);
  });
});

describe('team-stats copy helpers', () => {
  const stats = (auditors: Array<{ id: string; isActive: boolean; pendingNow: number; waitingOnHo?: number }>) =>
    ({ ...STATS, auditors: auditors.map((a) => ({ ...STATS.auditors[0], waitingOnHo: 0, ...a })) });

  it('auditorLeaveText: shared out between the others / waits with no auditor / lookup failed', () => {
    expect(auditorLeaveText(stats([{ id: 'a1', isActive: true, pendingNow: 6 }, { id: 'a2', isActive: true, pendingNow: 1 }]), 'a1')).toBe(
      'Their 6 waiting installations will be shared out between the other auditors.',
    );
    expect(auditorLeaveText(stats([{ id: 'a1', isActive: true, pendingNow: 3 }, { id: 'a3', isActive: false, pendingNow: 0 }]), 'a1')).toBe(
      '3 installations will wait with no auditor until you add or re-activate one.',
    );
    expect(auditorLeaveText(null, 'a1')).toBe("Couldn't check their waiting work — it will be shared out between the other auditors.");
    expect(auditorLeaveText(stats([{ id: 'a1', isActive: true, pendingNow: 0 }]), 'a1')).toBe('They have no installations waiting for audit.');
    expect(auditorLeaveText(stats([{ id: 'a1', isActive: true, pendingNow: 1, waitingOnHo: 2 }, { id: 'a2', isActive: true, pendingNow: 0 }]), 'a1')).toBe(
      'Their 1 waiting installation will be shared out between the other auditors. 2 installations with Head Office go to another auditor if they come back for audit.',
    );
  });

  it('isPlatformViewError / isPlatformViewSession', () => {
    expect(isPlatformViewError({ success: false, status: 400, error: 'Assume a tenant before viewing the team snapshot.' })).toBe(true);
    expect(isPlatformViewError({ success: false, status: 400, error: 'Choose a range of 366 days or fewer.' })).toBe(false);
    expect(isPlatformViewError({ success: false, status: 500, error: 'assume a tenant' })).toBe(false);
    expect(isPlatformViewSession({ role: 'GIFSY_ADMIN' })).toBe(true);
    expect(isPlatformViewSession({ role: 'GIFSY_ADMIN', assumed: true })).toBe(false);
    expect(isPlatformViewSession({ role: 'CLIENT_ADMIN' })).toBe(false);
    expect(isPlatformViewSession(null)).toBe(false);
  });
});
