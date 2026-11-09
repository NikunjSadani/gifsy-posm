import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SitesService } from './sites.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import { outletCodeRawMock, type RawSiteRow } from '../common/outlet-code.test-util-spec';

/**
 * Outlet IDs (Site.code) are unique per tenant CASE-INSENSITIVELY and compared TRIMMED.
 * `k1` / ` K1 ` resolve to an existing `K1`; creating/renaming to a case-variant of another outlet's
 * code is a 409; a P2002 from the DB functional index (clientId, lower(code)) is a clean 409.
 */

const user = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'T', ...over,
});
const field = () => user({ role: 'VENDOR_FIELD', vendorId: 'v1' });
const p2002 = () => new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' });

const K1 = {
  id: 'sK1', clientId: 'c1', code: 'K1', name: 'Kay One', address: null, phone: null, pincode: null,
  rsName: null, gsbAllowed: false, lat: null, lng: null, town: null, rsCode: 'RS1', status: 'ACTIVE',
  vendorId: 'v1', asmUserId: null,
};

/**
 * A Prisma double: `$queryRaw` = the exact lower("code") match over `rows`; site.findFirst/findMany
 * honour the caller's scope (clientId / vendorId / status) + `id` / `id.in` / `id.not`.
 */
function makePrisma(rows: Array<Record<string, any>> = [K1]) {
  const matches = (where: any, r: Record<string, any>) => {
    if (where?.clientId && r.clientId !== where.clientId) return false;
    if (where?.vendorId && r.vendorId !== where.vendorId) return false;
    if (where?.status && r.status !== where.status) return false;
    if (typeof where?.id === 'string' && r.id !== where.id) return false;
    if (where?.id?.in && !where.id.in.includes(r.id)) return false;
    if (where?.id?.not && r.id === where.id.not) return false;
    return true;
  };
  const $queryRaw = outletCodeRawMock(rows as RawSiteRow[]);
  const findMany = jest.fn().mockImplementation(({ where }: any) => Promise.resolve(rows.filter((r) => matches(where, r))));
  const findFirst = jest.fn().mockImplementation(({ where }: any) => Promise.resolve(rows.find((r) => matches(where, r)) ?? null));
  const create = jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'sNew', ...data }));
  const update = jest.fn().mockImplementation(({ where, data }: any) =>
    Promise.resolve({ ...rows.find((r) => r.id === where.id), ...data }));
  const prisma = {
    $queryRaw,
    site: { findMany, findFirst, create, update },
    recce: { findFirst: jest.fn().mockResolvedValue(null) },
    vendor: { findFirst: jest.fn() },
    user: { findFirst: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  } as unknown as PrismaService;
  return { prisma, $queryRaw, findMany, findFirst, create, update };
}

/** The bound values of the n-th raw Outlet-ID query. */
const rawValues = (q: jest.Mock, n = 0) => (q.mock.calls[n][0] as Prisma.Sql).values;

describe('Outlet ID — case-insensitive lookup (GET /sites/lookup)', () => {
  it('"k1" resolves to the existing "K1" (exact lower() match, tenant-pinned; vendor scope kept)', async () => {
    const { prisma, $queryRaw, findFirst } = makePrisma();
    const res = await new SitesService(prisma).lookup(field(), 'k1');
    expect(res).toMatchObject({ exists: true, site: { id: 'sK1', code: 'K1' } });
    expect(rawValues($queryRaw)).toEqual(['c1', 'k1']);
    // The caller's scope is unchanged — AND-ed onto the resolved ids.
    expect(findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c1', vendorId: 'v1', id: { in: ['sK1'] } });
  });

  it('" K1 " (surrounding spaces) resolves too', async () => {
    const { prisma, $queryRaw } = makePrisma();
    const res = await new SitesService(prisma).lookup(field(), '  K1 ');
    expect(res.exists).toBe(true);
    expect(rawValues($queryRaw)).toEqual(['c1', 'K1']);
  });

  it('scoping preserved: a match in a SIBLING vendor\'s fleet is invisible (exists:false)', async () => {
    const { prisma } = makePrisma([{ ...K1, vendorId: 'v2' }]);
    expect(await new SitesService(prisma).lookup(field(), 'k1')).toEqual({ exists: false });
  });

  it('fail-closed: a vendor with no scope issues NO query', async () => {
    const { prisma, $queryRaw } = makePrisma();
    expect(await new SitesService(prisma).lookup(user({ role: 'VENDOR_FIELD', vendorId: undefined }), 'K1'))
      .toEqual({ exists: false });
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it.each([['K\\1'], ['K1\\'], ['%'], ['K_1']])('a code with special chars %s matches only itself (no wildcard/escape)', async (code) => {
    const { prisma, $queryRaw } = makePrisma([K1, { ...K1, id: 'sX', code: 'KX1' }, { ...K1, id: 'sSp', code }]);
    const res = await new SitesService(prisma).lookup(field(), code);
    expect(res).toMatchObject({ exists: true, site: { id: 'sSp' } });
    expect(rawValues($queryRaw)).toEqual(['c1', code]); // bound verbatim
  });
});

describe('Outlet ID — admin create/update uniqueness', () => {
  it('create "k1" when "K1" exists → 409, no insert', async () => {
    const { prisma, create } = makePrisma();
    const err = await new SitesService(prisma)
      .create(user(), { code: 'k1', name: 'Dup', rsCode: 'RS1', beatName: 'B1' } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe('An outlet with this Outlet ID already exists.');
    expect(create).not.toHaveBeenCalled();
  });

  it('create " K2 " stores the TRIMMED code as entered (casing kept)', async () => {
    const { prisma, create } = makePrisma();
    await new SitesService(prisma).create(user(), { code: ' K2 ', name: 'New', rsCode: 'RS1', beatName: 'B1' } as any);
    expect(create.mock.calls[0][0].data.code).toBe('K2');
  });

  it('create with a whitespace-only code → 400', async () => {
    const { prisma, create } = makePrisma();
    await expect(
      new SitesService(prisma).create(user(), { code: '   ', name: 'X', rsCode: 'RS1', beatName: 'B1' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });

  it('create: a P2002 (race on the case-insensitive unique index) → 409, not a 500', async () => {
    const { prisma, create } = makePrisma([]);
    create.mockRejectedValueOnce(p2002());
    await expect(
      new SitesService(prisma).create(user(), { code: 'K9', name: 'X', rsCode: 'RS1', beatName: 'B1' } as any),
    ).rejects.toThrow(new ConflictException('An outlet with this Outlet ID already exists.'));
  });

  it('update another outlet\'s code to "k1" when "K1" exists → 409, no write', async () => {
    const other = { ...K1, id: 'sB', code: 'B1', name: 'Bee' };
    const { prisma, update } = makePrisma([K1, other]);
    await expect(
      new SitesService(prisma).update(user(), 'sB', { code: 'k1' } as any),
    ).rejects.toThrow(new ConflictException('An outlet with this Outlet ID already exists.'));
    expect(update).not.toHaveBeenCalled();
  });

  it('update an outlet\'s OWN code by case only ("K1" → "k1") is allowed (self excluded)', async () => {
    const { prisma, update } = makePrisma();
    await new SitesService(prisma).update(user(), 'sK1', { code: ' k1 ' } as any);
    expect(update.mock.calls[0][0].data.code).toBe('k1');
  });

  it.each(['MAN-x', 'man-x', ' Man-x '])('create with reserved-prefix code "%s" → 400, no insert', async (code) => {
    const { prisma, create } = makePrisma([]);
    await expect(
      new SitesService(prisma).create(user(), { code, name: 'X', rsCode: 'RS1', beatName: 'B1' } as any),
    ).rejects.toThrow(new BadRequestException('Outlet ID cannot start with the reserved prefix "MAN-".'));
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['MAN-x', 'man-x', ' Man-x '])('update a real outlet\'s code to reserved "%s" → 400, no write', async (code) => {
    const { prisma, update } = makePrisma();
    await expect(
      new SitesService(prisma).update(user(), 'sK1', { code } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('update a PROVISIONAL outlet re-sending its OWN "MAN-…" code (form round-trip) is allowed', async () => {
    const prov = { ...K1, id: 'sP', code: 'MAN-abc' };
    const { prisma, update } = makePrisma([prov]);
    await new SitesService(prisma).update(user(), 'sP', { code: 'MAN-abc', name: 'Renamed' } as any);
    expect(update).toHaveBeenCalled();
  });

  it.each(['man-abc', 'Man-ABC'])('update a PROVISIONAL "MAN-abc" to its case-variant "%s" → 400 (would stop being provisional)', async (code) => {
    const prov = { ...K1, id: 'sP', code: 'MAN-abc' };
    const { prisma, update } = makePrisma([prov]);
    await expect(
      new SitesService(prisma).update(user(), 'sP', { code } as any),
    ).rejects.toThrow(new BadRequestException('Outlet ID cannot start with the reserved prefix "MAN-".'));
    expect(update).not.toHaveBeenCalled();
  });

  it('uniqueness check is an exact tenant-pinned lower() match: "K_1" does NOT clash with "KX1", "K\\\\1" clashes with "k\\\\1"', async () => {
    const { prisma, create, $queryRaw } = makePrisma([{ ...K1, code: 'KX1' }, { ...K1, id: 'sB', code: 'k\\1' }]);
    await new SitesService(prisma).create(user(), { code: 'K_1', name: 'N', rsCode: 'RS1', beatName: 'B1' } as any);
    expect(create).toHaveBeenCalledTimes(1);
    expect(rawValues($queryRaw)).toEqual(['c1', 'K_1']);
    await expect(
      new SitesService(prisma).create(user(), { code: 'K\\1', name: 'N', rsCode: 'RS1', beatName: 'B1' } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('update: a P2002 → 409, not a 500', async () => {
    const { prisma, update } = makePrisma();
    update.mockRejectedValueOnce(p2002());
    await expect(
      new SitesService(prisma).update(user(), 'sK1', { code: 'Z9' } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
