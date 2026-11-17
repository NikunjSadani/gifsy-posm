import { Jimp } from 'jimp';
import { MAX_DECODE_MEGAPIXELS, readImageDimensions, decodeRefusal, readJpegExifOrientation } from './image-guard';

async function enc(mime: 'image/png' | 'image/jpeg' | 'image/bmp' | 'image/gif', w: number, h: number): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (new Jimp({ width: w, height: h, color: 0x336699ff }) as any).getBuffer(mime);
}

/** A PNG whose IHDR CLAIMS w×h (pixel data is irrelevant — the guard must refuse before decoding). */
function fakePng(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

/** A JPEG whose SOF0 CLAIMS w×h. */
function fakeJpeg(w: number, h: number): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 (len 4)
    0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 0x01, 0x01, 0x11, 0x00,
  ]);
}

/** Insert an APP1 EXIF segment (big-endian TIFF) carrying Orientation = `o` right after SOI. */
function withExifOrientation(jpeg: Buffer, o: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // MM, 42, IFD0 @ 8
    0x00, 0x01, // 1 entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00, // Orientation SHORT = o
    0x00, 0x00, 0x00, 0x00, // next IFD
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const seg = Buffer.alloc(4);
  seg.writeUInt16BE(0xffe1, 0);
  seg.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), seg, payload, jpeg.subarray(2)]);
}

describe('image-guard', () => {
  describe('readImageDimensions (header only — no decode)', () => {
    it.each([['image/png'], ['image/jpeg'], ['image/bmp'], ['image/gif']] as const)('reads %s', async (mime) => {
      expect(readImageDimensions(await enc(mime, 123, 45))).toEqual({ width: 123, height: 45 });
    });

    it('reads a JPEG SOF after other segments', () => {
      expect(readImageDimensions(fakeJpeg(8000, 6000))).toEqual({ width: 8000, height: 6000 });
    });

    it('returns null for unknown / truncated / non-image input', () => {
      expect(readImageDimensions(Buffer.from('%PDF-1.4'))).toBeNull();
      expect(readImageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
      expect(readImageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBeNull();
      expect(readImageDimensions(Buffer.alloc(0))).toBeNull();
    });
  });

  describe('decodeRefusal', () => {
    it(`refuses a header claiming more than ${MAX_DECODE_MEGAPIXELS} MP (decode bomb) — PNG and JPEG`, () => {
      expect(decodeRefusal(fakePng(20000, 20000))).toMatch(/too large/);
      expect(decodeRefusal(fakeJpeg(65000, 65000))).toMatch(/too large/);
    });

    it('allows a normal phone photo size (12 MP / 4000×3000) and a 40 MP image', () => {
      expect(decodeRefusal(fakePng(4000, 3000))).toBeNull();
      expect(decodeRefusal(fakeJpeg(8000, 5000))).toBeNull();
    });

    it('refuses an image whose dimensions cannot be read, or are zero', () => {
      expect(decodeRefusal(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toMatch(/unreadable/);
      expect(decodeRefusal(fakePng(0, 10))).toMatch(/unreadable/);
    });
  });

  describe('readJpegExifOrientation', () => {
    it('reads the Orientation tag from an EXIF APP1 segment', async () => {
      const jpg = await enc('image/jpeg', 40, 20);
      expect(readJpegExifOrientation(withExifOrientation(jpg, 6))).toBe(6);
      expect(readJpegExifOrientation(withExifOrientation(jpg, 3))).toBe(3);
    });

    it('defaults to 1 with no EXIF, for non-JPEG, and on a malformed segment', async () => {
      expect(readJpegExifOrientation(await enc('image/jpeg', 4, 4))).toBe(1);
      expect(readJpegExifOrientation(await enc('image/png', 4, 4))).toBe(1);
      const bad = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
      expect(readJpegExifOrientation(bad)).toBe(1);
    });
  });
});
