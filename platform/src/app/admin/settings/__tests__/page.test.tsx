import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression: `apply` is now declared before use (react-hooks/immutability) and the
// spinner/clear-error step moved into the event-driven load(). Pin load, apply and Try again.

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/admin/settings-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin/settings-api')>()),
  fetchCaptureConfig: () => fetchMock(),
  saveCaptureConfig: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import CaptureSettingsPage from '../page';

const config = {
  geoFence: { enabled: true, radiusMeters: 321, maxAccuracyMeters: 45 },
  nearbyOutletsEnabled: false,
};

beforeEach(() => fetchMock.mockReset());
afterEach(cleanup);

describe('Capture settings — load + Try again', () => {
  it('Try again clears the error, shows Loading…, then applies the fetched config', async () => {
    fetchMock.mockResolvedValueOnce({ success: false, error: 'Nope' });
    render(<CaptureSettingsPage />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(await screen.findByText('Nope')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('Nope')).toBeNull();

    resolve({ success: true, data: config });
    expect(await screen.findByDisplayValue('321')).toBeInTheDocument();
    expect(screen.getByDisplayValue('45')).toBeInTheDocument();
  });
});
