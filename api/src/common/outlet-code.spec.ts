import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  OUTLET_CODE_TAKEN_MESSAGE, findSitesByOutletCodes, findSitesByOutletCodesBulk, mapOutletCodeUniqueError,
  normalizeOutletCode, outletCodeKey, sameOutletCode,
} from './outlet-code';

describe('findSitesByOutletCodesBulk — two single-relation scans: no join, no subquery, nothing to mis-plan', () => {
  // Staging 2026-11-14: `lower("code") IN (SELECT lower(x) FROM unnest($2))` with 17k keys × 17k outlets
  // stayed ACTIVE 13+ min (~289M lower() calls = a per-row plan). Locally (PG 16.4) the same SQL plans
  // as a Hash Join, so ANY join/subquery form is at the mercy of the planner's estimates. The bulk
  // lookup therefore issues only single-table scans and matches in JS.
  function db(lowered: string[], sites: Array<{ id: string; code: string; k: string }>) {
    const $queryRaw = jest.fn()
      .mockResolvedValueOnce(lowered.map((k) => ({ k })))
      .mockResolvedValueOnce(sites);
    return { db: { $queryRaw } as never, $queryRaw, text: (n: number) => ($queryRaw.mock.calls[n][0] as Prisma.Sql).text.replace(/\s+/g, ' ') };
  }

  it('query 1 lowers the DISTINCT trimmed keys with Postgres lower(); query 2 scans the tenant — neither joins', async () => {
    const d = db(['k1', 'k2'], []);
    await findSitesByOutletCodesBulk(d.db, [' K1 ', 'k1', 'K2', '', '  '], 'c1');
    expect(d.$queryRaw).toHaveBeenCalledTimes(2);
    const [q1, q2] = [d.text(0), d.text(1)];
    expect(q1).toBe('SELECT DISTINCT lower(x) AS k FROM unnest($1::text[]) AS x');
    expect((d.$queryRaw.mock.calls[0][0] as Prisma.Sql).values).toEqual([['K1', 'k1', 'K2']]);
    expect(q2).toBe('SELECT "id", "code", lower("code") AS k FROM "sites" WHERE "clientId" = $1');
    expect((d.$queryRaw.mock.calls[1][0] as Prisma.Sql).values).toEqual(['c1']);
    for (const q of [q1, q2]) {
      expect(q).not.toMatch(/\bJOIN\b|IN \(\s*SELECT|= ANY\(|EXISTS/i);
    }
  });

  it('matches on the Postgres-lowered code (same lower() as the CI unique index) and returns the STORED code', async () => {
    const d = db(['k1', 'man-x'], [
      { id: 's1', code: 'K1', k: 'k1' },
      { id: 's2', code: 'Other', k: 'other' },
      { id: 's3', code: 'MAN-X', k: 'man-x' },
    ]);
    expect(await findSitesByOutletCodesBulk(d.db, ['k1', 'Man-x'], 'c1')).toEqual([
      { id: 's1', code: 'K1' }, { id: 's3', code: 'MAN-X' },
    ]);
  });

  it('no usable codes → no query', async () => {
    const $queryRaw = jest.fn();
    expect(await findSitesByOutletCodesBulk({ $queryRaw } as never, ['', ' '], 'c1')).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });
});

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
