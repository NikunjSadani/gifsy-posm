import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// ── Mocks ─────────────────────────────────────────────────────────────────────
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { apiGet, apiPost, uploadMedia, useGeoOpts } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  uploadMedia: vi.fn(),
  useGeoOpts: [] as unknown[],
}));
vi.mock('@/lib/api-client', () => ({
  api: { get: (u: string) => apiGet(u), post: (u: string, b: unknown) => apiPost(u, b) },
}));

// CameraCapture (getUserMedia) is not drivable in jsdom: two buttons hand the page two different
// photos — the rep's first shot and a retake — regardless of `disabled`, to model a slow upload race.
vi.mock('@/components/field/capture/CameraCapture', () => ({
  CameraCapture: ({ onChange }: { onChange: (f: File | null) => void }) => (
    <div>
      <button type="button" onClick={() => onChange(new File(['a'], 'first.jpg', { type: 'image/jpeg' }))}>
        shoot-first
      </button>
      <button type="button" onClick={() => onChange(null)}>
        clear-photo
      </button>
      <button type="button" onClick={() => onChange(new File(['b'], 'retake.jpg', { type: 'image/jpeg' }))}>
        shoot-retake
      </button>
    </div>
  ),
}));
vi.mock('@/components/field/recce-reference-thumb', () => ({ RecceReferenceThumb: () => <div /> }));
vi.mock('@/lib/field/media-upload', () => ({
  uploadMedia: (f: File, g: unknown) => uploadMedia(f, g),
  mediaViewUrl: (k: string) => `/api/media/${k}`,
}));
vi.mock('@/lib/field/capture-policy', () => ({ useFieldAcceptAccuracyM: () => 30 }));
vi.mock('@/lib/field/geo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/field/geo')>();
  return {
    ...actual,
    useGeo: (opts?: unknown) => {
      useGeoOpts.push(opts);
      return {
        coords: null,
        error: null,
        loading: false,
        capture: () => Promise.resolve({ lat: 1, lng: 2, accuracy: 10, capturedAt: '2026-01-01T00:00:00.000Z' }),
      };
    },
  };
});

import InstallPage from '../page';

const RECCE = {
  id: 'rec-1',
  status: 'APPROVED',
  hoReviewStatus: 'APPROVED',
  site: { id: 'site-1', code: 'S1', name: 'Outlet 1' },
  posms: [
    {
      id: 'rp1',
      slotNo: 1,
      posmType: { id: 'gsb', code: 'GSB', name: 'Glow Sign Board' },
      dimensions: null,
      photo: { key: 'before-key', viewPath: '/x', geo: null },
      markup: null,
    },
  ],
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  uploadMedia.mockReset();
  useGeoOpts.length = 0;
  apiGet.mockResolvedValue({ success: true, data: RECCE });
  apiPost.mockResolvedValue({ success: true, data: { id: 'inst-1', status: 'SUBMITTED' } });
});
afterEach(cleanup);

async function renderPage() {
  await act(async () => {
    render(<InstallPage params={Promise.resolve({ recceId: 'rec-1' })} />);
  });
  await screen.findByText(/Element 1: Glow Sign Board/);
}

describe('InstallPage — capture wiring', () => {
  it('pre-warms GPS with the tenant-capped accept threshold', async () => {
    await renderPage();
    expect(useGeoOpts.length).toBeGreaterThan(0);
    for (const o of useGeoOpts) expect(o).toEqual({ prewarm: true, acceptAccuracyM: 30 });
  });
});

describe('InstallPage — stale upload after a retake (generation token)', () => {
  it('a SLOW upload of the discarded first photo never overwrites the retake', async () => {
    const first = deferred<{ key: string; quality: null }>();
    const retake = deferred<{ key: string; quality: null }>();
    uploadMedia.mockImplementation((f: File) => (f.name === 'first.jpg' ? first.promise : retake.promise));

    await renderPage();
    fireEvent.click(screen.getByText('shoot-first'));
    await waitFor(() => expect(uploadMedia).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('shoot-retake'));
    await waitFor(() => expect(uploadMedia).toHaveBeenCalledTimes(2));

    // The retake finishes first, then the stale first upload lands late.
    await act(async () => {
      retake.resolve({ key: 'retake-key', quality: null });
    });
    await act(async () => {
      first.resolve({ key: 'first-key', quality: null });
    });

    const submit = screen.getByRole('button', { name: 'Submit installation' });
    await waitFor(() => expect(submit).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(submit);
    });
    expect(apiPost).toHaveBeenCalledTimes(1);
    const body = apiPost.mock.calls[0][1] as { posms: Array<{ photo: { key: string } }> };
    expect(body.posms[0].photo.key).toBe('retake-key');
  });

  it('clearing the photo mid-upload drops the stale result and stops the spinner', async () => {
    const first = deferred<{ key: string; quality: null }>();
    uploadMedia.mockImplementation(() => first.promise);

    await renderPage();
    fireEvent.click(screen.getByText('shoot-first'));
    await waitFor(() => expect(uploadMedia).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('clear-photo'));
    await act(async () => {
      first.resolve({ key: 'first-key', quality: null });
    });

    // The discarded photo's upload must not satisfy the element → submit stays disabled.
    expect(screen.getByRole('button', { name: 'Submit installation' })).toBeDisabled();
    expect(screen.queryByText(/Getting location/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Uploaded')).not.toBeInTheDocument();
  });
});
