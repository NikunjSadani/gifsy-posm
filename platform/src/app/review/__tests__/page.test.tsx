import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// ── next/navigation: a tiny URL store so router.replace(?mode=…) re-renders useSearchParams ──
const nav = vi.hoisted(() => {
  let qs = '';
  const listeners = new Set<() => void>();
  return {
    get: () => qs,
    set: (v: string) => {
      qs = v;
      listeners.forEach((l) => l());
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    replace: vi.fn(),
  };
});

vi.mock('next/navigation', async () => {
  const React = await import('react');
  return {
    useSearchParams: () => new URLSearchParams(React.useSyncExternalStore(nav.subscribe, nav.get, nav.get)),
    usePathname: () => '/review',
    useRouter: () => ({
      replace: (url: string) => {
        nav.replace(url);
        nav.set(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
      },
      push: vi.fn(),
      back: vi.fn(),
    }),
  };
});

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (url: string) => apiGet(url), post: vi.fn() } }));

import ReviewDashboardPage from '../page';

const WF_ALL = { totalSites: 20, recced: 18, approved: 15, hoApproved: 17, pendingInstall: 4, installed: 10, audited: 5, sitesRecced: 16, sitesInstalled: 9 };
const WF_APP = { totalSites: 20, recced: 16, approved: 15, hoApproved: 15, pendingInstall: 3, installed: 9, audited: 5, sitesRecced: 15, sitesInstalled: 8 };
// The approval waterfall returns approved: null under MANUAL — the tile is N/A (driven by the MODE).
const WF_MANUAL = { totalSites: 20, recced: 2, approved: null, hoApproved: 2, pendingInstall: 1, installed: 1, audited: 0, sitesRecced: 2, sitesInstalled: 1 };

type Resolver = (v: unknown) => void;
let deferred: Record<string, Resolver[]> = {};
let deferModes: Set<string>;

function waterfallFor(url: string) {
  const mode = new URLSearchParams(url.split('?')[1] ?? '').get('recceMode') ?? 'ALL';
  const data = mode === 'APP' ? WF_APP : mode === 'MANUAL' ? WF_MANUAL : WF_ALL;
  const value = { success: true, data };
  if (deferModes.has(mode)) {
    return new Promise((resolve) => {
      (deferred[mode] ??= []).push(() => resolve(value));
    });
  }
  return Promise.resolve(value);
}

beforeEach(() => {
  nav.set('');
  nav.replace.mockClear();
  deferred = {};
  deferModes = new Set();
  apiGet.mockReset();
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/approval/waterfall')) return waterfallFor(url);
    if (url.startsWith('/api/approval/recces')) return Promise.resolve({ success: true, data: { items: [], total: 3, page: 1, limit: 1 } });
    if (url.startsWith('/api/analytics/summary')) return Promise.resolve({ success: true, data: { elementFunnels: [] } });
    if (url.startsWith('/api/approval/records')) return Promise.resolve({ success: true, data: { items: [], byElementType: [], total: 0, limit: 200 } });
    return Promise.resolve({ success: false, error: 'unexpected ' + url });
  });
});

afterEach(cleanup);

const tileValue = async (stage: string) => (await screen.findByTestId(`funnel-tile-${stage}`)).textContent;

describe('ReviewDashboardPage — Execution funnel All / App / Manual', () => {
  it('defaults to ALL (no recceMode on the request) and never filters the queue / element funnel', async () => {
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    expect(await tileValue('recce')).toContain('18');
    expect(apiGet).toHaveBeenCalledWith('/api/approval/waterfall');
    expect(apiGet).toHaveBeenCalledWith('/api/analytics/summary'); // element funnel: unfiltered (D7)
    expect(screen.getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Counts recces, not outlets')).toBeInTheDocument();
  });

  it('Manual: writes ?mode=manual, refetches, ASM tile is N/A + not clickable, Outlets unchanged, drill carries the mode', async () => {
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    expect(await tileValue('recce')).toContain('18');

    fireEvent.click(screen.getByRole('radio', { name: 'Manual' }));
    expect(nav.replace).toHaveBeenLastCalledWith('/review?mode=manual');
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/approval/waterfall?recceMode=MANUAL'), { timeout: 10000 });
    await waitFor(() => expect(screen.getByTestId('funnel-tile-recce').textContent).toContain('2'), { timeout: 10000 });

    const asm = screen.getByTestId('funnel-tile-asm-approved');
    expect(asm.tagName).not.toBe('BUTTON');
    expect(asm).toHaveAttribute('aria-disabled', 'true');
    expect(asm).toHaveTextContent('N/A');
    expect(screen.getByTestId('funnel-tile-outlets')).toHaveTextContent('20');
    // Only the summary (element funnel) call — never with recceMode (D7).
    expect(apiGet.mock.calls.some(([u]) => String(u).startsWith('/api/analytics/summary?'))).toBe(false);

    fireEvent.click(screen.getByTestId('funnel-tile-ho-approved'));
    await waitFor(
      () => expect(apiGet).toHaveBeenCalledWith('/api/approval/records?stage=ho-approved&limit=200&recceMode=MANUAL'),
      { timeout: 10000 },
    );
  }, 15000);

  it('reads ?mode=app from the URL on load; unknown → All', async () => {
    nav.set('mode=app');
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/approval/waterfall?recceMode=APP'), { timeout: 10000 });
    expect(screen.getByRole('radio', { name: 'App' })).toHaveAttribute('aria-checked', 'true');
    cleanup();

    nav.set('mode=bogus');
    apiGet.mockClear();
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/approval/waterfall'), { timeout: 10000 });
    expect(screen.getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true');
  }, 15000);

  it('race: a slow App response landing after Manual never overwrites the Manual numbers', async () => {
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    expect(await tileValue('recce')).toContain('18');

    deferModes.add('APP');
    fireEvent.click(screen.getByRole('radio', { name: 'App' }));
    await waitFor(() => expect(deferred.APP?.length).toBe(1), { timeout: 10000 });
    // While App loads, the previous (All) numbers stay on screen, dimmed — no flash of empty/wrong.
    expect(screen.getByTestId('review-funnel')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('funnel-tile-recce')).toHaveTextContent('18');
    // …and the dimmed tiles are not interactive while the new mode loads.
    const busyTile = screen.getByTestId('funnel-tile-recce');
    expect(busyTile).toHaveAttribute('aria-disabled', 'true');
    expect(busyTile.className).toContain('pointer-events-none');
    const recordsCalls = () => apiGet.mock.calls.filter(([u]) => String(u).startsWith('/api/approval/records')).length;
    const before = recordsCalls();
    fireEvent.click(busyTile);
    expect(recordsCalls()).toBe(before);

    fireEvent.click(screen.getByRole('radio', { name: 'Manual' }));
    await waitFor(() => expect(screen.getByTestId('funnel-tile-asm-approved')).toHaveTextContent('N/A'), { timeout: 10000 });

    // The stale App response arrives late — it must be dropped.
    await act(async () => {
      deferred.APP[0](undefined);
    });
    expect(screen.getByTestId('funnel-tile-asm-approved')).toHaveTextContent('N/A');
    expect(screen.getByTestId('funnel-tile-recce').textContent).not.toContain('16');
    expect(screen.getByRole('radio', { name: 'Manual' })).toHaveAttribute('aria-checked', 'true');
  }, 15000);
});

describe('ReviewDashboardPage — funnel error copy', () => {
  it('shows the specific API message when the waterfall fails', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/approval/waterfall')) return Promise.resolve({ success: false, status: 400, error: 'recceMode must be one of: ALL, APP, MANUAL' });
      if (url.startsWith('/api/approval/recces')) return Promise.resolve({ success: true, data: { items: [], total: 0, page: 1, limit: 1 } });
      return Promise.resolve({ success: true, data: { elementFunnels: [] } });
    });
    await act(async () => {
      render(<ReviewDashboardPage />);
    });
    expect(await screen.findByTestId('review-funnel-error')).toHaveTextContent('recceMode must be one of: ALL, APP, MANUAL');
  });
});
