import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  OUTLET_CODE_TAKEN_MESSAGE, findSitesByOutletCodes, mapOutletCodeUniqueError, normalizeOutletCode,
  outletCodeKey, sameOutletCode,
} from './outlet-code';

/** A $queryRaw double that records the Prisma.Sql it was handed. */
function rawDb(rows: Array<{ id: string; code: string }> = []) {
  const $queryRaw = jest.fn().mockResolvedValue(rows);
  return { db: { $queryRaw } as any, $queryRaw, sql: () => $queryRaw.mock.calls[0][0] as Prisma.Sql };
}

describe('outlet-code — case-insensitive, trimmed Outlet-ID matching', () => {
  it('normalize trims; key trims + lower-cases', () => {
    expect(normalizeOutletCode('  K1 ')).toBe('K1');
    expect(normalizeOutletCode(undefined)).toBe('');
    expect(outletCodeKey(' K1 ')).toBe('k1');
  });

  it('sameOutletCode folds case + whitespace', () => {
    expect(sameOutletCode('k1', ' K1 ')).toBe(true);
    expect(sameOutletCode('K1', 'K2')).toBe(false);
  });

  it('maps P2002 → 409 with the Outlet-ID message; passes other errors through', () => {
    const mapped = mapOutletCodeUniqueError(
      new Prisma.PrismaClientKnownRequestError('u', { code: 'P2002', clientVersion: 'x' }),
    );
    expect(mapped).toBeInstanceOf(ConflictException);
    expect((mapped as Error).message).toBe(OUTLET_CODE_TAKEN_MESSAGE);
    const other = new Error('boom');
    expect(mapOutletCodeUniqueError(other)).toBe(other);
  });
});

describe('findSitesByOutletCodes — exact functional match on lower("code") (uses the CI unique index)', () => {
  it('tenant-pinned: WHERE "clientId" = $1 AND lower("code") IN (lower($2)) — no ILIKE, fully parameterised', async () => {
    const { db, sql } = rawDb([{ id: 's1', code: 'K1' }]);
    const rows = await findSitesByOutletCodes(db, [' k1 '], 'c1');
    expect(rows).toEqual([{ id: 's1', code: 'K1' }]);
    const q = sql();
    expect(q.text).toBe('SELECT "id", "code" FROM "sites" WHERE "clientId" = $1 AND lower("code") IN (lower($2))');
    expect(q.values).toEqual(['c1', 'k1']); // trimmed input, bound as a parameter
    expect(q.text).not.toMatch(/ILIKE/i);
  });

  it.each([
    ['backslash', 'K\\1'],
    ['trailing backslash', 'K1\\'],
    ['percent', '%'],
    ['underscore', 'K_1'],
    ['quote', "K'1"],
  ])('a code containing a %s is bound VERBATIM as a value (no pattern/escape semantics, no SQL injection)', async (_l, code) => {
    const { db, sql } = rawDb();
    await findSitesByOutletCodes(db, [code], 'c1');
    const q = sql();
    expect(q.values).toEqual(['c1', code]);
    expect(q.text).not.toContain(code);
    expect(q.text).toContain('lower("code") IN (lower($2))');
  });

  it('many codes → one lower($n) per code; platform-wide (no clientId) omits the tenant clause', async () => {
    const { db, sql } = rawDb();
    await findSitesByOutletCodes(db, ['A', 'b', ' C '], undefined);
    const q = sql();
    expect(q.text).toBe('SELECT "id", "code" FROM "sites" WHERE lower("code") IN (lower($1),lower($2),lower($3))');
    expect(q.values).toEqual(['A', 'b', 'C']);
  });

  it('no non-blank codes → no query, empty result', async () => {
    const { db, $queryRaw } = rawDb();
    expect(await findSitesByOutletCodes(db, ['', '  '], 'c1')).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });
});
