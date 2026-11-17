/**
 * media-variant.util.ts — the DERIVED, cacheable renditions of a stored capture photo served by
 * `GET /v1/media/view` (`size=thumb` → small JPEG; no `size` → full view with the evidence watermark).
 *
 * The stored ORIGINAL is never modified (duplicate SHA-256, before≠after perceptual diff and per-photo
 * geo all read it). A rendition is generated once, written back through StorageService under a
 * DERIVED key, and served from there on later views (see MediaVariantService).
 *
 * ── Where derived objects live (and why they can't be requested directly) ──────────────────────
 *   posm-media-derived/<clientId>/<sha256(originalKey)[0..32]>/<variant>-<ver>-<sha256(caption)[0..16]>
 * A separate TOP-LEVEL prefix (still tenant-foldered by the original key's clientId), deliberately NOT
 * under `posm-media/`: PosmMediaService.viewMedia/authorizeView only accept `posm-media/…` keys, and
 * every submission path (recce / install / posm-type / manual) only accepts `posm-media/<tenant>/…`
 * keys — so a derived key can never be streamed as `key=` (bypassing the vendor-fleet check) nor be
 * submitted as someone's "own" photo. The separate prefix also makes it POSSIBLE to give derived
 * objects their own bucket lifecycle rule (e.g. delete after N days — they regenerate on demand);
 * NO such rule exists today (owner decision pending). Superseded renditions (after a caption change
 * or a RENDER_VERSION bump) are NOT cleaned up by the app — only such a rule would remove them.
 *
 * The caption hash is part of the key: when a pre-submit photo later gains its caption (its recce /
 * install is submitted) or the provenance changes, the key changes → a fresh rendition is generated;
 * a stale un-watermarked / wrong-caption copy is never served. `RENDER_VERSION` invalidates every
 * cached rendition when the rendering itself changes (bump it when you change the watermark / thumb).
 */

import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { decodeImage, drawWatermark } from './watermark.util';

export type MediaVariant = 'full' | 'thumb';

/**
 * Longest side of a thumbnail, in px. The largest list/grid tile in the platform is ~180 CSS px (the
 * field install page's recce-reference pane on a phone; queue/report tiles are 44–96 px), so 400 px
 * covers it at DPR 2 (and the 44–96 px tiles even at DPR 3+), while a typical thumb is ~20–40 KB vs a
 * 1–5 MB original. The 5×7 evidence font renders at scale 1 (7 px glyphs) — crisp at this size.
 */
export const THUMB_MAX_SIDE = 400;
/** JPEG quality for thumbnails — visually clean at 400 px, ~2× smaller than the default 100. */
export const THUMB_JPEG_QUALITY = 80;
/** Bump to invalidate every cached rendition after a rendering change. */
export const RENDER_VERSION = 'v3'; // v3: full view wraps to 2 lines (IST stamp); v2: EXIF + 2-line thumb caption
/** Top-level prefix for derived renditions — NOT under `posm-media/` (see header). */
export const DERIVED_MEDIA_PREFIX = 'posm-media-derived/';

/** Strictly validate the `size` query param: absent → full, `thumb` → thumb, anything else → 400. */
export function parseMediaVariant(size: unknown): MediaVariant {
  if (size === undefined) return 'full';
  if (size === 'thumb') return 'thumb';
  throw new BadRequestException('Invalid size (allowed: thumb)');
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * The derived object key for `originalKey` rendered as `variant` with `caption` (null = no
 * provenance yet). `originalKey` MUST already be authorized (`posm-media/<clientId>/…`); the tenant
 * folder is taken from it, and the rest is hashed so no caller-controlled text reaches the path.
 */
export function derivedMediaKey(originalKey: string, variant: MediaVariant, caption: string | null): string {
  const clientId = originalKey.split('/')[1];
  const capHash = caption ? sha256(caption).slice(0, 16) : 'nocaption0000000';
  const name = variant === 'thumb' ? `thumb${THUMB_MAX_SIDE}` : 'full';
  return `${DERIVED_MEDIA_PREFIX}${clientId}/${sha256(originalKey).slice(0, 32)}/${name}-${RENDER_VERSION}-${capHash}`;
}

/**
 * Render the thumbnail: decode → scale to fit THUMB_MAX_SIDE (never upscale) → flatten any
 * transparency onto white (JPEG has no alpha) → composite the evidence strip at THUMBNAIL scale (so
 * the caption stays legible instead of being shrunk to illegible from the full-res strip), wrapping
 * to at most 2 lines → JPEG. Pass the COMPACT caption (see thumbCaption in the controller). The
 * decode is guarded (decode-bomb refusal) and EXIF-upright (decodeImage).
 * Returns `null` when the bytes are not decodable (webp / PDF / corrupt) — the caller then serves
 * the original. Never throws.
 */
export async function renderThumbnail(bytes: Buffer, caption: string | null): Promise<Buffer | null> {
  try {
    const decoded = await decodeImage(bytes);
    if (!decoded) return null;
    const { img } = decoded;
    const { width, height } = img.bitmap;
    if (!(width > 0) || !(height > 0)) return null;
    if (Math.max(width, height) > THUMB_MAX_SIDE) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (img as any).scaleToFit({ w: THUMB_MAX_SIDE, h: THUMB_MAX_SIDE });
    }
    flattenOnWhite(img.bitmap.data);
    // Thumb caption may wrap to 2 lines so the timestamp/coords aren't clipped at 300–400 px wide.
    if (caption) drawWatermark(img, caption, { maxLines: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return await (img as any).getBuffer('image/jpeg', { quality: THUMB_JPEG_QUALITY });
  } catch {
    return null;
  }
}

/** Composite RGBA pixels over opaque white in place (cheap at thumbnail size). */
function flattenOnWhite(data: Buffer | Uint8Array): void {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 255) continue;
    const f = a / 255;
    data[i] = Math.round(data[i] * f + 255 * (1 - f));
    data[i + 1] = Math.round(data[i + 1] * f + 255 * (1 - f));
    data[i + 2] = Math.round(data[i + 2] * f + 255 * (1 - f));
    data[i + 3] = 255;
  }
}
