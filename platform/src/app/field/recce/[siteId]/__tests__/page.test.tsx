import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

// ── Mocks ─────────────────────────────────────────────────────────────────────
const push = vi.fn();
const back = vi.fn();
const replace = vi.fn();

// Mutable so a test can drive the ?recceId path (explicit id) vs the for-site resolver path (none).
let recceIdValue: string | null = 'rec-1';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, back, replace }),
  // Resubmit is reached from "Recce to do" with ?recceId=… — mirror that here.
  useSearchParams: () => ({ get: (k: string) => (k === 'recceId' ? recceIdValue : null) }),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({
  api: { get: (url: string) => apiGet(url), post: vi.fn() },
}));

import ReccePage from '../page';

const SITE_ID = 'site-9';

// The original REJECTED recce the rep is re-capturing — one GSB posm at 4 × 2.5 ft.
const RECCE_DETAIL = {
  id: 'rec-1',
  status: 'REJECTED',
  hoReviewStatus: 'NONE',
  version: 1,
  site: { id: SITE_ID, code: 'S9', name: 'Outlet 9', town: 'Town', lat: null, lng: null },
  submittedBy: { id: 'u1', name: 'Rep' },
  capturedAt: null,
  receivedAt: '2026-01-01T00:00:00.000Z',
  rejectionReasonCode: 'BLURRY',
  rejectionReason: null,
  hoRejectionReasonCode: null,
  hoRejectionReason: null,
  posms: [
    {
      id: 'p1',
      slotNo: 1,
      posmType: { id: 'gsb', code: 'GSB', name: 'Glow Sign Board' },
      dimensions: { width: 4, height: 2.5, unit: 'ft' },
      photo: null,
      markup: null,
    },
  ],
};

beforeEach(() => {
  push.mockClear();
  recceIdValue = 'rec-1';
  apiGet.mockReset();
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/posm-types')) {
      return Promise.resolve({
        success: true,
        data: [
          { id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isActive: true },
          { id: 'poster', code: 'PST', name: 'Poster', isActive: true },
        ],
      });
    }
    if (url.startsWith('/api/sites/')) {
      return Promise.resolve({ success: true, data: { gsbAllowed: true } });
    }
    // The for-site resolver must be matched BEFORE the generic by-id branch (both start with
    // `/api/recce/`). Default: no rejected recce to resolve (the ?recceId path owns these tests).
    if (url.startsWith('/api/recce/for-site/')) {
      return Promise.resolve({ success: true, data: { recce: null } });
    }
    if (url.startsWith('/api/recce/')) {
      return Promise.resolve({ success: true, data: RECCE_DETAIL });
    }
    return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
  });
});

afterEach(cleanup);

describe('ReccePage — resubmit of a REJECTED recce', () => {
  it('pre-fills one EDITABLE card per original posm and fixes the count (no add)', async () => {
    // `use(params)` suspends until the params promise resolves — flush that inside act so the
    // inner page (and its load effects) mount before we query.
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    // Resolves to resubmit mode.
    expect(await screen.findByText('Re-capture recce')).toBeInTheDocument();

    // Exactly one card, PRE-FILLED (not locked) from the original posm's type + dimensions — the
    // element picker + W×H inputs are editable and seeded.
    const selects = await screen.findAllByRole('combobox');
    expect(selects).toHaveLength(1);
    expect((selects[0] as HTMLSelectElement).value).toBe('gsb');
    expect((screen.getByPlaceholderText('Width') as HTMLInputElement).value).toBe('4');
    expect((screen.getByPlaceholderText('Height') as HTMLInputElement).value).toBe('2.5');

    // No locked read-only presentation, and the COUNT is fixed on resubmit (no "Add second Element").
    expect(screen.queryByTestId('posm-type-locked-1')).toBeNull();
    expect(screen.queryByText('Add second Element')).toBeNull();
  });
});

describe('ReccePage — for-site resolver (no ?recceId)', () => {
  it('resolves the rejected recce to resubmit even when a NEWER non-rejected recce exists', async () => {
    recceIdValue = null; // reached via "Start recce" (no explicit id) → precedence falls to the resolver

    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) {
        return Promise.resolve({
          success: true,
          data: [{ id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isActive: true }],
        });
      }
      if (url.startsWith('/api/sites/')) {
        return Promise.resolve({ success: true, data: { gsbAllowed: true } });
      }
      // The resolver returns the REJECTED recce this user may resubmit for the site.
      if (url.startsWith('/api/recce/for-site/')) {
        return Promise.resolve({ success: true, data: { recce: RECCE_DETAIL } });
      }
      // The flat list carries a NEWER, non-rejected (SUBMITTED) recce for the same site — a plain
      // newest-wins lookup would resolve THIS and wrongly block. The resolver must win instead.
      return Promise.resolve({
        success: true,
        data: {
          recces: [
            { id: 'rec-2', status: 'SUBMITTED', recceMode: 'APP', site: { id: SITE_ID, code: 'S9', name: 'Outlet 9', town: 'Town' } },
          ],
          total: 1,
          page: 1,
          limit: 200,
        },
      });
    });

    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    // Resubmit (not blocked) — the resolver's rejected recce won over the newer submitted one.
    expect(await screen.findByText('Re-capture recce')).toBeInTheDocument();
    expect((await screen.findByRole('combobox') as HTMLSelectElement).value).toBe('gsb'); // pre-filled, editable
    expect(screen.queryByText(/already has a/i)).toBeNull(); // not the blocked state
  });
});

describe('ReccePage — D6: an ASM rejection is final for the APP flow', () => {
  const posmTypes = { success: true, data: [{ id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isActive: true }] };

  it('for-site asmRejectedFinal → "App recce rejected by ASM (final)", NO app capture/submit, manual path kept', async () => {
    recceIdValue = null;
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: true, name: 'Outlet 9', code: 'S9' } });
      if (url.startsWith('/api/recce/for-site/')) return Promise.resolve({ success: true, data: { recce: null, asmRejectedFinal: true } });
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });

    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    expect(await screen.findByTestId('asm-rejected-final')).toHaveTextContent('App recce rejected by ASM (final)');
    // D6 is APP-only: the manual-recce path stays available.
    expect(screen.getByTestId('final-manual-recce')).toHaveTextContent('Log a manual recce instead');
    // …and carries the outlet code so the manual form prefills + attaches without retyping.
    fireEvent.click(screen.getByTestId('final-manual-recce'));
    expect(push).toHaveBeenLastCalledWith('/field/manual?outletId=S9');
    expect(screen.queryByRole('combobox')).toBeNull(); // no element capture
    expect(screen.queryByRole('button', { name: /submit recce/i })).toBeNull();
    expect(screen.queryByText('Re-capture recce')).toBeNull();
    expect(screen.queryByText('Add second Element')).toBeNull();
  });

  it('a PROVISIONAL (MAN-) outlet: no "Log a manual recce" (would mint a duplicate walk-in) — explains instead', async () => {
    recceIdValue = null;
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: false, name: 'Walk-in', code: 'MAN-abc' } });
      if (url.startsWith('/api/recce/for-site/')) return Promise.resolve({ success: true, data: { recce: null, asmRejectedFinal: true } });
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });
    expect(await screen.findByTestId('final-manual-recce-provisional')).toHaveTextContent(/awaiting its Outlet ID/);
    expect(screen.queryByTestId('final-manual-recce')).toBeNull();
  });

  it('?recceId of an ASM-rejected recce (asmRejectedFinal) → final, with the ASM reason, no re-capture', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: true } });
      if (url.startsWith('/api/recce/')) return Promise.resolve({ success: true, data: { ...RECCE_DETAIL, asmRejectedFinal: true } });
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });

    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    const banner = await screen.findByTestId('asm-rejected-final');
    expect(banner).toHaveTextContent('App recce rejected by ASM (final)');
    expect(banner).toHaveTextContent('Photo was blurry');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('Re-capture recce')).toBeNull();
  });

  it('an HO-rejected recce (asmRejectedFinal false) keeps the normal re-capture flow', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: true } });
      if (url.startsWith('/api/recce/')) {
        return Promise.resolve({
          success: true,
          data: { ...RECCE_DETAIL, hoReviewStatus: 'REJECTED', hoRejectionReasonCode: 'WRONG_POSM', asmRejectedFinal: false },
        });
      }
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });

    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    expect(await screen.findByText('Re-capture recce')).toBeInTheDocument();
    expect(screen.queryByTestId('asm-rejected-final')).toBeNull();
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
  });
});

describe('ReccePage — for-site: decide by the RECCE, not the site flag', () => {
  const posmTypes = { success: true, data: [{ id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isActive: true }] };
  const mockForSite = (data: unknown) => {
    recceIdValue = null;
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: true, name: 'Outlet 9', code: 'S9' } });
      if (url.startsWith('/api/recce/for-site/')) return Promise.resolve({ success: true, data });
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });
  };

  it('a re-capturable HO-rejected MANUAL recce + app flow closed → normal resubmit, badge as context only', async () => {
    mockForSite({
      recce: { ...RECCE_DETAIL, hoReviewStatus: 'REJECTED', hoRejectionReasonCode: 'WRONG_POSM', asmRejectedFinal: false },
      asmRejectedFinal: true,
    });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    expect(await screen.findByText('Re-capture recce')).toBeInTheDocument();
    expect(await screen.findByRole('combobox')).toBeInTheDocument(); // capture form is live
    expect(screen.getByTestId('app-flow-closed-badge')).toHaveTextContent('App recce rejected by ASM (final)');
    expect(screen.queryByTestId('asm-rejected-final')).toBeNull(); // NOT the terminal state
    expect(screen.queryByTestId('final-manual-recce')).toBeNull();
  });

  it('the returned recce is itself ASM-final + site flag → final state with the manual path', async () => {
    mockForSite({ recce: { ...RECCE_DETAIL, asmRejectedFinal: true }, asmRejectedFinal: true });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });

    expect(await screen.findByTestId('asm-rejected-final')).toHaveTextContent('App recce rejected by ASM (final)');
    expect(screen.getByTestId('final-manual-recce')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByTestId('app-flow-closed-badge')).toBeNull();
  });
});

describe('ReccePage — final screen details', () => {
  const posmTypes = { success: true, data: [{ id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isActive: true }] };
  const mockForSite = (data: unknown) => {
    recceIdValue = null;
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/posm-types')) return Promise.resolve(posmTypes);
      if (url.startsWith('/api/sites/')) return Promise.resolve({ success: true, data: { gsbAllowed: true, name: 'Outlet 9', code: 'S9' } });
      if (url.startsWith('/api/recce/for-site/')) return Promise.resolve({ success: true, data });
      return Promise.resolve({ success: true, data: { recces: [], total: 0, page: 1, limit: 200 } });
    });
  };

  it('heading "App recce closed" + the asmRejection reason (code label)', async () => {
    mockForSite({ recce: null, asmRejectedFinal: true, asmRejection: { reasonCode: 'WRONG_SITE', reason: null, rejectedAt: null } });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });
    expect(await screen.findByText('App recce closed')).toBeInTheDocument();
    expect(await screen.findByTestId('asm-final-reason')).toHaveTextContent('Wrong outlet');
    const back = screen.getByRole('button', { name: 'Back to Recce to do' });
    expect(back).toHaveAttribute('type', 'button');
    expect(back.className).toContain('min-h-[44px]');
  });

  it('shows free-text-only reasons too (no code)', async () => {
    mockForSite({ recce: null, asmRejectedFinal: true, asmRejection: { reasonCode: null, reason: 'Shop shut permanently' } });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });
    expect(await screen.findByTestId('asm-final-reason')).toHaveTextContent('Shop shut permanently');
  });

  it('shows BOTH the code label and the free-text note', async () => {
    mockForSite({ recce: null, asmRejectedFinal: true, asmRejection: { reasonCode: 'WRONG_SITE', reason: 'Board is on the neighbouring shop' } });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });
    expect(await screen.findByTestId('asm-final-reason')).toHaveTextContent(
      'Reason: Wrong outlet — Board is on the neighbouring shop',
    );
  });

  it('no asmRejection (older payload) → no reason line, still final', async () => {
    mockForSite({ recce: null, asmRejectedFinal: true });
    await act(async () => {
      render(<ReccePage params={Promise.resolve({ siteId: SITE_ID })} />);
    });
    expect(await screen.findByTestId('asm-rejected-final')).toBeInTheDocument();
    expect(screen.queryByTestId('asm-final-reason')).toBeNull();
  });
});
