// Unit tests — InstallationService (POSM Wave 2 capture lane).
// Proves: install-before-approval → 409, vendor-scope fail-closed foreign site → 404,
// missing-photo (1:1 incompleteness) hard block, and a happy submit → SUBMITTED + integrity.

import {
  BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InstallationService } from './installation.service';
import { ASSIGNMENT_BUSY_MESSAGE, REQUEST_TX_OPTIONS } from '../audit-assignment/audit-assignment.service';

const mockPrisma = {
  site: { findFirst: jest.fn() },
  recce: { findFirst: jest.fn(), findMany: jest.fn() },
  installation: { findFirst: jest.fn(), create: jest.fn() },
  imageHash: { findMany: jest.fn() },
  client: { findUnique: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(),
};
const mockMedia = { recordImageHashes: jest.fn(), computeImageHash: jest.fn(), findClaimedPhotoKeys: jest.fn().mockResolvedValue([]) };
const mockIntegrity = {
  fetchImageBytes: jest.fn(),
  hash: jest.fn(),
  beforeAfterHamming: jest.fn(),
  qualityFlags: jest.fn(),
  isLowAccuracy: jest.fn(),
  isClockSkewed: jest.fn(),
};

// Multi-auditor split engine: create() must hand the new installation to assignNext INSIDE the same tx.
const mockAssignment = { assignNext: jest.fn().mockResolvedValue('aud1') };

const vendorField = {
  sub: 'u1', role: 'VENDOR_FIELD', clientId: 'kwality', vendorId: 'vA', phone: '9', name: 'Field',
} as any;

const KEY = 'posm-media/kwality/install.jpg';
const activeSite = { id: 's1', clientId: 'kwality', vendorId: 'vA', status: 'ACTIVE', lat: 19.076, lng: 72.877 };
const geo = { lat: 19.0761, lng: 72.8771 };

describe('InstallationService', () => {
  let service: InstallationService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InstallationService(mockPrisma as any, mockMedia as any, mockIntegrity as any, mockAssignment as any);
    mockAssignment.assignNext.mockResolvedValue('aud1');
    mockIntegrity.fetchImageBytes.mockResolvedValue(null);
    mockIntegrity.beforeAfterHamming.mockResolvedValue(null);
    mockIntegrity.qualityFlags.mockReturnValue({ blur: false, blank: false, lowLight: false, overexposed: false, duplicate: false, lowAccuracy: false });
    mockIntegrity.isClockSkewed.mockReturnValue(false);
  });

  it('409s when the site recce is NOT APPROVED (install-before-approval)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', posms: [{ id: 'rp1', photo: { key: 'k' } }], installation: null });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('409s when the recce is ASM-APPROVED but NOT yet HO-approved (hoReviewStatus PENDING)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    // The ASM approved it (status APPROVED) but it still awaits HO review → install is gated.
    mockPrisma.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'PENDING', posms: [{ id: 'rp1', photo: { key: 'k' } }], installation: null });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('409s when the recce was HO-REJECTED (hoReviewStatus REJECTED)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'REJECTED', posms: [{ id: 'rp1', photo: { key: 'k' } }], installation: null });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('409s when no recce exists for the site', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('409s when the recce already has an installation', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED', posms: [{ id: 'rp1', photo: { key: 'k' } }], installation: { id: 'i0' } });
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('FAIL-CLOSED: a foreign / other-vendor site is invisible (404)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(null);
    await expect(
      service.create(vendorField, { siteId: 'foreign', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.site.findFirst.mock.calls[0][0].where).toEqual({ id: 'foreign', clientId: 'kwality', vendorId: 'vA' });
  });

  it('HARD-BLOCKS a missing photo — every recce POSM must be fulfilled (400)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({
      id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      posms: [{ id: 'rp1', photo: { key: 'k1' } }, { id: 'rp2', photo: { key: 'k2' } }],
      installation: null,
    });
    // Only rp1 supplied → rp2 missing → hard block.
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('happy path: submits → SUBMITTED, persists integrity signals, writes a CREATE audit', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({
      id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce.jpg', geo } }],
      installation: null,
    });
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-1');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(40);
    mockIntegrity.qualityFlags.mockReturnValue({ blur: false, blank: false, lowLight: false, overexposed: false, duplicate: false, lowAccuracy: false });

    const createdRow = {
      id: 'i1', status: 'SUBMITTED', version: 1, capturedAt: null, receivedAt: new Date(),
      auditedAt: null, rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'S1', name: 'Store', town: 'Mumbai', lat: 19.076, lng: 72.877 },
      submittedBy: { id: 'u1', name: 'Field' },
      recce: { id: 'r1', status: 'APPROVED', version: 1 },
      posms: [{
        id: 'ip1', reccePosmId: 'rp1', photo: { key: KEY }, captureLat: 19.0761, captureLng: 72.8771,
        geoFenceOk: true, distanceFromRecce: 5, beforeAfterDiffOk: true,
        qualityFlags: { blur: false, lowLight: false, overexposed: false, duplicate: false, lowAccuracy: false },
        reccePosm: { id: 'rp1', slotNo: 1, dimensions: { width: 2, height: 3, unit: 'ft' }, photo: { key: 'posm-media/kwality/recce.jpg' }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } },
      }],
    };
    const tx = {
      installation: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const res = await service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] });

    const created = tx.installation.create.mock.calls[0][0].data;
    expect(created.status).toBe('SUBMITTED');
    expect(created.recceId).toBe('r1');
    // The INSTALLING vendor is frozen on the installation at submit (element-cost payment attribution).
    expect(created.vendorId).toBe('vA');
    expect(created.posms.create[0]).toMatchObject({ reccePosmId: 'rp1', beforeAfterDiffOk: true, geoFenceOk: true });
    expect(mockMedia.recordImageHashes).toHaveBeenCalledWith(tx, 'kwality', { ownerKind: 'INSTALL', ownerId: 'i1' }, ['ihash-1'], { hardBlock: true });
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'CREATE', entityType: 'INSTALLATION', entityId: 'i1' });
    // Multi-auditor: the new installation is given to the next auditor in the SAME transaction.
    expect(mockAssignment.assignNext).toHaveBeenCalledTimes(1);
    expect(mockAssignment.assignNext).toHaveBeenCalledWith(tx, 'kwality', 'i1', 'u1');
    expect(res.status).toBe('SUBMITTED');
    expect(res.posms[0].installPhoto?.viewPath).toContain('/v1/media/view?key=');
    expect(res.posms[0].reccePhoto?.viewPath).toContain('/v1/media/view?key=');
  });

  describe('assignment lock busy (finding 1) — the vendor gets a clean 503, the submission is not silently lost', () => {
    const arrange = () => {
      mockPrisma.site.findFirst.mockResolvedValue(activeSite);
      mockPrisma.recce.findFirst.mockResolvedValue({
        id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
        posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce.jpg', geo } }],
        installation: null,
      });
      mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
      mockPrisma.imageHash.findMany.mockResolvedValue([]);
      mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
      const tx = {
        installation: { create: jest.fn().mockResolvedValue({ id: 'i1', status: 'SUBMITTED', posms: [] }) },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
      };
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
      return tx;
    };
    const submit = () =>
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] });

    it('runs the create transaction with an explicit timeout', async () => {
      arrange();
      await submit().catch(() => undefined);
      expect(mockPrisma.$transaction.mock.calls[0][1]).toEqual(REQUEST_TX_OPTIONS);
    });

    it('a lock-timeout 503 from assignNext reaches the caller unchanged', async () => {
      arrange();
      mockAssignment.assignNext.mockRejectedValueOnce(new ServiceUnavailableException(ASSIGNMENT_BUSY_MESSAGE));
      const err = await submit().catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.message).toBe(ASSIGNMENT_BUSY_MESSAGE);
    });

    it('a Prisma interactive-tx timeout (P2028) → the same 503, not a 500', async () => {
      arrange();
      mockPrisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 'x' } as any),
      );
      const err = await submit().catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.message).toBe(ASSIGNMENT_BUSY_MESSAGE);
    });
  });

  it('a failed create never assigns (assignNext is not called when the tx write throws)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({
      id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce.jpg', geo } }],
      installation: null,
    });
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    const tx = {
      installation: { create: jest.fn().mockRejectedValue(new Error('boom')) },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toThrow('boom');
    expect(mockAssignment.assignNext).not.toHaveBeenCalled();
  });

  const approvedRecce = () => ({
    id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
    posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce.jpg', geo } }],
    installation: null,
  });

  // ── Photo-key CLAIM guard ────────────────────────────────────────────────────────
  it('CLAIM: an install photo key already held by another recce/installation (any vendor/outlet) → 400 naming the photo, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([KEY]);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toThrow(
      new BadRequestException('The photo for Element 1 is already attached to another submission — capture a new photo.'),
    );
    // An installation is always NEW (one per recce, no resubmit) → no own rows; its own recce's
    // photo keys count as claimed too (an install must be a fresh photo, never the recce photo).
    expect(mockMedia.findClaimedPhotoKeys).toHaveBeenCalledWith('kwality', [KEY], { ownRecceId: undefined });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('CLAIM: re-using the linked recce\'s OWN photo key as the install photo → refused (400)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    const RECCE_KEY = 'posm-media/kwality/recce.jpg';
    mockMedia.findClaimedPhotoKeys.mockResolvedValueOnce([RECCE_KEY]);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: RECCE_KEY, geo } }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── B1 fail-CLOSED on unverifiable geo ─────────────────────────────────────────
  it('B1: fence enabled + a MISSING-geo install photo → hard 403 (unverifiable)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY } as any }] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('B8→B1: fence enabled + an over-accuracy-cap install fix → hard 403', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    await expect(
      service.create(vendorField, {
        siteId: 's1',
        posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo: { lat: 19.0761, lng: 72.8771, accuracy: 500 } } }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Before/after similarity = a reviewer FLAG, never a block (owner 2026-11-15) ──────
  /** Arrange a clean, fence-OK submit and capture what the transaction writes. */
  const arrangeSubmit = (hamming: number | null, bytes: Buffer | null = Buffer.alloc(16, 2)) => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    mockIntegrity.fetchImageBytes.mockResolvedValue(bytes);
    mockIntegrity.hash.mockReturnValue('ihash-1');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(hamming);
    const tx = {
      installation: { create: jest.fn().mockResolvedValue({
        id: 'i1', status: 'SUBMITTED', version: 1, capturedAt: null, receivedAt: new Date(),
        auditedAt: null, rejectionReasonCode: null, rejectionReason: null,
        site: { id: 's1', code: 'S1', name: 'Store', town: null, lat: null, lng: null },
        submittedBy: { id: 'u1', name: 'Field' },
        recce: { id: 'r1', status: 'APPROVED', version: 1 },
        posms: [],
      }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });
    return tx;
  };
  const submit = () =>
    service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] });

  it.each([0, 1, 2, 3, 4])(
    'near-identical (hamming %i < 5) → submit SUCCEEDS and the line is FLAGGED (beforeAfterDiffOk false)',
    async (hamming) => {
      const tx = arrangeSubmit(hamming);
      const res = await submit();
      expect(res.status).toBe('SUBMITTED');
      const line = tx.installation.create.mock.calls[0][0].data.posms.create[0];
      expect(line.beforeAfterDiffOk).toBe(false);
      expect(line.qualityFlags).toMatchObject({ beforeAfterHamming: hamming });
    },
  );

  it.each([5, 22, 40])(
    'hamming %i (≥ 5) → submit SUCCEEDS, NOT flagged (beforeAfterDiffOk true)',
    async (hamming) => {
      const tx = arrangeSubmit(hamming);
      await submit();
      const line = tx.installation.create.mock.calls[0][0].data.posms.create[0];
      expect(line.beforeAfterDiffOk).toBe(true);
      expect(line.qualityFlags).toMatchObject({ beforeAfterHamming: hamming });
    },
  );

  it('missing recce/install photo bytes (no hash, unverifiable) → submit SUCCEEDS, not flagged (null)', async () => {
    const tx = arrangeSubmit(null, null);
    await submit();
    const line = tx.installation.create.mock.calls[0][0].data.posms.create[0];
    expect(line.beforeAfterDiffOk).toBeNull();
    expect(line.qualityFlags).toMatchObject({ beforeAfterHamming: null });
  });

  // ── B3 hard-block install-photo reuse (exact-hash duplicate — UNCHANGED) ────────────
  it('B3: an install photo whose exact hash was already seen (duplicate) → 409, no write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([{ hash: 'ihash-dup' }]); // seen elsewhere
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-dup');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(40);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toThrow(
      new ConflictException(
        'An installation photo has already been used on another submission — capture a fresh photo at the outlet.',
      ),
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('B3: an exact duplicate that is ALSO near-identical (hamming 0) → still the duplicate 409', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: true, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([{ hash: 'ihash-dup' }]);
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-dup');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(0);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toThrow(/already been used on another submission/);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Fix 1: one photo must not fulfil multiple install POSM lines ───────────────
  it('Fix 1: the SAME photo key on two POSM lines → 400, no write ("install one, get paid for two")', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({
      id: 'r1', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce1.jpg' } }, { id: 'rp2', photo: { key: 'posm-media/kwality/recce2.jpg' } }],
      installation: null,
    });
    // PX reused on BOTH lines: differs from each recce photo (before≠after ok) and is absent from
    // the pre-existing dup store — so ONLY the in-submission key guard can catch it.
    await expect(
      service.create(vendorField, {
        siteId: 's1',
        posms: [
          { reccePosmId: 'rp1', photo: { key: KEY, geo } },
          { reccePosmId: 'rp2', photo: { key: KEY, geo } },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Fix 2: cross-submission duplicate race closed by the DB unique (P2002 → 409) ──
  it('Fix 2: a P2002 on the ImageHash (clientId, hash) unique → 409 duplicate-photo hard block', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]); // pre-read dup-set empty (the race window)
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-1');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(40);

    const tx = {
      installation: { create: jest.fn().mockResolvedValue({ id: 'i1' }) },
      auditLog: { create: jest.fn() },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    // The concurrent duplicate loses the (clientId, hash) unique race on the hash insert.
    mockMedia.recordImageHashes.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['clientId', 'hash'] },
      } as never),
    );

    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    // hardBlock:true is what makes the duplicate insert throw rather than silently skip.
    expect(mockMedia.recordImageHashes.mock.calls[0][4]).toEqual({ hardBlock: true });
  });

  // ── A4 clean 409 on a create race ──────────────────────────────────────────────
  it('A4: a P2002 unique-violation race (one-install-per-recce) surfaces a 409, not a raw 500', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(approvedRecce());
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-1');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(40);
    mockPrisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // ── R1: installation is recce-keyed (explicit recceId) with an app-recce fallback ─
  it('R1: an explicit recceId targets THAT recce, scoped to the owned site', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null); // the chosen recce is not installable
    await expect(
      service.create(vendorField, { siteId: 's1', recceId: 'rX', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    // Scoped by id + owned-site (clientId, siteId) — a foreign/other-site recce is invisible here.
    expect(mockPrisma.recce.findFirst.mock.calls[0][0].where).toEqual({ id: 'rX', clientId: 'kwality', siteId: 's1' });
  });

  it('R1 fallback: no recceId → resolves the outlet\'s single APP recce (back-compat)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue(null);
    await expect(
      service.create(vendorField, { siteId: 's1', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.recce.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'kwality', siteId: 's1', recceMode: 'APP' });
  });

  it('R1: installs against the chosen approved (manual) recce — recceId honoured on the write', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findFirst.mockResolvedValue({
      id: 'rManual', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      posms: [{ id: 'rp1', photo: { key: 'posm-media/kwality/recce.jpg', geo } }],
      installation: null,
    });
    mockPrisma.client.findUnique.mockResolvedValue({ settings: { geoFence: { enabled: false, radiusMeters: 100 } } });
    mockPrisma.imageHash.findMany.mockResolvedValue([]);
    mockIntegrity.fetchImageBytes.mockResolvedValue(Buffer.alloc(16, 2));
    mockIntegrity.hash.mockReturnValue('ihash-m');
    mockIntegrity.beforeAfterHamming.mockResolvedValue(40);

    const createdRow = {
      id: 'i9', status: 'SUBMITTED', version: 1, capturedAt: null, receivedAt: new Date(),
      auditedAt: null, rejectionReasonCode: null, rejectionReason: null,
      site: { id: 's1', code: 'MAN-abc', name: 'Store', town: null, lat: null, lng: null },
      submittedBy: { id: 'u1', name: 'Field' },
      recce: { id: 'rManual', status: 'APPROVED', version: 1 },
      posms: [{
        id: 'ip1', reccePosmId: 'rp1', photo: { key: KEY }, captureLat: null, captureLng: null,
        geoFenceOk: null, distanceFromRecce: null, beforeAfterDiffOk: true, qualityFlags: {},
        reccePosm: { id: 'rp1', slotNo: 1, dimensions: {}, photo: { key: 'posm-media/kwality/recce.jpg' }, markup: null, posmType: { id: 'pt1', code: 'PT1', name: 'Board' } },
      }],
    };
    const tx = {
      installation: { create: jest.fn().mockResolvedValue(createdRow) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    await service.create(vendorField, { siteId: 's1', recceId: 'rManual', posms: [{ reccePosmId: 'rp1', photo: { key: KEY, geo } }] });
    expect(tx.installation.create.mock.calls[0][0].data.recceId).toBe('rManual');
  });

  // ── GET /installable — the field recce picker ──────────────────────────────────
  it('installable: lists APPROVED + HO-APPROVED, un-installed recces with recceMode + element summary', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(activeSite);
    mockPrisma.recce.findMany.mockResolvedValue([
      {
        id: 'rA', recceMode: 'MANUAL', version: 1, capturedAt: null, receivedAt: new Date(),
        posms: [{ slotNo: 1, posmType: { id: 'pt1', code: 'B', name: 'Board' } }],
      },
    ]);
    const res = await service.installable(vendorField, 's1');
    expect(res.recces[0]).toMatchObject({ id: 'rA', recceMode: 'MANUAL', elements: ['Board'], posmCount: 1 });
    const where = mockPrisma.recce.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      clientId: 'kwality', siteId: 's1', status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { is: null },
    });
  });

  it('installable: a foreign / other-vendor outlet is invisible (404)', async () => {
    mockPrisma.site.findFirst.mockResolvedValue(null);
    await expect(service.installable(vendorField, 'foreign')).rejects.toBeInstanceOf(NotFoundException);
  });
});
