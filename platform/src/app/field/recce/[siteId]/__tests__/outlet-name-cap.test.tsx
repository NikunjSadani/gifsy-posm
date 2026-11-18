import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('@/lib/api-client', () => ({
  api: {
    get: () =>
      Promise.resolve({ success: true, data: [{ id: 'p', code: 'PST', name: 'Poster', isActive: true }] }),
    post: vi.fn(),
  },
}));

vi.mock('@/lib/field/sites', () => ({
  fetchSite: () => Promise.resolve({ success: true, data: { name: 'Shop One', code: 'S1', gsbAllowed: false } }),
}));

vi.mock('@/lib/field/recce-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/field/recce-api')>()),
  fetchRejectedRecceForSite: () => Promise.resolve({ success: true, data: { recce: null, asmRejectedFinal: false } }),
  fetchMyRecces: () => Promise.resolve({ success: true, data: { recces: [] } }),
}));

import ReccePage from '../page';

afterEach(cleanup);

describe('ReccePage — as-observed outlet name', () => {
  it('is pre-filled from the master and capped at 300 chars (matches the API)', async () => {
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: 'site-1' })} />);
    });
    const input = (await screen.findByLabelText('Outlet name', undefined, { timeout: 10000 })) as HTMLInputElement;
    expect(input).toHaveAttribute('maxLength', '300');
    expect(input.value).toBe('Shop One');
  }, 15000);
});
