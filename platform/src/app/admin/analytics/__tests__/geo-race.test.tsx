import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// Stale-response guard: an earlier (slow) geo request must never overwrite a newer one (Refresh).

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/admin/analytics',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

// Keep the page light: the map just reports how many points it was given.
vi.mock('@/components/analytics/GeoMap', () => ({
  GeoMap: ({ points }: { points: unknown[] | null }) => (
    <div data-testid="geo-points">{points == null ? 'none' : String(points.length)}</div>
  ),
}));
vi.mock('@/components/analytics/KpiCards', () => ({ KpiCards: () => null }));
vi.mock('@/components/analytics/VendorScorecards', () => ({ VendorScorecards: () => null }));
vi.mock('@/components/analytics/ExportButton', () => ({ ExportButton: () => null }));
vi.mock('@/components/ui/metric-drilldown-sheet', () => ({ MetricDrilldownSheet: () => null }));

const geoResolvers: Array<(v: unknown) => void> = [];
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url) } }));

import AdminAnalyticsPage from '../page';

// Compact wire tuples `[siteId, lat, lng, stageIndex]` (decoded by fetchGeo).
const points = (n: number) => Array.from({ length: n }, (_, i) => [`s${i}`, 19 + i * 0.01, 72.8, 0]);

beforeEach(() => {
  geoResolvers.length = 0;
  apiGet.mockReset();
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/analytics/geo')) {
      return new Promise((resolve) => geoResolvers.push(resolve));
    }
    if (url.startsWith('/api/analytics/vendor-scorecards')) return Promise.resolve({ success: true, data: { items: [] } });
    return Promise.resolve({
      success: true,
      data: {
        waterfall: { totalSites: 1, recced: 0, approved: 0, hoApproved: 0, installed: 0, audited: 0 },
        kpis: {}, byRecceMode: { app: 0, manual: 0 }, elementFunnels: [], manual: { openTasks: 0, pendingReview: 0 },
      },
    });
  });
});
afterEach(cleanup);

describe('Admin analytics — geo stale-response guard', () => {
  it('a slow initial geo response landing after a Refresh does not overwrite it', async () => {
    await act(async () => {
      render(<AdminAnalyticsPage />);
    });
    await waitFor(() => expect(geoResolvers.length).toBe(1), { timeout: 10000 });

    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await waitFor(() => expect(geoResolvers.length).toBe(2), { timeout: 10000 });

    await act(async () => {
      geoResolvers[1]({ success: true, data: { stages: ['NONE'], points: points(1), total: 1, truncated: false } }); // newest
    });
    expect(screen.getByTestId('geo-points')).toHaveTextContent('1');

    await act(async () => {
      geoResolvers[0]({ success: true, data: { stages: ['NONE'], points: points(5), total: 5, truncated: false } }); // stale
    });
    expect(screen.getByTestId('geo-points')).toHaveTextContent('1');
  }, 15000);

  it('Refresh also re-checks the no-auditor banner', async () => {
    await act(async () => {
      render(<AdminAnalyticsPage />);
    });
    const teamCalls = () => apiGet.mock.calls.filter(([u]) => String(u).startsWith('/api/audit/team-stats')).length;
    await waitFor(() => expect(teamCalls()).toBe(1), { timeout: 10000 });
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await waitFor(() => expect(teamCalls()).toBe(2), { timeout: 10000 });
  }, 15000);
});
