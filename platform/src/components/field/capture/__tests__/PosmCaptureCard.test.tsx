import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { PosmCaptureCard, type PosmTypeOption, type PosmCaptureState } from '../PosmCaptureCard';
import { uploadMedia } from '@/lib/field/media-upload';

// ── Child-component + IO mocks ───────────────────────────────────────────────
// The real CameraCapture (getUserMedia) and ElementBoxPlacer (pointer/canvas) are not
// drivable in jsdom, so we stub them with tiny buttons that invoke the same callbacks the
// real components do: CameraCapture → onChange(file), ElementBoxPlacer → onSave(markup)/onRetake().
// This lets us exercise the new single-flow (shoot → placer auto-opens → Done) deterministically.
// The mock reflects `disabled` on its shutter so the DIMENSION camera-gating is assertable.
vi.mock('../CameraCapture', () => ({
  CameraCapture: ({
    onChange,
    disabled,
  }: {
    value: File | null;
    onChange: (f: File | null) => void;
    disabled?: boolean;
  }) => (
    <div data-testid="camera-capture">
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChange(new File(['x'], 'posm.jpg', { type: 'image/jpeg' }))}
      >
        mock-take-photo
      </button>
    </div>
  ),
}));

vi.mock('../ElementBoxPlacer', () => ({
  ElementBoxPlacer: ({
    onSave,
    onRetake,
    square,
    width,
    height,
  }: {
    onSave: (m: unknown) => void;
    onRetake?: () => void;
    square?: boolean;
    width?: number;
    height?: number;
  }) => (
    // Expose the mode the card passed down so tests can assert UNIT → square box vs DIMENSION → W×H box.
    <div data-testid="box-placer" data-square={square ? 'true' : 'false'} data-dims={`${width}x${height}`}>
      <button
        type="button"
        onClick={() => onSave({ version: 1, shapes: [{ type: 'rect', x: 0.1, y: 0.1, w: 0.3, h: 0.3 }] })}
      >
        mock-save-box
      </button>
      {onRetake && (
        <button type="button" onClick={onRetake}>
          mock-placer-retake
        </button>
      )}
    </div>
  ),
}));

// Records the options each useGeo() call received, so the pre-warm wiring is assertable.
const { useGeoOpts } = vi.hoisted(() => ({ useGeoOpts: [] as unknown[] }));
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
        capture: vi.fn().mockResolvedValue({ lat: 12.34, lng: 56.78, accuracy: 5, capturedAt: '2026-01-01T00:00:00Z' }),
      };
    },
  };
});

// The tenant's field capture policy → a 30 m instant-accept threshold (shared hook, one fetch).
vi.mock('@/lib/field/capture-policy', () => ({ useFieldAcceptAccuracyM: () => 30 }));

vi.mock('@/lib/field/media-upload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/field/media-upload')>();
  return {
    ...actual,
    uploadMedia: vi.fn().mockResolvedValue({ key: 'media-key', quality: null }),
  };
});

// jsdom does not implement object-URL creation; the card uses it for the photo preview.
beforeAll(() => {
  if (!('createObjectURL' in URL)) {
    Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(), configurable: true, writable: true });
  }
  if (!('revokeObjectURL' in URL)) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true });
  }
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-photo');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterAll(() => {
  vi.restoreAllMocks();
});
afterEach(cleanup);

const TYPES: PosmTypeOption[] = [
  { id: 'poster', code: 'PST', name: 'Poster', isGsb: false, measurement: 'DIMENSION', maxAreaSqFt: null },
  { id: 'gsb', code: 'GSB', name: 'Glow Sign Board', isGsb: true, measurement: 'DIMENSION', maxAreaSqFt: null },
  { id: 'sticker', code: 'STK', name: 'Counter Unit', isGsb: false, measurement: 'UNIT', maxAreaSqFt: null },
  { id: 'capped', code: 'CAP', name: 'Capped Board', isGsb: false, measurement: 'DIMENSION', maxAreaSqFt: 10 },
];

/** The latest reported state (onChange fires on every readiness change). */
function latest(onChange: ReturnType<typeof vi.fn>): PosmCaptureState {
  return onChange.mock.calls[onChange.mock.calls.length - 1][0] as PosmCaptureState;
}
/** The most recent reported state whose line is ready (non-null), or undefined. */
function lastReadyLine(onChange: ReturnType<typeof vi.fn>) {
  const states = onChange.mock.calls.map((c) => c[0] as PosmCaptureState);
  return [...states].reverse().find((s) => s.line)?.line;
}

describe('PosmCaptureCard — GPS pre-warm wiring', () => {
  it('asks useGeo to pre-warm the shared watch, capped at the tenant accept threshold', () => {
    useGeoOpts.length = 0;
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={vi.fn()} />);
    expect(useGeoOpts.length).toBeGreaterThan(0);
    for (const o of useGeoOpts) expect(o).toEqual({ prewarm: true, acceptAccuracyM: 30 });
  });
});

describe('PosmCaptureCard — create (editable) mode', () => {
  it('renders an interactive Element-type select and editable dimension inputs', () => {
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={vi.fn()} />);
    // Editable element picker + two editable number inputs.
    expect(screen.getByRole('combobox')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Width')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Height')).toBeInTheDocument();
    // No locked read-only presentations.
    expect(screen.queryByTestId('posm-type-locked-1')).toBeNull();
    expect(screen.queryByTestId('posm-width-locked-1')).toBeNull();
  });
});

describe('PosmCaptureCard — resubmit (pre-filled, editable) mode', () => {
  it('pre-fills the Element type + dimensions from the original but leaves them EDITABLE', () => {
    render(
      <PosmCaptureCard
        slot={1}
        posmTypes={TYPES}
        onChange={vi.fn()}
        initialPosmTypeId="gsb"
        initialWidth={4}
        initialHeight={2.5}
      />,
    );

    // The editable controls are present and seeded from the original submission — the rep can change
    // them (no read-only lock any more).
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('gsb');
    expect((screen.getByPlaceholderText('Width') as HTMLInputElement).value).toBe('4');
    expect((screen.getByPlaceholderText('Height') as HTMLInputElement).value).toBe('2.5');
    // No locked read-only presentation remains.
    expect(screen.queryByTestId('posm-type-locked-1')).toBeNull();
  });
});

describe('PosmCaptureCard — single-flow capture (shoot → placer → Done)', () => {
  it('DIMENSION: the shutter is disabled until a valid W×H is entered (with a hint)', async () => {
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={vi.fn()} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'poster' } });

    // No dims yet → the shutter is disabled and a one-line hint explains why.
    expect(screen.getByText('mock-take-photo')).toBeDisabled();
    expect(screen.getByText(/Enter the Width × Height above first/i)).toBeInTheDocument();
    // Nothing captured, so the placer is NOT open.
    expect(screen.queryByTestId('box-placer')).toBeNull();

    // Enter a valid W×H → the shutter enables and the hint disappears.
    fireEvent.change(screen.getByPlaceholderText('Width'), { target: { value: '4' } });
    fireEvent.change(screen.getByPlaceholderText('Height'), { target: { value: '2' } });
    await waitFor(() => expect(screen.getByText('mock-take-photo')).not.toBeDisabled());
    expect(screen.queryByText(/Enter the Width × Height above first/i)).toBeNull();
  });

  it('DIMENSION: a shot AUTO-OPENS the placer (W×H-shaped, no "Place Element box" button) and Done makes the line ready', async () => {
    const onChange = vi.fn();
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={onChange} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'poster' } });
    fireEvent.change(screen.getByPlaceholderText('Width'), { target: { value: '4' } });
    fireEvent.change(screen.getByPlaceholderText('Height'), { target: { value: '2' } });

    // Shoot → the box placer opens INSTANTLY, pre-shaped from the W×H. There is no separate
    // "Place Element box" button / preview-then-open step.
    fireEvent.click(screen.getByText('mock-take-photo'));
    const placer = await screen.findByTestId('box-placer');
    expect(placer).toHaveAttribute('data-square', 'false');
    expect(placer).toHaveAttribute('data-dims', '4x2');
    expect(screen.queryByText('Place Element box')).toBeNull();
    // While the placer owns the screen, the camera zone is gone.
    expect(screen.queryByTestId('camera-capture')).toBeNull();

    // ONE Done → the box is saved; once the (mocked) upload settles the line is ready.
    fireEvent.click(screen.getByText('mock-save-box'));
    await waitFor(() => {
      const line = lastReadyLine(onChange);
      expect(line).toBeTruthy();
      expect(line!.dimensions).toEqual({ width: 4, height: 2, unit: 'ft' });
    });

    // Placed state: the photo with the box drawn over it + Retake / Edit box / Clear, shown once.
    expect(screen.getByAltText('Captured photo with the Element box')).toBeInTheDocument();
    expect(screen.queryByTestId('box-placer')).toBeNull();
    expect(screen.queryByTestId('camera-capture')).toBeNull();
    expect(screen.getByRole('button', { name: /retake/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /edit box/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /clear element box/i })).toBeInTheDocument();
  });

  it('UNIT: no W×H, the shutter is always enabled, the placer is a SQUARE box, and dimensions are null', async () => {
    const onChange = vi.fn();
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={onChange} />);

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'sticker' } });
    // The Dimension (in Ft.) input disappears entirely; no gating hint, shutter enabled.
    expect(screen.queryByPlaceholderText('Width')).toBeNull();
    expect(screen.queryByPlaceholderText('Height')).toBeNull();
    expect(screen.queryByText('Dimension (in Ft.)')).toBeNull();
    expect(screen.getByText('mock-take-photo')).not.toBeDisabled();
    expect(screen.queryByText(/Enter the Width × Height above first/i)).toBeNull();

    // Shoot → the placer opens with a SQUARE box.
    fireEvent.click(screen.getByText('mock-take-photo'));
    const placer = await screen.findByTestId('box-placer');
    expect(placer).toHaveAttribute('data-square', 'true');

    // Done → the ready line carries null dimensions (UNIT elements send no W×H).
    fireEvent.click(screen.getByText('mock-save-box'));
    await waitFor(() => {
      const line = lastReadyLine(onChange);
      expect(line).toBeTruthy();
      expect(line!.dimensions).toBeNull();
      expect(line!.posmTypeId).toBe('sticker');
    });
  });

  it('Retake on the placed box clears the photo + box and returns to the camera zone', async () => {
    render(
      <PosmCaptureCard
        slot={1}
        posmTypes={TYPES}
        onChange={vi.fn()}
        initialPosmTypeId="gsb"
        initialWidth={4}
        initialHeight={2}
      />,
    );

    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await screen.findByAltText('Captured photo with the Element box');

    fireEvent.click(screen.getByRole('button', { name: /retake/i }));
    await waitFor(() => expect(screen.getByTestId('camera-capture')).toBeInTheDocument());
    expect(screen.queryByAltText('Captured photo with the Element box')).toBeNull();
  });

  it('Retake inside the placer discards the just-shot photo and re-opens the camera zone', async () => {
    render(
      <PosmCaptureCard
        slot={1}
        posmTypes={TYPES}
        onChange={vi.fn()}
        initialPosmTypeId="gsb"
        initialWidth={4}
        initialHeight={2}
      />,
    );

    fireEvent.click(screen.getByText('mock-take-photo'));
    await screen.findByTestId('box-placer');

    // The placer exposes a Retake (because the card passed onRetake) — it closes the placer and
    // brings the camera zone back for a fresh shot.
    fireEvent.click(screen.getByText('mock-placer-retake'));
    await waitFor(() => {
      expect(screen.queryByTestId('box-placer')).toBeNull();
      expect(screen.getByTestId('camera-capture')).toBeInTheDocument();
    });
  });

  it('Clear drops the box (keeping the photo) into a recovery prompt, which can re-place the box', async () => {
    const onChange = vi.fn();
    render(
      <PosmCaptureCard
        slot={1}
        posmTypes={TYPES}
        onChange={onChange}
        initialPosmTypeId="gsb"
        initialWidth={4}
        initialHeight={2}
      />,
    );

    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await screen.findByAltText('Captured photo with the Element box');
    await waitFor(() => expect(lastReadyLine(onChange)).toBeTruthy());

    // Clear → box gone, photo kept, recovery prompt shown, line no longer ready.
    fireEvent.click(screen.getByRole('button', { name: /clear element box/i }));
    await waitFor(() => {
      expect(screen.getByText(/The Element box is required/i)).toBeInTheDocument();
      expect(latest(onChange).line).toBeNull();
    });

    // "Place box" re-opens the placer (still W×H-shaped); a new Done re-arms the line.
    fireEvent.click(screen.getByRole('button', { name: /place box/i }));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await waitFor(() => expect(lastReadyLine(onChange)).toBeTruthy());
  });
});

describe('PosmCaptureCard — max-area cap', () => {
  it('over-max W×H shows an inline error and BLOCKS the line (even with a placed box) until within the cap', async () => {
    const onChange = vi.fn();
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={onChange} />);

    // Capped element: maxAreaSqFt = 10. 4 × 4 = 16 sq ft → over the cap.
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'capped' } });
    fireEvent.change(screen.getByPlaceholderText('Width'), { target: { value: '4' } });
    fireEvent.change(screen.getByPlaceholderText('Height'), { target: { value: '4' } });

    const err = await screen.findByTestId('posm-overmax-1');
    expect(err).toHaveTextContent('10 sq ft');

    // Dims are still "valid" (positive), so the shutter is enabled and a box can be placed — but the
    // line stays blocked by the cap.
    expect(screen.getByText('mock-take-photo')).not.toBeDisabled();
    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await waitFor(() => expect(latest(onChange).line).toBeNull());

    // Reduce to within the cap (4 × 2 = 8 ≤ 10). The W×H change clears the stale-aspect box, so the
    // error clears immediately but the line is NOT ready until the box is re-placed.
    fireEvent.change(screen.getByPlaceholderText('Height'), { target: { value: '2' } });
    await waitFor(() => expect(screen.queryByTestId('posm-overmax-1')).toBeNull());
    expect(latest(onChange).line).toBeNull(); // box was dropped by the W×H change
    // Re-place the box (now within-cap) → the line becomes ready at the new dimensions.
    fireEvent.click(screen.getByRole('button', { name: /place box/i }));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await waitFor(() => {
      const line = lastReadyLine(onChange);
      expect(line).toBeTruthy();
      expect(line!.dimensions).toEqual({ width: 4, height: 2, unit: 'ft' });
    });
  });
});

describe('PosmCaptureCard — audit-fix coverage (W×H reset, gated re-place, stale-upload guard)', () => {
  it('editing W×H after a box is placed drops the stale box and blocks the line until re-placed', async () => {
    const onChange = vi.fn();
    render(
      <PosmCaptureCard slot={1} posmTypes={TYPES} onChange={onChange} initialPosmTypeId="poster" initialWidth={4} initialHeight={2} />,
    );
    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await waitFor(() => expect(lastReadyLine(onChange)).toBeTruthy());

    // Change Width → the placed box's aspect is now stale, so it is dropped (recovery), line blocked.
    fireEvent.change(screen.getByPlaceholderText('Width'), { target: { value: '8' } });
    await waitFor(() => {
      expect(screen.queryByAltText('Captured photo with the Element box')).toBeNull();
      expect(screen.getByText(/The Element box is required/i)).toBeInTheDocument();
      expect(latest(onChange).line).toBeNull();
    });
  });

  it('switching UNIT→DIMENSION after capture requires a W×H before the box can be re-placed (no silent no-op)', async () => {
    render(<PosmCaptureCard slot={1} posmTypes={TYPES} onChange={vi.fn()} />);
    // UNIT: shoot + place a square box.
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'sticker' } });
    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await screen.findByAltText('Captured photo with the Element box');

    // Switch to a DIMENSION element → the type change clears the box; with no W×H yet the re-place is
    // GATED: the prompt asks for W×H and "Place box" is DISABLED (not an enabled button that no-ops).
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'poster' } });
    await waitFor(() => {
      expect(screen.getByText(/Enter the Width × Height above to place the required box/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /place box/i })).toBeDisabled();
    });
    // Entering a valid W×H enables the re-place.
    fireEvent.change(screen.getByPlaceholderText('Width'), { target: { value: '3' } });
    fireEvent.change(screen.getByPlaceholderText('Height'), { target: { value: '3' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /place box/i })).not.toBeDisabled());
  });

  it('a slow upload from a RETAKEN photo cannot bind its stale media key onto the new photo', async () => {
    const onChange = vi.fn();
    const uploadMock = vi.mocked(uploadMedia);
    let resolveA!: (v: Awaited<ReturnType<typeof uploadMedia>>) => void;
    uploadMock
      .mockImplementationOnce(() => new Promise((res) => { resolveA = res; })) // photo A — held open
      .mockResolvedValueOnce({ key: 'key-B', quality: undefined }); // photo B — resolves promptly

    render(
      <PosmCaptureCard slot={1} posmTypes={TYPES} onChange={onChange} initialPosmTypeId="poster" initialWidth={4} initialHeight={2} />,
    );
    // Shoot A (its upload is held), Retake, then shoot B (upload resolves) and place its box.
    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-placer-retake'));
    await screen.findByTestId('camera-capture');
    fireEvent.click(screen.getByText('mock-take-photo'));
    fireEvent.click(await screen.findByText('mock-save-box'));
    await waitFor(() => expect(lastReadyLine(onChange)?.photo.key).toBe('key-B'));

    // The STALE A upload finally resolves — the sequence guard must DROP it (not overwrite B's key).
    resolveA({ key: 'key-A-STALE', quality: undefined });
    await new Promise((r) => setTimeout(r, 0));
    expect(lastReadyLine(onChange)?.photo.key).toBe('key-B');
  });
});
