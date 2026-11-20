import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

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

// A device filter is present by default; `saved.value = null` exercises the no-RS (All RS) mode.
const { saved, clearFilter } = vi.hoisted(() => ({
  saved: { value: { rsCode: 'RS1', beatNames: [] as string[] } as null | { rsCode: string; beatNames: string[] } },
  clearFilter: vi.fn(),
}));
vi.mock('@/lib/field/outlet-filter', () => ({
  getOutletFilter: () => saved.value,
  clearOutletFilter: () => {
    clearFilter();
    saved.value = null;
  },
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

  it('each section carries its own very faint background tint (Needs re-capture → faint red)', async () => {
    await act(async () => {
      render(<MyWorkPage />);
    });
    const section = await screen.findByTestId('work-group-NEEDS_RECAPTURE');
    expect(section.className).toMatch(/bg-red-50\/50/);
  });

  it('tapping a section header collapses it (cards hidden) and tapping again expands it', async () => {
    await act(async () => {
      render(<MyWorkPage />);
    });
    await screen.findByText('Manual Rejected Outlet');
    const header = screen.getByRole('button', { name: /Needs re-capture/ });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Manual Rejected Outlet')).not.toBeVisible();
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Manual Rejected Outlet')).toBeVisible();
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
describe('MyWorkPage — RS is OPTIONAL (owner 2026-11-15) + Retry', () => {
  it('no saved device filter → NO redirect; loads ALL the exec\'s own work in ONE unfiltered drain, chip reads "All RS"', async () => {
    saved.value = null;
    const MANUAL_WAITING = row({ id: 'man-w', status: 'SUBMITTED', recceMode: 'MANUAL', hoReviewStatus: 'PENDING',
      site: { id: 'site-mw', code: 'CMW', name: 'Manual Waiting Outlet', town: null } });
    const APP_READY = row({ id: 'app-ok', status: 'APPROVED', recceMode: 'APP', hoReviewStatus: 'APPROVED', installStatus: null,
      site: { id: 'site-ok', code: 'COK', name: 'Ready Outlet In RS9', town: null } });
    apiGet.mockImplementation(() =>
      Promise.resolve({ success: true, data: { recces: [MANUAL_WAITING, APP_READY], total: 2, page: 1, limit: 200 } }));
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByText('Ready Outlet In RS9')).toBeInTheDocument();
    expect(screen.getByText('Manual Waiting Outlet')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    // ONE recce drain with no RS / beat / mode filter — the API vendor + submitter scopes it.
    const urls = apiGet.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^\/api\/recce\?/);
    expect(urls[0]).not.toMatch(/rsCode|beatNames|recceMode/);
    expect(screen.getByTestId('work-filter-chip')).toHaveTextContent('All RS');
    expect(screen.getByRole('link', { name: /Filter by RS/ })).toHaveAttribute('href', '/field/sites');
  });

  it('distance sort uses the outlet geotag ON the recce rows — no sites request (never drains the fleet)', async () => {
    saved.value = null;
    apiGet.mockImplementation(() => Promise.resolve({ success: true, data: { recces: [
      row({ id: 'a', status: 'SUBMITTED', recceMode: 'MANUAL', site: { id: 's-a', code: 'CA', name: 'Outlet A', town: null, lat: 19.0, lng: 72.8 } }),
    ], total: 1, page: 1, limit: 200 } }));
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByText('Outlet A')).toBeInTheDocument();
    expect(apiGet.mock.calls.some((c) => String(c[0]).includes('/api/sites'))).toBe(false);
  });

  it('with an RS saved: chip shows it; "Clear" drops the filter and reloads ALL work', async () => {
    await act(async () => {
      render(<MyWorkPage />);
    });
    const chip = await screen.findByTestId('work-filter-chip');
    expect(chip).toHaveTextContent('RS1');
    expect(apiGet.mock.calls.some((c) => String(c[0]).includes('rsCode=RS1'))).toBe(true);
    apiGet.mockClear();
    await act(async () => {
      screen.getByRole('button', { name: 'Clear RS filter' }).click();
    });
    expect(clearFilter).toHaveBeenCalled();
    expect(await screen.findByText('All RS')).toBeInTheDocument();
    const urls = apiGet.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(1);
    expect(urls[0]).not.toMatch(/rsCode/);
  });

  it('an RS-filtered empty result says so and offers to clear (not "No work yet")', async () => {
    apiGet.mockImplementation(() => Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } }));
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByText('No work in this RS')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all RS' })).toBeInTheDocument();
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

  it('a final reject at a PROVISIONAL (MAN-) outlet offers no manual-recce link (would duplicate the walk-in)', async () => {
    const provFinal = { ...APP_FINAL, id: 'r-prov', site: { id: 'site-prov', code: 'MAN-abc', name: 'Walk-in Shop', town: null } };
    apiGet.mockImplementation((url: string) => {
      const recces = url.includes('recceMode=MANUAL') ? [] : [provFinal];
      return Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } });
    });
    await act(async () => {
      render(<MyWorkPage />);
    });
    expect(await screen.findByText('Walk-in Shop')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Log a manual recce/ })).toBeNull();
    expect(screen.getByText(/awaiting its Outlet ID from Head Office/)).toBeInTheDocument();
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

// Tapping a ready-to-install outlet opens the SAME outlet sheet as "Recce to do" (details +
// Directions + "Start installation") instead of navigating; the sheet's button keeps the old routing.
describe('MyWorkPage — ready-to-install outlet opens the outlet sheet', () => {
  const ready = (id: string, site: Row) =>
    row({ id, status: 'APPROVED', recceMode: 'MANUAL', hoReviewStatus: 'APPROVED', installStatus: null, site });

  async function renderWith(recces: Row[]) {
    saved.value = null;
    apiGet.mockImplementation(() => Promise.resolve({ success: true, data: { recces, total: recces.length, page: 1, limit: 200 } }));
    await act(async () => {
      render(<MyWorkPage />);
    });
  }

  it('single recce: tap → sheet (no navigation); "Start installation" → /field/install/:recceId; Directions link', async () => {
    await renderWith([ready('r1', { id: 'site-1', code: 'C1', name: 'Ready One', town: 'Pune', lat: 18.5, lng: 73.8 })]);
    const card = await screen.findByTestId('install-outlet-site-1');
    // The card itself is no longer a link straight to capture.
    expect(screen.queryByRole('link', { name: /Start installation/ })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => card.click());
    expect(push).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Ready One');
    expect(dialog).toHaveTextContent('Pune');
    expect(dialog).toHaveTextContent('Ready to install');
    expect(screen.queryByRole('button', { name: /Start recce/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Directions/ })).toHaveAttribute(
      'href',
      'https://www.google.com/maps/dir/?api=1&destination=18.5,73.8',
    );

    act(() => screen.getByRole('button', { name: /Start installation/ }).click());
    expect(push).toHaveBeenCalledWith('/field/install/r1');
  });

  it('several recces at one outlet → "Start installation" goes to the picker (unchanged routing)', async () => {
    const site = { id: 'site-m', code: 'CM', name: 'Multi Outlet', town: null, lat: 18.5, lng: 73.8 };
    await renderWith([ready('ra', site), ready('rb', site)]);
    act(() => screen.getByTestId('install-outlet-site-m').click());
    // The sheet says a choice is coming; the button label stays "Start installation".
    expect(screen.getByRole('dialog')).toContainElement(screen.getByTestId('install-sheet-recce-count'));
    expect(screen.getByTestId('install-sheet-recce-count')).toHaveTextContent('2 recces ready');
    act(() => screen.getByRole('button', { name: /Start installation/ }).click());
    expect(push).toHaveBeenCalledWith('/field/install/select/site-m');
  });

  it('a single ready recce shows no "N recces ready" badge in the sheet', async () => {
    await renderWith([ready('r1', { id: 'site-1', code: 'C1', name: 'Ready One', town: 'Pune', lat: 18.5, lng: 73.8 })]);
    act(() => screen.getByTestId('install-outlet-site-1').click());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('install-sheet-recce-count')).toBeNull();
  });

  it('card: the outlet name is a heading (not wrapped in a button); the tappable button lives inside it and is described by the details line', async () => {
    await renderWith([ready('r1', { id: 'site-1', code: 'C1', name: 'Ready One', town: 'Pune', lat: 18.5, lng: 73.8 })]);
    const heading = await screen.findByRole('heading', { level: 3, name: 'Ready One' });
    const btn = screen.getByTestId('install-outlet-site-1');
    expect(btn.tagName).toBe('BUTTON');
    expect(heading).toContainElement(btn);
    expect(btn.querySelector('h1,h2,h3,h4,h5,h6')).toBeNull();
    expect(btn.closest('button')?.parentElement?.closest('button')).toBeNull(); // no nested buttons
    // Whole card stays tappable: the button's ::after stretches over the relative card.
    expect(btn.className).toMatch(/after:absolute/);
    expect(btn.className).toMatch(/after:inset-0/);
    expect(screen.getByTestId('install-outlet-card-site-1').className).toMatch(/\brelative\b/);
    const details = document.getElementById(btn.getAttribute('aria-describedby') ?? '');
    expect(details).toHaveTextContent('Pune');
  });

  it('no outlet geotag → Directions hidden, disabled "No location"; Escape closes the sheet', async () => {
    await renderWith([ready('r2', { id: 'site-2', code: 'MAN-xyz', name: 'Walk-in Ready', town: null })]);
    act(() => screen.getByTestId('install-outlet-site-2').click());
    expect(screen.queryByRole('link', { name: /Directions/ })).toBeNull();
    expect(screen.getByRole('button', { name: /No location/ })).toBeDisabled();
    // Provisional code shows as the shared pill (card + sheet), never the raw MAN- code.
    expect(screen.getAllByTestId('outlet-code-provisional').length).toBeGreaterThanOrEqual(2);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('awaiting-HO rows stay read-only (no sheet, no install action)', async () => {
    await renderWith([
      row({ id: 'w1', status: 'APPROVED', recceMode: 'APP', hoReviewStatus: 'PENDING',
        site: { id: 'site-w', code: 'CW', name: 'Waiting Outlet', town: null } }),
    ]);
    expect(await screen.findByText('Waiting Outlet')).toBeInTheDocument();
    expect(screen.queryByTestId('install-outlet-site-w')).toBeNull();
    expect(screen.queryByRole('button', { name: /Start installation/ })).toBeNull();
    expect(screen.getByText(/awaiting Head-Office approval before installation/)).toBeInTheDocument();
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
