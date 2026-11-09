import { IsEnum, IsOptional } from 'class-validator';
import { Prisma, RecceMode } from '@prisma/client';

/**
 * The Execution-funnel All / App / Manual toggle (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md, D1–D8). A
 * query-param vocabulary (`recceMode=ALL|APP|MANUAL`, optional, default ALL) shared by
 * `/analytics/summary`, `/analytics/drilldown(.xlsx)`, `/approval/waterfall` and `/approval/records`.
 *
 * It is a pure NARROWING predicate: it is only ever AND-ed onto a where that already carries the
 * caller's tenant / vendor-fleet / ASM-territory scope, so it can never widen that scope. `ALL` (or
 * an omitted param) returns the input where UNCHANGED (same object) → byte-identical queries.
 */
export enum RecceModeFilter {
  ALL = 'ALL',
  APP = 'APP',
  MANUAL = 'MANUAL',
}

/** Reusable optional DTO field — an unknown value (e.g. `recceMode=foo`) → 400 via ValidationPipe. */
export class RecceModeQueryDto {
  @IsOptional()
  @IsEnum(RecceModeFilter, {
    message: `recceMode must be one of: ${Object.values(RecceModeFilter).join(', ')}`,
  })
  recceMode?: RecceModeFilter;
}

/** The concrete RecceMode to pin, or null for ALL / omitted (no narrowing). */
export function recceModeOf(mode: RecceModeFilter | undefined | null): RecceMode | null {
  if (mode === RecceModeFilter.APP) return RecceMode.APP;
  if (mode === RecceModeFilter.MANUAL) return RecceMode.MANUAL;
  return null;
}

/**
 * AND `{ recceMode }` onto a scoped Recce where. ALL → the SAME object back (byte-identical). When
 * the where already pins a recceMode (e.g. the `recces-app` metric) a differing filter is AND-ed (so
 * APP ∧ MANUAL matches nothing) rather than overwriting it — a filter can only ever narrow.
 */
export function withRecceMode(
  where: Prisma.RecceWhereInput,
  mode: RecceModeFilter | undefined | null,
): Prisma.RecceWhereInput {
  const m = recceModeOf(mode);
  if (!m) return where;
  if (where.recceMode === undefined) return { ...where, recceMode: m };
  if (where.recceMode === m) return where;
  const and = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  return { ...where, AND: [...and, { recceMode: m }] };
}

/**
 * AND `{ recce: { recceMode } }` onto a scoped Installation where (an installation's mode is its
 * recce's). ALL → the SAME object back. Any existing `recce` relation filter is merged, not replaced.
 */
export function withInstallRecceMode(
  where: Prisma.InstallationWhereInput,
  mode: RecceModeFilter | undefined | null,
): Prisma.InstallationWhereInput {
  const m = recceModeOf(mode);
  if (!m) return where;
  const existing = (where.recce ?? undefined) as Prisma.RecceWhereInput | undefined;
  return { ...where, recce: withRecceMode(existing ?? {}, mode) };
}
