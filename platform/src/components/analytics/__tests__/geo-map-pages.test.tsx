import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import type { GeoPoint } from '@/lib/analytics/api';

// Both consumers (admin analytics + vendor-HO dashboard) still render the real GeoMap card from
// the compact geo payload. Only the Leaflet layer is stubbed (it reports what it was handed).

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/components/analytics/GeoMapInner', () => ({
  default: ({ points }: { points: GeoPoint[] }) => (
    <div data-testid="map-inner">
      {points.length}:{points.map((p) => p.furthestStage).join(',')}
    </div>
  ),
}));
vi.mock('@/components/analytics/KpiCards', () => ({ KpiCards: () => null }));
vi.mock('@/components/analytics/VendorScorecards', () => ({ VendorScorecards: () => null }));
vi.mock('@/components/analytics/ElementFunnel', () => ({ ElementFunnel: () => null }));
vi.mock('@/components/analytics/ExportButton', () => ({ ExportButton: () => null }));
vi.mock('@/components/ui/metric-drilldown-sheet', () => ({ MetricDrilldownSheet: () => null }));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url) } }));

import AdminAnalyticsPage from '@/app/admin/analytics/page';
import VendorDashboardPage from '@/app/vendor/page';

const geoWire = (truncated: boolean) => ({
  stages: ['NONE', 'RECCED', 'ASM_APPROVED', 'HO_APPROVED', 'INSTALLED', 'AUDITED'],
  points: [
    ['s1', 19.07, 72.87, 1],
    ['s2', 28.61, 77.2, 5],
  ],
  total: truncated ? 61_204 : 2,
  truncated,
});

function mockApi(truncated = false) {
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/analytics/geo')) return Promise.resolve({ success: true, data: geoWire(truncated) });
    if (url.startsWith('/api/analytics/vendor-scorecards')) return Promise.resolve({ success: true, data: { items: [] } });
    return Promise.resolve({
      success: true,
      data: {
        waterfall: { totalSites: 2, recced: 1, approved: 0, hoApproved: 0, installed: 0, audited: 1 },
        kpis: {},
        byRecceMode: { app: 0, manual: 0 },
        elementFunnels: [],
        manual: { openTasks: 0, pendingReview: 0 },
      },
    });
  });
}

beforeEach(() => {
  apiGet.mockReset();
});
afterEach(cleanup);

describe.each([
  ['admin analytics', AdminAnalyticsPage, 'Outlet execution map'],
  ['vendor-HO dashboard', VendorDashboardPage, 'Your outlets'],
])('%s renders the clustered map', (_name, Page, title) => {
  it('decodes the compact payload into the map', async () => {
    mockApi();
    await act(async () => {
      render(<Page />);
    });
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(await screen.findByTestId('map-inner', {}, { timeout: 5000 })).toHaveTextContent('2:RECCED,AUDITED');
    expect(apiGet).toHaveBeenCalledWith('/api/analytics/geo?stage=recce');
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows the capped notice with the server total', async () => {
    mockApi(true);
    await act(async () => {
      render(<Page />);
    });
    expect(await screen.findByRole('note', {}, { timeout: 5000 })).toHaveTextContent('Showing 2 of 61,204 outlets');
  });
});
