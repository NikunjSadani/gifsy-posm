import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Outlet ID (`Site.code`) matching rules — ONE place every code→Site resolution goes through.
 *
 * Outlet IDs are unique per tenant CASE-INSENSITIVELY and are compared TRIMMED: `k1`, `K1` and
 * ` K1 ` are the same outlet. The database guarantees it with the hand-written functional unique
 * index `sites_clientId_code_ci_key ON sites ("clientId", lower("code"))` (migration
 * `20261109120000_site_code_ci_unique`; Prisma cannot model it). The STORED code keeps the casing it
 * was entered with — only the comparison is folded.
 *
 * Resolution is an EXACT functional match `lower("code") = lower($n)` via a parameterised
 * `$queryRaw` ({@link findSitesByOutletCodes}) — NOT Prisma's `mode: 'insensitive'`, which renders as
 * `ILIKE`: there `_`/`%` are wildcards, `\` is an escape (a trailing `\` is a Postgres error → 500),
 * and ILIKE cannot use the `lower("code")` index (full fleet scan). The raw lookup returns only
 * `{id, code}`; callers then AND `id IN (...)` onto their EXISTING Prisma where (tenant / vendor /
 * status / scope / exclude-id), so every caller's scoping is unchanged.
 */

/** The user-facing 409 for an Outlet ID already taken in the tenant (any casing). */
export const OUTLET_CODE_TAKEN_MESSAGE = 'An outlet with this Outlet ID already exists.';

/** Trim a raw Outlet ID (null/undefined → ''). The stored form of a NEW code. */
export function normalizeOutletCode(raw: string | null | undefined): string {
  return (raw ?? '').trim();
}

/** The in-memory comparison key: trimmed + lower-cased (mirrors `lower("code")`). */
export function outletCodeKey(raw: string | null | undefined): string {
  return normalizeOutletCode(raw).toLowerCase();
}

/** Do two Outlet IDs denote the same outlet? */
export function sameOutletCode(a: string | null | undefined, b: string | null | undefined): boolean {
  return outletCodeKey(a) === outletCodeKey(b);
}

/** A Site row resolved by Outlet ID: its id + STORED code. */
export interface OutletCodeRow {
  id: string;
  code: string;
}

/** Anything that can run a raw query — the PrismaService or an interactive-transaction client. */
export type RawQueryable = { $queryRaw: Prisma.TransactionClient['$queryRaw'] };

/**
 * Sites whose code equals any of `codes` case-insensitively (trimmed), as `{id, code}`. Pinned to
 * `clientId` when given (uses the (clientId, lower(code)) unique index); `undefined` = platform-wide
 * (an un-assumed GIFSY read). Every value is a bound parameter — never string-concatenated.
 * Callers apply their own scope by AND-ing `id: { in: ids }` onto their existing Prisma where.
 */
export async function findSitesByOutletCodes(
  db: RawQueryable,
  codes: string[],
  clientId: string | undefined,
): Promise<OutletCodeRow[]> {
  const keys = [...new Set(codes.map(normalizeOutletCode).filter(Boolean))];
  if (keys.length === 0) return [];
  const tenant = clientId !== undefined ? Prisma.sql`"clientId" = ${clientId} AND ` : Prisma.empty;
  const inList = Prisma.join(keys.map((c) => Prisma.sql`lower(${c})`));
  return db.$queryRaw<OutletCodeRow[]>(
    Prisma.sql`SELECT "id", "code" FROM "sites" WHERE ${tenant}lower("code") IN (${inList})`,
  );
}

/**
 * The bulk (≤ 25,000 codes) form of {@link findSitesByOutletCodes}: the SAME exact
 * `lower("code") = lower(x)` rule, tenant-pinned — but PLAN-PROOF.
 *
 * WHY no join / subquery: on staging (2026-11-14) the former
 *   `… AND lower("code") IN (SELECT lower(x) FROM unnest($2))`
 * with 17k keys × 17k outlets stayed ACTIVE 13+ minutes (~289M lower() calls = a per-row plan), while
 * locally (PG 16.4, 4 MB and 64 kB work_mem, stale and fresh stats) the identical SQL planned as a Hash
 * Join in < 0.6 s. A join's speed depends on the planner's row estimates, which we cannot control per
 * environment. So this issues ONLY single-relation scans — linear by construction, whatever the stats:
 *   1. lower() each DISTINCT trimmed key ONCE, in Postgres (an array scan — no table touched), so the
 *      fold is byte-identical to the (clientId, lower(code)) unique index;
 *   2. ONE scan of the tenant's outlets returning (id, code, lower(code));
 * and matches in JS with a Set. Cost: O(keys + tenant outlets) — e.g. 17k + 17k rows in tens of ms.
 * Every value is a bound parameter.
 */
export async function findSitesByOutletCodesBulk(
  db: RawQueryable,
  codes: string[],
  clientId: string,
): Promise<OutletCodeRow[]> {
  const keys = [...new Set(codes.map(normalizeOutletCode).filter(Boolean))];
  if (keys.length === 0) return [];
  const lowered = await db.$queryRaw<Array<{ k: string }>>(
    Prisma.sql`SELECT DISTINCT lower(x) AS k FROM unnest(${keys}::text[]) AS x`,
  );
  const wanted = new Set(lowered.map((r) => r.k));
  const sites = await db.$queryRaw<Array<OutletCodeRow & { k: string }>>(
    Prisma.sql`SELECT "id", "code", lower("code") AS k FROM "sites" WHERE "clientId" = ${clientId}`,
  );
  const out: OutletCodeRow[] = [];
  for (const s of sites) if (wanted.has(s.k)) out.push({ id: s.id, code: s.code });
  return out;
}

/**
 * Is this a unique-constraint violation? Prisma's P2002 for model writes; a RAW write (the bulk
 * INSERT … SELECT FROM unnest) surfaces Postgres SQLSTATE 23505 inside a raw-query error instead.
 */
export function isUniqueViolation(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2002') return true;
    const meta = e.meta as Record<string, unknown> | undefined;
    if (meta && (meta.code === '23505' || String(meta.message ?? '').includes('23505'))) return true;
    return /23505|unique constraint/i.test(e.message);
  }
  if (e && typeof e === 'object' && (e as { code?: unknown }).code === '23505') return true;
  return false;
}

/** Map a P2002 on a Site write to the clean 409; any other error passes through unchanged. */
export function mapOutletCodeUniqueError(e: unknown): unknown {
  return isUniqueViolation(e) ? new ConflictException(OUTLET_CODE_TAKEN_MESSAGE) : e;
}
