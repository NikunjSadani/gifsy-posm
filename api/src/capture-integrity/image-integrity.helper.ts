/**
 * image-integrity.helper.ts — capture-integrity primitives for the POSM field pipeline,
 * now operating on REAL DECODED PIXELS via a pure-JS decoder (jimp — no native binary).
 *
 * ── What changed & why ───────────────────────────────────────────────────────────────────
 * The previous cut computed its heuristics over the stored file's RAW BYTES. For a JPEG/PNG
 * those bytes are the *compressed* stream, so "mean byte value", "byte-pool aHash" and a
 * "Laplacian over pooled bytes" measure the entropy of the codec, NOT the picture — they are
 * non-functional on any real photo. This module now DECODES each image to a small fixed
 * grayscale grid and analyzes actual luminance:
 *   - before≠after  → a TRUE perceptual aHash: decode both, 8×8 grayscale, threshold each
 *                     pixel vs the grid mean, 64-bit hash, Hamming distance.
 *   - blur          → variance of a discrete Laplacian over a 32×32 decoded luminance grid.
 *   - exposure      → mean decoded luminance (0..255) too low / too high.
 *
 * ── Failure posture (never throw) ────────────────────────────────────────────────────────
 * Decoding is wrapped in try/catch. A non-image / corrupt / PDF / empty buffer yields an
 * "unverifiable / neutral" result — the decode helpers return `null`, the boolean quality
 * checks return `false` (no flag raised on evidence we cannot read), and before≠after returns
 * `null` (unverifiable) — NEVER an exception. Soft reviewer flags only; never a hard block.
 *
 * ── Async ────────────────────────────────────────────────────────────────────────────────
 * Decoding is asynchronous, so every image-analyzing routine returns a Promise. The pure math
 * over an already-decoded grid (aHash-from-grid, Laplacian variance, grid mean, Hamming) stays
 * synchronous and is exported for direct unit testing.
 *
 * ── Cost bound (defensive) ───────────────────────────────────────────────────────────────
 * Every image is resized to a FIXED small grid (8×8 for the hash, 32×32 for blur/exposure)
 * before any per-pixel work, so the analysis cost is constant regardless of the input's
 * pixel dimensions.
 *
 * ── Decode path ──────────────────────────────────────────────────────────────────────────
 * We sniff the format from the buffer's magic bytes and invoke jimp's matching format decoder
 * DIRECTLY (via `defaultFormats`), rather than `Jimp.read`. `Jimp.read`/`fromBuffer` detect the
 * MIME through a lazy `await import('file-type')` (a pure-ESM dep); calling the decoder directly
 * skips that dynamic import — one less async ESM hop at runtime, and it keeps the decode usable
 * under a CommonJS Jest VM (which cannot satisfy that native dynamic import).
 */

import { Jimp, defaultFormats } from 'jimp';
import { decodeRefusal, JPEG_DECODE_OPTS } from '../common/image-guard';

// ─────────────────────────────────────────────────────────────────────────────
// Tunable thresholds (single source of truth; imported by the service + specs)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Side of the perceptual-hash grid → an N×N = 256-cell fingerprint (a 256-bit aHash).
 *
 * B9 (audit) raised this from 8×8 (64-bit) to 16×16 (256-bit): a 64-bit aHash is coarse
 * enough that two genuinely different site photos can collide low, weakening the before≠after
 * signal. A 256-bit fingerprint quadruples the resolution, so honest install/recce pairs sit
 * clearly above the recalibrated threshold while re-used/near-identical frames still collapse
 * toward 0.
 */
export const HASH_GRID = 16;

/** Side of the exposure/flatness analysis grid (mean luminance + tonal spread pool to this). */
export const ANALYSIS_GRID = 32;

/**
 * Side of the BLUR analysis grid. Focus/sharpness lives in FINE detail — shrinking a photo to
 * 32×32 is itself a heavy blur that erases it, so at 32px a sharp and an out-of-focus photo look
 * identical (both dominated by large light/dark blocks). Blur is therefore measured on a much
 * larger decode where fine detail survives. Empirically (a real out-of-focus capture): 32px →
 * varlap 1753 (reads "sharp"); 256px → 50 (reads "blurry"), while a sharp frame stays in the
 * thousands+ at 256px — a clean separation only visible at this resolution.
 */
export const BLUR_ANALYSIS_GRID = 256;

/**
 * Hamming-distance floor (of 256 bits) for the before≠after SIMILARITY HINT. An INSTALL photo
 * whose aHash differs from its linked RECCE photo by FEWER than this many bits (0–4) is flagged
 * "near-identical" → beforeAfterDiffOk = false, shown to the auditor/HO as a "Looks very similar
 * to the recce photo" badge. ≥ this → beforeAfterDiffOk = true (no flag).
 *
 * ADVISORY ONLY — never blocks a submit (owner decision 2026-11-15). History: this was a hard
 * 409 block at a 32-bit floor (12.5% of 256 bits, carried over from the 8×8 grid's 8/64), but
 * genuine same-spot install photos measured only 6–22 bits apart and were falsely blocked. The
 * floor was lowered to 5 and demoted to a reviewer flag. Photo REUSE is still hard-blocked by
 * the exact-hash duplicate check (ImageHash store) + camera-only capture, not by this hint.
 */
export const BEFORE_AFTER_MIN_HAMMING = 5;

/**
 * Variance-of-Laplacian at/under this reads as BLURRY — measured on the BLUR_ANALYSIS_GRID
 * (256×256), NOT 32×32 (see BLUR_ANALYSIS_GRID). A clearly out-of-focus real capture scores ~50
 * at 256px; a mildly-soft frame ~hundreds; a sharp frame thousands+. 150 sits in the gap: it
 * flags clear blur with margin above a real blurry sample (~50) while leaving sharp/mildly-soft
 * photos alone. Advisory only — never blocks; err toward under-flagging to avoid nagging on good
 * photos. (Pending a real SHARP calibration sample to lock the upper margin.)
 */
export const BLUR_VARIANCE_THRESHOLD = 150;

/**
 * Tonal-spread floor (stddev of the decoded luminance grid, 0..255) below which a frame is too
 * UNIFORM to assess for focus — a blank wall, a covered lens, or a solid black/white frame has
 * near-zero edge energy for the SAME reason a blurry photo does, so calling it "blurry" is a
 * false positive. Below this floor we do NOT raise the blur flag (its emptiness is caught by the
 * exposure flags and the human reviewer instead). A real (even low-detail) scene clears it.
 */
export const BLUR_FLATNESS_STDDEV_MIN = 8;

/** Mean decoded luminance under this → underexposed (lowLight). */
export const LOW_LUMINANCE_THRESHOLD = 50;

/** Mean decoded luminance over this → overexposed. */
export const HIGH_LUMINANCE_THRESHOLD = 205;

/** GPS reported-accuracy (metres) over this reads as a low-accuracy fix → lowAccuracy flag. */
export const GPS_ACCURACY_CAP_METERS = 100;

// ─────────────────────────────────────────────────────────────────────────────
// Decode step — real pixels → a small fixed grayscale luminance grid
// ─────────────────────────────────────────────────────────────────────────────

/** Rec. 601 luma from 8-bit RGB → a 0..255 grayscale luminance. */
function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** Lazily-built mime → jimp-format-decoder map (from the bundled defaultFormats). */
let DECODERS: Map<string, (buffer: Buffer) => Promise<{ data: Buffer; width: number; height: number }>> | null = null;
function decoders() {
  if (!DECODERS) {
    DECODERS = new Map();
    for (const make of defaultFormats) {
      const fmt = make();
      if (fmt.decode) DECODERS.set(fmt.mime, fmt.decode as never);
    }
  }
  return DECODERS;
}

/** Sniff an image mime from the buffer's leading magic bytes (jimp's decodable formats only). */
function sniffMime(b: Buffer): string | null {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.length >= 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
    (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a))) return 'image/tiff';
  return null;
}

/**
 * Decode an image buffer and reduce it to a `grid`×`grid` array of grayscale luminance values
 * (0..255, row-major). Returns `null` for an empty/missing buffer or anything we cannot decode
 * (non-image / corrupt / PDF / unknown format) — NEVER throws. The fixed-size resize caps
 * per-pixel work regardless of the source dimensions.
 */
export async function decodeLumaGrid(
  buffer: Buffer | null | undefined,
  grid: number = ANALYSIS_GRID,
): Promise<number[] | null> {
  if (!buffer || buffer.length === 0) return null;
  try {
    const mime = sniffMime(buffer);
    const decode = mime ? decoders().get(mime) : undefined;
    if (!decode) return null; // unknown / non-image format → unverifiable
    // Decode-bomb guard: header dimensions over the cap (or unreadable) → unverifiable, never decoded.
    if (decodeRefusal(buffer)) return null;
    const bitmap = await (decode as (b: Buffer, o?: unknown) => Promise<{ data: Buffer; width: number; height: number }>)(
      buffer,
      mime === 'image/jpeg' ? JPEG_DECODE_OPTS : undefined,
    );
    const img = Jimp.fromBitmap(bitmap);
    img.resize({ w: grid, h: grid });
    const { data, width, height } = img.bitmap;
    if (width !== grid || height !== grid) return null;
    const out = new Array<number>(grid * grid);
    for (let i = 0; i < grid * grid; i++) {
      const p = i * 4; // RGBA
      out[i] = luma(data[p], data[p + 1], data[p + 2]);
    }
    return out;
  } catch {
    return null; // unverifiable → neutral, never a throw
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Perceptual fingerprint (aHash) + Hamming distance → before≠after
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Average-hash of an ALREADY-DECODED N×N luminance grid: set each bit where the cell's
 * luminance exceeds the grid mean. Returned as a BigInt bitset (bit i = cell i), so it scales
 * to any grid size (64-bit for an 8×8 grid, 256-bit for the 16×16 HASH_GRID). Pure/sync.
 */
export function aHashFromGrid(grid: number[]): bigint {
  const mean = grid.reduce((a, b) => a + b, 0) / grid.length;
  let bits = 0n;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] > mean) bits |= 1n << BigInt(i);
  }
  return bits;
}

/**
 * Decode a buffer to a HASH_GRID×HASH_GRID luminance grid and return its perceptual aHash
 * (256-bit at the default 16×16 grid), or `null` when the buffer is missing/undecodable
 * (unverifiable). Async (decode).
 */
export async function aHash(buffer: Buffer | null | undefined): Promise<bigint | null> {
  const grid = await decodeLumaGrid(buffer, HASH_GRID);
  return grid ? aHashFromGrid(grid) : null;
}

/** Number of differing bits between two 64-bit fingerprints (XOR popcount). Pure/sync. */
export function hammingDistance(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x > 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

/**
 * The decoded-aHash Hamming distance (0..256) between the RECCE and INSTALL photos, or `null`
 * when EITHER image is missing or undecodable (unverifiable). Async (decodes both images).
 */
export async function beforeAfterHamming(
  recceBytes: Buffer | null | undefined,
  installBytes: Buffer | null | undefined,
): Promise<number | null> {
  const [a, b] = await Promise.all([aHash(recceBytes), aHash(installBytes)]);
  if (a === null || b === null) return null;
  return hammingDistance(a, b);
}

/**
 * The persisted before≠after verdict from a measured distance: true = differs (no flag);
 * false = near-identical (distance < BEFORE_AFTER_MIN_HAMMING → reviewer SIMILARITY FLAG, never a
 * block); null = unverifiable (no distance). Pure/sync.
 */
export function beforeAfterDiffOkFromHamming(
  hamming: number | null | undefined,
  minHamming: number = BEFORE_AFTER_MIN_HAMMING,
): boolean | null {
  if (hamming == null || !Number.isFinite(hamming)) return null;
  return hamming >= minHamming;
}

/**
 * before≠after: does the INSTALL photo differ from its linked RECCE photo by at least
 * BEFORE_AFTER_MIN_HAMMING bits? true = differs; false = near-identical (a SOFT similarity flag);
 * null when EITHER image is missing or undecodable (unverifiable). Async (decodes both images).
 */
export async function beforeAfterDiffers(
  recceBytes: Buffer | null | undefined,
  installBytes: Buffer | null | undefined,
  minHamming: number = BEFORE_AFTER_MIN_HAMMING,
): Promise<boolean | null> {
  return beforeAfterDiffOkFromHamming(await beforeAfterHamming(recceBytes, installBytes), minHamming);
}

// ─────────────────────────────────────────────────────────────────────────────
// Blur (variance of a discrete Laplacian over the decoded luminance grid)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Variance of a discrete Laplacian over a decoded `gridSize`×`gridSize` luminance grid: for
 * each interior cell, lap = 4·c − (up+down+left+right); return the variance of those laps.
 * A flat / out-of-focus frame → laps near 0 → low variance; a sharp, high-detail frame →
 * high variance. Pure/sync (operates on the already-decoded grid).
 */
export function laplacianVariance(grid: number[], gridSize: number = ANALYSIS_GRID): number {
  const at = (r: number, c: number) => grid[r * gridSize + c];
  const laps: number[] = [];
  for (let r = 1; r < gridSize - 1; r++) {
    for (let c = 1; c < gridSize - 1; c++) {
      laps.push(4 * at(r, c) - at(r - 1, c) - at(r + 1, c) - at(r, c - 1) - at(r, c + 1));
    }
  }
  if (laps.length === 0) return 0;
  const mean = laps.reduce((a, b) => a + b, 0) / laps.length;
  return laps.reduce((a, b) => a + (b - mean) ** 2, 0) / laps.length;
}

/**
 * Decode a buffer to a 32×32 luminance grid and return its variance-of-Laplacian, or `null`
 * when the buffer is missing/undecodable (unverifiable). Async (decode).
 */
export async function varianceOfLaplacian(
  buffer: Buffer | null | undefined,
): Promise<number | null> {
  const grid = await decodeLumaGrid(buffer, ANALYSIS_GRID);
  return grid ? laplacianVariance(grid, ANALYSIS_GRID) : null;
}

/**
 * Blurry when the decoded variance-of-Laplacian is at/under the threshold. Missing/undecodable
 * → false (NEUTRAL — no blur flag raised on evidence we cannot read). Async (decode).
 */
export async function isBlurry(
  buffer: Buffer | null | undefined,
  threshold: number = BLUR_VARIANCE_THRESHOLD,
): Promise<boolean> {
  const v = await varianceOfLaplacian(buffer);
  return v === null ? false : v <= threshold;
}

// ─────────────────────────────────────────────────────────────────────────────
// Exposure (mean decoded luminance)
// ─────────────────────────────────────────────────────────────────────────────

/** Mean of an already-decoded luminance grid (0..255). 0 for an empty grid. Pure/sync. */
export function meanOfGrid(grid: number[]): number {
  if (grid.length === 0) return 0;
  return grid.reduce((a, b) => a + b, 0) / grid.length;
}

/** Standard deviation of an already-decoded luminance grid (tonal spread, 0..~128). Pure/sync. */
export function stdDevOfGrid(grid: number[]): number {
  if (grid.length === 0) return 0;
  const m = meanOfGrid(grid);
  return Math.sqrt(grid.reduce((a, b) => a + (b - m) ** 2, 0) / grid.length);
}

/**
 * Blur verdict from a decoded luminance grid: TRUE only when the frame has enough tonal spread
 * to judge focus (stddev ≥ BLUR_FLATNESS_STDDEV_MIN) AND its edge energy is low (Laplacian
 * variance ≤ threshold). A near-flat frame (blank/covered lens, solid black/white) is NOT called
 * blurry — it can't be assessed for focus. This is the verdict `computeQualityFlags` persists;
 * the lower-level `isBlurry` (Laplacian-only) is left as a raw primitive. Pure/sync.
 */
export function isBlurryGrid(
  grid: number[],
  threshold: number = BLUR_VARIANCE_THRESHOLD,
  flatFloor: number = BLUR_FLATNESS_STDDEV_MIN,
): boolean {
  const size = Math.round(Math.sqrt(grid.length)); // grid is square; infer its side
  return stdDevOfGrid(grid) >= flatFloor && laplacianVariance(grid, size) <= threshold;
}

/**
 * Decode a buffer to a 32×32 luminance grid and return its mean luminance (0..255), or `null`
 * when the buffer is missing/undecodable (unverifiable). Async (decode).
 */
export async function meanLuminance(buffer: Buffer | null | undefined): Promise<number | null> {
  const grid = await decodeLumaGrid(buffer, ANALYSIS_GRID);
  return grid ? meanOfGrid(grid) : null;
}

/**
 * Underexposed when the decoded mean luminance is under the low threshold. Missing/undecodable
 * → false (NEUTRAL). Async (decode).
 */
export async function isLowLight(
  buffer: Buffer | null | undefined,
  threshold: number = LOW_LUMINANCE_THRESHOLD,
): Promise<boolean> {
  const m = await meanLuminance(buffer);
  return m === null ? false : m < threshold;
}

/**
 * Overexposed when the decoded mean luminance is over the high threshold. Missing/undecodable
 * → false (NEUTRAL). Async (decode).
 */
export async function isOverexposed(
  buffer: Buffer | null | undefined,
  threshold: number = HIGH_LUMINANCE_THRESHOLD,
): Promise<boolean> {
  const m = await meanLuminance(buffer);
  return m === null ? false : m > threshold;
}

// ─────────────────────────────────────────────────────────────────────────────
// Combined quality flags (the soft reviewer signals)
// ─────────────────────────────────────────────────────────────────────────────

/** The soft, reviewer-facing capture-quality flags persisted on an install POSM. */
export interface QualityFlags {
  blur: boolean;
  /** Near-uniform frame — a blank wall, covered lens, or solid colour (nothing to review). */
  blank: boolean;
  lowLight: boolean;
  overexposed: boolean;
  duplicate: boolean;
  lowAccuracy: boolean;
}

/**
 * Assemble the quality flags for one photo. `blur`/`lowLight`/`overexposed` are derived from
 * the DECODED pixels (a single decode drives all three); `duplicate` (cross-submission hash
 * hit) and `lowAccuracy` (poor GPS fix) are passed in by the caller which owns those signals.
 * A missing / undecodable buffer yields all image-derived flags = false (NEUTRAL — never a
 * throw, never a flag on evidence we cannot read). All flags are SOFT (advisory), never a
 * hard block. Async (decode).
 */
export async function computeQualityFlags(
  bytes: Buffer | null | undefined,
  signals: { duplicate: boolean; lowAccuracy: boolean },
): Promise<QualityFlags> {
  // Exposure + flatness/blank come from a small 32×32 pool (large-scale luminance). Blur needs a
  // MUCH larger grid — fine focus detail is erased by a 32px shrink (see BLUR_ANALYSIS_GRID) — so
  // decode a second, high-res grid for the Laplacian. Both decodes degrade gracefully to null.
  const grid = await decodeLumaGrid(bytes, ANALYSIS_GRID);
  const blurGrid = await decodeLumaGrid(bytes, BLUR_ANALYSIS_GRID);
  const mean = grid ? meanOfGrid(grid) : null;
  const blank = grid ? stdDevOfGrid(grid) < BLUR_FLATNESS_STDDEV_MIN : false;
  return {
    // Blurry = low fine-detail edge energy at high resolution, AND not a blank/uniform frame
    // (a blank frame is reported as `blank`, never `blurry`).
    blur: blurGrid && !blank ? laplacianVariance(blurGrid, BLUR_ANALYSIS_GRID) <= BLUR_VARIANCE_THRESHOLD : false,
    // A frame below the flatness floor is too uniform to hold a POSM — blank wall / covered lens
    // / solid colour. Same boundary that makes it un-assessable for blur, surfaced as its own flag.
    blank,
    lowLight: mean === null ? false : mean < LOW_LUMINANCE_THRESHOLD,
    overexposed: mean === null ? false : mean > HIGH_LUMINANCE_THRESHOLD,
    duplicate: signals.duplicate,
    lowAccuracy: signals.lowAccuracy,
  };
}

/** GPS fix quality: a reported accuracy worse than the cap reads as low-accuracy. Pure/sync. */
export function isLowAccuracy(
  accuracy: number | null | undefined,
  cap: number = GPS_ACCURACY_CAP_METERS,
): boolean {
  return typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy > cap;
}

// ─────────────────────────────────────────────────────────────────────────────
// B9 grid change note: HASH_GRID/BEFORE_AFTER_MIN_HAMMING live at the top of the file.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// B6 (clock-skew) — client shutter time vs. server receive time
// ─────────────────────────────────────────────────────────────────────────────

/** |client capturedAt − server receivedAt| beyond this reads as a clock-skew flag. */
export const CLOCK_SKEW_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Absolute skew (ms) between a client-reported capture time and the server receive time, or
 * `null` when either is missing / unparseable (unverifiable — never a flag on absent evidence).
 * Pure/sync.
 */
export function clockSkewMs(
  capturedAt: string | Date | null | undefined,
  receivedAt: Date,
): number | null {
  if (!capturedAt) return null;
  const t = capturedAt instanceof Date ? capturedAt.getTime() : Date.parse(capturedAt);
  if (Number.isNaN(t)) return null;
  const r = receivedAt.getTime();
  if (Number.isNaN(r)) return null;
  return Math.abs(t - r);
}

/**
 * Clock-skew flag: true when the client capture time and the server receive time differ by
 * more than `thresholdMs`. Missing/unparseable capture time → false (NEUTRAL, unverifiable —
 * never a flag on evidence we cannot read). Pure/sync.
 */
export function isClockSkewed(
  capturedAt: string | Date | null | undefined,
  receivedAt: Date,
  thresholdMs: number = CLOCK_SKEW_THRESHOLD_MS,
): boolean {
  const d = clockSkewMs(capturedAt, receivedAt);
  return d === null ? false : d > thresholdMs;
}

// NOTE: impossible-travel (implied recce→install speed) was intentionally REMOVED — a vendor
// login ID may be shared by several field reps, so consecutive captures from different people
// would read as physically impossible travel and raise false fraud flags. The remaining
// integrity signals (geo-fence, GPS accuracy, three-way geo cross-check, duplicate/before≠after)
// do not depend on one-person-per-ID and are unaffected.
