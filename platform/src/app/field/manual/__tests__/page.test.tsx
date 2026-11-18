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

const CLOSED_OUTLET = {
  id: 'site-9', code: 'S9', name: 'Closed Outlet', address: 'Main Rd', phone: '999',
  pincode: '560001', beatName: 'Beat 9', gsbAllowed: false,
};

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

  it('Pincode + Beat name: editable for a new outlet; prefilled read-only on attach; cleared on detach', async () => {
    await act(async () => {
      render(<ManualReccePage />);
    });
    const pin = (await screen.findByLabelText(/Pincode/)) as HTMLInputElement;
    const beat = screen.getByLabelText(/Beat name/) as HTMLInputElement;
    // New outlet (no Outlet ID): both editable, typed values kept, with the master's limits.
    expect(pin).not.toHaveAttribute('readonly');
    expect(beat).not.toHaveAttribute('readonly');
    expect(pin).toHaveAttribute('maxLength', '20');
    expect(beat).toHaveAttribute('maxLength', '120');
    fireEvent.change(pin, { target: { value: '400001' } });
    fireEvent.change(beat, { target: { value: 'My beat' } });
    expect(pin.value).toBe('400001');

    // Attach → the master's values replace the typed ones, read-only.
    fireEvent.change(screen.getByLabelText(/Outlet ID/), { target: { value: 'S9' } });
    await waitFor(() => expect(pin.value).toBe('560001'), { timeout: 10000 });
    expect(beat.value).toBe('Beat 9');
    expect(pin).toHaveAttribute('readonly');
    expect(beat).toHaveAttribute('readonly');

    // Detach (Outlet ID emptied) → cleared + editable again (a NEW outlet never inherits them).
    fireEvent.change(screen.getByLabelText(/Outlet ID/), { target: { value: '' } });
    await waitFor(() => expect(pin.value).toBe(''));
    expect(beat.value).toBe('');
    expect((screen.getByLabelText(/Address/) as HTMLInputElement).value).toBe('');
    expect(pin).not.toHaveAttribute('readonly');
    expect(beat).not.toHaveAttribute('readonly');
  }, 15000);

  it('an older lookup payload without pincode/beatName prefills them as blank (no "undefined")', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) {
        return Promise.resolve({ success: true, data: [{ id: 'p', code: 'PST', name: 'Poster', isActive: true }] });
      }
      const old = { id: 'site-9', code: 'S9', name: 'Closed Outlet', address: 'Main Rd', phone: '999', gsbAllowed: false };
      return Promise.resolve({ success: true, data: { exists: true, site: old } });
    });
    await act(async () => {
      render(<ManualReccePage />);
    });
    fireEvent.change(await screen.findByLabelText(/Outlet ID/), { target: { value: 'S9' } });
    await waitFor(
      () => expect((screen.getByLabelText(/Outlet name/) as HTMLInputElement).value).toBe('Closed Outlet'),
      { timeout: 10000 },
    );
    expect((screen.getByLabelText(/Pincode/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/Beat name/) as HTMLInputElement).value).toBe('');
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

describe('ManualReccePage — input caps + compact one-screen layout', () => {
  it('Outlet name is capped at 300 and Phone at 30 (match the API)', async () => {
    await act(async () => {
      render(<ManualReccePage />);
    });
    expect(await screen.findByLabelText(/Outlet name/)).toHaveAttribute('maxLength', '300');
    expect(screen.getByLabelText(/Phone/)).toHaveAttribute('maxLength', '30');
  }, 15000);

  it('pairs Outlet ID + Phone and Beat name + Pincode on shared rows; inputs + Next button keep a 44px tap target', async () => {
    await act(async () => {
      render(<ManualReccePage />);
    });
    const rowOf = (label: RegExp) => screen.getByLabelText(label).closest('.grid');
    const idRow = await waitFor(() => {
      const r = rowOf(/Outlet ID/);
      expect(r).not.toBeNull();
      return r;
    });
    expect(rowOf(/Phone/)).toBe(idRow);
    expect(rowOf(/Beat name/)).toBe(rowOf(/Pincode/));
    expect(rowOf(/Beat name/)).not.toBe(idRow);
    expect(rowOf(/Outlet name/)).toBeNull(); // full width
    for (const l of [/Outlet ID/, /Phone/, /Outlet name/, /Address/, /Beat name/, /Pincode/]) {
      expect(screen.getByLabelText(l).className).toMatch(/min-h-\[44px\]/);
    }
    expect(screen.getByRole('button', { name: /Next: capture Element/ }).className).toMatch(/min-h-\[44px\]/);
  }, 15000);
});
