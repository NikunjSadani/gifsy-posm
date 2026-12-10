'use client';

/**
 * PosmCaptureCard — captures ONE recce POSM line: pick a POSM type, enter physical dimensions,
 * take a photo (native camera), auto-attach a GPS fix, and upload the photo to get its media
 * key. It manages the geo + upload lifecycle and reports its state upward via `onChange`.
 *
 * The assembled `line` is non-null ONLY when the line is fully ready: a POSM type is chosen, the
 * element's measurement is satisfied (a positive, within-cap W×H for a DIMENSION element; nothing
 * to enter for a UNIT element), a photo has been uploaded WITH a geo fix, and the on-photo Element
 * box has been placed — exactly the shape one `posms[]` entry of the recce POST body needs
 * (`{ posmTypeId, dimensions:{width,height,unit}|null, photo:{key, geo}, markup }`).
 *
 * Measurement drives capture: a DIMENSION element asks for Width × Height (feet) and seeds a
 * W×H-shaped Element box; a UNIT element hides the dimension input, sends `dimensions: null`, and
 * seeds a SQUARE box. A DIMENSION element may also carry `maxAreaSqFt` — a footprint cap that
 * blocks the line (with an inline error) when width × height exceeds it (the backend hard-rejects
 * too; this is the live client guard).
 */

import { useEffect, useRef, useState } from 'react';
import { Trash2, MapPin, Loader2, AlertCircle, CheckCircle2, TriangleAlert, RefreshCw, PenSquare, X, ChevronRight } from 'lucide-react';
import { CameraCapture } from './CameraCapture';
import { ElementBoxPlacer } from './ElementBoxPlacer';
import { MarkupOverlay } from '@/components/ui/markup-overlay';
import { useGeo, formatFix, type GeoFix } from '@/lib/field/geo';
import { useFieldAcceptAccuracyM } from '@/lib/field/capture-policy';
import { uploadMedia, type MediaQuality } from '@/lib/field/media-upload';
import type { RecceMarkup } from '@/lib/markup';

export interface PosmTypeOption {
  id: string;
  code: string;
  name: string;
  isActive?: boolean;
  /**
   * Whether this element is a GSB (gated per-outlet). Authoritative backend flag — replaces the
   * old brittle `code === 'GSB'` match used by {@link gatePosmTypesByGsb}.
   */
  isGsb: boolean;
  /**
   * How the element is measured. DIMENSION → capture Width × Height (feet) + a W×H-shaped box;
   * UNIT → no dimensions (sent as null) + a square box.
   */
  measurement: 'DIMENSION' | 'UNIT';
  /**
   * Maximum footprint area in square feet for a DIMENSION element; null = uncapped. When set, a
   * captured width × height greater than this blocks the line.
   */
  maxAreaSqFt: number | null;
}

/** One fully-captured recce POSM line — matches a `posms[]` entry of the recce POST body. */
export interface CapturedReccePosm {
  posmTypeId: string;
  /** W×H in feet for a DIMENSION element; null for a UNIT element (no dimensions captured). */
  dimensions: { width: number; height: number; unit: string } | null;
  photo: { key: string; geo: GeoFix };
  /** On-photo annotation marking WHERE the Element goes — REQUIRED (marking is compulsory). */
  markup: RecceMarkup;
}

/** The card's reported state — the parent uses this to gate the submit button. */
export interface PosmCaptureState {
  /** True once the user has touched any field (used to warn about incomplete lines). */
  started: boolean;
  /** Non-null only when the line is fully ready to submit. */
  line: CapturedReccePosm | null;
  /** A current blocking issue (geo/upload), for the parent to reflect if needed. */
  error?: string;
}

// Recce dimensions are captured in feet (the only unit the field uses); no in-form unit picker.
const DIMENSION_UNIT = 'ft';

/**
 * Compose a plain-language advisory sentence from the set quality flags, or `null` when the
 * photo looks fine. Advisory only — this never blocks submit.
 */
function qualityWarning(quality: MediaQuality | null): string | null {
  if (!quality) return null;
  const parts: string[] = [];
  if (quality.blank) parts.push('This photo looks blank — no Element is visible');
  if (quality.blur) parts.push('This photo looks blurry');
  if (quality.lowLight) parts.push('This photo looks too dark');
  if (quality.overexposed) parts.push('This photo looks too bright');
  if (parts.length === 0) return null;
  return `${parts.join(', ')} — retake for a clearer shot.`;
}

interface PosmCaptureCardProps {
  /** 1-based slot number, for the card heading. */
  slot: number;
  posmTypes: PosmTypeOption[];
  onChange: (state: PosmCaptureState) => void;
  onRemove?: () => void;
  /** Accordion: render a compact one-line summary instead of the full form (state is kept). */
  collapsed?: boolean;
  /** Tapping a collapsed card asks the parent to expand it. */
  onExpand?: () => void;
  /** Pre-fill the Element type (used on resubmit — the original recce's POSM type). */
  initialPosmTypeId?: string;
  /** Pre-fill the width (feet), from the original recce on resubmit. */
  initialWidth?: number;
  /**
   * Pre-fill the height (feet), from the original recce on resubmit. On resubmit the element type +
   * dimensions are PRE-FILLED (via initialPosmTypeId/Width/Height) but remain EDITABLE — the rep may
   * fix what the reviewer flagged; the server re-validates the edited values.
   */
  initialHeight?: number;
}

export function PosmCaptureCard({
  slot,
  posmTypes,
  onChange,
  onRemove,
  collapsed,
  onExpand,
  initialPosmTypeId,
  initialWidth,
  initialHeight,
}: PosmCaptureCardProps) {
  // Pre-warm the shared GPS watch while this capture screen is open (when location permission is
  // already granted), so a fix is usually in hand by the time the rep taps the camera — one shared
  // watch for all cards. The instant-accept threshold is capped at the tenant's GPS-accuracy cap
  // (fetched once per session for all cards; 20 m while loading / on failure).
  const acceptAccuracyM = useFieldAcceptAccuracyM();
  const geo = useGeo({ prewarm: true, acceptAccuracyM });

  const [posmTypeId, setPosmTypeId] = useState(initialPosmTypeId ?? '');
  const [width, setWidth] = useState(initialWidth != null ? String(initialWidth) : '');
  const [height, setHeight] = useState(initialHeight != null ? String(initialHeight) : '');
  const unit = DIMENSION_UNIT;

  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploaded, setUploaded] = useState<{ key: string; geo: GeoFix } | null>(null);
  const [quality, setQuality] = useState<MediaQuality | null>(null);
  const [error, setError] = useState<string | null>(null);

  // On-photo POSM-area annotation (COMPULSORY). Cleared whenever the photo changes. The box placer
  // auto-opens over the just-captured photo, so there is no separate "place the box" step.
  const [markup, setMarkup] = useState<RecceMarkup | null>(null);
  const [markupOpen, setMarkupOpen] = useState(false);
  const [markupUrl, setMarkupUrl] = useState<string | null>(null);
  // When true, the CameraCapture jumps straight back into the live camera (after Retake). Reset to
  // false the moment CameraCapture consumes it, so it fires exactly once per Retake.
  const [cameraAutoOpen, setCameraAutoOpen] = useState(false);

  // A persistent object-URL of the captured photo, so once the Element box is placed we can show
  // the box drawn OVER the photo (not just a text chip). Tracks `file`; revoked on change/unmount.
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  // Photo cleared → drop the URL (adjusted during render, guarded so it converges).
  if (!file && photoUrl !== null) setPhotoUrl(null);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    // The object URL is an external resource that must be created and revoked by the SAME effect
    // (a render-time/useMemo URL would be revoked by StrictMode's simulated unmount and never
    // recreated), so publishing it to state from here is the correct pattern.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPhotoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // If the selected element type changes after a box was placed, the box's shape contract
  // (square for a UNIT element, W×H-aspect for a DIMENSION element) may no longer match the new
  // element — drop the placed box so the user re-places a correctly-shaped one, instead of
  // silently submitting a stale mismatched box. Skips the initial mount (incl. a resubmit prefill,
  // where the type is seeded once and must not be wiped).
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    setMarkup(null);
  }, [posmTypeId]);

  // A DIMENSION box is shaped from the W×H at placement time, so editing W×H AFTER a box is placed
  // would leave a stale-aspect box. `setDim` drops the box in the SAME update as the W×H change (so
  // readiness never transiently reports a stale box) — the rep then re-places a correctly-shaped one.
  // The functional updater no-ops when no box exists (initial entry, UNIT, resubmit prefill).
  const clearPlacedBox = () => setMarkup((m) => (m ? null : m));

  // Keep the latest onChange without retriggering the report effect on every parent render.
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const w = Number(width);
  const h = Number(height);

  // The selected element drives measurement + the max-size cap. Unknown (nothing selected, or a
  // type gated out of this outlet's picker on resubmit) falls back to DIMENSION — today's behaviour.
  const selectedType = posmTypes.find((t) => t.id === posmTypeId);
  const measurement = selectedType?.measurement ?? 'DIMENSION';
  const isUnit = measurement === 'UNIT';
  const maxAreaSqFt = selectedType?.maxAreaSqFt ?? null;

  // DIMENSION needs a positive W×H; UNIT captures no dimensions.
  const dimsValid =
    !isUnit && width !== '' && height !== '' && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
  // Footprint cap (DIMENSION). The backend hard-rejects too; this is the live client guard. Applies
  // on resubmit as well, since the dimensions are now editable there.
  const overMax = !isUnit && dimsValid && maxAreaSqFt != null && w * h > maxAreaSqFt;
  // The Element box (marking WHERE it goes) is always required and is placed the instant a photo is
  // taken. In DIMENSION mode the box is shaped from the W×H, so shooting needs valid dims first —
  // `canPlaceBox` therefore ALSO gates the camera (disabled until W×H is entered). In UNIT mode the
  // box is a square that needs no dims, so the camera is always enabled.
  const canPlaceBox = isUnit || dimsValid;
  // Measurement is satisfied: UNIT (nothing to enter) OR a valid, within-cap W×H.
  const dimsReady = isUnit ? true : dimsValid && !overMax;
  const started = posmTypeId !== '' || width !== '' || height !== '' || file !== null || uploaded !== null;

  // Marking the photo is compulsory: a line is ready only once it also carries a markup (≥1 shape).
  // `selectedType` must resolve too — a posmTypeId that isn't a currently-selectable element (e.g. a
  // resubmit pre-fill whose type is now gated out of this outlet) is NOT ready, so it can't be
  // submitted (and would be rejected server-side); the rep must re-pick a valid element.
  const line: CapturedReccePosm | null =
    posmTypeId && selectedType && dimsReady && uploaded && markup && markup.shapes.length > 0
      ? {
          posmTypeId,
          dimensions: isUnit ? null : { width: w, height: h, unit },
          photo: { key: uploaded.key, geo: uploaded.geo },
          markup,
        }
      : null;

  // Report state upward whenever the derived readiness changes.
  useEffect(() => {
    onChangeRef.current({ started, line, error: error ?? undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, error, uploaded?.key, posmTypeId, width, height, unit, markup, measurement, overMax]);

  // Monotonic token for the detached capture/upload. Bumped on every new capture AND on retake, so a
  // SLOW upload from a since-discarded photo (e.g. the rep retook before it finished) can NEVER
  // last-writer-win and bind its stale media key + GPS fix onto the current photo's line.
  const uploadGenRef = useRef(0);

  /** Capture a fix and upload the photo. Called when a new photo file is taken. */
  const captureAndUpload = async (picked: File) => {
    const gen = ++uploadGenRef.current;
    setError(null);
    setUploaded(null);
    setQuality(null);
    setUploading(true);
    try {
      // Grab the fix first so it is bound to THIS photo; geo failure blocks the line.
      const fix = await geo.capture();
      const { key, quality: q } = await uploadMedia(picked, fix);
      if (gen !== uploadGenRef.current) return; // a newer shot/retake superseded this — drop the stale result
      setUploaded({ key, geo: fix });
      setQuality(q ?? null); // advisory only — never blocks the line
    } catch (e) {
      if (gen !== uploadGenRef.current) return; // stale failure — ignore (a newer capture owns the state)
      const msg =
        (e as { message?: string })?.message ?? 'Could not attach location or upload the photo.';
      setError(msg);
      setUploaded(null);
      setQuality(null);
    } finally {
      if (gen === uploadGenRef.current) setUploading(false);
    }
  };

  /** Open the aspect-box placer over an object-URL of the given photo. Revokes any prior placer URL
   *  first so a re-open never leaks. A DIMENSION element needs valid dims (the box is shaped from
   *  them); a UNIT element seeds a square box with no dims — both captured by `canPlaceBox`. */
  const openPlacerFor = (picked: File) => {
    if (!canPlaceBox) return;
    if (markupUrl) URL.revokeObjectURL(markupUrl);
    const url = URL.createObjectURL(picked);
    setMarkupUrl(url);
    setMarkupOpen(true);
  };

  const onPhoto = (picked: File | null) => {
    setFile(picked);
    setUploaded(null);
    setQuality(null);
    setMarkup(null); // a new/cleared photo invalidates any prior POSM-area markup
    if (picked) {
      void captureAndUpload(picked); // GPS fix + upload run in the background
      openPlacerFor(picked); // …while the box placer opens INSTANTLY over the just-shot photo
    } else {
      setError(null);
    }
  };

  const retryGeoUpload = () => {
    if (file) void captureAndUpload(file);
  };

  /** Discard the current photo + box and jump straight back into the live camera for a fresh shot.
   *  Used by the placer's Retake, the placed-box Retake, and the quality-advisory Retake — one path,
   *  so "Retake" always means re-shoot, never a dead stop on the tap-to-open zone. */
  const retakePhoto = () => {
    uploadGenRef.current++; // invalidate any in-flight upload from the photo being discarded
    if (markupUrl) URL.revokeObjectURL(markupUrl);
    setMarkupUrl(null);
    setMarkupOpen(false);
    setFile(null);
    setUploaded(null);
    setQuality(null);
    setError(null);
    setMarkup(null);
    // The discarded upload's `finally` is gen-guarded off, so clear `uploading` here — otherwise a
    // retake during a slow upload would leave the camera disabled (uploading) and strand the rep.
    setUploading(false);
    setCameraAutoOpen(true); // CameraCapture re-mounts (file→null) and opens straight away
  };

  // ── Element-box placement lifecycle ─────────────────────────────────────────
  /** Re-open the placer over the current photo (Edit box / recovery "Place box"). */
  const openMarkup = () => {
    if (!file || !canPlaceBox) return;
    openPlacerFor(file);
  };
  /** Revoke the object-URL and close the annotator. */
  const closeMarkup = () => {
    setMarkupOpen(false);
    if (markupUrl) URL.revokeObjectURL(markupUrl);
    setMarkupUrl(null);
  };
  const saveMarkup = (m: RecceMarkup | null) => {
    setMarkup(m);
    closeMarkup();
  };
  const clearMarkup = () => setMarkup(null);

  // Revoke a lingering object-URL if the card unmounts while the annotator is open.
  useEffect(() => {
    return () => {
      if (markupUrl) URL.revokeObjectURL(markupUrl);
    };
  }, [markupUrl]);

  const warning = qualityWarning(quality);

  // Collapsed summary (accordion): the card keeps all its captured state (the hooks above still
  // run); only its RENDER is compact. Tapping it asks the parent to expand this card.
  if (collapsed) {
    const typeName = posmTypes.find((t) => t.id === posmTypeId)?.name ?? null;
    const bits = [
      typeName ?? 'No Element type',
      isUnit ? 'Unit' : dimsValid ? `${w}×${h} ft` : null,
      uploaded ? 'Photo ✓' : null,
      markup && markup.shapes.length > 0 ? 'Box placed' : null,
    ].filter(Boolean) as string[];
    const status = line
      ? { label: 'Ready', cls: 'bg-emerald-50 text-emerald-700' }
      : started
        ? { label: 'Incomplete', cls: 'bg-amber-50 text-amber-700' }
        : { label: 'Not started', cls: 'bg-gray-100 text-gray-500' };
    return (
      <button
        type="button"
        onClick={onExpand}
        className="w-full rounded-2xl border border-gray-100 bg-white p-4 text-left shadow-sm active:scale-[0.99] transition-transform"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900">Element {slot}</h3>
            <p className="mt-0.5 truncate text-xs text-gray-500">{bits.join(' · ')}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${status.cls}`}>
              {status.label}
            </span>
            <ChevronRight className="h-4 w-4 text-gray-400" />
          </div>
        </div>
      </button>
    );
  }

  return (
    <div className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-bold text-gray-900">Element {slot}</h3>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex items-center gap-1 text-xs font-medium text-gray-400 active:scale-95 transition-transform"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Remove
          </button>
        )}
      </div>

      {/* POSM type — editable on both create and resubmit (resubmit pre-fills it). */}
      <label className="mb-1.5 block text-xs font-medium text-gray-600">Element type</label>
      <select
        value={posmTypeId}
        onChange={(e) => setPosmTypeId(e.target.value)}
        className="mb-4 w-full rounded-xl border-2 border-gray-200 bg-white px-3 py-3 text-sm text-gray-900 focus:border-[var(--brand-primary)] focus:outline-none"
      >
        <option value="">Select an Element type…</option>
        {posmTypes.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name} ({t.code})
          </option>
        ))}
      </select>

      {/* Dimensions — captured in feet. HIDDEN entirely for a UNIT element (it has no dimensions;
          the line sends `dimensions: null`). */}
      {isUnit ? (
        <p className="mb-4 rounded-xl bg-gray-50 px-3 py-2.5 text-xs text-gray-500">
          This element is counted per unit — no dimensions to enter. Just place the box where it goes.
        </p>
      ) : (
        <>
          <label className="mb-1.5 block text-xs font-medium text-gray-600">Dimension (in Ft.)</label>
          {/* Editable on both create and resubmit (resubmit pre-fills W×H from the original). */}
          <div className="mb-4 grid grid-cols-2 gap-2">
            <input
              type="number"
              inputMode="decimal"
              min={0}
              value={width}
              onChange={(e) => {
                setWidth(e.target.value);
                clearPlacedBox(); // a W×H change invalidates a placed box's aspect
              }}
              placeholder="Width"
              aria-invalid={overMax || undefined}
              className="w-full rounded-xl border-2 border-gray-200 px-3 py-3 text-sm text-gray-900 focus:border-[var(--brand-primary)] focus:outline-none aria-[invalid=true]:border-red-400"
            />
            <input
              type="number"
              inputMode="decimal"
              min={0}
              value={height}
              onChange={(e) => {
                setHeight(e.target.value);
                clearPlacedBox(); // a W×H change invalidates a placed box's aspect
              }}
              placeholder="Height"
              aria-invalid={overMax || undefined}
              className="w-full rounded-xl border-2 border-gray-200 px-3 py-3 text-sm text-gray-900 focus:border-[var(--brand-primary)] focus:outline-none aria-[invalid=true]:border-red-400"
            />
          </div>
          {/* Footprint cap — blocks the line (mirrors the backend hard-reject). */}
          {overMax && maxAreaSqFt != null && (
            <p
              role="alert"
              data-testid={`posm-overmax-${slot}`}
              className="-mt-2 mb-4 flex items-start gap-1.5 text-xs font-medium text-red-600"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>Exceeds the maximum size ({maxAreaSqFt} sq ft) for this element. Reduce the Width or Height.</span>
            </p>
          )}
        </>
      )}

      {/* Photo */}
      <label className="mb-1.5 block text-xs font-medium text-gray-600">Photo</label>
      {/* The camera capture zone shows only until a photo is taken. Shooting drops straight into the
          box placer (auto-opened over the shot); from then on the photo lives as the box-overlay
          image below, so it is never shown twice. For a DIMENSION element the shutter is DISABLED
          until a valid W×H is entered (the box is shaped from it) — a one-line hint says so; a UNIT
          element has no dimensions so its camera is always enabled. */}
      {!file && (
        <>
          <CameraCapture
            value={null}
            onChange={onPhoto}
            disabled={uploading || !canPlaceBox}
            autoOpen={cameraAutoOpen}
            onAutoOpened={() => setCameraAutoOpen(false)}
            label="Take Element photo"
          />
          {!canPlaceBox && (
            <p className="mt-1.5 text-xs text-[var(--brand-primary)]">
              Enter the Width × Height above first — the box is shaped from them.
            </p>
          )}
        </>
      )}

      {/* Status line */}
      <div className="mt-3 min-h-[1.25rem] text-xs">
        {uploading && (
          <span className="inline-flex items-center gap-1.5 text-gray-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Getting location &amp; uploading…
          </span>
        )}
        {!uploading && error && (
          <div className="flex items-start gap-1.5 text-[var(--brand-primary)]">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="flex-1">
              {error}{' '}
              {file && (
                <button type="button" onClick={retryGeoUpload} className="font-semibold underline">
                  Retry
                </button>
              )}
            </span>
          </div>
        )}
        {!uploading && !error && uploaded && (
          <span className="inline-flex items-center gap-1.5 text-[var(--brand-confirm)]">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Uploaded
            <span className="inline-flex items-center gap-1 text-gray-400">
              <MapPin className="h-3 w-3" />
              {formatFix(uploaded.geo)}
            </span>
          </span>
        )}
      </div>

      {/* Non-blocking quality advisory — the photo uploaded fine and the line stays
          submittable; this only nudges the user to retake for a clearer shot. */}
      {!uploading && !error && uploaded && warning && (
        <div
          role="status"
          className="mt-2 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
        >
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
          <span className="flex-1">{warning}</span>
          <button
            type="button"
            onClick={retakePhoto}
            className="inline-flex shrink-0 items-center gap-1 font-semibold text-amber-800 underline active:scale-95 transition-transform"
          >
            <RefreshCw className="h-3 w-3" />
            Retake
          </button>
        </div>
      )}

      {/* Captured photo — rendered once the shot is taken and the placer is closed (while the placer
          is open it owns the full screen, so nothing is drawn here behind it). With the box placed
          (the normal path: shoot → adjust → Done) it shows the box drawn over the photo; after a
          Clear it falls back to a recovery prompt to re-place the required box. */}
      {file && !markupOpen && (
        <div className="mt-3">
          {markup ? (
            <div className="overflow-hidden rounded-xl border border-[var(--brand-primary)]/30">
              {/* The placed Element box drawn OVER the captured photo, so the field user sees
                  exactly where they marked it — not just a "placed" text chip. The img is
                  natural-aspect (block w-full h-auto) so the overlay's 0..1 coords map to the
                  image content box (same alignment contract as the review/audit overlays). */}
              {photoUrl && (
                <div className="relative bg-gray-100">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={photoUrl}
                    alt="Captured photo with the Element box"
                    className="block h-auto w-full"
                  />
                  <MarkupOverlay markup={markup} />
                </div>
              )}
              {/* Controls for the placed box-overlay image: Retake (discard photo + box → straight
                  back into the live camera), Edit box (re-open the placer to adjust), Clear (drop the
                  box but keep the photo). flex-wrap keeps all three legible/tappable at phone width. */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-[var(--brand-primary-light)] px-3 py-2 text-xs text-gray-800">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <PenSquare className="h-3.5 w-3.5 shrink-0 text-[var(--brand-primary)]" />
                  Element box placed
                </span>
                <span className="ml-auto inline-flex items-center gap-3">
                  <button
                    type="button"
                    onClick={retakePhoto}
                    className="inline-flex shrink-0 items-center gap-1 font-semibold text-gray-600 active:scale-95 transition-transform"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retake
                  </button>
                  <button
                    type="button"
                    onClick={openMarkup}
                    disabled={!canPlaceBox}
                    className="inline-flex shrink-0 items-center gap-1 font-semibold text-[var(--brand-primary)] underline active:scale-95 transition-transform disabled:text-gray-400 disabled:no-underline disabled:active:scale-100"
                  >
                    <PenSquare className="h-3.5 w-3.5" />
                    Edit box
                  </button>
                  <button
                    type="button"
                    onClick={clearMarkup}
                    aria-label="Clear Element box"
                    className="inline-flex shrink-0 items-center gap-1 font-semibold text-gray-500 active:scale-95 transition-transform"
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear
                  </button>
                </span>
              </div>
            </div>
          ) : (
            // Recovery: the box was cleared (or the placer dismissed) but the photo is kept and the
            // box is compulsory. Show the photo with a prompt to re-place it, plus Retake. This is
            // NOT the primary path — a fresh shot always auto-opens the placer.
            <div className="overflow-hidden rounded-xl border border-amber-200">
              {photoUrl && (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={photoUrl} alt="Captured photo — box not yet placed" className="block h-auto w-full" />
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                  {canPlaceBox
                    ? 'The Element box is required.'
                    : 'Enter the Width × Height above to place the required box.'}
                </span>
                <span className="ml-auto inline-flex items-center gap-3">
                  <button
                    type="button"
                    onClick={openMarkup}
                    disabled={!canPlaceBox}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--brand-primary)] px-2.5 py-1 font-semibold text-[var(--brand-primary)] active:scale-95 transition-transform disabled:border-gray-200 disabled:text-gray-400 disabled:active:scale-100"
                  >
                    <PenSquare className="h-3.5 w-3.5" />
                    Place box
                  </button>
                  <button
                    type="button"
                    onClick={retakePhoto}
                    className="inline-flex shrink-0 items-center gap-1 font-semibold text-gray-600 active:scale-95 transition-transform"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retake
                  </button>
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {markupOpen && markupUrl && (
        <ElementBoxPlacer
          imageUrl={markupUrl}
          width={w}
          height={h}
          square={isUnit}
          initial={markup}
          onSave={saveMarkup}
          onCancel={closeMarkup}
          onRetake={retakePhoto}
        />
      )}
    </div>
  );
}

export default PosmCaptureCard;
