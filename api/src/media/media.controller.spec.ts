import { BadRequestException, ForbiddenException, NotFoundException, ServiceUnavailableException, StreamableFile } from '@nestjs/common';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '../common/guards/roles.guard';
import { Jimp, defaultFormats } from 'jimp';
import { MediaController, MEDIA_RETRY_AFTER_SECONDS, formatIst } from './media.controller';
import { MediaRenderBusyError, MediaVariantService } from './media-variant.service';
import { derivedMediaKey, THUMB_MAX_SIDE } from './media-variant.util';
import { sniffImageMime } from './watermark.util';
import { PosmMediaService } from '../capture/posm-media.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import type { CaptureIntegrityService } from '../capture-integrity/capture-integrity.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

const USER: JwtPayload = { sub: 'u1', role: 'GIFSY_ADMIN', clientId: 'c1', phone: '', name: 'Op' };
const KEY = 'posm-media/c1/2026-11/uuid-photo.png';

async function streamToBuffer(sf: StreamableFile): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of sf.getStream()) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function makePng(w = 96, h = 64): Promise<Buffer> {
  const img = new Jimp({ width: w, height: h, color: 0x224488ff });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (img as any).getBuffer('image/png');
}

/** A photo-like (high-entropy) PNG — a solid colour compresses to almost nothing. */
async function makeNoisyPng(w: number, h: number): Promise<Buffer> {
  const img = new Jimp({ width: w, height: h, color: 0x224488ff });
  const d = img.bitmap.data;
  let s = 7;
  for (let i = 0; i < d.length; i += 4) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    d[i] = s & 255; d[i + 1] = (s >> 8) & 255; d[i + 2] = (s >> 16) & 255;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (img as any).getBuffer('image/png');
}

async function dims(buf: Buffer): Promise<{ w: number; h: number }> {
  const mime = sniffImageMime(buf)!;
  for (const make of defaultFormats) {
    const f = make();
    if (f.mime === mime && f.decode) {
      const bm = await (f.decode as unknown as (b: Buffer) => Promise<{ width: number; height: number }>)(buf);
      return { w: bm.width, h: bm.height };
    }
  }
  throw new Error('undecodable');
}

const RECCE_ROW = (vendorId = 'vA', siteCode = 'ST01') => ({
  photo: { key: KEY, geo: { lat: 12.34567, lng: 77.65432 } },
  recce: {
    capturedAt: new Date('2026-08-27T10:00:00.000Z'),
    captureLat: null,
    captureLng: null,
    site: { code: siteCode, vendorId },
    submittedBy: { name: 'Ravi' },
  },
});

/**
 * Real PosmMediaService + real MediaVariantService over an in-memory storage + a fake Prisma, so the
 * tenant/vendor checks, the cache and the bypass refusal are exercised exactly as wired in prod.
 */
function setup() {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const storage = {
    generateKey: jest.fn(),
    uploadFile: jest.fn(async (bytes: Buffer, key: string, contentType: string) => {
      objects.set(key, { bytes, contentType });
      return `mem://${key}`;
    }),
    downloadBytes: jest.fn(async (key: string) => objects.get(key) ?? null),
    readIfExists: jest.fn(async (key: string) => objects.get(key) ?? null),
  };
  // Evidence lookup: the raw `photo->>'key'` query; which table is decided from the SQL text.
  let recceRow: ReturnType<typeof RECCE_ROW> | null = null;
  let installRow: Record<string, unknown> | null = null;
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('"vendorId"')) {
        // vendor-ownership query: every owning row's site vendor (recce + install)
        if (!vals.includes(KEY)) return [];
        const ids: Array<{ vendorId: string | null }> = [];
        if (recceRow) ids.push({ vendorId: recceRow.recce.site.vendorId });
        const inst = installRow as { installation?: { site?: { vendorId?: string } } } | null;
        if (inst?.installation?.site) ids.push({ vendorId: inst.installation.site.vendorId ?? null });
        return ids;
      }
      if (sql.includes('recce_posms')) return recceRow && vals[0] === KEY ? [{ id: 'rp1' }] : [];
      if (sql.includes('install_posms')) return installRow && vals[0] === KEY ? [{ id: 'ip1' }] : [];
      return [];
    }),
    reccePosm: { findUnique: jest.fn(async () => recceRow) },
    installPosm: { findUnique: jest.fn(async () => installRow) },
  };
  const media = new PosmMediaService(storage as unknown as StorageService, prisma as unknown as PrismaService);
  const variants = new MediaVariantService(storage as unknown as StorageService);
  const integrity = {
    qualityFlags: jest.fn().mockResolvedValue({
      blur: false, blank: false, lowLight: false, overexposed: false, duplicate: false, lowAccuracy: false,
    }),
  };
  const controller = new MediaController(
    media,
    prisma as unknown as PrismaService,
    integrity as unknown as CaptureIntegrityService,
    variants,
  );
  return {
    controller, media, variants, storage, prisma, objects, integrity,
    setRecce: (r: ReturnType<typeof RECCE_ROW> | null) => { recceRow = r; },
    setInstall: (r: Record<string, unknown> | null) => { installRow = r; },
  };
}

describe('MediaController', () => {
  // ── Upload ────────────────────────────────────────────────────────────────

  describe('upload', () => {
    it('passes the file through to uploadMedia and returns { key, quality } from the integrity service', async () => {
      const { controller, media, integrity } = setup();
      const file = { buffer: Buffer.from([0xff, 0xd8, 0xff]), size: 3, originalname: 'p.jpg' } as Express.Multer.File;
      const upload = jest.spyOn(media, 'uploadMedia').mockResolvedValue({
        key: 'posm-media/c1/abc.jpg',
        fileUrl: 'gs://x',
        mimeType: 'image/jpeg',
        fileSizeBytes: 3,
      });
      integrity.qualityFlags.mockResolvedValue({
        blur: true, blank: false, lowLight: false, overexposed: true, duplicate: false, lowAccuracy: false,
      });

      const res = await controller.upload(USER, file);

      expect(upload).toHaveBeenCalledWith(USER, file);
      expect(integrity.qualityFlags).toHaveBeenCalledWith(file.buffer, { duplicate: false, accuracy: null });
      // PINNED upload contract: only image-content flags surfaced.
      expect(res).toEqual({
        key: 'posm-media/c1/abc.jpg',
        quality: { blur: true, blank: false, lowLight: false, overexposed: true },
      });
    });
  });

  // ── View (full) ───────────────────────────────────────────────────────────

  describe('view — full size (no `size`)', () => {
    it('watermarks an image WITH provenance (bytes differ, image type preserved)', async () => {
      const t = setup();
      const original = await makePng();
      t.objects.set(KEY, { bytes: original, contentType: 'image/png' });
      t.setRecce(RECCE_ROW());

      const out = await streamToBuffer(await t.controller.view(USER, KEY));

      expect(Buffer.compare(out, original)).not.toBe(0);
      expect(sniffImageMime(out)).toBe('image/png');
      // the stored ORIGINAL is untouched (anti-fraud hashes read it)
      expect(t.objects.get(KEY)!.bytes).toBe(original);
    });

    it('resolves provenance from InstallPosm when no ReccePosm matches', async () => {
      const t = setup();
      const original = await makePng();
      t.objects.set(KEY, { bytes: original, contentType: 'image/png' });
      t.setInstall({
        photo: { key: KEY },
        captureLat: 1.5,
        captureLng: 2.5,
        installation: { capturedAt: new Date('2026-08-27T11:00:00.000Z'), site: { code: 'ST02', vendorId: 'vA' }, submittedBy: { name: 'Asha' } },
      });

      const out = await streamToBuffer(await t.controller.view(USER, KEY));

      expect(t.prisma.installPosm.findUnique).toHaveBeenCalled();
      expect(Buffer.compare(out, original)).not.toBe(0);
      expect(sniffImageMime(out)).toBe('image/png');
    });

    it('serves the ORIGINAL unchanged when there is NO provenance (pre-submit photo) — nothing cached', async () => {
      const t = setup();
      const original = await makePng();
      t.objects.set(KEY, { bytes: original, contentType: 'image/png' });

      const out = await streamToBuffer(await t.controller.view(USER, KEY));

      expect(Buffer.compare(out, original)).toBe(0);
      expect([...t.objects.keys()]).toEqual([KEY]);
    });

    it('serves a NON-IMAGE (undecodable) buffer unchanged even with provenance', async () => {
      const t = setup();
      const notImage = Buffer.from('definitely not a decodable image payload');
      t.objects.set(KEY, { bytes: notImage, contentType: 'image/png' });
      t.setRecce(RECCE_ROW());

      const out = await streamToBuffer(await t.controller.view(USER, KEY));

      expect(Buffer.compare(out, notImage)).toBe(0);
      expect([...t.objects.keys()]).toEqual([KEY]); // a fallback is never cached
    });

    it('stores the watermarked full view ONCE and serves later views from the cache', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      const render = jest.spyOn(t.variants, 'getOrCreate');

      const first = await streamToBuffer(await t.controller.view(USER, KEY));
      const uploadsAfterFirst = t.storage.uploadFile.mock.calls.length;
      const downloadsAfterFirst = t.storage.downloadBytes.mock.calls.length;
      const second = await streamToBuffer(await t.controller.view(USER, KEY));

      expect(second.equals(first)).toBe(true);
      expect(uploadsAfterFirst).toBe(1);
      expect(t.storage.uploadFile).toHaveBeenCalledTimes(1); // not regenerated
      expect(t.storage.downloadBytes).toHaveBeenCalledTimes(downloadsAfterFirst); // original not re-read
      expect(render).toHaveBeenCalledTimes(2);
      expect((await render.mock.results[1].value).fromCache).toBe(true);
    });

    it('allows a short PRIVATE browser cache keyed on the cookie (no shared caches)', () => {
      const headers = (Reflect.getMetadata(HEADERS_METADATA, MediaController.prototype.view) ?? []) as Array<{
        name: string; value: string;
      }>;
      const get = (n: string) => headers.find((h) => h.name.toLowerCase() === n.toLowerCase())?.value;
      expect(get('Cache-Control')).toBe('private, max-age=300');
      expect(get('Vary')).toBe('Cookie');
      expect(get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('propagates the tenant denial and never queries provenance', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      const other: JwtPayload = { ...USER, role: 'CLIENT_ADMIN', clientId: 'c2' };

      await expect(t.controller.view(other, KEY)).rejects.toBeInstanceOf(NotFoundException);
      expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  // ── View (thumb) ──────────────────────────────────────────────────────────

  describe('view — size=thumb', () => {
    it(`returns a small JPEG (longest side ≤ ${THUMB_MAX_SIDE}px) that carries the evidence strip`, async () => {
      const t = setup();
      const original = await makeNoisyPng(800, 600);
      t.objects.set(KEY, { bytes: original, contentType: 'image/png' });
      t.setRecce(RECCE_ROW());

      const sf = await t.controller.view(USER, KEY, 'thumb');
      const out = await streamToBuffer(sf);

      expect(sniffImageMime(out)).toBe('image/jpeg');
      expect(sf.getHeaders().type).toBe('image/jpeg');
      const d = await dims(out);
      expect(Math.max(d.w, d.h)).toBeLessThanOrEqual(THUMB_MAX_SIDE);
      expect(d).toEqual({ w: 400, h: 300 });
      expect(out.length).toBeLessThan(original.length);
      // The thumb is keyed on (and stamped with) the COMPACT caption: India time, minute precision.
      // 10:00 UTC = 15:30 IST (owner 2026-11-17: readable India time, not UTC ISO).
      const compact = 'ST01 | Ravi | 12.34567,77.65432 | 27 Aug 2026 03:30 PM IST';
      const stored = t.objects.get(derivedMediaKey(KEY, 'thumb', compact));
      expect(stored?.bytes.equals(out)).toBe(true);
    });

    it('a walk-in outlet still on its provisional MAN- code is stamped "PROVISIONAL OUTLET", never the raw uuid', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      t.setRecce(RECCE_ROW('vA', 'MAN-d966530a-d8ac-4a78-aa13-6ceee222382a'));
      await t.controller.view(USER, KEY);
      const full = 'PROVISIONAL OUTLET | Ravi | 12.34567,77.65432 | 27 Aug 2026 03:30:00 PM IST';
      expect(t.objects.has(derivedMediaKey(KEY, 'full', full))).toBe(true);
    });

    it('full view stamps readable India time with seconds; the thumb uses the minute-precision form', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      await t.controller.view(USER, KEY);
      const full = 'ST01 | Ravi | 12.34567,77.65432 | 27 Aug 2026 03:30:00 PM IST';
      expect(t.objects.has(derivedMediaKey(KEY, 'full', full))).toBe(true);
    });

    it('full views render in the HIGH-priority lane, thumbnails in the LOW lane', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      const spy = jest.spyOn(t.variants, 'getOrCreate');
      await t.controller.view(USER, KEY);
      await t.controller.view(USER, KEY, 'thumb');
      expect(spy.mock.calls[0][2]).toBe('high');
      expect(spy.mock.calls[1][2]).toBe('low');
    });

    it('render queue full / timeout → 503 with Retry-After (the platform <img> retry re-requests once)', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      jest.spyOn(t.variants, 'getOrCreate').mockRejectedValueOnce(new MediaRenderBusyError('queue-full'));
      const res = { setHeader: jest.fn() };
      const err = await t.controller.view(USER, KEY, 'thumb', res as never).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', String(MEDIA_RETRY_AFTER_SECONDS));
    });

    it('a failed render is remembered: the next view serves the original WITHOUT re-attempting the render', async () => {
      const t = setup();
      const bomb = await makePng(8, 8);
      bomb.writeUInt32BE(20000, 16); // IHDR claims 20000×20000 → refused before decode
      bomb.writeUInt32BE(20000, 20);
      t.objects.set(KEY, { bytes: bomb, contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      jest.spyOn((t.controller as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
      const util = jest.requireActual('./media-variant.util');
      const render = jest.spyOn(util, 'renderThumbnail');

      const first = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));
      const second = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));

      expect(first.equals(bomb)).toBe(true);
      expect(second.equals(bomb)).toBe(true);
      expect(render).toHaveBeenCalledTimes(1);
      render.mockRestore();
    });

    it('second request is served from the cache — the generator is not called again', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      const util = jest.requireActual('./media-variant.util');
      const renderSpy = jest.spyOn(util, 'renderThumbnail');

      const a = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));
      const b = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));

      expect(b.equals(a)).toBe(true);
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(t.storage.uploadFile).toHaveBeenCalledTimes(1);
      renderSpy.mockRestore();
    });

    it('a caption change (pre-submit photo later submitted) regenerates — never the stale un-watermarked thumb', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });

      const pre = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb')); // no owning row yet
      t.setRecce(RECCE_ROW()); // recce submitted → caption now resolvable
      const post = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));
      t.setRecce(RECCE_ROW('vA', 'ST99')); // provenance edited → caption changes again
      const edited = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));

      expect(post.equals(pre)).toBe(false);
      expect(edited.equals(post)).toBe(false);
      expect(t.storage.uploadFile).toHaveBeenCalledTimes(3);
    });

    it('rejects an unknown size with a 400 BEFORE any storage/DB work', async () => {
      const t = setup();
      await expect(t.controller.view(USER, KEY, 'foo')).rejects.toBeInstanceOf(BadRequestException);
      await expect(t.controller.view(USER, KEY, 'full')).rejects.toBeInstanceOf(BadRequestException);
      expect(t.storage.downloadBytes).not.toHaveBeenCalled();
      expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('a DERIVED key passed directly as key= is refused (404, same as unknown), even when the object exists', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      await t.controller.view(USER, KEY, 'thumb'); // populate the cache
      const derived = [...t.objects.keys()].find((k) => k !== KEY)!;
      expect(derived.startsWith('posm-media-derived/c1/')).toBe(true);

      await expect(t.controller.view(USER, derived)).rejects.toBeInstanceOf(NotFoundException);
      await expect(t.controller.view(USER, derived, 'thumb')).rejects.toBeInstanceOf(NotFoundException);
      // a traversal dressed as a media key cannot reach it either
      const climb = `posm-media/c1/../../${derived}`;
      await expect(t.controller.view(USER, climb)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('cross-tenant caller is refused even though the variant is cached', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.setRecce(RECCE_ROW());
      await t.controller.view(USER, KEY, 'thumb');
      const reads = t.storage.readIfExists.mock.calls.length;

      const other: JwtPayload = { sub: 'u2', role: 'CLIENT_ADMIN', clientId: 'c2', phone: '', name: 'X' };
      await expect(t.controller.view(other, KEY, 'thumb')).rejects.toBeInstanceOf(NotFoundException);
      expect(t.storage.readIfExists.mock.calls.length).toBe(reads); // cache never consulted
    });

    it('other-vendor caller is refused even though the variant is cached; the owning vendor is served', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.setRecce(RECCE_ROW('vA'));
      await t.controller.view(USER, KEY, 'thumb');

      const vendorB = { sub: 'u3', role: 'VENDOR_FIELD', clientId: 'c1', vendorId: 'vB', phone: '', name: 'B' } as JwtPayload;
      const vendorA = { ...vendorB, sub: 'u4', vendorId: 'vA' } as JwtPayload;
      await expect(t.controller.view(vendorB, KEY, 'thumb')).rejects.toBeInstanceOf(NotFoundException);
      const ok = await streamToBuffer(await t.controller.view(vendorA, KEY, 'thumb'));
      expect(sniffImageMime(ok)).toBe('image/jpeg');
    });

    it('KEY REUSE: vendor X references vendor Y\'s photo key in X\'s own recce → X still cannot view it', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.setRecce(RECCE_ROW('vX')); // X's recce row re-using the key (found FIRST by the LIMIT-1 lookup)
      t.setInstall({
        photo: { key: KEY }, captureLat: 1, captureLng: 2,
        installation: { capturedAt: new Date(), site: { code: 'ST02', vendorId: 'vY' }, submittedBy: { name: 'Y' } },
      });
      const vendorX = { sub: 'ux', role: 'VENDOR_HO', clientId: 'c1', vendorId: 'vX', phone: '', name: 'X' } as JwtPayload;
      await expect(t.controller.view(vendorX, KEY, 'thumb')).rejects.toBeInstanceOf(NotFoundException);
      await expect(t.controller.view(vendorX, KEY)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('undecodable original (webp) → serves the ORIGINAL bytes, logs a warning, caches nothing', async () => {
      const t = setup();
      const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);
      t.objects.set(KEY, { bytes: webp, contentType: 'image/webp' });
      t.setRecce(RECCE_ROW());
      const warn = jest.spyOn((t.controller as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);

      const sf = await t.controller.view(USER, KEY, 'thumb');
      const out = await streamToBuffer(sf);

      expect(out.equals(webp)).toBe(true);
      expect(sf.getHeaders().type).toBe('image/webp');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('thumbnail'));
      expect([...t.objects.keys()]).toEqual([KEY]);
    });

    it('a PDF (inline, non-image) is served unchanged for size=thumb', async () => {
      const t = setup();
      const pdf = Buffer.from('%PDF-1.4 sample');
      t.objects.set(KEY, { bytes: pdf, contentType: 'application/pdf' });
      const sf = await t.controller.view(USER, KEY, 'thumb');
      expect((await streamToBuffer(sf)).equals(pdf)).toBe(true);
      expect(sf.getHeaders().type).toBe('application/pdf');
    });

    it('a cache-write failure still serves the generated thumbnail', async () => {
      const t = setup();
      t.objects.set(KEY, { bytes: await makePng(800, 600), contentType: 'image/png' });
      t.storage.uploadFile.mockRejectedValueOnce(new Error('gcs down'));
      jest.spyOn((t.variants as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
      const out = await streamToBuffer(await t.controller.view(USER, KEY, 'thumb'));
      expect(sniffImageMime(out)).toBe('image/jpeg');
    });

    it('a missing original → 404 (not a 500)', async () => {
      const t = setup();
      await expect(t.controller.view(USER, KEY, 'thumb')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});

describe('MediaController @Roles — AUDITOR_ADMIN (multi-auditor plan §5)', () => {
  const guard = new RolesGuard(new Reflector());
  const proto = MediaController.prototype as unknown as Record<string, unknown>;
  const ctx = (role: string, h: string) =>
    ({ getHandler: () => proto[h], getClass: () => MediaController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;

  it('AUDITOR_ADMIN may VIEW photos (read-only queues) but never UPLOAD capture media', () => {
    expect(guard.canActivate(ctx('AUDITOR_ADMIN', 'view'))).toBe(true);
    expect(guard.canActivate(ctx('AUDITOR', 'view'))).toBe(true);
    expect(() => guard.canActivate(ctx('AUDITOR_ADMIN', 'upload'))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctx('AUDITOR', 'upload'))).toBe(true); // unchanged
  });

  it('an AUDITOR_ADMIN view is tenant-pinned (cross-tenant → 404) and served in its own tenant', async () => {
    const t = setup();
    t.objects.set(KEY, { bytes: await makePng(), contentType: 'image/png' });
    t.setRecce(RECCE_ROW());
    const lead: JwtPayload = { sub: 'aa1', role: 'AUDITOR_ADMIN', clientId: 'c1', phone: '', name: 'Lead' };
    expect(sniffImageMime(await streamToBuffer(await t.controller.view(lead, KEY)))).toBe('image/png');
    await expect(t.controller.view({ ...lead, clientId: 'c2' }, KEY)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('formatIst — readable India time for the evidence stamp', () => {
  it('converts UTC to IST (+05:30) with AM/PM, with and without seconds', () => {
    const d = new Date('2026-11-14T11:54:07.000Z');
    expect(formatIst(d, true)).toBe('14 Nov 2026 05:24:07 PM IST');
    expect(formatIst(d, false)).toBe('14 Nov 2026 05:24 PM IST');
  });
  it('rolls the date forward when UTC evening is already the next day in India', () => {
    expect(formatIst(new Date('2026-12-31T19:00:00.000Z'), false)).toBe('01 Jan 2027 12:30 AM IST');
  });
  it('midnight is 12 AM and noon is 12 PM', () => {
    expect(formatIst(new Date('2026-03-01T18:30:00.000Z'), false)).toBe('02 Mar 2026 12:00 AM IST');
    expect(formatIst(new Date('2026-03-01T06:30:00.000Z'), false)).toBe('01 Mar 2026 12:00 PM IST');
  });
  it('is ASCII only (the watermark font has no other glyphs)', () => {
    expect(/^[\x20-\x7e]+$/.test(formatIst(new Date(), true))).toBe(true);
  });
});
