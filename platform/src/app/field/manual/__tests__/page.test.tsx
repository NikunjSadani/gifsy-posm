import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// Mutable so a test can drive the `?outletId=` deep link (null = no param).
let outletIdParam: string | null = null;
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: (k: string) => (k === 'outletId' ? outletIdParam : null) }),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url), post: vi.fn() } }));

import ManualReccePage from '../page';

const CLOSED_OUTLET = { id: 'site-9', code: 'S9', name: 'Closed Outlet', address: 'Main Rd', phone: '999', gsbAllowed: false };

beforeEach(() => {
  outletIdParam = null;
  apiGet.mockReset();
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/posm-types')) {
      return Promise.resolve({ success: true, data: [{ id: 'p', code: 'PST', name: 'Poster', isActive: true }] });
    }
    if (url.startsWith('/api/sites/lookup')) {
      return Promise.resolve({ success: true, data: { exists: true, site: CLOSED_OUTLET } });
    }
    // Even if the outlet's APP flow is closed, the manual page must not consult/lock on it.
    if (url.startsWith('/api/recce/for-site/')) {
      return Promise.resolve({ success: true, data: { recce: null, asmRejectedFinal: true } });
    }
    return Promise.resolve({ success: false, error: 'unexpected ' + url });
  });
});

afterEach(cleanup);

describe('ManualReccePage — D6 is APP-only (manual recces unaffected)', () => {
  it('an Outlet ID of an ASM-closed outlet still prefills + attaches, with no lock or final notice', async () => {
    await act(async () => {
      render(<ManualReccePage />);
    });
    fireEvent.change(await screen.findByLabelText(/Outlet ID/), { target: { value: 'S9' } });

    await waitFor(
      () => expect((screen.getByLabelText(/Outlet name/) as HTMLInputElement).value).toBe('Closed Outlet'),
      { timeout: 10000 },
    );
    expect(await screen.findByText(/This recce will attach/)).toBeInTheDocument();
    expect(screen.queryByText(/rejected by ASM/i)).toBeNull();
    expect(screen.getByRole('button', { name: /Next: capture Element/ })).toBeEnabled();
    expect(apiGet.mock.calls.some(([u]) => String(u).startsWith('/api/recce/for-site/'))).toBe(false);
  }, 15000);

  it('?outletId=<code> prefills the Outlet ID and runs the lookup/prefill as if typed (still editable)', async () => {
    outletIdParam = '  S9  ';
    await act(async () => {
      render(<ManualReccePage />);
    });
    const idInput = (await screen.findByLabelText(/Outlet ID/)) as HTMLInputElement;
    expect(idInput.value).toBe('S9');
    await waitFor(
      () => expect(apiGet).toHaveBeenCalledWith('/api/sites/lookup?outletId=S9'),
      { timeout: 10000 },
    );
    await waitFor(
      () => expect((screen.getByLabelText(/Outlet name/) as HTMLInputElement).value).toBe('Closed Outlet'),
      { timeout: 10000 },
    );
    expect(idInput).not.toHaveAttribute('readonly');
  }, 15000);

  it('no / blank param → unchanged: empty Outlet ID, no lookup', async () => {
    outletIdParam = '   ';
    await act(async () => {
      render(<ManualReccePage />);
    });
    const idInput = (await screen.findByLabelText(/Outlet ID/)) as HTMLInputElement;
    expect(idInput.value).toBe('');
    await new Promise((r) => setTimeout(r, 500)); // past the 400ms lookup debounce
    expect(apiGet.mock.calls.some(([u]) => String(u).startsWith('/api/sites/lookup'))).toBe(false);
  }, 15000);
});
