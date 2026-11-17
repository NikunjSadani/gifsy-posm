import { Jimp } from 'jimp';
import {
  watermarkImage,
  normalizeCaption,
  sniffImageMime,
  drawWatermark,
  wrapCaption,
  decodeImage,
} from './watermark.util';

/** Build a real encoded image of a solid colour for round-trip tests. */
async function makeImage(mime: 'image/png' | 'image/jpeg', w = 96, h = 64): Promise<Buffer> {
  const img = new Jimp({ width: w, height: h, color: 0x3366ccff });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (img as any).getBuffer(mime);
}

describe('watermark.util', () => {
  describe('normalizeCaption', () => {
    it('uppercases and maps unsupported chars (incl. the middle-dot) to spaces', () => {
      // `·` is not in the glyph set → space; lowercase → uppercase.
      expect(normalizeCaption('Site7 · abc')).toBe('SITE7   ABC');
    });
  });

  describe('sniffImageMime', () => {
    it('detects png/jpeg and rejects non-images', () => {
      expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe('image/png');
      expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).toBe('image/jpeg');
      expect(sniffImageMime(Buffer.from('%PDF-1.4'))).toBeNull();
      expect(sniffImageMime(Buffer.from([]))).toBeNull();
    });
  });

  describe('watermarkImage', () => {
    it('returns a DIFFERENT buffer that is still the same image type (png)', async () => {
      const original = await makeImage('image/png');
      const stamped = await watermarkImage(original, 'ST01 | RAVI | 12.34567,77.65432 | 2026-08-27T10:00:00.000Z');
      expect(stamped).not.toBeNull();
      expect(Buffer.compare(stamped as Buffer, original)).not.toBe(0);
      expect(sniffImageMime(stamped as Buffer)).toBe('image/png');
    });

    it('preserves jpeg type', async () => {
      const original = await makeImage('image/jpeg');
      const stamped = await watermarkImage(original, 'ST01 | RAVI');
      expect(stamped).not.toBeNull();
      expect(sniffImageMime(stamped as Buffer)).toBe('image/jpeg');
    });

    it('full view wraps a long caption to 2 lines instead of clipping the time zone', async () => {
      // 300 px wide → scale 1 → ~49 chars per line; this India-time caption is ~67 chars.
      const original = await new Jimp({ width: 300, height: 200, color: 0xffffffff }).getBuffer('image/png');
      const cap = 'KWO210283 | IMRAN SHAIKH | 19.16066,72.85966 | 12 Nov 2026 10:38:00 AM IST';
      const stamped = await watermarkImage(original, cap);
      const { img } = (await decodeImage(stamped as Buffer))!;
      const { width, height, data } = img.bitmap;
      let dark = 0;
      for (let y = 0; y < height; y++) if (data[(y * width + 1) * 4] < 200) dark++;
      expect(dark).toBe(2 * 7 + 1 + 4); // two text lines + gap + padding
    });

    it('returns null for a non-decodable (non-image) buffer', async () => {
      const notAnImage = Buffer.from('this is not an image at all, just text');
      expect(await watermarkImage(notAnImage, 'X')).toBeNull();
    });
  });

  describe('wrapCaption (thumbnail strip)', () => {
    it('keeps a caption that fits on one line', () => {
      expect(wrapCaption('ST01 | RAVI', 20, 2)).toEqual(['ST01 | RAVI']);
    });

    it('breaks at the " | " separators, at most maxLines lines', () => {
      expect(wrapCaption('ST01 | RAVI KUMAR | 12.34567,77.65432 | 2026-08-27 10:00Z', 40, 2)).toEqual([
        'ST01 | RAVI KUMAR | 12.34567,77.65432',
        '2026-08-27 10:00Z',
      ]);
    });

    it('hard-breaks a field longer than a line and clips beyond maxLines', () => {
      expect(wrapCaption('ABCDEFGHIJ | KL', 4, 2)).toEqual(['ABCD', 'EFGH']);
    });
  });

  describe('drawWatermark', () => {
    const darkRows = (img: InstanceType<typeof Jimp>) => {
      const { width, height, data } = img.bitmap;
      let n = 0;
      for (let y = 0; y < height; y++) if (data[(y * width + 1) * 4] < 200) n++; // x=1: strip, never a glyph
      return n;
    };

    it('default (full view) = ONE line strip, identical to maxLines:1', () => {
      const a = new Jimp({ width: 300, height: 200, color: 0xffffffff });
      const b = new Jimp({ width: 300, height: 200, color: 0xffffffff });
      const cap = 'ST01 | RAVI | 12.34567,77.65432 | 2026-08-27T10:00:00.000Z';
      drawWatermark(a, cap);
      drawWatermark(b, cap, { maxLines: 1 });
      expect(Buffer.compare(Buffer.from(a.bitmap.data), Buffer.from(b.bitmap.data))).toBe(0);
      expect(darkRows(a)).toBe(7 + 4); // textH + 2·pad at scale 1
    });

    it('maxLines:2 grows the strip to two text lines when the caption overflows', () => {
      const img = new Jimp({ width: 300, height: 200, color: 0xffffffff });
      drawWatermark(img, 'ST01 | RAVI KUMAR | 12.34567,77.65432 | 2026-08-27 10:00Z', { maxLines: 2 });
      expect(darkRows(img)).toBe(2 * 7 + 1 + 4);
    });

    it('mutates the bitmap (bottom strip pixels change)', () => {
      const img = new Jimp({ width: 96, height: 64, color: 0xffffffff });
      const before = Buffer.from(img.bitmap.data);
      drawWatermark(img, 'ABC 123');
      expect(Buffer.compare(Buffer.from(img.bitmap.data), before)).not.toBe(0);
    });
  });
});
