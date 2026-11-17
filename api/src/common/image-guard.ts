/**
 * image-guard.ts — cheap, header-only checks that run BEFORE any jimp decode.
 *
 * Decode-bomb guard: a small file can declare enormous dimensions (a 5 MB-capped upload can still
 * claim 30,000×30,000 px — a ~3.6 GB RGBA bitmap). jimp's pure-JS decoders allocate the full bitmap
 * synchronously on the event loop, so every decode site (media-view renditions, the upload quality
 * check, the perceptual diff, the PPTX export) first reads width/height from the JPEG SOF / PNG IHDR
 * / GIF / BMP header and refuses anything over MAX_DECODE_MEGAPIXELS (or whose size can't be read).
 * jpeg-js additionally gets JPEG_DECODE_OPTS as a second line of defence.
 *
 * EXIF orientation: the raw-decoder path (no `Jimp.read`, see watermark.util) skips jimp's EXIF
 * auto-rotate, so a portrait phone JPEG stored with an Orientation tag would render sideways once
 * re-encoded (the re-encode drops EXIF). `readJpegExifOrientation` reads the tag (no new dependency)
 * and `applyExifOrientation` rotates/flips the bitmap in place.
 */

/** Refuse decoding anything larger than this (40 MP ≈ 7,300×5,475; a 12 MP phone photo is 4000×3000). */
export const MAX_DECODE_MEGAPIXELS = 40;

/** Passed to jpeg-js (via jimp's jpeg decoder options) — the decoder's own hard caps. */
export const JPEG_DECODE_OPTS = { maxResolutionInMP: MAX_DECODE_MEGAPIXELS, maxMemoryUsageInMB: 512 } as const;

export interface ImageDimensions {
  width: number;
  height: number;
}

/** Width/height from the image header (JPEG / PNG / GIF / BMP), or null when unknown/unreadable. */
export function readImageDimensions(b: Buffer | null | undefined): ImageDimensions | null {
  if (!b || b.length < 10) return null;
  // PNG: 8-byte signature, then the IHDR chunk (len, "IHDR", width, height — big-endian).
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    if (b.length < 24 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  // GIF: logical screen width/height, little-endian, at 6/8.
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  // BMP: BITMAPINFOHEADER width/height (int32 LE; height negative for top-down).
  if (b[0] === 0x42 && b[1] === 0x4d) {
    if (b.length < 26) return null;
    return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
  }
  // JPEG: walk the marker segments to the first SOFn.
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; } // fill byte
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; } // standalone
      if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS before any SOF
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (i + 9 > b.length) return null;
        return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  return null; // TIFF/other: not readable here → refused by decodeRefusal (uploads never store TIFF)
}

/**
 * Why `bytes` must NOT be decoded, or null when it's safe to. Unreadable or zero dimensions are
 * refused too (a decoder would fail anyway, and a header we can't parse is not one we trust).
 */
export function decodeRefusal(bytes: Buffer): string | null {
  const d = readImageDimensions(bytes);
  if (!d || !(d.width > 0) || !(d.height > 0)) return 'unreadable image dimensions';
  const mp = (d.width * d.height) / 1_000_000;
  if (mp > MAX_DECODE_MEGAPIXELS) {
    return `image too large to decode (${d.width}×${d.height} = ${mp.toFixed(1)} MP > ${MAX_DECODE_MEGAPIXELS} MP)`;
  }
  return null;
}

/** EXIF Orientation (1–8) of a JPEG, or 1 when absent / not a JPEG / malformed. Never throws. */
export function readJpegExifOrientation(b: Buffer | null | undefined): number {
  try {
    if (!b || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return 1;
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) return 1;
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return 1;
      const start = i + 4;
      const end = Math.min(b.length, i + 2 + len);
      if (marker === 0xe1 && end - start > 14 && b.toString('binary', start, start + 6) === 'Exif\0\0') {
        return orientationFromTiff(b.subarray(start + 6, end));
      }
      i += 2 + len;
    }
    return 1;
  } catch {
    return 1;
  }
}

function orientationFromTiff(t: Buffer): number {
  if (t.length < 8) return 1;
  const le = t[0] === 0x49 && t[1] === 0x49;
  const be = t[0] === 0x4d && t[1] === 0x4d;
  if (!le && !be) return 1;
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const ifd = u32(4);
  if (ifd + 2 > t.length) return 1;
  const count = u16(ifd);
  for (let n = 0; n < count; n++) {
    const e = ifd + 2 + n * 12;
    if (e + 12 > t.length) return 1;
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

/** A decoded RGBA bitmap (jimp's `img.bitmap` shape). */
export interface RgbaBitmap {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Rotate/flip `bmp` IN PLACE so it displays upright for EXIF `orientation` (2–8; 1 = no-op). Same
 * pixel mapping as jimp's own exifRotate (reference: sylvana.net/jpegcrop/exif_orientation.html).
 */
export function applyExifOrientation(bmp: RgbaBitmap, orientation: number): void {
  if (!(orientation >= 2 && orientation <= 8)) return;
  const w = bmp.width;
  const h = bmp.height;
  const swap = orientation > 4;
  const nw = swap ? h : w;
  const nh = swap ? w : h;
  const map: (x: number, y: number) => [number, number] = (() => {
    switch (orientation) {
      case 2: return (x: number, y: number) => [w - x - 1, y] as [number, number];
      case 3: return (x: number, y: number) => [w - x - 1, h - y - 1] as [number, number];
      case 4: return (x: number, y: number) => [x, h - y - 1] as [number, number];
      case 5: return (x: number, y: number) => [y, x] as [number, number];
      case 6: return (x: number, y: number) => [y, h - x - 1] as [number, number];
      case 7: return (x: number, y: number) => [w - y - 1, h - x - 1] as [number, number];
      default: return (x: number, y: number) => [w - y - 1, x] as [number, number]; // 8
    }
  })();
  const src = bmp.data;
  const out = Buffer.alloc(src.length);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const [sx, sy] = map(x, y);
      src.copy(out, (y * nw + x) * 4, (sy * w + sx) * 4, (sy * w + sx) * 4 + 4);
    }
  }
  bmp.data = out;
  bmp.width = nw;
  bmp.height = nh;
}
