import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/admin/api', () => ({
  usersApi: { list: () => Promise.resolve({ success: true, data: [] }) },
  vendorsApi: { list: () => Promise.resolve({ success: true, data: [] }) },
}));
vi.mock('@/components/users/user-activity-tab', () => ({
  EMPTY_ACTIVITY_FILTERS: { action: '', from: '', to: '', page: 1 },
  UserActivityTab: ({ filters, onFiltersChange }: { filters: { action: string }; onFiltersChange: (f: unknown) => void }) => (
    <div>
      ACTIVITY-TAB action={filters.action || 'none'}
      <button onClick={() => onFiltersChange({ ...filters, action: 'PASSWORD_RESET' })}>pick-reset</button>
    </div>
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import UsersPage from '../page';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});
afterEach(cleanup);

describe('Admin Users page — Activity tab', () => {
  it('shows Users and Activity tabs; Activity renders the activity log', async () => {
    render(<UsersPage />);
    expect(await screen.findByText('No users yet')).toBeTruthy();
    const tab = screen.getByRole('tab', { name: 'Activity' });
    expect(screen.getByRole('tab', { name: 'Users' })).toBeTruthy();
    expect(screen.queryByText(/ACTIVITY-TAB/)).toBeNull();
    await userEvent.click(tab);
    expect(await screen.findByText(/ACTIVITY-TAB/)).toBeTruthy();
  });

  it('Activity filters persist when switching tabs; tabs show a visible keyboard focus ring', async () => {
    render(<UsersPage />);
    await screen.findByText('No users yet');
    const activity = screen.getByRole('tab', { name: 'Activity' });
    expect(activity.className).toContain('focus-visible:ring-2');
    await userEvent.click(activity);
    await userEvent.click(await screen.findByText('pick-reset'));
    expect(screen.getByText(/action=PASSWORD_RESET/)).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: 'Users' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(await screen.findByText(/action=PASSWORD_RESET/)).toBeTruthy();
  });
});
