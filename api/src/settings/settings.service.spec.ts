import { BadRequestException } from '@nestjs/common';
import { SettingsService } from './settings.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { UpdateCaptureConfigDto } from './dto/update-capture-config.dto';

function makePrisma(settings: unknown) {
  const fns: Record<string, any> = {
    client: {
      findUnique: jest.fn().mockResolvedValue({ settings }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(fns) : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

const user = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'Admin', ...over,
});

const cfg = (over: Partial<{ enabled: boolean; radiusMeters: number; maxAccuracyMeters: number }> = {}): UpdateCaptureConfigDto => ({
  geoFence: {
    enabled: over.enabled ?? true,
    radiusMeters: over.radiusMeters ?? 500,
    ...(over.maxAccuracyMeters !== undefined ? { maxAccuracyMeters: over.maxAccuracyMeters } : {}),
  },
});

describe('SettingsService.getCaptureConfig', () => {
  it('returns SAFE defaults when settings are empty (fence off, 100 m)', async () => {
    const { prisma } = makePrisma({});
    const res = await new SettingsService(prisma).getCaptureConfig(user());
    expect(res).toEqual({ geoFence: { enabled: false, radiusMeters: 100, maxAccuracyMeters: 100 } });
  });

  it('reads an existing posmCapture config; a legacy nearbyOutletsEnabled key is ignored (retired)', async () => {
    const { prisma } = makePrisma({
      posmCapture: { geoFence: { enabled: true, radiusMeters: 500, maxAccuracyMeters: 60 }, nearbyOutletsEnabled: true },
    });
    const res = await new SettingsService(prisma).getCaptureConfig(user());
    expect(res).toEqual({ geoFence: { enabled: true, radiusMeters: 500, maxAccuracyMeters: 60 } });
  });

  it('is tenant-scoped (findUnique pins the caller clientId)', async () => {
    const { prisma, fns } = makePrisma({});
    await new SettingsService(prisma).getCaptureConfig(user({ clientId: 'cX' }));
    expect(fns.client.findUnique.mock.calls[0][0].where).toEqual({ id: 'cX' });
  });
});

describe('SettingsService.getFieldCapturePolicy (read-only field view)', () => {
  it('returns ONLY { geoFenceEnabled, maxAccuracyMeters } — never the radius or anything else', async () => {
    const { prisma } = makePrisma({
      posmCapture: { geoFence: { enabled: true, radiusMeters: 500, maxAccuracyMeters: 30 }, otherKey: 'secret' },
      emailReports: { recipients: ['ops@x.com'] },
    });
    const res = await new SettingsService(prisma).getFieldCapturePolicy(user({ role: 'VENDOR_FIELD' }));
    expect(res).toEqual({ geoFenceEnabled: true, maxAccuracyMeters: 30 });
  });

  it('defaults safely when settings are empty (fence off, 100 m cap)', async () => {
    const { prisma } = makePrisma({});
    const res = await new SettingsService(prisma).getFieldCapturePolicy(user({ role: 'VENDOR_FIELD' }));
    expect(res).toEqual({ geoFenceEnabled: false, maxAccuracyMeters: 100 });
  });

  it('is tenant-scoped to the caller (findUnique pins the JWT clientId)', async () => {
    const { prisma, fns } = makePrisma({});
    await new SettingsService(prisma).getFieldCapturePolicy(user({ role: 'VENDOR_FIELD', clientId: 'cF' }));
    expect(fns.client.findUnique.mock.calls[0][0].where).toEqual({ id: 'cF' });
  });

  it('an un-assumed GIFSY_ADMIN (no tenant context) is refused with 400; an assumed one is served', async () => {
    const { prisma, fns } = makePrisma({});
    const svc = new SettingsService(prisma);
    await expect(svc.getFieldCapturePolicy(user({ role: 'GIFSY_ADMIN' }))).rejects.toBeInstanceOf(BadRequestException);
    expect(fns.client.findUnique).not.toHaveBeenCalled();
    await expect(
      svc.getFieldCapturePolicy(user({ role: 'GIFSY_ADMIN', assumed: true })),
    ).resolves.toEqual({ geoFenceEnabled: false, maxAccuracyMeters: 100 });
  });
});

describe('SettingsService.putCaptureConfig', () => {
  it('merges geoFence WITHOUT clobbering sibling settings, and drops the retired nearby key', async () => {
    const { prisma, fns } = makePrisma({
      emailReports: { enabled: true, recipients: ['ops@x.com'] },
      posmCapture: { nearbyOutletsEnabled: true, otherKey: 'kept' },
    });
    const res = await new SettingsService(prisma).putCaptureConfig(user(), cfg({ radiusMeters: 500 }));
    const written = fns.client.update.mock.calls[0][0].data.settings;
    // sibling settings + unrelated posmCapture keys preserved
    expect(written.emailReports).toEqual({ enabled: true, recipients: ['ops@x.com'] });
    expect(written.posmCapture.otherKey).toBe('kept');
    expect(written.posmCapture.geoFence).toMatchObject({ enabled: true, radiusMeters: 500 });
    // the never-enforced nearby flag is cleaned out on save
    expect(written.posmCapture).not.toHaveProperty('nearbyOutletsEnabled');
    expect(res.geoFence.radiusMeters).toBe(500);
  });

  it('writes the tenant scope and returns the effective config', async () => {
    const { prisma, fns } = makePrisma({});
    const res = await new SettingsService(prisma).putCaptureConfig(user({ clientId: 'c9' }), cfg({ enabled: true, radiusMeters: 250, maxAccuracyMeters: 40 }));
    expect(fns.client.update.mock.calls[0][0].where).toEqual({ id: 'c9' });
    expect(res).toEqual({ geoFence: { enabled: true, radiusMeters: 250, maxAccuracyMeters: 40 } });
  });
});
