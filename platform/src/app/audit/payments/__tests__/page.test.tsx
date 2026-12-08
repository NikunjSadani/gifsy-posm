import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

// Auditors lost Payments in the multi-auditor change. An old bookmark to /audit/payments must not 404:
// it says where payments went and sends the auditor back to their dashboard.

const m = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: m.replace, push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import AuditPaymentsMovedPage from '../page';

// Page files may only export what Next allows, so the delay isn't exported; it is a few seconds.
const REDIRECT_DELAY_MS = 10_000;

beforeEach(() => {
  m.replace.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('/audit/payments (moved)', () => {
  it('explains the move, links to the dashboard, and redirects to /audit', () => {
    render(<AuditPaymentsMovedPage />);
    expect(screen.getByRole('status')).toHaveTextContent(/Payments have moved/);
    expect(screen.getByText(/Auditor Admin/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Go to the audit dashboard/ })).toHaveAttribute('href', '/audit');
    expect(m.replace).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(REDIRECT_DELAY_MS);
    });
    expect(m.replace).toHaveBeenCalledWith('/audit');
  });
});
