// Unit tests — RecceService (POSM Wave 2 capture lane).
// Proves: max-2-POSM guard, vendor-scope fail-closed on a foreign site (404), geo-fence
// outside → 403, and a happy submit → SUBMITTED + CREATE audit.

import { BadRequestException, ForbiddenException, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RecceService, ASM_REJECTED_FINAL_MESSAGE } from './recce.service';

const mockPrisma = {
  // findFirst = the app lane's by-id load AND the manual lane's vendor-scoped read of the resolved id.
  site: { findFirst: jest.fn() },
  // $queryRaw = the manual lane's exact lower("code") Outlet-ID resolution (common/outlet-code).
  $queryRaw: jest.fn(),
  recce: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), count: jest.fn(), findMany: jest.fn() },
  posmType: { findMany: jest.fn() },
  client: { findUnique: jest.fn() },
  reccePosm: { deleteMany: jest.fn() },
  imageHash: { findMany: jest.fn(), findFirst: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(),
};
/**
 * Manual-lane Outlet-ID resolution: the raw lower("code") lookup finds `rows` (by id+code) and the
 * follow-up vendor-scoped site.findFirst returns the first of them (or null).
 */
const manualHit = (rows: Array<Record<string, any>>) => {
  mockPrisma.$queryRaw.mockResolvedValue(rows.map((r) => ({ id: r.id, code: r.code })));
  mockPrisma.site.findFirst.mockResolvedValue(rows[0] ?? null);
};
/** Bound values of the n-th raw Outlet-ID query. */
const rawValues = (n = 0) => mockPrisma.$queryRaw.mock.calls[n][0].values;

const mockMedia = { recordImageHashes: jest.fn(), computeImageHash: jest.fn(), findClaimedPhotoKeys: jest.fn().mockResolvedValue([]) };
// isLowAccuracy / isClockSkewed use REAL logic so present()'s computed reviewer flags are
// exercised (B5/B6), not stubbed away.
const mockIntegrity = {
  fetchImageBytes: jest.fn(),
  hash: jest.fn(),
  isLowAccuracy: (a: unknown) => typeof a === 'number' && a > 100,
  isClockSkewed: (c: unknown, r: Date) => {
    if (!c) return false;
    const t = c instanceof Date ? c.getTime() : Date.parse(String(c));
    return !Number.isNaN(t) && Math.abs(t - r.getTime()) > 10 * 60 * 1000;
  },
  // qualityFlags uses REAL-shaped logic so prepare()'s per-POSM stored flags are exercised:
  // blur/lowLight/overexposed are false on our synthetic buffers (undecodable → neutral), and
  // lowAccuracy is driven off the photo's own geo accuracy. `duplicate` is dropped by the recce
  // lane before persist, so it never lands on the per-POSM object.
  qualityFlags: async (
    _bytes: Buffer | null,
    signals: { duplicate: boolean; accuracy: number | null | undefined },
  ) => ({
    blur: false,
    blank: false,
    lowLight: false,
    overexposed: false,
    duplicate: signals.duplicate,
    lowAccuracy: typeof signals.accuracy === 'number' && signals.accuracy > 100,
  }),
};

const vendorField = {
  sub: 'u1', role: 'VENDOR_FIELD', clientId: 'kwality', vendorId: 'vA', phone: '9', name: 'Field',
} as any;

const KEY = 'posm-media/kwality/photo.jpg';
const line = (geo: { lat: number; lng: number }) => ({
  posmTypeId: 'pt1',
  dimensions: { width: 2, height: 3, unit: 'ft' },
  photo: { key: KEY, geo },
  // Marking is compulsory — every recce line carries a markup (>= 1 shape).
  markup: { version: 1 as const, shapes: [{ type: 'rect' as const, x: 0.2, y: 0.3, w: 0.4, h: 0.25 }] },
});

const activeSite = {
  id: 's1', clientId: 'kwality', vendorId: 'vA', status: 'ACTIVE', lat: 19.076, lng: 72.877,
};

/** Is this findFirst the shared D6 outlet-closed check (common/asm-rejected isSiteClosedByAsm)? */
const isClosureQuery = (args: any) =>
  args?.select?.id === true &&
  args?.where?.recceMode === 'APP' &&
  args?.where?.status === 'REJECTED' &&
  args?.where?.hoReviewStatus === 'NONE';

/**
 * Route recce.findFirst: the D6 outlet-closed check answers `closed` (an ASM-rejected recce at the
 * site, or none); every other findFirst (the load / existing-APP lookup) returns `row`.
 */
const routeFindFirst = (row: unknown, closed = false) =>
  mockPrisma.recce.findFirst.mockImplementation(async (args: any) =>
    isClosureQuery(args) ? (closed ? { id: 'rAsm' } : null) : row,
  );

describe('RecceService', () => {
  let service: RecceService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new RecceService(mockPrisma as any, mockMedia as any, mockIntegrity as any);
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
  });

  it('rejects more than 2 POSM lines (400) before any recce write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.076, lng: 72.877 }), line({ lat: 19.076, lng: 72.877 }), line({ lat: 19.076, lng: 72.877 })] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects (400) two POSM lines that reuse the SAME photo — no write (parity with install lane)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    // Both lines carry the same hardcoded KEY → one photo can't fill two distinct POSM slots.
    await expect(
      service.create(vendorField, {
        siteId: 's1',
        posms: [line({ lat: 19.076, lng: 72.877 }), line({ lat: 19.076, lng: 72.877 })],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('FAIL-CLOSED: a foreign / other-vendor site is invisible (404), query carries the vendor pin', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(null);
    await expect(
      service.create(vendorField, { siteId: 'foreign', posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.site.findFirst.mock.calls[0][0].where).toEqual({
      id: 'foreign', clientId: 'kwality', vendorId: 'vA',
    });
  });

  it('HARD-BLOCKS a photo captured outside the geo-fence (403) when the fence is enabled', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.5, lng: 72.9 })] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('409s when a site already has a live (submitted) recce (immutable)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    routeFindFirst({ id: 'r1', status: 'SUBMITTED' });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('happy path: submits → SUBMITTED, records hashes, writes a CREATE audit', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 1));
    mockIntegrity.hash.mockReturnValue('hash-1');

    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0,
      geoFenceOk: true, capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] });

    expect(tx.recce.create.mock.calls[0][0].data.status).toBe('SUBMITTED');
    expect(tx.recce.create.mock.calls[0][0].data.submittedById).toBe('u1');
    expect(mockMedia.recordImageHashes).toHaveBeenCalledWith(
      tx, 'kwality', { ownerKind: 'RECCE', ownerId: 'r1' }, ['hash-1'],
    );
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: 'CREATE', entityType: 'RECCE', entityId: 'r1', actorId: 'u1',
    });
    expect(res.status).toBe('SUBMITTED');
    expect(res.posms[0].photo?.viewPath).toContain('/v1/media/view?key=');
  });

  // ── B1 fail-CLOSED on unverifiable geo ─────────────────────────────────────────
  it('B1: fence enabled + a MISSING-geo photo → hard 403 (unverifiable no longer passes)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    // A photo with NO geo at all — previously fell through as a soft null and PASSED.
    const noGeoLine = { posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY } };
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [noGeoLine as any] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('B8→B1: fence enabled + an over-accuracy-cap fix → hard 403 (unverifiable)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    const poorFix = { posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771, accuracy: 500 } } };
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [poorFix as any] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── A1 resubmit scope fail-closed ──────────────────────────────────────────────
  it('A1: resubmit with a NULL vendor scope is DENIED (404) BEFORE any findFirst', async () => {
    const vendorNoId = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'kwality', phone: '9', name: 'F' } as any; // no vendorId
    await expect(
      service.resubmit(vendorNoId, 'r1', { posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The where must NEVER collapse to `{ id }` — the scoped query is not even issued.
    expect(mockPrisma.recce.findFirst).not.toHaveBeenCalled();
  });

  // ── Resubmit sends the recce straight to HO (hoReviewStatus PENDING for ALL modes) ──────────
  it('resubmit: an HO-REJECTED recce → SUBMITTED, KEEPS the ASM approval (D5), clears the stale HO reviewer fields, re-enters HO (hoReviewStatus PENDING)', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 1));
    mockIntegrity.hash.mockReturnValue('hash-1');
    // The scoped findFirst returns a REJECTED recce whose HO stage was previously stamped. Its
    // original POSM line (type + dimensions) is loaded so the resubmit lock can validate the
    // re-captured set EQUALS it — the resubmit body re-sends the SAME pt1 @ {2,3,ft}.
    routeFindFirst({
      id: 'r1', status: 'REJECTED', version: 2, recceMode: 'APP',
      approvedById: 'asm-1', reviewedAt: new Date('2026-11-01T00:00:00Z'),
      hoReviewStatus: 'REJECTED', hoReviewedById: 'ho-9', hoReviewedAt: new Date(),
      hoRejectionReasonCode: 'BLURRY', hoRejectionReason: 'HO said redo',
      site: { ...activeSite },
      posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
    });

    const updatedRow = {
      id: 'r1', status: 'SUBMITTED', version: 3,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(updatedRow) },
      reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    await service.resubmit(vendorField, 'r1', { posms: [line({ lat: 19.0761, lng: 72.8771 })] });

    const data = tx.recce.update.mock.calls[0][0].data;
    expect(data.status).toBe('SUBMITTED');
    // D5: the ASM approval SURVIVES the HO rejection + re-capture — approvedById / reviewedAt are
    // NOT touched by the write (so the funnel's ASM-approved count keeps it once HO re-approves).
    expect(data).not.toHaveProperty('approvedById');
    expect(data).not.toHaveProperty('reviewedAt');
    // The status-guarded write also excludes the ASM-rejected marker (D6).
    expect(tx.recce.update.mock.calls[0][0].where).toEqual({
      id: 'r1', status: 'REJECTED', NOT: { recceMode: 'APP', hoReviewStatus: 'NONE' },
    });
    expect(data.rejectionReasonCode).toBeNull();
    expect(data.rejectionReason).toBeNull();
    // ...AND the recce re-enters the pipeline STRAIGHT at HO (hoReviewStatus PENDING), skipping ASM
    // — for an APP recce too (previously an app resubmit returned to NONE / re-entered the ASM queue).
    expect(data.hoReviewStatus).toBe('PENDING');
    // The stale HO reviewer fields are still cleared so the fresh HO review starts clean.
    expect(data.hoReviewedById).toBeNull();
    expect(data.hoReviewedAt).toBeNull();
    expect(data.hoRejectionReasonCode).toBeNull();
    expect(data.hoRejectionReason).toBeNull();
  });

  it('resubmit: a MANUAL recce ALSO re-enters at HO (hoReviewStatus PENDING) — unchanged behaviour', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    routeFindFirst({
      id: 'rM', status: 'REJECTED', version: 2, recceMode: 'MANUAL',
      hoReviewStatus: 'REJECTED', hoReviewedById: 'ho-9', hoReviewedAt: new Date(),
      hoRejectionReasonCode: 'BLURRY', hoRejectionReason: 'HO said redo',
      site: { ...activeSite },
      posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
    });
    const updatedRow = {
      id: 'rM', status: 'SUBMITTED', recceMode: 'MANUAL', version: 3,
      captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(updatedRow) },
      reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    await service.resubmit(vendorField, 'rM', { posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(tx.recce.update.mock.calls[0][0].data.hoReviewStatus).toBe('PENDING');
    expect(tx.recce.update.mock.calls[0][0].data.status).toBe('SUBMITTED');
    // A MANUAL recce has no ASM approval to keep — the write doesn't touch the ASM fields at all.
    expect(tx.recce.update.mock.calls[0][0].data).not.toHaveProperty('approvedById');
  });

  // ── Resubmit element COUNT lock (type + dimensions are EDITABLE; count is pinned) ─────────
  const rejectedRecceWithPosms = (posms: { posmTypeId: string; dimensions: unknown }[], over: Record<string, unknown> = {}) => ({
    id: 'r1', status: 'REJECTED', version: 2, hoReviewStatus: 'REJECTED',
    site: { ...activeSite },
    posms,
    ...over,
  });

  // A resubmit happy-path transaction (update + child-row replace + audit) with media hashing stubbed.
  const resubmitHappyTx = () => {
    const updatedRow = {
      id: 'r1', status: 'SUBMITTED', version: 3,
      captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(), rejectionReasonCode: null, rejectionReason: null,
      hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(updatedRow) },
      reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
    return tx;
  };

  it('resubmit ALLOWS a re-typed element (type is editable now) as long as the count matches', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt2', code: 'PT2', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    // Original = pt1; the resubmit sends pt2 (a different, valid element) — now accepted (re-review follows).
    routeFindFirst(
      rejectedRecceWithPosms([{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }]),
    );
    const tx = resubmitHappyTx();
    const res = await service.resubmit(vendorField, 'r1', { posms: [{ ...line({ lat: 19.0761, lng: 72.8771 }), posmTypeId: 'pt2' }] as any });
    expect(res.status).toBe('SUBMITTED');
    expect(tx.recce.update).toHaveBeenCalled();
  });

  it('resubmit COUNT lock: a DROPPED element (count mismatch) → 400, no write', async () => {
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    // Original had TWO elements; the resubmit drops one → count mismatch is rejected (the dropped
    // element can no longer be silently lost + skip re-review).
    routeFindFirst(
      rejectedRecceWithPosms([
        { posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } },
        { posmTypeId: 'pt2', dimensions: { width: 4, height: 5, unit: 'ft' } },
      ]),
    );
    await expect(
      service.resubmit(vendorField, 'r1', { posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('resubmit ALLOWS a changed dimension (dimensions are editable now)', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    // Original pt1 @ {2,3,ft}; resubmit re-sends pt1 at {9,9,ft} — a changed size is now accepted.
    routeFindFirst(
      rejectedRecceWithPosms([{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }]),
    );
    const tx = resubmitHappyTx();
    const res = await service.resubmit(vendorField, 'r1', {
      posms: [{ ...line({ lat: 19.0761, lng: 72.8771 }), dimensions: { width: 9, height: 9, unit: 'ft' } } as any],
    });
    expect(res.status).toBe('SUBMITTED');
    expect(tx.recce.update).toHaveBeenCalled();
  });

  it('resubmit RE-VALIDATES the max-area cap on edited dimensions → over-cap is rejected, no write', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: 10 }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    routeFindFirst(
      rejectedRecceWithPosms([{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }]),
    );
    // The edited size 4×4 = 16 > 10 sq ft cap → rejected (the cap now applies on resubmit).
    await expect(
      service.resubmit(vendorField, 'r1', {
        posms: [{ ...line({ lat: 19.0761, lng: 72.8771 }), dimensions: { width: 4, height: 4, unit: 'ft' } } as any],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('resubmit with the same element COUNT (2 lines) is accepted', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }, { id: 'pt2', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    routeFindFirst(
      rejectedRecceWithPosms([
        { posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } },
        { posmTypeId: 'pt2', dimensions: { width: 4, height: 5, unit: 'ft' } },
      ]),
    );
    const updatedRow = {
      id: 'r1', status: 'SUBMITTED', version: 3,
      captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(), rejectionReasonCode: null, rejectionReason: null,
      hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt2', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt2', code: 'PT2', name: 'B' } }],
    };
    const tx = {
      recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(updatedRow) },
      reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    // Resubmit sends pt2 FIRST then pt1 (distinct photo keys per line) — count matches, both valid.
    await service.resubmit(vendorField, 'r1', {
      posms: [
        { posmTypeId: 'pt2', dimensions: { width: 4, height: 5, unit: 'ft' }, photo: { key: `${KEY}-2`, geo: { lat: 19.0761, lng: 72.8771 } }, markup: line({ lat: 0, lng: 0 }).markup } as any,
        { posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771 } }, markup: line({ lat: 0, lng: 0 }).markup } as any,
      ],
    });
    expect(tx.recce.update).toHaveBeenCalled();
    expect(tx.recce.update.mock.calls[0][0].data.status).toBe('SUBMITTED');
  });

  it('resubmit RE-APPLIES the GSB gate: a GSB element on an outlet that now disallows GSB → 400, no write', async () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: true, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    // The outlet now disallows GSB. Because the element is editable on resubmit, the chosen element
    // must pass the gate like a fresh entry — so re-submitting a GSB element here is rejected.
    routeFindFirst(
      rejectedRecceWithPosms(
        [{ posmTypeId: 'gsb1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
        { site: { ...activeSite, gsbAllowed: false } },
      ),
    );
    await expect(
      service.resubmit(vendorField, 'r1', { posms: [{ ...line({ lat: 19.0761, lng: 72.8771 }), posmTypeId: 'gsb1' }] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── forSite resolver (authoritative re-capture target) ──────────────────────────
  const hoRejectedDetail = (over: Record<string, unknown> = {}) => ({
    id: 'r1', status: 'REJECTED', recceMode: 'APP', version: 2,
    clientId: 'kwality',
    captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
    capturedAt: null, receivedAt: new Date(), rejectionReasonCode: 'BLURRY', rejectionReason: null,
    hoReviewStatus: 'REJECTED', hoRejectionReasonCode: 'GEO_MISMATCH', hoRejectionReason: null,
    site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
    submittedBy: { id: 'u1', name: 'Field' },
    posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    ...over,
  });

  it('forSite: returns the HO-REJECTED recce for the site, scoped with the vendor pin', async () => {
    mockPrisma.recce.findFirst.mockResolvedValueOnce(null); // the app flow is open here
    mockPrisma.recce.findFirst.mockResolvedValueOnce(hoRejectedDetail());
    mockPrisma.imageHash.findMany.mockResolvedValue([]); // recceDuplicate → false

    const res = await service.forSite(vendorField, 's1');
    // 1st lookup: is the APP flow closed (ASM-rejected APP recce)? Same vendor-pinned scope.
    expect(mockPrisma.recce.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'kwality', site: { vendorId: 'vA' }, siteId: 's1',
      recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'NONE',
    });
    // 2nd lookup: the re-capture target — REJECTED but NEVER the ASM-rejected APP recce.
    expect(mockPrisma.recce.findFirst.mock.calls[1][0].where).toEqual({
      clientId: 'kwality', site: { vendorId: 'vA' }, siteId: 's1', status: 'REJECTED',
      NOT: { recceMode: 'APP', hoReviewStatus: 'NONE' },
    });
    // Same RecceDetail shape as get() — the FE seeds + locks from recce.posms.
    expect(res.recce?.id).toBe('r1');
    expect(res.recce?.posms[0].posmType.code).toBe('PT1');
    expect(res.asmRejectedFinal).toBe(false);
    expect(res.asmRejection).toBeNull();
    expect(res.recce?.asmRejectedFinal).toBe(false);
    // Deterministic pick when several are re-capturable: the APP recce first (RecceMode enum order
    // APP < MANUAL), then the newest.
    expect(mockPrisma.recce.findFirst.mock.calls[1][0].orderBy).toEqual([{ recceMode: 'asc' }, { createdAt: 'desc' }]);
  });

  it('forSite: no rejected recce for the caller → { recce: null, asmRejectedFinal: false }', async () => {
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    const res = await service.forSite(vendorField, 's1');
    expect(res).toEqual({ recce: null, asmRejectedFinal: false, asmRejection: null });
  });

  it('forSite (D6): app flow closed, nothing else to re-capture → { recce: null, asmRejectedFinal: true } (the ASM-rejected app recce is never offered)', async () => {
    const rejectedAt = new Date('2026-11-01T10:00:00Z');
    mockPrisma.recce.findFirst.mockResolvedValueOnce({ id: 'rAsm', rejectionReasonCode: 'BLURRY', rejectionReason: 'Photo unclear', reviewedAt: rejectedAt }); // app flow closed
    mockPrisma.recce.findFirst.mockResolvedValueOnce(null); // no HO-rejected recce here
    const res = await service.forSite(vendorField, 's1');
    // The field can show WHY the app flow is closed: the ASM rejection reason + time.
    expect(res).toEqual({
      recce: null, asmRejectedFinal: true,
      asmRejection: { reasonCode: 'BLURRY', reason: 'Photo unclear', rejectedAt },
    });
    // The closed-flow lookup selects exactly the reason fields (same vendor-pinned scope as before).
    expect(mockPrisma.recce.findFirst.mock.calls[0][0].select).toEqual({
      id: true, rejectionReasonCode: true, rejectionReason: true, reviewedAt: true,
    });
  });

  it('forSite (D6, manual unaffected): app flow closed BUT an HO-rejected MANUAL recce exists → it IS offered; site flag true, recce flag false', async () => {
    mockPrisma.recce.findFirst.mockResolvedValueOnce({ id: 'rAsm' }); // app flow closed
    mockPrisma.recce.findFirst.mockResolvedValueOnce(hoRejectedDetail({ id: 'rM', recceMode: 'MANUAL' }));
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    const res = await service.forSite(vendorField, 's1');
    expect(res.recce?.id).toBe('rM');
    expect(res.asmRejectedFinal).toBe(true); // SITE semantics: the app flow at this outlet is closed
    expect(res.asmRejection).toEqual({ reasonCode: null, reason: null, rejectedAt: null });
    expect(res.recce?.asmRejectedFinal).toBe(false); // RECCE semantics: this manual recce isn't ASM-rejected
  });

  it('forSite: a vendor with NO vendorId is fail-closed → { recce: null }, no query issued', async () => {
    const vendorNoId = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'kwality', phone: '9', name: 'F' } as any;
    const res = await service.forSite(vendorNoId, 's1');
    expect(res).toEqual({ recce: null, asmRejectedFinal: false, asmRejection: null });
    expect(mockPrisma.recce.findFirst).not.toHaveBeenCalled();
  });

  // ── D6 (final): an ASM rejection is TERMINAL for the APP flow ONLY — manual is unaffected ───────
  const asmRejectedRow = {
    id: 'rA', status: 'REJECTED', version: 1, recceMode: 'APP', hoReviewStatus: 'NONE',
    approvedById: null, rejectionReasonCode: 'BLURRY',
    site: { ...activeSite },
    posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
  };

  it('D6: the 409 message names the APP flow', () => {
    expect(ASM_REJECTED_FINAL_MESSAGE).toBe('Rejected by ASM — this is final; no further app recces at this outlet.');
  });

  it('D6 resubmit: the ASM-rejected APP recce → 409 final, NO write', async () => {
    routeFindFirst(asmRejectedRow, true);
    const err = await service
      .resubmit(vendorField, 'rA', { posms: [line({ lat: 19.0761, lng: 72.8771 })] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(ASM_REJECTED_FINAL_MESSAGE);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.posmType.findMany).not.toHaveBeenCalled(); // refused before prepare()
  });

  it('D6 resubmit: a lost race onto the ASM-rejected guard (guarded write matches 0 rows) → 409, not 500', async () => {
    // Pre-read saw an HO-rejected recce, but the guarded write (NOT ASM-rejected) matches nothing.
    routeFindFirst({ ...asmRejectedRow, hoReviewStatus: 'REJECTED' });
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    const tx = {
      recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockRejectedValue(new Prisma.PrismaClientKnownRequestError('nf', { code: 'P2025', clientVersion: 'x' })) },
      reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await expect(
      service.resubmit(vendorField, 'rA', { posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('D6 (manual unaffected) resubmit: an HO-rejected MANUAL recce at an outlet whose APP flow is closed → SUCCEEDS (straight to HO)', async () => {
    routeFindFirst(
      { id: 'rM', clientId: 'kwality', siteId: 's1', status: 'REJECTED', version: 1, recceMode: 'MANUAL', hoReviewStatus: 'REJECTED',
        site: { ...activeSite }, posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }] },
      true, // the outlet's APP recce was rejected by the ASM
    );
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    const tx = resubmitHappyTx();
    await service.resubmit(vendorField, 'rM', { posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(tx.recce.update).toHaveBeenCalledTimes(1);
    expect(tx.recce.update.mock.calls[0][0].data).toMatchObject({ status: 'SUBMITTED', hoReviewStatus: 'PENDING' });
    // No outlet-closed check anywhere on the manual path.
    expect(mockPrisma.recce.findFirst.mock.calls.some((c: any[]) => isClosureQuery(c[0]))).toBe(false);
    expect(tx.recce.findFirst).not.toHaveBeenCalled();
  });

  it('D6 create (APP): at an outlet whose APP recce the ASM rejected → 409 final, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    routeFindFirst(null, true);
    const err = await service
      .create(vendorField, { siteId: 's1', posms: [line({ lat: 19.076, lng: 72.877 })] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(ASM_REJECTED_FINAL_MESSAGE);
    expect(mockPrisma.recce.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'kwality', siteId: 's1', recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'NONE',
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('create (APP): an HO-rejected APP recce still points to resubmit (not the D6 message)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    routeFindFirst({ id: 'r1', status: 'REJECTED', recceMode: 'APP', hoReviewStatus: 'REJECTED' });
    const err = await service
      .create(vendorField, { siteId: 's1', posms: [line({ lat: 19.076, lng: 72.877 })] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/resubmit/);
  });

  it('D6 (manual unaffected) create MANUAL: an outletId resolving to an outlet whose APP flow is closed → SUCCEEDS, no closed check', async () => {
    manualPrepMocksD6();
    manualHit([{ id: 'sX', code: 'OUT-X', lat: 19.076, lng: 72.877, status: 'ACTIVE', gsbAllowed: false }]);
    routeFindFirst(null, true); // the outlet carries an ASM-rejected APP recce
    const tx = {
      site: { create: jest.fn() },
      recce: {
        findFirst: jest.fn().mockResolvedValue({ id: 'rAsm' }),
        create: jest.fn().mockResolvedValue(manualRecceRow({ site: { id: 'sX', code: 'OUT-X', name: 'X', town: null, lat: 19.076, lng: 72.877 } })),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    const res = await service.createManual(vendorField, { outletId: 'OUT-X', outletName: 'X', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.recceMode).toBe('MANUAL');
    expect(tx.recce.create.mock.calls[0][0].data).toMatchObject({ siteId: 'sX', recceMode: 'MANUAL', hoReviewStatus: 'PENDING' });
    expect(mockPrisma.recce.findFirst.mock.calls.some((c: any[]) => isClosureQuery(c[0]))).toBe(false);
    expect(tx.recce.findFirst).not.toHaveBeenCalled();
  });

  it('list()/get(): a RECCE\'s asmRejectedFinal is true ONLY for the ASM-rejected APP recce itself (a manual recce at that outlet → false)', async () => {
    const row = (id: string, siteId: string, mode: string, ho: string) => ({
      id, status: 'REJECTED', recceMode: mode, hoReviewStatus: ho, version: 1, geoFenceOk: null, distanceMeters: null,
      capturedAt: null, receivedAt: new Date(), rejectionReasonCode: null, hoRejectionReasonCode: null,
      site: { id: siteId, code: siteId.toUpperCase(), name: siteId, town: null }, posms: [],
    });
    mockPrisma.recce.findMany.mockResolvedValueOnce([
      row('a', 's1', 'APP', 'NONE'),        // the ASM-rejected APP recce itself
      row('b', 's2', 'APP', 'REJECTED'),    // HO-rejected app
      row('c', 's3', 'MANUAL', 'REJECTED'), // HO-rejected manual
      row('d', 's1', 'MANUAL', 'REJECTED'), // HO-rejected manual at the outlet whose app flow is closed
    ]);
    mockPrisma.recce.count.mockResolvedValue(4);
    const res = await service.list(vendorField, {} as any);
    expect(res.recces.map((r) => r.asmRejectedFinal)).toEqual([true, false, false, false]);
    expect(mockPrisma.recce.findMany).toHaveBeenCalledTimes(1); // row-level marker — no extra outlet query

    routeFindFirst(hoRejectedDetail({ id: 'd', recceMode: 'MANUAL', siteId: 's1' }), true);
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    expect((await service.get(vendorField, 'd')).asmRejectedFinal).toBe(false);
    routeFindFirst(hoRejectedDetail({ id: 'a', recceMode: 'APP', hoReviewStatus: 'NONE', siteId: 's1' }), true);
    expect((await service.get(vendorField, 'a')).asmRejectedFinal).toBe(true);
  });

  const manualPrepMocksD6 = () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
  };

  // ── A4 clean 409 on a create race ──────────────────────────────────────────────
  it('A4: a P2002 unique-violation race on create surfaces a 409, not a raw 500', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockPrisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // ── B5/B6 computed reviewer flags surfaced on the recce response ────────────────
  it('B5/B6: present() surfaces lowAccuracy + clockSkew reviewer flags from stored signals', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);

    const received = new Date('2026-08-28T12:00:00.000Z');
    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: 250, // > 100m cap → lowAccuracy
      distanceMeters: 0, geoFenceOk: null,
      capturedAt: new Date('2026-08-28T12:30:00.000Z'), // +30 min → clockSkew
      receivedAt: received,
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.integrity.qualityFlags).toEqual({ lowAccuracy: true, clockSkew: true, duplicate: false });
  });

  it('B8: a duplicate hash reported by recordImageHashes surfaces duplicate=true', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 1));
    mockIntegrity.hash.mockReturnValue('hash-dup');

    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: ['hash-dup'] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.integrity.qualityFlags.duplicate).toBe(true);
  });

  // ── Per-POSM stored quality flags (blur/lowLight/overexposed/lowAccuracy) ──────
  it('prepare(): computes + persists per-POSM qualityFlags on the recce.create write (duplicate dropped)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 1));
    mockIntegrity.hash.mockReturnValue('hash-1');

    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    // A poor-accuracy fix (500 m > 100 m cap) → per-POSM lowAccuracy true; image flags false.
    await service.create(vendorField, {
      siteId: 's1',
      posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771, accuracy: 500 } } } as any],
    });

    const persisted = tx.recce.create.mock.calls[0][0].data.posms.create[0].qualityFlags;
    expect(persisted).toEqual({ blur: false, blank: false, lowLight: false, overexposed: false, lowAccuracy: true });
    // The submission-level duplicate signal is NOT folded into the per-POSM object.
    expect(persisted).not.toHaveProperty('duplicate');
  });

  it('present(): surfaces each stored per-POSM qualityFlags on the read shape (null for a legacy row)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);

    const storedQf = { blur: true, lowLight: false, overexposed: false, lowAccuracy: false };
    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [
        { id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: storedQf, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } },
        { id: 'rp2', slotNo: 2, posmTypeId: 'pt1', dimensions: {}, photo: { key: `${KEY}-2` }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } },
      ],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.posms[0].qualityFlags).toEqual(storedQf);
    expect(res.posms[1].qualityFlags).toBeNull(); // legacy row (no stored flags) → null
    // The recce-level integrity block is unchanged/additive.
    expect(res.integrity.qualityFlags).toMatchObject({ duplicate: false });
  });

  // ── RS code + Beat list filters merge into where.site, preserving the vendor pin ──
  it('list: rsCode + beatName are EXACT filters merged into where.site, keeping the vendor pin', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { rsCode: 'RS1', beatName: 'Beat 1' } as any);
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where.site).toEqual({
      vendorId: 'vA', // set by scopeWhere — must survive the merge
      rsCode: { equals: 'RS1', mode: 'insensitive' },
      beatName: { equals: 'Beat 1', mode: 'insensitive' },
    });
    expect(where.submittedById).toBe('u1'); // own-recces pin intact
  });

  it('list: rsCode merges ALONGSIDE siteCode without dropping the vendor pin', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { siteCode: 'ST', rsCode: 'RS1' } as any);
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where.site).toEqual({
      vendorId: 'vA',
      code: { contains: 'ST', mode: 'insensitive' },
      rsCode: { equals: 'RS1', mode: 'insensitive' },
    });
  });

  it('list: beatNames (multi-select) → case-INSENSITIVE OR merged into where.site, vendor pin kept', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { beatNames: ['Beat 1', 'Beat 2'] } as any);
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where.site).toEqual({
      vendorId: 'vA', // set by scopeWhere — survives the merge
      OR: [
        { beatName: { equals: 'Beat 1', mode: 'insensitive' } },
        { beatName: { equals: 'Beat 2', mode: 'insensitive' } },
      ],
    });
    expect(where.submittedById).toBe('u1'); // own-recces pin intact
  });

  it('list: beatNames WINS over a single beatName when both present', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { beatName: 'Beat 9', beatNames: ['Beat 1'] } as any);
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where.site.OR).toEqual([{ beatName: { equals: 'Beat 1', mode: 'insensitive' } }]);
    expect(where.site.beatName).toBeUndefined();
  });

  it('list: empty beatNames array falls back to the single beatName behaviour', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { beatName: 'Beat 9', beatNames: [] } as any);
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where.site.beatName).toEqual({ equals: 'Beat 9', mode: 'insensitive' });
  });

  it('list: each row carries the free-text rejectionReason + hoRejectionReason (the card can show the reviewer\'s note)', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([
      {
        id: 'rA', status: 'REJECTED', recceMode: 'APP', hoReviewStatus: 'NONE', version: 1,
        geoFenceOk: null, distanceMeters: null, capturedAt: null, receivedAt: new Date(),
        rejectionReasonCode: 'OTHER', rejectionReason: 'Shop shut permanently',
        hoRejectionReasonCode: null, hoRejectionReason: null,
        site: { id: 's1', code: 'S1', name: 'Store', town: null }, posms: [],
      },
      {
        id: 'rH', status: 'REJECTED', recceMode: 'MANUAL', hoReviewStatus: 'REJECTED', version: 1,
        geoFenceOk: null, distanceMeters: null, capturedAt: null, receivedAt: new Date(),
        rejectionReasonCode: null, // legacy row without the free-text column populated
        hoRejectionReasonCode: 'BLURRY', hoRejectionReason: 'Retake in daylight',
        site: { id: 's2', code: 'S2', name: 'Other', town: null }, posms: [],
      },
    ]);
    mockPrisma.recce.count.mockResolvedValue(2);
    const res = await service.list(vendorField, {} as any);
    expect(res.recces[0]).toMatchObject({ rejectionReason: 'Shop shut permanently', hoRejectionReason: null, asmRejectedFinal: true });
    expect(res.recces[1]).toMatchObject({ rejectionReason: null, hoRejectionReason: 'Retake in daylight' });
  });

  it('list: each row carries hoReviewStatus + hoRejectionReasonCode (so the re-capture card can show the HO reason)', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([
      {
        id: 'r1', status: 'REJECTED', hoReviewStatus: 'REJECTED', version: 2,
        geoFenceOk: true, distanceMeters: 0, capturedAt: null, receivedAt: new Date(),
        rejectionReasonCode: null, hoRejectionReasonCode: 'GEO_MISMATCH',
        site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai' },
        posms: [{ id: 'rp1', slotNo: 1 }],
      },
    ]);
    mockPrisma.recce.count.mockResolvedValue(1);
    const res = await service.list(vendorField, {} as any);
    expect(res.recces[0]).toMatchObject({
      id: 'r1',
      hoReviewStatus: 'REJECTED',
      rejectionReasonCode: null,
      hoRejectionReasonCode: 'GEO_MISMATCH',
    });
  });

  // My Work with NO RS filter (owner 2026-11-15: RS is optional for Installation) — the exec's own
  // recces across every RS, still vendor + submitter pinned and page-capped; each row carries the
  // outlet geotag so the distance sort needs no second (fleet) request.
  it('list: no rsCode → only the vendor + submitter pins, capped at 200/page, and site lat/lng selected', async () => {
    mockPrisma.recce.findMany.mockResolvedValue([]);
    mockPrisma.recce.count.mockResolvedValue(0);
    await service.list(vendorField, { limit: 5000 } as any);
    const args = mockPrisma.recce.findMany.mock.calls[0][0];
    expect(args.where.site).toEqual({ vendorId: 'vA' });
    expect(args.where.submittedById).toBe('u1');
    expect(args.take).toBe(200);
    expect(args.include.site.select).toEqual({ id: true, code: true, name: true, town: true, lat: true, lng: true });
  });

  it('list: the row site lat/lng are plain numbers (Decimal → number; null stays null)', async () => {
    const base = {
      status: 'APPROVED', recceMode: 'APP', hoReviewStatus: 'APPROVED', version: 1,
      geoFenceOk: true, distanceMeters: null, capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, hoRejectionReasonCode: null, posms: [],
    };
    mockPrisma.recce.findMany.mockResolvedValue([
      { ...base, id: 'r1', site: { id: 's1', code: 'S1', name: 'A', town: null, lat: '19.0761', lng: '72.8777' } },
      { ...base, id: 'r2', site: { id: 's2', code: 'S2', name: 'B', town: null, lat: null, lng: null } },
    ]);
    mockPrisma.recce.count.mockResolvedValue(2);
    const res = await service.list(vendorField, {} as any);
    expect(res.recces[0].site).toEqual({ id: 's1', code: 'S1', name: 'A', town: null, lat: 19.0761, lng: 72.8777 });
    expect(res.recces[1].site).toMatchObject({ lat: null, lng: null });
  });

  // ── Manual recce submit (field-typed outlet → straight to HO) ───────────────────
  const manualRecceRow =(over: Record<string, unknown> = {}) => ({
    id: 'rM', status: 'SUBMITTED', recceMode: 'MANUAL', version: 1,
    captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
    capturedAt: null, receivedAt: new Date(),
    rejectionReasonCode: null, rejectionReason: null,
    hoReviewStatus: 'PENDING', hoRejectionReasonCode: null, hoRejectionReason: null,
    site: { id: 'sNew', code: 'MAN-xyz', name: 'New Shop', town: null, lat: null, lng: null },
    submittedBy: { id: 'u1', name: 'Field' },
    posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    ...over,
  });

  const manualPrepMocks = () => {
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
  };

  it('manual: a blank outletName → 400, no outlet/recce write', async () => {
    await expect(
      service.createManual(vendorField, { outletName: '   ', posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['MAN-x', 'man-x', ' Man-x '])('manual: a typed Outlet ID "%s" (reserved prefix) → 400 at the service too, no lookup/write', async (outletId) => {
    await expect(
      service.createManual(vendorField, { outletId, outletName: 'X', posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toThrow(new BadRequestException('Outlet ID cannot start with the reserved prefix "MAN-".'));
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('manual: a vendor with no resolvable vendor is DENIED (404) — fail-closed', async () => {
    const noVendor = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'kwality', phone: '9', name: 'F' } as any;
    await expect(
      service.createManual(noVendor, { outletName: 'X', posms: [line({ lat: 19.076, lng: 72.877 })] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('manual: no outletId → creates a provisional MAN- outlet + MANUAL recce (SUBMITTED + hoReviewStatus PENDING)', async () => {
    manualPrepMocks();
    const tx = {
      site: { create: jest.fn().mockResolvedValue({ id: 'sNew' }) },
      recce: { create: jest.fn().mockResolvedValue(manualRecceRow()) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    const res = await service.createManual(vendorField, {
      outletName: 'New Shop', outletAddress: '12 Main St', outletPincode: ' 560001 ', outletBeatName: ' Beat 4 ',
      posms: [line({ lat: 19.0761, lng: 72.8771 })],
    });

    const siteData = tx.site.create.mock.calls[0][0].data;
    expect(siteData.code.startsWith('MAN-')).toBe(true); // provisional sentinel
    expect(siteData.name).toBe('New Shop');
    expect(siteData.vendorId).toBe('vA'); // vendor derived from the caller
    expect(siteData.address).toBe('12 Main St');
    expect(siteData.pincode).toBe('560001'); // trimmed
    expect(siteData.beatName).toBe('Beat 4');
    const recceData = tx.recce.create.mock.calls[0][0].data;
    expect(recceData.recceMode).toBe('MANUAL');
    expect(recceData.status).toBe('SUBMITTED');
    expect(recceData.hoReviewStatus).toBe('PENDING'); // straight to HO, no ASM
    expect(recceData.siteId).toBe('sNew');
    expect(res.recceMode).toBe('MANUAL');
    // Audit records the manual-submit event.
    expect(tx.auditLog.create.mock.calls[0][0].data.metadata.event).toBe('RECCE_MANUAL_SUBMIT');
  });

  it('manual: an EXISTING owned outletId → ATTACHES (no new outlet) — allowed even if it has an app recce', async () => {
    manualPrepMocks();
    // Vendor-scoped attach lookup returns the owned outlet (its app recce is irrelevant to manual).
    manualHit([{ id: 'sExisting', code: 'OUT1', lat: 19.076, lng: 72.877, status: 'ACTIVE' }]);
    mockPrisma.recce.findFirst.mockResolvedValue(null); // no ASM-rejected (D6-terminal) app recce here
    const tx = {
      site: { create: jest.fn() },
      recce: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(manualRecceRow({ site: { id: 'sExisting', code: 'OUT1', name: 'Existing', town: null, lat: 19.076, lng: 72.877 } })),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    await service.createManual(vendorField, {
      outletId: 'OUT1', outletName: 'Existing', outletAddress: 'Typed addr', outletPincode: '999999', outletBeatName: 'Typed beat',
      posms: [line({ lat: 19.0761, lng: 72.8771 })],
    });

    expect(tx.site.create).not.toHaveBeenCalled(); // reused, not duplicated
    // ATTACH never writes the outlet master — the typed address/pincode/beat are not saved over it
    // (tx.site / prisma.site expose no update here, so any master write would have thrown).
    expect(Object.keys(tx.site)).toEqual(['create']);
    expect(Object.keys(mockPrisma.site)).toEqual(['findFirst']);
    expect(tx.recce.create.mock.calls[0][0].data.siteId).toBe('sExisting');
    // The attach lookup carried the vendor pin — a foreign outlet is invisible here.
    // Exact lower() match pinned to the tenant, then the vendor-scoped read of the resolved id.
    expect(rawValues()).toEqual(['kwality', 'OUT1']);
    expect(mockPrisma.site.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'kwality', id: { in: ['sExisting'] }, vendorId: 'vA',
    });
  });

  // ── Outlet IDs are case-insensitive + trimmed ──────────────────────────────────────
  const attachTx = () => ({
    site: { create: jest.fn() },
    recce: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(manualRecceRow({ site: { id: 'sK1', code: 'K1', name: 'Kay', town: null, lat: 19.076, lng: 72.877 } })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  });

  it('manual CI: outletId "k1" ATTACHES to the existing "K1" — no second outlet', async () => {
    manualPrepMocks();
    manualHit([{ id: 'sK1', code: 'K1', lat: 19.076, lng: 72.877, status: 'ACTIVE', gsbAllowed: false }]);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    const tx = attachTx();
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await service.createManual(vendorField, { outletId: 'k1', outletName: 'Kay', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(rawValues()).toEqual(['kwality', 'k1']);
    expect(tx.site.create).not.toHaveBeenCalled();
    expect(tx.recce.create.mock.calls[0][0].data.siteId).toBe('sK1');
  });

  it('manual CI: outletId " K1 " (surrounding spaces) ATTACHES to "K1" too', async () => {
    manualPrepMocks();
    manualHit([{ id: 'sK1', code: 'K1', lat: 19.076, lng: 72.877, status: 'ACTIVE', gsbAllowed: false }]);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    const tx = attachTx();
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await service.createManual(vendorField, { outletId: '  K1 ', outletName: 'Kay', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(rawValues()).toEqual(['kwality', 'K1']);
    expect(tx.site.create).not.toHaveBeenCalled();
    expect(tx.recce.create.mock.calls[0][0].data.siteId).toBe('sK1');
  });

  it.each([['K_1'], ['K%1'], ['K\\1'], ['K1\\']])('manual CI: a new Outlet ID with special chars %s is bound verbatim (no wildcard) → creates it', async (code) => {
    manualPrepMocks();
    manualHit([]); // exact lower() match: nothing (a wildcard could never have matched "KX1")
    const tx = {
      site: { create: jest.fn().mockResolvedValue({ id: 'sNew' }) },
      recce: { create: jest.fn().mockResolvedValue(manualRecceRow()) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await service.createManual(vendorField, { outletId: code, outletName: 'New', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(rawValues()).toEqual(['kwality', code]);
    expect(mockPrisma.site.findFirst).not.toHaveBeenCalled(); // no ids → no scoped read
    expect(tx.site.create.mock.calls[0][0].data.code).toBe(code);
    expect(tx.recce.create.mock.calls[0][0].data.siteId).toBe('sNew');
  });

  it('manual CI scoping preserved: a match in a SIBLING vendor\'s fleet is not attached (vendor-scoped read → null)', async () => {
    manualPrepMocks();
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'sOther', code: 'K1' }]); // exists in the tenant…
    mockPrisma.site.findFirst.mockResolvedValue(null); // …but not in vendor vA's fleet
    const tx = {
      site: { create: jest.fn().mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' })) },
      recce: { create: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await expect(
      service.createManual(vendorField, { outletId: 'k1', outletName: 'X', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.site.findFirst.mock.calls[0][0].where).toMatchObject({ vendorId: 'vA', id: { in: ['sOther'] } });
    expect(tx.recce.create).not.toHaveBeenCalled();
  });

  it('manual CI: a case-variant of a NON-owned outlet\'s code → P2002 on the ci index → 409', async () => {
    manualPrepMocks();
    manualHit([]); // the sibling vendor's "K1" is invisible here
    const tx = {
      site: { create: jest.fn().mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' })) },
      recce: { create: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await expect(
      service.createManual(vendorField, { outletId: 'k1', outletName: 'X', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.recce.create).not.toHaveBeenCalled();
  });

  it('manual: an outletId that collides with a NON-owned outlet → 409 (no cross-vendor attach)', async () => {
    manualPrepMocks();
    manualHit([]); // not found under this vendor → create branch
    const tx = {
      site: { create: jest.fn().mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' })) },
      recce: { create: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    await expect(
      service.createManual(vendorField, { outletId: 'OTHER', outletName: 'X', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.recce.create).not.toHaveBeenCalled();
  });

  // ── GSB element-type gate (recce may include the GSB element only at a gsbAllowed outlet) ──
  const gsbLine = (geo: { lat: number; lng: number }) => ({ ...line(geo), posmTypeId: 'gsb1' });

  it('GSB (app): an isGsb element on a gsbAllowed=false outlet → 400, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue({ ...activeSite, gsbAllowed: false });
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: true, isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('GSB (app): the flag, NOT the code, drives the gate — isGsb=true with a non-"GSB" code is still gated → 400', async () => {
    mockPrisma.site.findFirst.mockResolvedValue({ ...activeSite, gsbAllowed: false });
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    // code is "BOARD" (not "GSB") but isGsb=true → still gated. Proves the gate keys on the flag.
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'BOARD', isGsb: true, isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('GSB (app): a code "GSB" with isGsb=false is NOT gated (legacy code no longer implies GSB)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue({ ...activeSite, gsbAllowed: false });
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: false, isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'gsb1', dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: KEY }, markup: null, posmType: { id: 'gsb1', code: 'GSB', name: 'GSB' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
    const res = await service.create(vendorField, { siteId: 's1', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.status).toBe('SUBMITTED');
  });

  it('GSB (app): an isGsb element on a gsbAllowed=true outlet → OK (submits)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue({ ...activeSite, gsbAllowed: true });
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: true, isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);

    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'gsb1', dimensions: {}, photo: { key: KEY }, markup: null, posmType: { id: 'gsb1', code: 'GSB', name: 'GSB' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.status).toBe('SUBMITTED');
    expect(tx.recce.create).toHaveBeenCalled();
  });

  it('GSB (app): a NON-GSB element is always allowed, even on a gsbAllowed=false outlet', async () => {
    mockPrisma.site.findFirst.mockResolvedValue({ ...activeSite, gsbAllowed: false });
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'FSU', isGsb: false, isActive: true }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);

    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, posmType: { id: 'pt1', code: 'FSU', name: 'FSU' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.status).toBe('SUBMITTED');
  });

  it('GSB (manual): an isGsb element on a provisional walk-in (gsbAllowed=false by default) → 400, no write', async () => {
    manualPrepMocks();
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: true, isActive: true }]);
    // No outletId → provisional outlet (gsbAllowed false) → GSB blocked before the transaction.
    await expect(
      service.createManual(vendorField, { outletName: 'Walk-in Shop', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('GSB (manual): an isGsb element on an ATTACHED gsbAllowed=true outlet → OK (submits)', async () => {
    manualPrepMocks();
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'gsb1', code: 'GSB', isGsb: true, isActive: true }]);
    manualHit([{ id: 'sExisting', code: 'OUT1', lat: 19.076, lng: 72.877, status: 'ACTIVE', gsbAllowed: true }]);
    mockPrisma.recce.findFirst.mockResolvedValue(null); // no ASM-rejected (D6) app recce at the outlet
    const tx = {
      site: { create: jest.fn() },
      recce: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(manualRecceRow({ site: { id: 'sExisting', code: 'OUT1', name: 'Existing', town: null, lat: 19.076, lng: 72.877 } })),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    const res = await service.createManual(vendorField, { outletId: 'OUT1', outletName: 'Existing', posms: [gsbLine({ lat: 19.0761, lng: 72.8771 })] });
    expect(res.recceMode).toBe('MANUAL');
    expect(tx.recce.create).toHaveBeenCalled();
    // The attach lookup selected gsbAllowed so the gate can read it.
    expect(mockPrisma.site.findFirst.mock.calls[0][0].select).toMatchObject({ gsbAllowed: true });
  });

  // ── Measurement mode + max-area cap (per element type) ──────────────────────────
  const dimLine = (w: number, h: number) => ({
    posmTypeId: 'pt1',
    dimensions: { width: w, height: h, unit: 'ft' },
    photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771 } },
    markup: { version: 1 as const, shapes: [{ type: 'rect' as const, x: 0.2, y: 0.3, w: 0.4, h: 0.25 }] },
  });

  const happyTx = () => {
    const createdRow = {
      id: 'r1', status: 'SUBMITTED', version: 1,
      captureLat: 19.076, captureLng: 72.877, captureAccuracy: null, distanceMeters: 0, geoFenceOk: null,
      capturedAt: null, receivedAt: new Date(),
      rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: null, photo: { key: KEY }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
    };
    const tx = {
      recce: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      reccePosm: { deleteMany: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
    return tx;
  };

  it('AREA CAP: a DIMENSION element with W×H ≤ maxAreaSqFt → OK (submits)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: 10 }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    const tx = happyTx();
    // 2 × 5 = 10 sq ft, exactly at the cap → allowed (≤).
    const res = await service.create(vendorField, { siteId: 's1', posms: [dimLine(2, 5)] as any });
    expect(res.status).toBe('SUBMITTED');
    expect(tx.recce.create).toHaveBeenCalled();
  });

  it('AREA CAP: a DIMENSION element with W×H > maxAreaSqFt → 400, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: 10 }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    // 3 × 4 = 12 > 10 → reject before any write.
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [dimLine(3, 4)] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('DIMENSION element with NO dimensions → 400, no write (dimensions required)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    const noDims = { posmTypeId: 'pt1', photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771 } }, markup: { version: 1, shapes: [{ type: 'rect', x: 0.2, y: 0.3, w: 0.4, h: 0.25 }] } };
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [noDims as any] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('UNIT element: dimensions NOT required and stored as JSON null (W×H ignored, no cap)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'UNIT', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    const tx = happyTx();
    // A UNIT line carries NO dimensions.
    const unitLine = { posmTypeId: 'pt1', photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771 } }, markup: { version: 1, shapes: [{ type: 'rect', x: 0.2, y: 0.3, w: 0.4, h: 0.25 }] } };
    const res = await service.create(vendorField, { siteId: 's1', posms: [unitLine as any] });
    expect(res.status).toBe('SUBMITTED');
    // The persisted ReccePosm row stores JSON null for a UNIT element's dimensions.
    const written = tx.recce.create.mock.calls[0][0].data.posms.create[0];
    expect(written.dimensions).toBe(Prisma.JsonNull);
  });

  // A DIMENSION line with a custom unit, for the unit-normalisation / unsupported-unit cases.
  const dimLineU = (w: number, h: number, u: string) => ({
    posmTypeId: 'pt1',
    dimensions: { width: w, height: h, unit: u },
    photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771 } },
    markup: { version: 1 as const, shapes: [{ type: 'rect' as const, x: 0.2, y: 0.3, w: 0.4, h: 0.25 }] },
  });

  it('AREA CAP (unit-safe): 2×2 metres (~43 sq ft) is normalised to sq ft → exceeds a 10 sq ft cap → 400, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: 10 }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    // Without unit normalisation 2×2 = 4 would slip under a 10 sq ft cap; in metres it is ~43 sq ft.
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [dimLineU(2, 2, 'm')] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('AREA CAP (unit-safe): an unsupported dimension unit when a cap is set → 400, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: 10 }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [dimLineU(1, 1, 'parsec')] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('DIMENSION element: a zero/negative dimension → 400, no write (W×H must be positive)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', code: 'PT1', isGsb: false, isActive: true, measurement: 'DIMENSION', maxAreaSqFt: null }]);
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [dimLineU(0, 5, 'ft')] as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });


  // ── Photo-key CLAIM guard: a key already held by ANOTHER recce/installation is refused ──────────
  describe('photo already attached to another submission', () => {
    const CLAIM_MSG = 'The photo for Element 1 is already attached to another submission — capture a new photo.';
    const happyCreateMocks = () => {
      mockPrisma.site.findFirst.mockResolvedValue(activeSite);
      mockPrisma.recce.findFirst.mockResolvedValue(null);
      mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
      mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    };

    it('APP create: a key held by ANOTHER VENDOR\'s recce → 400 naming the photo, no write', async () => {
      happyCreateMocks();
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([KEY]); // vendor B's recce row holds it
      await expect(
        service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
      ).rejects.toThrow(new BadRequestException(CLAIM_MSG));
      // a fresh recce has no own rows → every holder counts
      expect(mockMedia.findClaimedPhotoKeys).toHaveBeenCalledWith('kwality', [KEY], { ownRecceId: undefined });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('APP create: a key held by the SAME vendor\'s recce at ANOTHER outlet → also 400', async () => {
      happyCreateMocks();
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([KEY]); // same vendor, other outlet — still another submission
      await expect(
        service.create(vendorField, { siteId: 's1', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
      ).rejects.toThrow(CLAIM_MSG);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('names the right Element line when only the second photo is claimed', async () => {
      happyCreateMocks();
      const two = [line({ lat: 19.0761, lng: 72.8771 }), { ...line({ lat: 19.0761, lng: 72.8771 }), photo: { key: 'posm-media/kwality/p2.jpg', geo: { lat: 19.0761, lng: 72.8771 } } }];
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce(['posm-media/kwality/p2.jpg']);
      await expect(service.create(vendorField, { siteId: 's1', posms: two })).rejects.toThrow(
        'The photo for Element 2 is already attached to another submission — capture a new photo.',
      );
    });

    it('MANUAL recce (incl. attach-to-outlet): a claimed key → 400, no outlet/recce written', async () => {
      manualPrepMocks();
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([KEY]);
      await expect(
        service.createManual(vendorField, { outletName: 'New Shop', posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
      ).rejects.toThrow(CLAIM_MSG);
      expect(mockMedia.findClaimedPhotoKeys).toHaveBeenCalledWith('kwality', [KEY], { ownRecceId: undefined });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('RESUBMIT of the SAME recce re-using its OWN keys is allowed (own rows excluded from the lookup)', async () => {
      mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
      mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
      routeFindFirst({
        id: 'r1', status: 'REJECTED', version: 2, recceMode: 'APP', hoReviewStatus: 'REJECTED',
        site: { ...activeSite }, posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
      });
      const tx = {
        recce: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({
          id: 'r1', status: 'SUBMITTED', version: 3, receivedAt: new Date(),
          site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
          submittedBy: { id: 'u1', name: 'Field' },
          posms: [{ id: 'rp1', slotNo: 1, posmTypeId: 'pt1', dimensions: {}, photo: { key: KEY }, markup: null, qualityFlags: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } }],
        }) },
        reccePosm: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
      };
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
      mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([]); // only r1's own rows hold KEY

      await service.resubmit(vendorField, 'r1', { posms: [line({ lat: 19.0761, lng: 72.8771 })] });

      expect(mockMedia.findClaimedPhotoKeys).toHaveBeenCalledWith('kwality', [KEY], { ownRecceId: 'r1' });
      expect(tx.recce.update).toHaveBeenCalled();
    });

    it('RESUBMIT with a key held by a DIFFERENT recce → 400, nothing replaced', async () => {
      mockPrisma.posmType.findMany.mockResolvedValue([{ id: 'pt1', isActive: true }]);
      mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
      routeFindFirst({
        id: 'r1', status: 'REJECTED', version: 2, recceMode: 'APP', hoReviewStatus: 'REJECTED',
        site: { ...activeSite }, posms: [{ posmTypeId: 'pt1', dimensions: { width: 2, height: 3, unit: 'ft' } }],
      });
      mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([KEY]);
      await expect(
        service.resubmit(vendorField, 'r1', { posms: [line({ lat: 19.0761, lng: 72.8771 })] }),
      ).rejects.toThrow(CLAIM_MSG);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });
});
