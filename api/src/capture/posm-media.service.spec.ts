// Unit tests — PosmMediaService.viewMedia access control.
// Locks: object-key format + tenant folder; VENDOR confinement on recce/install EVIDENCE photos
// (a vendor can't view another vendor's; tenant-shared media stays viewable); reviewers tenant-wide.

import { NotFoundException } from '@nestjs/common';
import { PosmMediaService } from './posm-media.service';
import type { StorageService } from '../storage/storage.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

const TENANT = 'c1';
const KEY = `posm-media/${TENANT}/2026-10/uuid-photo.png`;

function make(ownerVendorId: string | null, ownerVendorIds: Array<string | null> = ownerVendorId ? [ownerVendorId] : []) {
  const storage = {
    downloadBytes: jest.fn().mockResolvedValue({ bytes: Buffer.from('img'), contentType: 'image/png' }),
  } as unknown as StorageService;
  // The vendor check reads EVERY owning row's vendor (one UNION query over recce + install rows by
  // `photo->>'key'`); the evidence/caption lookup finds the first recce (then install) row.
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('"vendorId"')) return ownerVendorIds.map((vendorId) => ({ vendorId }));
      return sql.includes('recce_posms') && ownerVendorId ? [{ id: 'rp1' }] : [];
    }),
    reccePosm: {
      findUnique: jest.fn().mockResolvedValue(ownerVendorId ? { recce: { site: { vendorId: ownerVendorId } } } : null),
    },
    installPosm: { findUnique: jest.fn().mockResolvedValue(null) },
  } as unknown as PrismaService;
  return { svc: new PosmMediaService(storage, prisma), storage, prisma };
}

const user = (over: Partial<JwtPayload>): JwtPayload =>
  ({ sub: 'u', role: 'VENDOR_FIELD', clientId: TENANT, ...over } as JwtPayload);

describe('PosmMediaService.viewMedia — access control', () => {
  it('rejects a key without the media prefix', async () => {
    const { svc } = make('vA');
    await expect(svc.viewMedia(user({ vendorId: 'vA' }), 'etc/passwd')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a cross-tenant key for a non-platform caller', async () => {
    const { svc } = make('vA');
    await expect(svc.viewMedia(user({ clientId: 'OTHER', vendorId: 'vA' }), KEY)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('VENDOR: serves a recce photo owned by the SAME vendor', async () => {
    const { svc, storage } = make('vA');
    const out = await svc.viewMedia(user({ role: 'VENDOR_FIELD', vendorId: 'vA' }), KEY);
    expect(out.contentType).toBe('image/png');
    expect(storage.downloadBytes).toHaveBeenCalledWith(KEY);
  });

  it('VENDOR: DENIES a recce photo owned by a DIFFERENT vendor (the cross-vendor leak)', async () => {
    const { svc, storage } = make('vA');
    await expect(svc.viewMedia(user({ role: 'VENDOR_FIELD', vendorId: 'vB' }), KEY)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.downloadBytes).not.toHaveBeenCalled();
  });

  it('VENDOR: still views tenant-SHARED media (no owning recce/install — e.g. a POSM-type image)', async () => {
    const { svc, storage } = make(null); // not a recce/install photo
    const out = await svc.viewMedia(user({ role: 'VENDOR_HO', vendorId: 'vB' }), KEY);
    expect(out.contentType).toBe('image/png');
    expect(storage.downloadBytes).toHaveBeenCalledWith(KEY);
  });

  it('AUDITOR (reviewer) is tenant-wide: views another vendor’s evidence photo', async () => {
    const { svc, storage } = make('vA');
    const out = await svc.viewMedia(user({ role: 'AUDITOR', clientId: TENANT }), KEY);
    expect(out.contentType).toBe('image/png');
    expect(storage.downloadBytes).toHaveBeenCalled();
  });

  it('un-assumed GIFSY_ADMIN reads across tenants (platform-wide)', async () => {
    const { svc } = make('vA');
    const out = await svc.viewMedia(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy' }), KEY);
    expect(out.contentType).toBe('image/png');
  });

  it.each([
    ['a derived (cached thumbnail) key', `posm-media-derived/${TENANT}/abc/thumb400-v1-0123456789abcdef`],
    ['a parent-dir traversal', `posm-media/${TENANT}/../../posm-media-derived/${TENANT}/x`],
    ['a traversal into another tenant', `posm-media/${TENANT}/../OTHER/2026-10/uuid.png`],
    ['a backslash path', `posm-media/${TENANT}\\..\\OTHER\\x.png`],
    ['an empty segment', `posm-media/${TENANT}//x.png`],
  ])('refuses %s with the same 404 as an unknown key (even for GIFSY_ADMIN)', async (_label, key) => {
    const { svc, storage } = make(null);
    await expect(svc.viewMedia(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy' }), key)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.downloadBytes).not.toHaveBeenCalled();
  });

  it('KEY REUSE: a vendor is denied if ANY row holding the key belongs to a different vendor (not just the first)', async () => {
    // vendor X put vendor Y's photo key into X's own recce: owning vendors = {vX, vY}
    const { svc, storage } = make('vX', ['vX', 'vY']);
    await expect(svc.viewMedia(user({ vendorId: 'vX' }), KEY)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.downloadBytes).not.toHaveBeenCalled();
  });

  it('owning rows on sites with NO vendor (null) do not deny; same-vendor duplicates are fine', async () => {
    const { svc } = make('vA', ['vA', null, 'vA']);
    await expect(svc.authorizeView(user({ vendorId: 'vA' }), KEY)).resolves.toBeUndefined();
  });

  it('the vendor-ownership query reads ALL owning rows of BOTH tables by photo->>\'key\' (bound parameter)', async () => {
    const { svc, prisma } = make('vA');
    await svc.authorizeView(user({ vendorId: 'vA' }), KEY);
    const raw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
    const call = raw.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes('"vendorId"'))!;
    const sql = (call[0] as TemplateStringsArray).join('?').replace(/\s+/g, ' ');
    expect(sql).toContain(`"recce_posms" rp`);
    expect(sql).toContain(`"install_posms" ip`);
    expect(sql).toContain(`rp."photo"->>'key' = ?`);
    expect(sql).toContain(`ip."photo"->>'key' = ?`);
    expect(sql).not.toMatch(/LIMIT/i);
    expect(call.slice(1)).toEqual([KEY, KEY]);
  });

  it.each([
    ['a dots+space segment (Windows trims to "..")', `posm-media/${TENANT}/.. /OTHER/x.png`],
    ['a dot-only segment', `posm-media/${TENANT}/.../x.png`],
    ['a whitespace-only segment', `posm-media/${TENANT}/ /x.png`],
    ['a control character', `posm-media/${TENANT}/2026-10/uuid\u0000.png`],
  ])('refuses %s', async (_l, key) => {
    const { svc } = make(null);
    await expect(svc.authorizeView(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy' }), key)).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['a normal generated key', `posm-media/${TENANT}/2026-10/0b6c7e1a-uuid-recce_photo.jpg`],
    ['a legacy key whose extension ended in "." (old generateKey kept extname verbatim)', `posm-media/${TENANT}/2026-10/uuid-photo.`],
    ['a legacy key with an unusual extension', `posm-media/${TENANT}/2026-10/uuid-photo.jp g`],
    ['a legacy key whose extension ended in a space', `posm-media/${TENANT}/2026-10/uuid-photo.jpg `],
  ])('still accepts %s (no stored key broken)', async (_l, key) => {
    const { svc } = make(null);
    await expect(svc.authorizeView(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy' }), key)).resolves.toBeUndefined();
  });

  it('authorizeView runs the same checks without reading the object', async () => {
    const { svc, storage } = make('vA');
    await expect(svc.authorizeView(user({ vendorId: 'vB' }), KEY)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.authorizeView(user({ vendorId: 'vA' }), KEY)).resolves.toBeUndefined();
    expect(storage.downloadBytes).not.toHaveBeenCalled();
  });
});

describe('PosmMediaService.findEvidencePhoto — indexed lookup', () => {
  it('queries recce_posms first, then install_posms, by photo->>\'key\' (the expression the index covers)', async () => {
    const { svc, prisma } = make(null);
    const raw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
    raw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'ip9' }]);
    await expect(svc.findEvidencePhoto(KEY)).resolves.toEqual({ kind: 'INSTALL', id: 'ip9' });
    const sqls = raw.mock.calls.map((c) => (c[0] as TemplateStringsArray).join('?').replace(/\s+/g, ' '));
    expect(sqls[0]).toContain(`FROM "recce_posms" WHERE "photo"->>'key' = ?`);
    expect(sqls[1]).toContain(`FROM "install_posms" WHERE "photo"->>'key' = ?`);
    expect(raw.mock.calls[0][1]).toBe(KEY); // bound parameter, never interpolated
  });
});

describe('PosmMediaService.findClaimedPhotoKeys — the submit-time photo-claim lookup', () => {
  const sqlOf = (c: unknown[]) => (c[0] as TemplateStringsArray).join('?').replace(/\s+/g, ' ');

  it('returns the DISTINCT keys held by recce rows of OTHER recces or by ANY install row (tenant-pinned)', async () => {
    const { svc, prisma } = make(null);
    const raw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
    raw.mockResolvedValueOnce([{ key: 'k1' }, { key: 'k1' }, { key: 'k2' }]);
    await expect(svc.findClaimedPhotoKeys(TENANT, ['k1', 'k2', 'k3'], { ownRecceId: 'r1' })).resolves.toEqual(['k1', 'k2']);
    const call = raw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain(`FROM "recce_posms" rp JOIN "recces" r ON r."id" = rp."recceId"`);
    expect(sql).toContain(`rp."photo"->>'key' = ANY(?::text[])`);
    expect(sql).toContain(`rp."recceId" <> ?::text`); // own recce's rows excluded (same-recce resubmit)
    expect(sql).toContain(`FROM "install_posms" ip JOIN "installations" i ON i."id" = ip."installationId"`);
    expect(sql).toContain(`ip."photo"->>'key' = ANY(?::text[])`);
    expect(sql).toContain(`r."clientId" = ?`);
    expect(sql).toContain(`i."clientId" = ?`);
    // bound values only — the keys array, the own recce id and the tenant are parameters
    expect(call.slice(1)).toEqual([['k1', 'k2', 'k3'], TENANT, 'r1', 'r1', ['k1', 'k2', 'k3'], TENANT]);
  });

  it('a fresh submission (no own recce) passes NULL so every holder counts; an empty key list skips the query', async () => {
    const { svc, prisma } = make(null);
    const raw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
    raw.mockResolvedValueOnce([]);
    await svc.findClaimedPhotoKeys(TENANT, ['k1'], {});
    expect(raw.mock.calls[0].slice(1)).toEqual([['k1'], TENANT, null, null, ['k1'], TENANT]);
    raw.mockClear();
    await expect(svc.findClaimedPhotoKeys(TENANT, [], {})).resolves.toEqual([]);
    expect(raw).not.toHaveBeenCalled();
  });
});
