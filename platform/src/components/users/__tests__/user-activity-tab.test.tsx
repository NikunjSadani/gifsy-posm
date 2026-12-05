import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, within, waitFor, fireEvent } from '@testing-library/react';
import type { UserActivityItem, UserActivityPage } from '@/lib/users/activity';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string, opts?: unknown) => getMock(url, opts) } }));

import { UserActivityTab } from '../user-activity-tab';
import { activityQuery } from '@/lib/users/activity';

const item = (over: Partial<UserActivityItem> = {}): UserActivityItem => ({
  id: 'a1',
  at: '2026-12-05T06:00:00.000Z',
  action: 'PASSWORD_RESET',
  actions: ['PASSWORD_RESET'],
  actorId: 'adm',
  actorName: 'Priya',
  actorRole: 'CLIENT_ADMIN',
  targetUserId: 'ravi',
  targetName: 'Ravi',
  targetEmail: 'ravi@k.in',
  summary: 'Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR)',
  changes: [{ field: 'password', label: 'Password', from: null, to: 'reset' }],
  sensitive: false,
  source: null,
  ...over,
});
const page = (items: UserActivityItem[], over: Partial<UserActivityPage> = {}): UserActivityPage => ({
  items, total: items.length, page: 1, limit: 50, truncated: false, ...over,
});
const ok = (data: UserActivityPage) => Promise.resolve({ success: true, data });

beforeEach(() => getMock.mockReset());
afterEach(cleanup);

describe('UserActivityTab', () => {
  it('renders when / who / action / user affected / what changed, and marks sensitive rows', async () => {
    getMock.mockReturnValue(
      ok(page([
        item(),
        item({
          id: 'a2', action: 'ROLE_CHANGED', actions: ['ROLE_CHANGED'], sensitive: true,
          summary: 'Priya (CLIENT_ADMIN) changed the role of Ravi from ASM to AUDITOR',
          changes: [{ field: 'role', label: 'Role', from: 'ASM', to: 'AUDITOR' }],
        }),
      ])),
    );
    render(<UserActivityTab />);
    expect(await screen.findByText('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR)')).toBeTruthy();
    for (const h of ['When', 'Who', 'Action', 'User affected', 'What changed']) expect(screen.getByRole('columnheader', { name: h })).toBeTruthy();
    const firstRow = screen.getByText('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR)').closest('tr')!;
    expect(within(firstRow).getByText('Password reset')).toBeTruthy();
    expect(within(firstRow).getByText('reset')).toBeTruthy(); // the change, never a value
    expect(screen.getByText('ASM →', { exact: false })).toBeTruthy();
    const sensitive = screen.getAllByTestId('sensitive-badge');
    expect(sensitive).toHaveLength(1);
    expect(sensitive[0].closest('tr')?.className).toContain('bg-red-50');
    expect(within(sensitive[0].closest('tr')!).getByText('Role changed')).toBeTruthy();
    expect(getMock.mock.calls[0][0]).toBe('/api/users/activity?page=1&limit=50');
  });

  it('filters: action type + date range go to the API and reset to page 1; invalid range is refused', async () => {
    getMock.mockReturnValue(ok(page([])));
    render(<UserActivityTab />);
    await screen.findByText('No user activity recorded yet');
    fireEvent.change(screen.getByLabelText('Action type'), { target: { value: 'USER_CREATED' } });
    await waitFor(() => expect(getMock.mock.calls.at(-1)![0]).toBe('/api/users/activity?page=1&limit=50&action=USER_CREATED'));
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-12-05' } });
    await waitFor(() =>
      expect(getMock.mock.calls.at(-1)![0]).toBe('/api/users/activity?page=1&limit=50&action=USER_CREATED&from=2026-12-01&to=2026-12-05'),
    );
    expect(await screen.findByText('No activity matches these filters')).toBeTruthy();
    const calls = getMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-12-09' } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/after the “To” date/);
    expect(getMock.mock.calls.length).toBe(calls); // no request for an impossible range
    fireEvent.click(screen.getByText('Clear filters'));
    await waitFor(() => expect(getMock.mock.calls.at(-1)![0]).toBe('/api/users/activity?page=1&limit=50'));
  });

  it('honest error state + paging', async () => {
    getMock.mockReturnValueOnce(Promise.resolve({ success: false, error: 'Boom' }));
    render(<UserActivityTab />);
    expect(await screen.findByText('Boom')).toBeTruthy();
    cleanup();
    getMock.mockReturnValue(ok(page([item()], { total: 120 })));
    render(<UserActivityTab />);
    expect(await screen.findByText(/120 events · page 1 of 3/)).toBeTruthy();
    fireEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(getMock.mock.calls.at(-1)![0]).toBe('/api/users/activity?page=2&limit=50'));
  });

  it('activityQuery omits blanks', () => {
    expect(activityQuery({ page: 1, action: '', from: '', to: undefined })).toBe('?page=1');
    expect(activityQuery({})).toBe('');
  });
});
