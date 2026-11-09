/**
 * Test-only (excluded from the build by the `**\/*spec.ts` rule, NOT a jest suite — jest runs
 * `*.spec.ts`): a `$queryRaw` double for {@link findSitesByOutletCodes}. It decodes the bound
 * Prisma.Sql values — `[clientId?, ...codes]` — and answers with the seeded rows whose code equals a
 * requested code case-insensitively (the same rule as `lower("code") IN (lower($n), …)`).
 */
import type { Prisma } from '@prisma/client';

export interface RawSiteRow {
  id: string;
  code: string;
  clientId?: string;
}

export function outletCodeRawMock(rows: RawSiteRow[] = []) {
  return jest.fn().mockImplementation(async (q: Prisma.Sql) => {
    const tenantPinned = q.text.includes('"clientId" = $1');
    const values = q.values as string[];
    const clientId = tenantPinned ? values[0] : undefined;
    const wanted = new Set((tenantPinned ? values.slice(1) : values).map((c) => c.toLowerCase()));
    return rows
      .filter((r) => clientId === undefined || r.clientId === undefined || r.clientId === clientId)
      .filter((r) => wanted.has(r.code.toLowerCase()))
      .map((r) => ({ id: r.id, code: r.code }));
  });
}
