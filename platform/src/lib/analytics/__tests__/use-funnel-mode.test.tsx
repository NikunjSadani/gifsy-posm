import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// A tiny URL store so router.replace(?mode=…) re-renders useSearchParams.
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
  };
});

vi.mock('next/navigation', async () => {
  const React = await import('react');
  return {
    useSearchParams: () => new URLSearchParams(React.useSyncExternalStore(nav.subscribe, nav.get, nav.get)),
    usePathname: () => '/admin/analytics',
    useRouter: () => ({
      replace: (url: string) => nav.set(url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''),
    }),
  };
});

import { useFunnelMode } from '../use-funnel-mode';
import type { ApiResponse } from '@/lib/api-client';
import type { RecceModeFilter } from '../recce-mode';

type Data = { label: string };
let resolvers: Array<(v: ApiResponse<Data>) => void> = [];
const fetchFor = vi.fn(
  (mode: RecceModeFilter) =>
    new Promise<ApiResponse<Data>>((resolve) => {
      resolvers.push(resolve);
      void mode;
    }),
);

function Probe({ base }: { base: { data: Data | null; loading: boolean; error: string | null } }) {
  const f = useFunnelMode(fetchFor, base);
  return (
    <div>
      <span data-testid="mode">{f.mode}</span>
      <span data-testid="data">{f.data?.label ?? 'none'}</span>
      <span data-testid="dataMode">{f.dataMode}</span>
      <span data-testid="loading">{String(f.loading)}</span>
      <button onClick={() => f.setMode('APP')}>app</button>
      <button onClick={() => f.setMode('ALL')}>all</button>
    </div>
  );
}

beforeEach(() => {
  nav.set('');
  resolvers = [];
  fetchFor.mockClear();
});
afterEach(cleanup);

describe('useFunnelMode (admin/vendor: ALL served by the plain summary)', () => {
  const base = { data: { label: 'ALL-data' }, loading: false, error: null };

  it('ALL reuses the base data — no extra request', () => {
    render(<Probe base={base} />);
    expect(screen.getByTestId('data')).toHaveTextContent('ALL-data');
    expect(fetchFor).not.toHaveBeenCalled();
  });

  it('App fetches mode-scoped data, keeping the previous numbers (tagged ALL) until it lands; back to All is instant', async () => {
    render(<Probe base={base} />);
    fireEvent.click(screen.getByText('app'));
    await waitFor(() => expect(fetchFor).toHaveBeenCalledWith('APP'), { timeout: 10000 });
    expect(screen.getByTestId('mode')).toHaveTextContent('APP');
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByTestId('data')).toHaveTextContent('ALL-data'); // previous, not blank
    expect(screen.getByTestId('dataMode')).toHaveTextContent('ALL');

    await act(async () => {
      resolvers[0]({ success: true, data: { label: 'APP-data' } });
    });
    expect(screen.getByTestId('data')).toHaveTextContent('APP-data');
    expect(screen.getByTestId('dataMode')).toHaveTextContent('APP');
    expect(screen.getByTestId('loading')).toHaveTextContent('false');

    fireEvent.click(screen.getByText('all'));
    await waitFor(() => expect(screen.getByTestId('data')).toHaveTextContent('ALL-data'), { timeout: 10000 });
    expect(fetchFor).toHaveBeenCalledTimes(1);
  }, 15000);

  it('drops an App response that lands after the user switched back to All', async () => {
    render(<Probe base={base} />);
    fireEvent.click(screen.getByText('app'));
    await waitFor(() => expect(resolvers.length).toBe(1), { timeout: 10000 });
    fireEvent.click(screen.getByText('all'));
    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('ALL'), { timeout: 10000 });
    await act(async () => {
      resolvers[0]({ success: true, data: { label: 'APP-data' } });
    });
    expect(screen.getByTestId('data')).toHaveTextContent('ALL-data');
    expect(screen.getByTestId('dataMode')).toHaveTextContent('ALL');
  }, 15000);
});
