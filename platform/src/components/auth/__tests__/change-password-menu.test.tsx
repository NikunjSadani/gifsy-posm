import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

/** Every portal (admin, review/ASM, audit, auditor-admin, vendor, field) offers "Change password". */

vi.mock('next/navigation', () => ({ usePathname: () => '/x', useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn() }));

import AdminLayout from '@/app/admin/layout';
import { ReviewHeader } from '@/components/review/review-header';
import { AuditHeader } from '@/components/audit/audit-header';
import { AuditorAdminHeader } from '@/components/auditor-admin/auditor-admin-header';
import { VendorHeader } from '@/components/vendor/vendor-header';
import { FieldHeader } from '@/components/field/field-header';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('"Change password" in every portal', () => {
  it.each([
    ['review (ASM)', ReviewHeader],
    ['audit', AuditHeader],
    ['auditor-admin', AuditorAdminHeader],
    ['vendor', VendorHeader],
    ['field', FieldHeader],
  ])('%s header → a "Change password" link to /auth/change-password', (_l, Header) => {
    const { container } = render(<Header />);
    const link = screen.getByRole('link', { name: 'Change password' });
    expect(link).toHaveAttribute('href', '/auth/change-password');
    // Any visible label says "Change password" (never just "Password").
    expect(link).toHaveTextContent(/^Change password$/);
    // ≥ 44×44 px tap targets for Help / Change password / Log out.
    for (const el of [
      link,
      screen.getByRole('link', { name: 'Help & guides' }),
      screen.getByRole('button', { name: 'Log out' }),
    ]) {
      expect(el.className).toContain('min-h-11');
      expect(el.className).toContain('min-w-11');
    }
    // 360 px: the wordmark lines truncate instead of pushing into the buttons.
    for (const p of container.querySelectorAll('header p')) expect(p.className).toContain('truncate');
  });

  it('auditor-admin: the five tabs scroll sideways on a phone; the account controls sit outside the scroller', () => {
    render(<AuditorAdminHeader />);
    const nav = screen.getByRole('navigation', { name: 'Auditor Admin' });
    expect(nav.className).toContain('overflow-x-auto');
    expect(nav.className).toContain('min-w-0');
    expect(nav).not.toContainElement(screen.getByRole('button', { name: 'Log out' }));
    expect(nav).not.toContainElement(screen.getByRole('link', { name: 'Change password' }));
  });

  it('vendor: nav pills whose label hides below `sm` keep an accessible name', () => {
    render(<VendorHeader />);
    expect(screen.getByRole('link', { name: 'Fleet analytics' })).toHaveAttribute('href', '/vendor');
    expect(screen.getByRole('link', { name: 'Recce Report' })).toHaveAttribute('href', '/vendor/execution-report');
  });

  it('admin layout header → a "Change password" link', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', role: 'CLIENT_ADMIN' }));
    render(
      <AdminLayout>
        <p>child</p>
      </AdminLayout>,
    );
    const link = await screen.findByRole('link', { name: 'Change password' });
    expect(link).toHaveAttribute('href', '/auth/change-password');
    expect(link).toHaveTextContent(/^Change password$/);
    expect(link.className).toContain('min-h-11');
    expect(screen.getByRole('button', { name: 'Log out' }).className).toContain('min-h-11');
    expect(screen.getByRole('button', { name: 'Toggle navigation menu' }).className).toContain('min-h-11');
  });
});
