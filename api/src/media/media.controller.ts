import {
  Controller, Get, Post, Header, Logger, Query, Res, ServiceUnavailableException, StreamableFile,
  UploadedFile, UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { THROTTLE_TTL_MS, mediaViewLimit } from '../common/throttle/throttle-identity';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { PosmMediaService } from '../capture/posm-media.service';
import { PrismaService } from '../prisma/prisma.service';
import { CaptureIntegrityService } from '../capture-integrity/capture-integrity.service';
import { readMediaValue } from '../capture/visibility-types';
import { isProvisionalCode, PROVISIONAL_WATERMARK_LABEL } from '../common/provisional-code';
import { sniffImageMime, watermarkImage } from './watermark.util';
import { derivedMediaKey, parseMediaVariant, renderThumbnail } from './media-variant.util';
import { MediaRenderBusyError, MediaVariantService } from './media-variant.service';

/** Retry-After (seconds) on a 503 when the render queue is full / a render timed out. */
export const MEDIA_RETRY_AFTER_SECONDS = 5;

/** Watermark captions: `full` = the full-size view's (unchanged), `thumb` = the compact thumbnail form. */
interface Caption {
  full: string;
  thumb: string;
}

/**
 * Auth-gated media WRITE (upload) + READ (view) — the single HTTP surface the recce/installation/
 * approval/audit lanes reference.
 *
 * Upload: `POST /v1/media/upload` stores the ORIGINAL bytes untouched (PosmMediaService magic-byte
 * sniffs, caps at 5 MB, and tenant-folders the key). The stored object MUST stay original so the
 * duplicate SHA-256 hash, before≠after perceptual diff and per-photo geo controls keep reading the
 * true bytes — so there is NO watermarking at upload.
 *
 * View: `GET /v1/media/view` streams via `<img src="/api/media/view?key=…">`; the platform proxy
 * injects the caller's bearer token, so the global JwtAuthGuard populates `user` and
 * `PosmMediaService.authorizeView` enforces the tenant boundary from the object key's folder (an
 * un-assumed GIFSY_ADMIN reads any tenant) on EVERY request. For an IMAGE with resolvable capture
 * provenance, a small evidence watermark is composited; `?size=thumb` returns a ≤400 px JPEG
 * rendition (watermarked at thumbnail scale). Renditions are generated ONCE and kept under
 * `posm-media-derived/…` (MediaVariantService; the caption hash is in the cache key). The stored
 * ORIGINAL is never modified, so the anti-fraud controls above are unaffected.
 *
 * NOTE (for the pipeline audit): viewMedia enforces the TENANT boundary AND, on a recce/install
 * EVIDENCE photo, confines a vendor caller to their OWN fleet (a vendor can't stream another vendor's
 * evidence within the same tenant); tenant-shared media with no owning recce/install stays
 * tenant-viewable, and admin/ASM/auditor/GIFSY are not vendor-confined. Unchanged here.
 */
@Controller('media')
// Class floor = who may VIEW (the `view` route). AUDITOR_ADMIN views photos in its read-only queues
// (multi-auditor plan §5); it is deliberately NOT on the capture `upload` route below.
@Roles('GIFSY_ADMIN', 'CLIENT_ADMIN', 'ASM', 'AUDITOR', 'AUDITOR_ADMIN', 'VENDOR_HO', 'VENDOR_FIELD')
export class MediaController {
  private readonly logger = new Logger(MediaController.name);

  constructor(
    private readonly media: PosmMediaService,
    private readonly prisma: PrismaService,
    private readonly integrity: CaptureIntegrityService,
    private readonly variants: MediaVariantService,
  ) {}

  /**
   * POST /v1/media/upload — the capture WRITE path (recce/install photos + samples). Returns the
   * stored object key the submission JSON references. The client mimetype is untrusted:
   * PosmMediaService derives the real type from the leading bytes, caps at 5 MB, and tenant-folders
   * the key. Stores the ORIGINAL bytes (no watermark) — the integrity/dup controls depend on it.
   *
   * Also returns instant per-photo capture-quality flags (blur / low-light / overexposed) computed
   * from the uploaded bytes via the CaptureIntegrityService, so the field UI can prompt for an
   * immediate re-capture. These are SOFT/advisory (an undecodable buffer yields all-false), never a
   * hard block, and the ORIGINAL bytes are still stored untouched. Duplicate/low-accuracy are NOT
   * computed here (no owner/geo context at upload) — those surface at recce/install submit time.
   */
  @Roles('VENDOR_FIELD', 'ASM', 'AUDITOR', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async upload(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<{ key: string; quality: { blur: boolean; blank: boolean; lowLight: boolean; overexposed: boolean } }> {
    const { key } = await this.media.uploadMedia(user, file);
    const qf = await this.integrity.qualityFlags(file.buffer, { duplicate: false, accuracy: null });
    return { key, quality: { blur: qf.blur, blank: qf.blank, lowLight: qf.lowLight, overexposed: qf.overexposed } };
  }

  /**
   * Throttle: its OWN per-user limit (MEDIA_VIEW_USER_LIMIT, 1,200/min) — every thumbnail is a request,
   * so photo grids must not trip the generic 300/min route limit. Anonymous gets the per-IP flood
   * backstop (THROTTLE_ANON_IP_LIMIT, default 600/min) and 401s at JwtAuthGuard anyway.
   *
   * Caching: `private, max-age=300` + `Vary: Cookie`. Safe because
   *  - keys are write-once (`posm-media/<tenant>/<YYYY-MM>/<uuid>-name`, StorageService.generateKey):
   *    the stored bytes behind a key never change. The only thing that can change is the watermark
   *    (a pre-submit photo gets its caption once its recce/install is submitted) — a ≤5 min stale,
   *    un-captioned copy in the SAME user's browser is acceptable (the SERVER-side rendition cache is
   *    keyed on the caption hash, so it never serves a stale one);
   *  - `private` forbids any shared/CDN cache from storing it;
   *  - `Vary: Cookie` stops a cached copy from being reused for a DIFFERENT session on a shared device:
   *    the browser sends the httpOnly session cookies, so after logout / another user's login (or the
   *    hourly token rotation) the Cookie header differs → cache miss → the server re-checks the new
   *    caller's tenant/vendor access. Error responses (404/401) never carry these headers.
   */
  @Throttle({ default: { limit: mediaViewLimit, ttl: THROTTLE_TTL_MS } })
  @Get('view')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, max-age=300')
  @Header('Vary', 'Cookie')
  async view(
    @CurrentUser() user: JwtPayload,
    @Query('key') key: string,
    @Query('size') size?: string,
    @Res({ passthrough: true }) res?: Pick<Response, 'setHeader'>,
  ): Promise<StreamableFile> {
    // 1. Strict param validation (unknown size → HTTP 400) before any storage/DB work.
    const variant = parseMediaVariant(size);

    // 2. Access control on the ORIGINAL key, on EVERY request, BEFORE anything (cached or not) is
    //    served: key shape (derived `posm-media-derived/…` keys are refused) + tenant folder +
    //    vendor-fleet confinement. Same checks as viewMedia; throws 404.
    await this.media.authorizeView(user, key);

    // 3. Provenance caption (indexed lookup) — part of the cache key, so a photo that gains/changes
    //    its caption gets a fresh rendition instead of a stale one. Thumbs use the compact form.
    const captions = await this.resolveCaption(key);
    const caption = captions ? (variant === 'thumb' ? captions.thumb : captions.full) : null;

    // Full view with no provenance (pre-submit photo / catalogue image / PDF): nothing is rendered,
    // stream the original exactly as before — no derived object is written.
    if (variant === 'full' && !caption) return this.original(key);

    // A render of this exact rendition failed recently (undecodable / decode-bomb refused): serve the
    // original straight away instead of re-attempting the decode on every view.
    const derivedKey = derivedMediaKey(key, variant, caption);
    if (this.variants.recentlyFailed(derivedKey)) return this.original(key);

    // 4. Generate-once rendition (thumbnail, or the watermarked full view), served from storage on
    //    later views. Full views render in the HIGH lane (a person is looking at it), thumbnails LOW.
    //    A non-image original falls back to the original bytes; a FAILED render additionally goes
    //    into the negative cache. Neither is cached as a rendition.
    let served;
    try {
      served = await this.variants.getOrCreate(derivedKey, async () => {
        const o = await this.media.loadAuthorizedOriginal(key);
        const original = { bytes: o.bytes, contentType: o.contentType, inline: o.inline, store: false };
        if (!o.inline || !o.contentType.startsWith('image/')) return original; // PDF / attachment
        if (variant === 'thumb') {
          const thumb = await renderThumbnail(o.bytes, caption);
          if (thumb) return { bytes: thumb, contentType: 'image/jpeg', inline: true, store: true };
          this.logger.warn(`media/view: thumbnail could not be rendered for ${key} (${o.contentType}) — serving the original`);
          return { ...original, failed: true };
        }
        // full + caption: composite the evidence strip, same image type as the original.
        const stamped = await watermarkImage(o.bytes, caption as string);
        if (stamped) {
          return { bytes: stamped, contentType: sniffImageMime(stamped) ?? o.contentType, inline: true, store: true };
        }
        this.logger.warn(`media/view: watermark could not be applied to ${key} (${o.contentType}) — serving the original`);
        return { ...original, failed: true };
      }, variant === 'full' ? 'high' : 'low');
    } catch (err) {
      if (err instanceof MediaRenderBusyError) {
        // Overload (render queue full / render timed out): fail fast, tell the client when to retry.
        // The platform's <img> retry (useImageRetry) re-requests once after a short delay.
        this.logger.warn(`media/view: render busy (${err.reason}) for ${key} [${variant}] — 503`);
        res?.setHeader('Retry-After', String(MEDIA_RETRY_AFTER_SECONDS));
        throw new ServiceUnavailableException('Image is being prepared — please retry shortly');
      }
      throw err;
    }
    return this.stream(served.bytes, served.contentType, served.inline);
  }

  /** Stream the untouched ORIGINAL (caller already authorized). */
  private async original(key: string): Promise<StreamableFile> {
    const o = await this.media.loadAuthorizedOriginal(key);
    return this.stream(o.bytes, o.contentType, o.inline);
  }

  private stream(bytes: Buffer, contentType: string, inline: boolean): StreamableFile {
    return new StreamableFile(bytes, { type: contentType, disposition: inline ? 'inline' : 'attachment' });
  }

  /**
   * Resolve this photo's capture provenance into a one-line watermark caption by finding the
   * ReccePosm OR InstallPosm whose `photo` JSON `key` equals the requested key (indexed raw lookup —
   * PosmMediaService.findEvidencePhoto), then loading its row by id. Joins Site (code) + submitter
   * (name) + the photo's geo + capturedAt. Returns `null` for a freshly-uploaded pre-submit photo
   * (no owning row yet) — the full view is then the original, unwatermarked.
   */
  private async resolveCaption(key: string): Promise<Caption | null> {
    if (!key) return null;
    const owner = await this.media.findEvidencePhoto(key);
    if (!owner) return null;

    const reccePosm = owner.kind !== 'RECCE' ? null : await this.prisma.reccePosm.findUnique({
      where: { id: owner.id },
      select: {
        photo: true,
        recce: {
          select: {
            capturedAt: true,
            captureLat: true,
            captureLng: true,
            site: { select: { code: true } },
            submittedBy: { select: { name: true } },
          },
        },
      },
    });
    if (reccePosm?.recce) {
      const geo = readMediaValue(reccePosm.photo).geo;
      return this.buildCaption({
        siteCode: reccePosm.recce.site?.code,
        staffName: reccePosm.recce.submittedBy?.name,
        lat: geo?.lat ?? this.dec(reccePosm.recce.captureLat),
        lng: geo?.lng ?? this.dec(reccePosm.recce.captureLng),
        capturedAt: reccePosm.recce.capturedAt,
      });
    }

    const installPosm = owner.kind !== 'INSTALL' ? null : await this.prisma.installPosm.findUnique({
      where: { id: owner.id },
      select: {
        photo: true,
        captureLat: true,
        captureLng: true,
        installation: {
          select: {
            capturedAt: true,
            site: { select: { code: true } },
            submittedBy: { select: { name: true } },
          },
        },
      },
    });
    if (installPosm?.installation) {
      const geo = readMediaValue(installPosm.photo).geo;
      return this.buildCaption({
        siteCode: installPosm.installation.site?.code,
        staffName: installPosm.installation.submittedBy?.name,
        lat: geo?.lat ?? this.dec(installPosm.captureLat),
        lng: geo?.lng ?? this.dec(installPosm.captureLng),
        capturedAt: installPosm.installation.capturedAt,
      });
    }

    return null;
  }

  /** Coerce a Prisma Decimal|null (or number) to a plain number, or undefined. */
  private dec(v: unknown): number | undefined {
    if (v === null || v === undefined) return undefined;
    const n = Number(v as never);
    return Number.isFinite(n) ? n : undefined;
  }

  /**
   * Assemble the pipe-separated caption; missing parts are simply omitted. Two forms:
   *  - `full`  — the full-size view's caption, India time with seconds (`27 Aug 2026 03:30:00 PM IST`);
   *  - `thumb` — the thumbnail's: same fields, India time to the minute (`27 Aug 2026 03:30 PM IST`)
   *    so the 2-line strip fits at 300–400 px wide instead of clipping it.
   * The caption hash is part of the derived-cache key, so a format change regenerates every rendition.
   */
  private buildCaption(p: {
    siteCode?: string | null;
    staffName?: string | null;
    lat?: number;
    lng?: number;
    capturedAt?: Date | null;
  }): Caption {
    const parts: string[] = [];
    // A walk-in's MAN-<uuid> placeholder is meaningless (and too long for the strip) — stamp a short
    // "PROVISIONAL OUTLET" instead. Once HO assigns the real Outlet ID the caption (and so the cached
    // rendition's hash key) changes, and the photo re-renders with the real code.
    if (p.siteCode) parts.push(isProvisionalCode(p.siteCode) ? PROVISIONAL_WATERMARK_LABEL : p.siteCode);
    if (p.staffName) parts.push(p.staffName);
    if (typeof p.lat === 'number' && typeof p.lng === 'number') {
      parts.push(`${p.lat.toFixed(5)},${p.lng.toFixed(5)}`);
    }
    const at = p.capturedAt ? new Date(p.capturedAt) : null;
    const valid = at && !Number.isNaN(at.getTime()) ? at : null;
    // `|` is the separator (the font renders it; a middle-dot is not in the glyph set).
    const full = [...parts, ...(valid ? [formatIst(valid, true)] : [])].join(' | ');
    const thumb = [...parts, ...(valid ? [formatIst(valid, false)] : [])].join(' | ');
    return { full, thumb };
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000; // India has no DST — a fixed +05:30 is exact.

/**
 * Readable India time for the evidence stamp (owner 2026-11-17: the app's screens show local time,
 * so a UTC ISO stamp looked 5½ h wrong). ASCII only (the watermark font has no other glyphs).
 * `withSeconds` → "27 Aug 2026 03:30:00 PM IST" (full view); else "27 Aug 2026 03:30 PM IST" (thumb).
 */
export function formatIst(d: Date, withSeconds: boolean): string {
  const t = new Date(d.getTime() + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  const h24 = t.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const time = `${pad(h12)}:${pad(t.getUTCMinutes())}${withSeconds ? `:${pad(t.getUTCSeconds())}` : ''}`;
  return `${pad(t.getUTCDate())} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()} ${time} ${h24 < 12 ? 'AM' : 'PM'} IST`;
}
