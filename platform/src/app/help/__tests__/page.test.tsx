import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// Lint-fix regression: the role is now read from the stored user via useSyncExternalStore and the
// displayed guide's role is derived (instead of mirrored into state by a mount effect).

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn() }));

import HelpPage from '../page';
import { ROLE_LABELS } from '@/lib/help/content';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('Help page role resolution', () => {
  it('no session → the "couldn’t work out your role" state', () => {
    render(<HelpPage />);
    expect(screen.getByText(/couldn’t work out your role/)).toBeInTheDocument();
  });

  it('a known non-admin role → that role’s guide, with no role switcher', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u', name: 'F', role: 'VENDOR_FIELD', phone: '' }));
    render(<HelpPage />);
    expect(screen.queryByText(/couldn’t work out your role/)).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getAllByText(new RegExp(ROLE_LABELS.VENDOR_FIELD)).length).toBeGreaterThan(0);
  });

  it('an admin role → the role switcher, opened on the admin’s own guide', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u', name: 'A', role: 'CLIENT_ADMIN', phone: '' }));
    render(<HelpPage />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: ROLE_LABELS.CLIENT_ADMIN })).toHaveAttribute('aria-selected', 'true');
  });
});
