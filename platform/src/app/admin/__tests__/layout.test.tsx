import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression: the admin shell's nav components were hoisted out of render
// (react-hooks/static-components) and the "close the drawer on route change" reset moved from an
// effect to render-time adjustment. Pin both behaviours.

const nav = vi.hoisted(() => ({ pathname: '/admin/vendors' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/image', () => ({
  default: (props: { alt: string }) => <span data-alt={props.alt} />,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn() }));

import AdminLayout from '../layout';

beforeEach(() => {
  nav.pathname = '/admin/vendors';
  localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'CLIENT_ADMIN', phone: '' }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('AdminLayout', () => {
  it('highlights the active nav item', () => {
    render(<AdminLayout><p>page</p></AdminLayout>);
    const vendorLinks = screen.getAllByRole('link', { name: 'Vendors' });
    expect(vendorLinks[0].className).toContain('text-[var(--brand-primary)]');
    const usersLink = screen.getAllByRole('link', { name: 'Users' })[0];
    expect(usersLink.className).not.toContain('bg-[var(--brand-primary)]/10');
  });

  it('closes the mobile drawer when the route changes', () => {
    const { rerender } = render(<AdminLayout><p>page</p></AdminLayout>);
    const toggle = screen.getByRole('button', { name: 'Toggle navigation menu' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // Desktop rail + drawer → each nav link rendered twice while open.
    expect(screen.getAllByRole('link', { name: 'Vendors' })).toHaveLength(2);

    nav.pathname = '/admin/users';
    rerender(<AdminLayout><p>page</p></AdminLayout>);
    expect(screen.getByRole('button', { name: 'Toggle navigation menu' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('link', { name: 'Vendors' })).toHaveLength(1);
  });
});
