import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { GeoPoint } from '@/lib/analytics/api';

// The Leaflet layer is swapped for a light stand-in: one button per point that "taps" its pin.
vi.mock('@/components/analytics/GeoMapInner', () => ({
  default: ({
    points,
    onPinSelect,
    selectedSiteId,
  }: {
    points: GeoPoint[];
    onPinSelect?: (p: GeoPoint) => void;
    selectedSiteId?: string | null;
  }) => (
    <div data-testid="map-inner" data-selected={selectedSiteId ?? ''}>
      {points.map((p) => (
        <button key={p.siteId} onClick={() => onPinSelect?.(p)}>
          pin {p.siteId}
        </button>
      ))}
    </div>
  ),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url) } }));

import { GeoMap } from '../GeoMap';

const pts: GeoPoint[] = [
  { siteId: 's1', lat: 19, lng: 72, furthestStage: 'RECCED' },
  { siteId: 's2', lat: 19.1, lng: 72.1, furthestStage: 'AUDITED' },
];

const detail = (id: string) => ({
  siteId: id,
  code: `K-${id}`,
  name: `Shop ${id}`,
  town: 'Pune',
  vendorName: 'Acme Prints',
  furthestStage: 'RECCED',
  latestStatus: 'AUDIT_REJECTED',
  latestStatusLabel: 'Audit rejected → HO approved',
});

beforeEach(() => {
  apiGet.mockReset();
});
afterEach(cleanup);

describe('GeoMap — pin tap → outlet details → onSelect', () => {
  it('fetches the tapped outlet, shows its details and calls onSelect with them', async () => {
    apiGet.mockResolvedValue({ success: true, data: detail('s1') });
    const onSelect = vi.fn();
    render(<GeoMap points={pts} stage="recce" onSelect={onSelect} />);

    fireEvent.click(await screen.findByRole('button', { name: 'pin s1' }));
    expect(apiGet).toHaveBeenCalledWith('/api/analytics/geo/site/s1');

    const card = await screen.findByRole('region', { name: 'Outlet details' });
    expect(await screen.findByText('Shop s1')).toBeInTheDocument();
    expect(card).toHaveTextContent('K-s1 · Pune');
    expect(card).toHaveTextContent('Vendor: Acme Prints');
    // Shows the human label (HO overrule), never the raw stored status.
    expect(card).toHaveTextContent('Audit rejected → HO approved');
    expect(card).not.toHaveTextContent('AUDIT_REJECTED');
    expect(onSelect).toHaveBeenCalledWith({ ...detail('s1'), lat: 19, lng: 72 });
    expect(screen.getByTestId('map-inner')).toHaveAttribute('data-selected', 's1');
  });

  it('works without an onSelect consumer (both dashboards today)', async () => {
    apiGet.mockResolvedValue({ success: true, data: detail('s2') });
    render(<GeoMap points={pts} stage="recce" />);
    fireEvent.click(await screen.findByRole('button', { name: 'pin s2' }));
    expect(await screen.findByText('Shop s2')).toBeInTheDocument();
  });

  it('a slow earlier tap never overwrites the newer outlet', async () => {
    const resolvers: Record<string, (v: unknown) => void> = {};
    apiGet.mockImplementation((url: string) => new Promise((r) => (resolvers[url.split('/').pop() as string] = r)));
    const onSelect = vi.fn();
    render(<GeoMap points={pts} stage="recce" onSelect={onSelect} />);
    fireEvent.click(await screen.findByRole('button', { name: 'pin s1' }));
    fireEvent.click(screen.getByRole('button', { name: 'pin s2' }));
    resolvers.s2({ success: true, data: detail('s2') });
    expect(await screen.findByText('Shop s2')).toBeInTheDocument();
    resolvers.s1({ success: true, data: detail('s1') });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Shop s1')).not.toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].siteId).toBe('s2');
  });

  it('shows an honest error with retry, and does not call onSelect on failure', async () => {
    apiGet.mockResolvedValueOnce({ success: false, error: 'Server unavailable' });
    const onSelect = vi.fn();
    render(<GeoMap points={pts} stage="recce" onSelect={onSelect} />);
    fireEvent.click(await screen.findByRole('button', { name: 'pin s1' }));
    expect(await screen.findByText("Couldn't load this outlet")).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();

    apiGet.mockResolvedValueOnce({ success: true, data: detail('s1') });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Shop s1')).toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('closes the details card', async () => {
    apiGet.mockResolvedValue({ success: true, data: detail('s1') });
    render(<GeoMap points={pts} stage="recce" />);
    fireEvent.click(await screen.findByRole('button', { name: 'pin s1' }));
    await screen.findByText('Shop s1');
    fireEvent.click(screen.getByRole('button', { name: 'Close outlet details' }));
    expect(screen.queryByRole('region', { name: 'Outlet details' })).not.toBeInTheDocument();
  });

  it('a new data set (stage toggle / refresh) drops the open selection', async () => {
    apiGet.mockResolvedValue({ success: true, data: detail('s1') });
    const { rerender } = render(<GeoMap points={pts} stage="recce" />);
    fireEvent.click(await screen.findByRole('button', { name: 'pin s1' }));
    await screen.findByText('Shop s1');
    rerender(<GeoMap points={[...pts]} stage="install" />);
    expect(screen.queryByRole('region', { name: 'Outlet details' })).not.toBeInTheDocument();
  });
});

describe('GeoMap — truncated notice threshold', () => {
  it('no notice below the cap', async () => {
    render(<GeoMap points={pts} total={2} truncated={false} stage="recce" />);
    await screen.findByTestId('map-inner');
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('"Showing N of M outlets" only when the backend capped the set', async () => {
    render(<GeoMap points={pts} total={61_204} truncated stage="recce" />);
    expect(await screen.findByRole('note')).toHaveTextContent('Showing 2 of 61,204 outlets');
  });
});

describe('GeoMap — states', () => {
  it('loading, error (with retry) and empty states', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<GeoMap points={null} loading stage="recce" />);
    expect(screen.getByRole('status', { name: 'Loading map' })).toBeInTheDocument();

    rerender(<GeoMap points={null} error="Boom" onRetry={onRetry} stage="recce" />);
    expect(screen.getByText("Couldn't load the map")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();

    rerender(<GeoMap points={[]} stage="recce" />);
    expect(screen.getByText('No outlets with a location yet')).toBeInTheDocument();
    // The map plots the outlet master's coordinates — never claim it depends on capture GPS.
    expect(screen.queryByText(/captures carry GPS/)).not.toBeInTheDocument();
  });

  it('empty copy is stage-aware: the install lens says no installed outlets yet', () => {
    render(<GeoMap points={[]} stage="install" />);
    expect(screen.getByText('No installed outlets yet')).toBeInTheDocument();
    expect(screen.queryByText('No outlets with a location yet')).not.toBeInTheDocument();
  });

  it('stage toggle reports the chosen lens and the legend lists every stage', async () => {
    const onStageChange = vi.fn();
    render(<GeoMap points={pts} stage="recce" onStageChange={onStageChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'install' }));
    expect(onStageChange).toHaveBeenCalledWith('install');
    expect(screen.getByRole('button', { name: 'recce' })).toHaveAttribute('aria-pressed', 'true');
    for (const l of ['Not started', 'Recce', 'ASM approved', 'HO approved', 'Installed', 'Audited']) {
      expect(screen.getByText(l)).toBeInTheDocument();
    }
  });
});
