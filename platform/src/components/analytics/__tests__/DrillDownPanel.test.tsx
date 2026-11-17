import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the page-1 reset on a new target and the
// loading/clear-error step per (target, page) request moved from effects to render-time adjustment,
// and Retry owns its own spinner step. Pin the paging + loading behaviour.

const { fetchRecordsMock } = vi.hoisted(() => ({ fetchRecordsMock: vi.fn() }));
vi.mock('@/lib/analytics/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/analytics/api')>()),
  fetchRecords: (q: unknown) => fetchRecordsMock(q),
}));

import { DrillDownPanel, type DrillTarget } from '../DrillDownPanel';

const T1: DrillTarget = { stage: 'RECCE' as DrillTarget['stage'], status: 'APPROVED', title: 'Approved recces' };
const T2: DrillTarget = { stage: 'RECCE' as DrillTarget['stage'], status: 'REJECTED', title: 'Rejected recces' };

const ok = (total: number) => ({ success: true, data: { items: [], total } });
const lastQuery = () => fetchRecordsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;

beforeEach(() => {
  fetchRecordsMock.mockReset();
  fetchRecordsMock.mockResolvedValue(ok(25)); // 3 pages of 10
});
afterEach(cleanup);

describe('DrillDownPanel paging + loading', () => {
  it('loads on open, pages forward, and a NEW target returns to page 1', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<DrillDownPanel target={T1} onClose={onClose} />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument();
    expect(lastQuery()).toMatchObject({ status: 'APPROVED', page: 1 });

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(await screen.findByText('Page 2 of 3')).toBeInTheDocument();
    expect(lastQuery()).toMatchObject({ status: 'APPROVED', page: 2 });

    rerender(<DrillDownPanel target={T2} onClose={onClose} />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument();
    expect(lastQuery()).toMatchObject({ status: 'REJECTED', page: 1 });
    expect(fetchRecordsMock).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'REJECTED', page: 2 }));
  });

  it('Try again shows the loading state (error cleared) and refetches the same page', async () => {
    fetchRecordsMock.mockResolvedValueOnce({ success: false, error: 'Boom' });
    render(<DrillDownPanel target={T1} onClose={vi.fn()} />);
    expect(await screen.findByText('Boom')).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchRecordsMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('Boom')).toBeNull();
    expect(lastQuery()).toMatchObject({ page: 1 });

    resolve(ok(3));
    expect(await screen.findByText('No records')).toBeInTheDocument();
  });

  it('renders nothing and fetches nothing when closed', () => {
    render(<DrillDownPanel target={null} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchRecordsMock).not.toHaveBeenCalled();
  });
});

describe('DrillDownPanel — record thumbnails', () => {
  it('each 64px record thumbnail requests the size=thumb variant, lazy + async-decoded', async () => {
    fetchRecordsMock.mockResolvedValueOnce({
      success: true,
      data: {
        items: [
          {
            id: 'r1', siteCode: 'S1', siteName: 'Shop 1', vendorName: 'V', status: 'APPROVED',
            capturedAt: null, geoFenceOk: true, photos: ['/v1/media/view?key=a%2Fb.jpg', '/v1/media/view?key=c'],
          },
        ],
        total: 1,
      },
    });
    render(<DrillDownPanel target={T1} onClose={vi.fn()} />);
    const img = await screen.findByRole('img', { name: 'Capture' });
    expect(img.getAttribute('src')).toBe('/api/media/view?key=a%2Fb.jpg&size=thumb');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
  });
});

describe('DrillDownPanel — out-of-order responses', () => {
  it('a slow earlier request landing after a newer one is dropped', async () => {
    let resolveSlow!: (v: unknown) => void;
    fetchRecordsMock.mockReturnValueOnce(new Promise((r) => { resolveSlow = r; })); // T1 page 1 (slow)
    fetchRecordsMock.mockResolvedValueOnce(ok(15)); // T2 page 1 (fast) → 2 pages
    const onClose = vi.fn();
    const { rerender } = render(<DrillDownPanel target={T1} onClose={onClose} />);
    rerender(<DrillDownPanel target={T2} onClose={onClose} />);
    expect(await screen.findByText('Page 1 of 2')).toBeInTheDocument();

    resolveSlow(ok(25)); // the stale T1 response (3 pages) arrives late
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
    expect(screen.queryByText('Page 1 of 3')).toBeNull();
  });
});
