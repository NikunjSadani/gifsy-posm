import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { sniffFileType } from '../common/file-signature';

/** Media types allowed to render inline; anything else is forced to a download. */
const INLINE_SAFE_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

/**
 * 400 for a submission line whose photo key is already attached to another submission (see
 * PosmMediaService.findClaimedPhotoKeys). `keys[i]` is line i's key; names the FIRST claimed line.
 */
export function assertNoClaimedPhotos(keys: string[], claimed: string[]): void {
  if (claimed.length === 0) return;
  const set = new Set(claimed);
  const i = keys.findIndex((k) => set.has(k));
  if (i === -1) return;
  throw new BadRequestException(
    `The photo for Element ${i + 1} is already attached to another submission — capture a new photo.`,
  );
}

/** Object-key tenant folder for all POSM capture media (recce/install photos + samples). */
const MEDIA_FOLDER_PREFIX = 'posm-media/';

/**
 * PosmMediaService — POSM capture media upload + auth-gated view, plus the duplicate-photo
 * hash primitives (5 MB cap, magic-byte sniff, tenant-foldered key, auth-gated inline-safe
 * stream, per-image SHA-256 content hashing for the cross-site duplicate flag).
 *
 * Renamed + generalised from the loyalty VisibilityMediaService (folder prefix
 * `visibility-media/` → `posm-media/`; dup-hash writes the POSM `ImageHash` model keyed by
 * ownerKind/ownerId).
 */
@Injectable()
export class PosmMediaService {
  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * The DISTINCT non-null vendors owning ANY recce/install EVIDENCE row whose `photo.key` matches
   * (the key itself has no vendor segment): each row's site vendorId, across BOTH tables. Empty when
   * the key is not a recce/install photo — a tenant-shared POSM-type catalogue image, or a fresh
   * un-submitted upload — which is NOT vendor-owned and stays tenant-viewable. One indexed query
   * (`photo->>'key'` expression indexes; key bound as a parameter).
   */
  private async ownerVendorIds(key: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ vendorId: string | null }>>`
      SELECT s."vendorId" FROM "recce_posms" rp
        JOIN "recces" r ON r."id" = rp."recceId"
        JOIN "sites" s ON s."id" = r."siteId"
        WHERE rp."photo"->>'key' = ${key}
      UNION
      SELECT s."vendorId" FROM "install_posms" ip
        JOIN "installations" i ON i."id" = ip."installationId"
        JOIN "sites" s ON s."id" = i."siteId"
        WHERE ip."photo"->>'key' = ${key}`;
    return [...new Set(rows.map((r) => r.vendorId).filter((v): v is string => typeof v === 'string'))];
  }

  /**
   * Submit-time PHOTO-CLAIM lookup: which of `keys` are already held by ANOTHER submission in this
   * tenant — a recce_posms row of a DIFFERENT recce (`ownRecceId` excluded, so a resubmit of the SAME
   * recce may keep its own photos), or ANY install_posms row (an installation is always new: one per
   * recce, no resubmit; and an install photo must never be a recce's photo). Distinct keys.
   *
   * Why: submissions accept any key in the tenant's media folder, so without this a rep could attach
   * a photo already used by another outlet/vendor (or read it back under their own submission — see
   * the vendor check in authorizeView). The exact-hash ImageHash check only catches re-UPLOADED bytes,
   * not a re-used KEY. Indexed via the `photo->>'key'` expression indexes; all values bound.
   * Residual: two concurrent submits of the same key both pass (no unique constraint on the JSON key).
   */
  async findClaimedPhotoKeys(clientId: string, keys: string[], opts: { ownRecceId?: string }): Promise<string[]> {
    if (keys.length === 0) return [];
    const own = opts.ownRecceId ?? null;
    const rows = await this.prisma.$queryRaw<Array<{ key: string }>>`
      SELECT rp."photo"->>'key' AS "key" FROM "recce_posms" rp JOIN "recces" r ON r."id" = rp."recceId"
        WHERE rp."photo"->>'key' = ANY(${keys}::text[]) AND r."clientId" = ${clientId}
          AND (${own}::text IS NULL OR rp."recceId" <> ${own}::text)
      UNION
      SELECT ip."photo"->>'key' AS "key" FROM "install_posms" ip JOIN "installations" i ON i."id" = ip."installationId"
        WHERE ip."photo"->>'key' = ANY(${keys}::text[]) AND i."clientId" = ${clientId}`;
    return [...new Set(rows.map((r) => r.key))];
  }

  /**
   * The ReccePosm / InstallPosm row whose `photo` JSON `key` equals `key` (recce first), or null.
   *
   * Raw SQL on purpose: Prisma's JSON-path filter (`photo: { path: ['key'], equals }`) compiles to
   * `(photo #> ARRAY[$1]::text[])::jsonb = $2` — a parameterised path no expression index can serve,
   * so every media view seq-scanned both tables (twice: vendor check + watermark caption). This uses
   * `photo->>'key' = $1`, which the `recce_posms_photo_key_idx` / `install_posms_photo_key_idx`
   * expression indexes cover (migration 20261117120000_posm_photo_key_idx; verified with EXPLAIN,
   * incl. a generic plan). The key is a bound parameter, never interpolated.
   */
  async findEvidencePhoto(key: string): Promise<{ kind: 'RECCE' | 'INSTALL'; id: string } | null> {
    const recceId = await this.findReccePosmIdByPhotoKey(key);
    if (recceId) return { kind: 'RECCE', id: recceId };
    const installId = await this.findInstallPosmIdByPhotoKey(key);
    return installId ? { kind: 'INSTALL', id: installId } : null;
  }

  private async findReccePosmIdByPhotoKey(key: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "recce_posms" WHERE "photo"->>'key' = ${key} LIMIT 1`;
    return rows[0]?.id ?? null;
  }

  private async findInstallPosmIdByPhotoKey(key: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "install_posms" WHERE "photo"->>'key' = ${key} LIMIT 1`;
    return rows[0]?.id ?? null;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Upload (magic-byte guarded) + auth-gated view
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Validate + store an uploaded image/PDF and return its stored object key. The client
   * mimetype is untrusted — the real type is derived from the leading bytes (sniffFileType);
   * the key is tenant-foldered so viewMedia can enforce tenant from the path.
   */
  async uploadMedia(
    user: JwtPayload,
    file: Express.Multer.File,
  ): Promise<{ key: string; fileUrl: string; mimeType: string; fileSizeBytes: number }> {
    if (!file) throw new BadRequestException('No file uploaded');
    if (!file.buffer?.length) throw new BadRequestException('Empty file');
    const MAX_BYTES = 5 * 1024 * 1024;
    if (file.size > MAX_BYTES) throw new BadRequestException('File too large (max 5 MB)');

    const sniffed = sniffFileType(file.buffer);
    if (!sniffed) {
      throw new BadRequestException('Unsupported or corrupt file. Upload a JPG, PNG, WEBP, GIF, or PDF.');
    }

    const key = this.storage.generateKey(
      `${MEDIA_FOLDER_PREFIX}${user.clientId}`,
      file.originalname || `capture.${sniffed.ext}`,
    );
    const fileUrl = await this.storage.uploadFile(file.buffer, key, sniffed.mime);
    return { key, fileUrl, mimeType: sniffed.mime, fileSizeBytes: file.size };
  }

  /**
   * Auth-gated media stream. A SAFE-mime allowlist decides inline vs. attachment; tenant is
   * enforced from the object key's tenant folder (`posm-media/<clientId>/…`) — a GIFSY_ADMIN
   * is the cross-tenant operator, every other caller is pinned to its own tenant. Any failure → 404.
   */
  async viewMedia(
    user: JwtPayload,
    key: string,
  ): Promise<{ bytes: Buffer; contentType: string; inline: boolean }> {
    await this.authorizeView(user, key);
    return this.loadAuthorizedOriginal(key);
  }

  /**
   * The ACCESS half of viewMedia (no object read): key shape + tenant folder + vendor-fleet
   * confinement. Throws 404 on any failure. The media-view endpoint runs this on EVERY request before
   * it serves anything — including a cached derived rendition — so a cache hit is never a bypass.
   *
   * Key shape: must start with `posm-media/` (so derived renditions under `posm-media-derived/` are
   * never directly requestable) and must be a plain `/`-separated path — no empty segment, no
   * segment made only of dots/spaces (`.`, `..`, `...`, `.. ` — Windows trims trailing dots/spaces,
   * so `.. ` ≡ `..`), no control character and no backslash, so a key can't climb out of its tenant
   * folder on the local-disk driver. A trailing '.'/' ' on a NAME is not refused here: the old
   * generateKey kept extensions verbatim, so legacy stored keys may end that way and must keep
   * working on GCS (literal names); the local driver refuses them itself (StorageService.localPath).
   */
  async authorizeView(user: JwtPayload, key: string): Promise<void> {
    const deny = () => new NotFoundException();
    if (!key || typeof key !== 'string' || !key.startsWith(MEDIA_FOLDER_PREFIX)) throw deny();
    // eslint-disable-next-line no-control-regex
    if (key.includes('\\') || /[\u0000-\u001f\u007f]/.test(key)) throw deny();
    if (key.split('/').some((s) => s === '' || /^[. ]+$/.test(s))) throw deny();

    const keyClientId = key.split('/')[1];
    if (!keyClientId) throw deny();
    // Un-assumed GIFSY reads any tenant; every other caller — incl. an ASSUMED operator — is
    // pinned to its (assumed) tenant folder.
    if (!platformWide(user) && keyClientId !== user.clientId) throw deny();

    // VENDOR confinement on recce/install EVIDENCE photos: the tenant check alone would let one vendor
    // stream another vendor's recce/install evidence within the same tenant (a confidentiality leak in
    // an anti-fraud product). So a vendor caller may not view a recce/install photo owned by a DIFFERENT
    // vendor. Media with no owning recce/install — tenant-shared POSM-type catalogue images, a rep's own
    // pre-submit upload — has no owning vendor and stays tenant-viewable (don't break those).
    // Admin/ASM/auditor/GIFSY are not vendor-confined (they review across vendors).
    // EVERY owning row counts, not just the first: submissions accept any key in the tenant folder,
    // so vendor X could put vendor Y's photo key into X's own recce — a first-row check would then
    // let X stream Y's evidence. Deny when ANY owner is a different vendor.
    if (user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO') {
      const owners = await this.ownerVendorIds(key);
      if (owners.some((v) => v !== user.vendorId)) throw deny();
    }
  }

  /**
   * Read the ORIGINAL stored object + decide inline vs attachment. Does NO access control — call
   * only after `authorizeView(user, key)` passed for this exact key (viewMedia does both). 404 when
   * the object is missing/oversized.
   */
  async loadAuthorizedOriginal(key: string): Promise<{ bytes: Buffer; contentType: string; inline: boolean }> {
    const file = await this.storage.downloadBytes(key);
    if (!file) throw new NotFoundException();

    const rawMime = (file.contentType || '').toLowerCase();
    const inline = INLINE_SAFE_MIME.has(rawMime);
    return { bytes: file.bytes, contentType: inline ? rawMime : 'application/octet-stream', inline };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Duplicate-photo hashing (schema model ImageHash)
  // ───────────────────────────────────────────────────────────────────────────

  /** SHA-256 hex digest of a photo's raw bytes — the per-image content fingerprint. */
  computeImageHash(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Record this capture's image hashes and report which of them already appear on a DIFFERENT
   * capture within the same tenant (the duplicate-photo flag).
   *
   * `ownerKind`/`ownerId` identify the owning submission ("RECCE" | "INSTALL" | "MANUAL" + its
   * id). The "seen elsewhere" check runs BEFORE the insert (and excludes this owner's own rows),
   * so a resubmit re-recording the same photo does not flag itself. Runs inside the caller's
   * transaction. Hashes are de-duplicated within the call.
   *
   * The DB carries `@@unique([clientId, hash])`, so an exact-byte reuse of a photo already owned
   * by a DIFFERENT submission collides on insert. This method NEVER re-inserts a hash this SAME
   * owner already recorded (a legitimate re-record, e.g. recce resubmit) — those are filtered out
   * first, so the same-owner case never self-collides.
   *
   * `opts.hardBlock` selects how a cross-owner reuse of a fresh (not-own) hash is handled:
   *   - hardBlock=false (DEFAULT, soft-flag lane, e.g. recce): the colliding insert is SKIPPED
   *     and the reuse is surfaced only as a FLAG in `dupHashes` — the submission still succeeds.
   *   - hardBlock=true (money path, e.g. installation): the insert is NOT skipped, so a
   *     cross-owner reuse OR a concurrent same-hash insert raises Prisma P2002; the caller rolls
   *     back the create and returns a 409. This is what closes the read-then-write duplicate race
   *     that a pre-read dup check alone cannot (both racers read an empty dup-set, both would pass).
   */
  async recordImageHashes(
    tx: Prisma.TransactionClient,
    clientId: string,
    owner: { ownerKind: string; ownerId: string },
    hashes: string[],
    opts?: { hardBlock?: boolean },
  ): Promise<{ dupHashes: string[] }> {
    const unique = [...new Set(hashes.filter((h) => typeof h === 'string' && h.length > 0))];
    if (unique.length === 0) return { dupHashes: [] };

    // Cross-owner occurrences — the "seen elsewhere" duplicate signal (returned as a flag).
    const existing = await tx.imageHash.findMany({
      where: {
        clientId,
        hash: { in: unique },
        NOT: { ownerKind: owner.ownerKind, ownerId: owner.ownerId },
      },
      select: { hash: true },
    });
    const dupHashes = [...new Set(existing.map((r) => r.hash))];

    // Hashes THIS owner already recorded (a legit re-record) must not be re-inserted — under the
    // (clientId, hash) unique that would either self-conflict (hard mode) or be a silent no-op
    // (skip mode). Filter them out so the same-owner re-record is always a clean no-op.
    const own = await tx.imageHash.findMany({
      where: {
        clientId,
        hash: { in: unique },
        ownerKind: owner.ownerKind,
        ownerId: owner.ownerId,
      },
      select: { hash: true },
    });
    const ownSet = new Set(own.map((r) => r.hash));
    const toInsert = unique.filter((h) => !ownSet.has(h));
    if (toInsert.length === 0) return { dupHashes };

    const data = toInsert.map((hash) => ({
      clientId,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      hash,
    }));

    if (opts?.hardBlock) {
      // Hard mode: a cross-owner reuse / concurrent duplicate collides on (clientId, hash) → P2002
      // propagates → caller rolls back → 409. Do NOT skipDuplicates (that would swallow the block).
      await tx.imageHash.createMany({ data });
    } else {
      // Soft mode: a duplicate is a FLAG only; the colliding row is skipped, submission succeeds.
      await tx.imageHash.createMany({ data, skipDuplicates: true });
    }

    return { dupHashes };
  }
}
