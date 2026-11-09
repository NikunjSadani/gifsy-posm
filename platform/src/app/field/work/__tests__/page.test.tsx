import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

// ── Mocks ─────────────────────────────────────────────────────────────────────
const push = vi.fn();
const replace = vi.fn();
// A STABLE router object: MyWorkPage's filter-gate effect depends on `[router]`, so a fresh object
// per render would re-run it forever (setOutlet → re-render → new router → …) and OOM the worker.
const routerObj = { push, replace };

vi.mock('next/navigation', () => ({
  useRouter: () => routerObj,
}));

// next/link → a plain anchor so we can assert the Re-capture href without a router provider.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// A device filter is present by default; `saved.value = null` exercises the redirect-when-none gate.
const { saved } = vi.hoisted(() => ({
  saved: { value: { rsCode: 'RS1', beatNames: [] as string[] } as null | { rsCode: string; beatNames: string[] } },
}));
vi.mock('@/lib/field/outlet-filter', () => ({
  getOutletFilter: () => saved.value,
  beatSummary: () => 'All beats',
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({
  api: { get: (url: string) => apiGet(url), post: vi.fn() },
}));

import MyWorkPage from '../page';

type Row = Record<string, unknown>;

/** Minimal recce-list row for the work-screen grouping. */
function row(partial: Row & { id: string; status: string; recceMode: string }): Row {
  return {
    hoReviewStatus: 'NONE',
    version: 1,
    site: { id: `site-${partial.id}`, code: `C${partial.id}`, name: `Site ${partial.id}`, town: null },
    posmCount: 1,
    geoFenceOk: true,
    distanceMeters: 0,
    capturedAt: null,
    receivedAt: '2026-01-01T00:00:00.000Z',
    rejectionReasonCode: null,
    hoRejectionReasonCode: null,
    ...partial,
  };
}

const APP_REJECTED = row({
  id: 'app-rej',
  status: 'REJECTED',
  recceMode: 'APP',
  site: { id: 'site-app', code: 'CAPP', name: 'App Rejected Outlet', town: null },
});
const MANUAL_REJECTED = row({
  id: 'man-rej',
  status: 'REJECTED',
  recceMode: 'MANUAL',
  rejectionReasonCode: 'BLURRY',
  site: { id: 'site-man', code: 'CMAN', name: 'Manual Rejected Outlet', town: null },
});

beforeEach(() => {
  saved.value = { rsCode: 'RS1', beatNames: [] };
  replace.mockClear();
  push.mockClear();
  apiGet.mockReset();
  // The page fetches the APP recces (rsCode filter) and the exec's MANUAL recces separately.
  apiGet.mockImplementation((url: string) => {
    const recces = url.includes('recceMode=MANUAL') ? [MANUAL_REJECTED] : [APP_REJECTED];
    return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
  });
});

afterEach(cleanup);

describe('MyWorkPage — rejected re-capture surfacing', () => {
  it('shows a Re-capture entry for a MANUAL reject and NOT for an APP reject', async () => {
    await act(async () => {
      render(<MyWorkPage />);
    });

    // The 'Needs re-capture' group surfaces (as the section heading + the card's status chip).
    expect((await screen.findAllByText('Needs re-capture')).length).toBeGreaterThan(0);

    // ... with exactly one Re-capture action, pointing at the recce page with the manual recce's id.
    const links = await screen.findAllByRole('link', { name: /Re-capture/i });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/field/recce/site-man?recceId=man-rej');

    // The MANUAL outlet is shown; the APP-rejected outlet is NOT on this screen (it lives in Recce to do).
    expect(screen.getByText('Manual Rejected Outlet')).toBeInTheDocument();
    expect(screen.queryByText('App Rejected Outlet')).toBeNull();
  });

  it('shows no re-capture entry when the only rejects are APP recces', async () => {
    apiGet.mockImplementation((url: string) => {
      // MANUAL fetch returns nothing; the APP fetch returns an APP-rejected recce (filtered out here).
      const recces = url.includes('recceMode=MANUAL') ? [] : [APP_REJECTED];
      return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
    });

    await act(async () => {
      render(<MyWorkPage />);
    });

    // Wait for the load to settle (the filter chip renders once the device filter is read), then
    // assert there is no re-capture surface for an APP-only set of rejects.
    expect(await screen.findByTestId('work-filter-chip')).toBeInTheDocument();
    expect(screen.queryByText('Needs re-capture')).toBeNull();
    expect(screen.queryByRole('link', { name: /Re-capture/i })).toBeNull();
  });
});

// Lint-fix regression (react-hooks/set-state-in-effect): the device filter is now read via lazy
// initial state, and the spinner/clear-error step moved from the fetch into the Retry handler.
describe('MyWorkPage — filter gate + Retry', () => {
  it('no saved device filter → redirects to /field/sites and never loads work', async () => {
    saved.value = null;
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(replace).toHaveBeenCalledWith('/field/sites');
    expect(apiGet).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
  });

  it('Retry shows the spinner again (error cleared), then the reloaded work', async () => {
    apiGet.mockImplementation(() => Promise.resolve({ success: false, status: 500, error: 'Work failed' }));
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByText('Work failed')).toBeInTheDocument();

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    apiGet.mockImplementation(async (url: string) => {
      await gate;
      const recces = url.includes('recceMode=MANUAL') ? [MANUAL_REJECTED] : [APP_REJECTED];
      return { success: true, data: { recces, total: recces.length, page: 1, limit: 200, sites: [] } };
    });
    act(() => {
      screen.getByRole('button', { name: /Retry/ }).click();
    });
    expect(screen.getByText('Loading your work…')).toBeInTheDocument();
    expect(screen.queryByText('Work failed')).toBeNull();

    await act(async () => release());
    expect(await screen.findByText('Manual Rejected Outlet')).toBeInTheDocument();
    expect(screen.queryByText('Loading your work…')).toBeNull();
  });
});

// D6: the ASM-rejected APP recce has left "Recce to do", so My Work is where the rep learns of it.
describe('MyWorkPage — App recce rejected by ASM (final)', () => {
  const APP_FINAL = row({
    id: 'app-final',
    status: 'REJECTED',
    recceMode: 'APP',
    asmRejectedFinal: true,
    rejectionReasonCode: 'WRONG_SITE',
    site: { id: 'site-final', code: 'CFIN', name: 'Closed Outlet', town: null },
  });

  it('shows a read-only final group with the reason and a "Log a manual recce" link (no Re-capture)', async () => {
    apiGet.mockImplementation((url: string) => {
      const recces = url.includes('recceMode=MANUAL') ? [] : [APP_FINAL, APP_REJECTED];
      return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
    });
    await act(async () => {
      render(<MyWorkPage />);
    });

    expect(await screen.findByText('Closed Outlet')).toBeInTheDocument();
    expect(screen.getAllByText('App recce rejected by ASM (final)').length).toBeGreaterThan(0);
    expect(screen.getByTestId('asm-final-reason')).toHaveTextContent('Wrong outlet');
    expect(screen.getByRole('link', { name: /Log a manual recce/ })).toHaveAttribute('href', '/field/manual?outletId=CFIN');
    expect(screen.queryByRole('link', { name: /Re-capture/i })).toBeNull();
    // A re-capturable APP reject still lives in Recce to do, not here.
    expect(screen.queryByText('App Rejected Outlet')).toBeNull();
  });

  it('shows the ASM free-text note when there is no reason code', async () => {
    apiGet.mockImplementation((url: string) => {
      const recces = url.includes('recceMode=MANUAL') ? [] : [{ ...APP_FINAL, rejectionReasonCode: null, rejectionReason: 'Shop closed down' }];
      return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
    });
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByTestId('asm-final-reason')).toHaveTextContent('Shop closed down');
  });
});

describe('MyWorkPage — final group: full reason + short chip', () => {
  it('shows code label AND free text, and a short chip with the full text as aria-label', async () => {
    const row2 = row({
      id: 'app-final2',
      status: 'REJECTED',
      recceMode: 'APP',
      asmRejectedFinal: true,
      rejectionReasonCode: 'WRONG_SITE',
      rejectionReason: 'Board is on the neighbouring shop',
      site: { id: 'site-f2', code: 'CF2', name: 'Demo Closed Outlet', town: null },
    });
    apiGet.mockImplementation((url: string) => {
      const recces = url.includes('recceMode=MANUAL') ? [] : [row2];
      return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
    });
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByTestId('asm-final-reason')).toHaveTextContent(
      'Reason: Wrong outlet — Board is on the neighbouring shop',
    );
    const chip = screen.getByTestId('work-chip-app-final2');
    expect(chip).toHaveTextContent('ASM rejected (final)');
    expect(chip).not.toHaveTextContent('App recce');
    expect(chip).toHaveAttribute('aria-label', 'App recce rejected by ASM (final)');
  });
});
