import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';

// Owner decision 2026-12-29: an admin-set password forces a change at first sign-in by default, but the
// admin can untick that per user (e.g. field logins with a password we hand out). Your OWN password is not
// editable here at all (final audit 2026-12-29 — the API refuses it; use Change password).

const m = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  storedUser: null as null | { id: string; name: string; role: string; phone: string },
}));
vi.mock('@/lib/admin/api', () => ({
  usersApi: {
    list: () => m.list(),
    deactivate: vi.fn(),
    reactivate: vi.fn(),
    update: (...a: unknown[]) => m.update(...a),
    create: (...a: unknown[]) => m.create(...a),
    bulkUpload: vi.fn(),
    bulkDeactivate: vi.fn(),
    bulkDeactivateTemplateUrl: '/x',
  },
  vendorsApi: { list: () => Promise.resolve({ success: true, data: [] }) },
}));
vi.mock('@/lib/auth-client', () => ({ getStoredUser: () => m.storedUser }));
vi.mock('@/lib/audit/team-stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/team-stats')>()),
  fetchTeamStats: () => Promise.resolve({ success: true, data: { from: '', to: '', unassignedPending: 0, auditors: [] } }),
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

const user = (id: string, name: string, role: string, extra: Record<string, unknown> = {}) => ({
  id, clientId: 'c1', phone: null, name, role, email: `${id}@k.in`, vendorId: null, promoterCode: null, asmIdCode: null,
  isActive: true, mustChangePassword: false, createdAt: '', updatedAt: '', ...extra,
});

const CHECKBOX = /Ask them to choose a new password when they first sign in/;
const TEST_PW = 'TestOnly-1234';

beforeEach(() => {
  m.storedUser = { id: 'me', name: 'Me', role: 'CLIENT_ADMIN', phone: '' };
  m.list.mockResolvedValue({
    success: true,
    data: [user('s1', 'Sam', 'ASM'), user('f1', 'Fiza', 'AUDITOR', { mustChangePassword: true }), user('me', 'Me', 'CLIENT_ADMIN')],
  });
  m.create.mockResolvedValue({ success: true, data: {} });
  m.update.mockResolvedValue({ success: true, data: {} });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openCreate() {
  render(<UsersPage />);
  await screen.findByText('Sam');
  fireEvent.click(screen.getByRole('button', { name: /New user/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'New Rep' } });
  fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'rep@k.in' } });
  fireEvent.click(within(dialog).getByRole('combobox', { name: /Role/ }));
  fireEvent.click(await screen.findByRole('option', { name: /^ASM/ }));
  return dialog;
}

async function openEdit(name: string) {
  render(<UsersPage />);
  const row = (await screen.findByText(name)).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: /Edit/ }));
  return screen.findByRole('dialog');
}

const typePassword = (dialog: HTMLElement, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(/^Password/), { target: { value } });

describe('New user — "ask them to choose a new password"', () => {
  it('is hidden until a password is typed, then shown ticked with its hint', async () => {
    const dialog = await openCreate();
    expect(within(dialog).queryByRole('checkbox', { name: CHECKBOX })).toBeNull();
    typePassword(dialog, TEST_PW);
    const box = await within(dialog).findByRole('checkbox', { name: CHECKBOX });
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription("Untick if you'll share this password with them and they should keep it.");
    typePassword(dialog, '');
    await waitFor(() => expect(within(dialog).queryByRole('checkbox', { name: CHECKBOX })).toBeNull());
  });

  it('ticked (default) sends requirePasswordChange: true', async () => {
    const dialog = await openCreate();
    typePassword(dialog, TEST_PW);
    await within(dialog).findByRole('checkbox', { name: CHECKBOX });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(m.create).toHaveBeenCalledTimes(1));
    expect(m.create.mock.calls[0][0]).toMatchObject({ password: TEST_PW, requirePasswordChange: true });
  });

  it('unticked sends requirePasswordChange: false', async () => {
    const dialog = await openCreate();
    typePassword(dialog, TEST_PW);
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: CHECKBOX }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(m.create).toHaveBeenCalledTimes(1));
    expect(m.create.mock.calls[0][0]).toMatchObject({ password: TEST_PW, requirePasswordChange: false });
  });

  it('no password → neither password nor requirePasswordChange is sent', async () => {
    const dialog = await openCreate();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(m.create).toHaveBeenCalledTimes(1));
    const body = m.create.mock.calls[0][0];
    expect(body).not.toHaveProperty('password');
    expect(body).not.toHaveProperty('requirePasswordChange');
  });
});

describe('Edit user — "ask them to choose a new password"', () => {
  it('shown only once a new password is typed; unticked sends false with the password', async () => {
    const dialog = await openEdit('Sam');
    expect(within(dialog).queryByRole('checkbox', { name: CHECKBOX })).toBeNull();
    typePassword(dialog, TEST_PW);
    const box = await within(dialog).findByRole('checkbox', { name: CHECKBOX });
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1));
    expect(m.update.mock.calls[0][0]).toBe('s1');
    expect(m.update.mock.calls[0][1]).toMatchObject({ password: TEST_PW, requirePasswordChange: false });
  });

  it('ticked sends requirePasswordChange: true', async () => {
    const dialog = await openEdit('Sam');
    typePassword(dialog, TEST_PW);
    await within(dialog).findByRole('checkbox', { name: CHECKBOX });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1));
    expect(m.update.mock.calls[0][1]).toMatchObject({ password: TEST_PW, requirePasswordChange: true });
  });

  it('no new password → the option is not sent', async () => {
    const dialog = await openEdit('Sam');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1));
    expect(m.update.mock.calls[0][1]).not.toHaveProperty('password');
    expect(m.update.mock.calls[0][1]).not.toHaveProperty('requirePasswordChange');
  });

  it('editing your OWN account: no password field, no tick box — a pointer to Change password instead; nothing password-ish is sent', async () => {
    const dialog = await openEdit('Me');
    expect(within(dialog).queryByLabelText(/^Password/)).toBeNull();
    expect(within(dialog).queryByRole('checkbox', { name: CHECKBOX })).toBeNull();
    expect(within(dialog).getByText('To change your own password, use Change password in the header.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1));
    expect(m.update.mock.calls[0][0]).toBe('me');
    expect(m.update.mock.calls[0][1]).not.toHaveProperty('password');
    expect(m.update.mock.calls[0][1]).not.toHaveProperty('requirePasswordChange');
  });

  it('editing SOMEONE ELSE still shows the password field (and no Change-password pointer)', async () => {
    const dialog = await openEdit('Sam');
    expect(within(dialog).getByLabelText(/^Password/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/To change your own password/)).toBeNull();
  });
});

describe('Users list — "Must change password" pill', () => {
  it('shows only on users with mustChangePassword: true', async () => {
    render(<UsersPage />);
    const flagged = (await screen.findByText('Fiza')).closest('tr')!;
    expect(within(flagged).getByText(/Must change password/)).toHaveTextContent('Must change password at next sign-in');
    const plain = screen.getByText('Sam').closest('tr')!;
    expect(within(plain).queryByText(/Must change password/)).toBeNull();
  });
});

describe('Users list — "No email reset" pill (owner decision 8)', () => {
  it('shows a grey pill with accessible text only when emailResetAllowed === false', async () => {
    m.list.mockResolvedValue({
      success: true,
      data: [
        user('s1', 'Sam', 'ASM'),
        user('n1', 'Nina', 'VENDOR_FIELD', { emailResetAllowed: false }),
        user('t1', 'Tara', 'ASM', { emailResetAllowed: true }),
      ],
    });
    render(<UsersPage />);
    const off = (await screen.findByText('Nina')).closest('tr')!;
    const pill = within(off).getByText(/No email reset/);
    expect(pill).toHaveTextContent('No email reset — forgot-password emails are off for this login');
    expect(pill.className).toMatch(/bg-gray-100/);
    for (const name of ['Sam', 'Tara']) {
      expect(within(screen.getByText(name).closest('tr')!).queryByText(/No email reset/)).toBeNull();
    }
  });
});

describe('Bulk upload help', () => {
  it('says rows match on EMAIL (not phone) and what an existing row updates', async () => {
    render(<UsersPage />);
    await screen.findByText('Sam');
    fireEvent.click(screen.getByRole('button', { name: /New user/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: /Bulk upload/ }));
    expect(
      await within(dialog).findByText(
        /A new email creates a login; an existing email updates only its name, phone, promoter code & ASM Id \(its role, vendor and password stay as they are\)\./,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/A new phone creates a login/)).toBeNull();
  });

  it('explains the optional require_password_change column (yes/no, default yes)', async () => {
    render(<UsersPage />);
    await screen.findByText('Sam');
    fireEvent.click(screen.getByRole('button', { name: /New user/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: /Bulk upload/ }));
    expect(
      await within(dialog).findByText(/Optional require_password_change column \(yes\/no, blank = yes\)/),
    ).toBeInTheDocument();
  });
});
