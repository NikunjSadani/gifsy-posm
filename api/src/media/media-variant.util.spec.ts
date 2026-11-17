import { Jimp, defaultFormats } from 'jimp';
import {
  THUMB_MAX_SIDE,
  DERIVED_MEDIA_PREFIX,
  derivedMediaKey,
  parseMediaVariant,
  renderThumbnail,
} from './media-variant.util';
import { sniffImageMime, watermarkImage } from './watermark.util';
import { BadRequestException } from '@nestjs/common';
import * as imageGuard from '../common/image-guard';

/** Insert an APP1 EXIF segment (big-endian TIFF) carrying Orientation = `o` right after SOI. */
function withExifOrientation(jpeg: Buffer, o: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const seg = Buffer.alloc(4);
  seg.writeUInt16BE(0xffe1, 0);
  seg.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), seg, payload, jpeg.subarray(2)]);
}

const KEY = 'posm-media/c1/2026-11/0b6c-uuid-recce.jpg';

async function makeImage(mime: 'image/png' | 'image/jpeg', w: number, h: number, color = 0x3366ccff): Promise<Buffer> {
  const img = new Jimp({ width: w, height: h, color });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (img as any).getBuffer(mime);
}

async function decode(buf: Buffer) {
  const mime = sniffImageMime(buf)!;
  for (const make of defaultFormats) {
    const f = make();
    if (f.mime === mime && f.decode) return Jimp.fromBitmap(await (f.decode as unknown as (b: Buffer) => Promise<never>)(buf));
  }
  throw new Error('no decoder');
}

/** Mean luminance of the bottom `rows` rows vs the top `rows` rows. */
function bandLuma(img: Awaited<ReturnType<typeof decode>>, fromBottom: boolean, rows: number): number {
  const { width, height, data } = img.bitmap;
  let sum = 0;
  let n = 0;
  for (let y = fromBottom ? height - rows : 0; y < (fromBottom ? height : rows); y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      n++;
    }
  }
  return sum / n;
}

describe('media-variant.util', () => {
  describe('parseMediaVariant', () => {
    it('absent → full; "thumb" → thumb', () => {
      expect(parseMediaVariant(undefined)).toBe('full');
      expect(parseMediaVariant('thumb')).toBe('thumb');
    });

    it.each([['foo'], [''], ['THUMB'], ['full'], [' thumb']])('rejects %p with a 400', (v) => {
      expect(() => parseMediaVariant(v)).toThrow(BadRequestException);
    });

    it('rejects a repeated param (array) with a 400', () => {
      expect(() => parseMediaVariant(['thumb', 'thumb'] as unknown as string)).toThrow(BadRequestException);
    });
  });

  describe('derivedMediaKey', () => {
    it('lives under the derived prefix, in the ORIGINAL key\'s tenant folder — never under posm-media/', () => {
      const k = derivedMediaKey(KEY, 'thumb', 'ST01 | RAVI');
      expect(k.startsWith(`${DERIVED_MEDIA_PREFIX}c1/`)).toBe(true);
      expect(k.startsWith('posm-media/')).toBe(false);
      expect(k).toMatch(/^posm-media-derived\/c1\/[0-9a-f]{32}\/thumb400-v3-[0-9a-f]{16}$/);
    });

    it('is deterministic, and differs by variant, caption and original key', () => {
      const a = derivedMediaKey(KEY, 'thumb', 'ST01');
      expect(derivedMediaKey(KEY, 'thumb', 'ST01')).toBe(a);
      expect(derivedMediaKey(KEY, 'full', 'ST01')).not.toBe(a);
      expect(derivedMediaKey(KEY, 'thumb', 'ST02')).not.toBe(a); // caption change → new object
      expect(derivedMediaKey(KEY, 'thumb', null)).not.toBe(a); // pre-submit (no caption) ≠ captioned
      expect(derivedMediaKey('posm-media/c1/2026-11/other.jpg', 'thumb', 'ST01')).not.toBe(a);
    });
  });

  describe('renderThumbnail', () => {
    it(`downscales a large image to a JPEG whose longest side is ${THUMB_MAX_SIDE}px (aspect kept)`, async () => {
      const src = await makeImage('image/png', 1600, 900);
      const out = await renderThumbnail(src, 'ST01 | RAVI');
      expect(out).not.toBeNull();
      expect(sniffImageMime(out!)).toBe('image/jpeg');
      const img = await decode(out!);
      expect(Math.max(img.bitmap.width, img.bitmap.height)).toBe(THUMB_MAX_SIDE);
      expect(img.bitmap.height).toBe(225);
      expect(out!.length).toBeLessThan(src.length);
    });

    it('never upscales a small image', async () => {
      const out = await renderThumbnail(await makeImage('image/jpeg', 120, 80), null);
      const img = await decode(out!);
      expect([img.bitmap.width, img.bitmap.height]).toEqual([120, 80]);
    });

    it('carries the evidence strip (darkened bottom band with glyphs) when captioned; none without a caption', async () => {
      const src = await makeImage('image/png', 1600, 1200, 0xc8c8c8ff);
      const stamped = await decode((await renderThumbnail(src, 'ST01 | RAVI | 12.34567,77.65432'))!);
      const plain = await decode((await renderThumbnail(src, null))!);
      // bottom band darker than the top on the stamped thumb; uniform on the plain one
      expect(bandLuma(stamped, true, 4)).toBeLessThan(bandLuma(stamped, false, 4) - 40);
      expect(Math.abs(bandLuma(plain, true, 4) - bandLuma(plain, false, 4))).toBeLessThan(5);
      // white glyph pixels exist inside the strip
      const { width, height, data } = stamped.bitmap;
      let bright = 0;
      for (let y = height - 10; y < height; y++) {
        for (let x = 0; x < width; x++) if (data[(y * width + x) * 4] > 230) bright++;
      }
      expect(bright).toBeGreaterThan(20);
    });

    it('flattens transparency onto white (a transparent PNG does not turn black as JPEG)', async () => {
      const src = await makeImage('image/png', 200, 100, 0x00000000);
      const img = await decode((await renderThumbnail(src, null))!);
      expect(bandLuma(img, false, 10)).toBeGreaterThan(240);
    });

    it('applies EXIF orientation: a landscape-stored JPEG tagged Orientation=6 becomes an upright portrait thumb', async () => {
      // 40×20 stored pixels: left half red, right half blue. Rotate 90° CW → 20×40, red on TOP.
      const img = new Jimp({ width: 40, height: 20, color: 0x0000ffff });
      for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) img.setPixelColor(0xff0000ff, x, y);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const jpg: Buffer = await (img as any).getBuffer('image/jpeg');
      const out = await decode((await renderThumbnail(withExifOrientation(jpg, 6), null))!);
      expect([out.bitmap.width, out.bitmap.height]).toEqual([20, 40]);
      const px = (x: number, y: number) => out.bitmap.data.subarray((y * 20 + x) * 4, (y * 20 + x) * 4 + 3);
      expect(px(10, 5)[0]).toBeGreaterThan(200); // top: red
      expect(px(10, 5)[2]).toBeLessThan(60);
      expect(px(10, 35)[2]).toBeGreaterThan(200); // bottom: blue
    });

    it('DECODE-BOMB guard: a header claiming > 40 MP is refused (null → original served), never decoded', async () => {
      const bomb = await makeImage('image/png', 8, 8);
      bomb.writeUInt32BE(20000, 16);
      bomb.writeUInt32BE(20000, 20);
      expect(await renderThumbnail(bomb, 'X')).toBeNull();
      const spy = jest.spyOn(imageGuard, 'decodeRefusal').mockReturnValue('image too large to decode');
      try {
        expect(await renderThumbnail(await makeImage('image/png', 50, 50), 'X')).toBeNull();
        expect(await watermarkImage(await makeImage('image/png', 50, 50), 'X')).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it('returns null for undecodable bytes (webp / non-image)', async () => {
      const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
      expect(await renderThumbnail(webp, 'X')).toBeNull();
      expect(await renderThumbnail(Buffer.from('not an image'), 'X')).toBeNull();
    });
  });
});
