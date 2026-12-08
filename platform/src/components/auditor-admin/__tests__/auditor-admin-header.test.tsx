import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/auditor-admin/queues/abc' }));
vi.mock('next/image', () => ({ default: (p: { alt: string }) => <span>{p.alt}</span> }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('@/lib/auth-client', () => ({ logout: vi.fn() }));

import { AuditorAdminHeader } from '../auditor-admin-header';

afterEach(cleanup);

describe('AuditorAdminHeader', () => {
  it('has exactly the Team · Queues · Rates · Payments · Reports tabs (no HO analytics / email reports)', () => {
    render(<AuditorAdminHeader />);
    const nav = screen.getByRole('navigation', { name: 'Auditor Admin' });
    for (const [name, href] of [
      ['Team', '/auditor-admin'],
      ['Queues', '/auditor-admin/queues'],
      ['Rates', '/auditor-admin/rates'],
      ['Payments', '/auditor-admin/payments'],
      ['Reports', '/auditor-admin/reports'],
    ]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
    }
    expect(nav.querySelectorAll('a[href^="/admin"]')).toHaveLength(0);
    // The current sub-route marks its tab, and only that tab.
    expect(screen.getByRole('link', { name: 'Queues' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Team' })).not.toHaveAttribute('aria-current');
  });
});
