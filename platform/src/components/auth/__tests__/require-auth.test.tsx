import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// Lint-fix regression: RequireAuth now reads the stored user via useSyncExternalStore (instead of
// setState in a mount effect). Pin the guard's three outcomes.

const { replaceMock } = vi.hoisted(() => ({ replaceMock: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: replaceMock }) }));
vi.mock('@/lib/auth-actions', () => ({ logoutAction: vi.fn() }));

import { RequireAuth } from '../require-auth';

function storeUser(role: string | null) {
  if (role === null) localStorage.removeItem('user');
  else localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'U', role, phone: '' }));
}

beforeEach(() => {
  replaceMock.mockReset();
  localStorage.clear();
});
afterEach(cleanup);

describe('RequireAuth', () => {
  it('no stored user → renders nothing and redirects to login', () => {
    storeUser(null);
    render(<RequireAuth allowedRoles={['CLIENT_ADMIN']}><p>secret</p></RequireAuth>);
    expect(screen.queryByText('secret')).toBeNull();
    expect(replaceMock).toHaveBeenCalledWith('/auth/login');
  });

  it('wrong role → renders nothing and bounces to that role’s own home', () => {
    storeUser('AUDITOR');
    render(<RequireAuth allowedRoles={['CLIENT_ADMIN', 'GIFSY_ADMIN']}><p>secret</p></RequireAuth>);
    expect(screen.queryByText('secret')).toBeNull();
    expect(replaceMock).toHaveBeenCalledWith('/audit');
  });

  it('admitted role → renders the children without redirecting', () => {
    storeUser('CLIENT_ADMIN');
    render(<RequireAuth allowedRoles={['CLIENT_ADMIN', 'GIFSY_ADMIN']}><p>secret</p></RequireAuth>);
    expect(screen.getByText('secret')).toBeInTheDocument();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('no allowedRoles → any signed-in user is admitted', () => {
    storeUser('VENDOR_FIELD');
    render(<RequireAuth><p>secret</p></RequireAuth>);
    expect(screen.getByText('secret')).toBeInTheDocument();
    expect(replaceMock).not.toHaveBeenCalled();
  });
});
