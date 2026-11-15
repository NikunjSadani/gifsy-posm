import { Prisma } from '@prisma/client';
import type { SiteFurthestStage } from '../common/drilldown-record';
import { installAuditedSql, isInstallAudited } from '../common/install-outcome';

/**
 * The geo map's furthest-stage, computed IN SQL (one aggregate per scope) instead of loading every
 * site's recces/installs and folding `siteFunnelStage` → `funnelStageToGeo` in JS.
 *
 * ONE rule table (recces) and the shared install-outcome rule (common/install-outcome) drive BOTH the
 * SQL `CASE` (what Postgres runs) and the TS mirror ({@link geoStageIndex}); the unit parity test proves the TS mirror equals the JS ladder for every
 * recce/install combination, and the DB-gated test proves the generated SQL returns the same index on
 * real Postgres. So the map and the drill-down ladder cannot drift silently.
 *
 * Why a per-row rank + MAX is exact (see `siteFunnelStage` in common/drilldown-record.ts):
 *   - Installs dominate: ANY install → INSTALLED (4), and AUDITED (5) if ANY is AUDIT_APPROVED or an
 *     HO-overruled AUDIT_REJECTED — exactly `installFunnelStage`, so pin = drill-down badge = metrics.
 *     A rejection HO has not overruled (pending / upheld) still maps to INSTALLED on the map.
 *   - Recces (no install): the furthest positive rung wins; RECCE_SUBMITTED, HO_REVIEW_PENDING and
 *     RECCE_REJECTED all collapse to RECCED (1); ASM_APPROVED → 2; HO_APPROVED → 3. Because every
 *     recce maps to ≥ 1, "any rejected / any recce → RECCED" falls out of MAX for free.
 *   - No recce and no install → NONE (0).
 */

/** Index → stage name. The 6-value map vocabulary, in the FE's `STAGE_ORDER` order. */
export const GEO_STAGES: readonly SiteFurthestStage[] = [
  'NONE',
  'RECCED',
  'ASM_APPROVED',
  'HO_APPROVED',
  'INSTALLED',
  'AUDITED',
] as const;

const RANK = {
  NONE: 0,
  RECCED: 1,
  ASM_APPROVED: 2,
  HO_APPROVED: 3,
  INSTALLED: 4,
  AUDITED: 5,
} as const satisfies Record<SiteFurthestStage, number>;

type Rule = { col: 'status' | 'hoReviewStatus'; eq: string; rank: number };

/**
 * Per-recce rank, first match wins — mirrors `recceFunnelStage` + `FUNNEL_TO_GEO`:
 * REJECTED → RECCED; else hoReviewStatus APPROVED → HO_APPROVED; else status APPROVED → ASM_APPROVED;
 * else (SUBMITTED, ASM stage or already at HO) → RECCED.
 */
const RECCE_RULES: readonly Rule[] = [
  { col: 'status', eq: 'REJECTED', rank: RANK.RECCED },
  { col: 'hoReviewStatus', eq: 'APPROVED', rank: RANK.HO_APPROVED },
  { col: 'status', eq: 'APPROVED', rank: RANK.ASM_APPROVED },
];
const RECCE_ELSE = RANK.RECCED;

function evalRules(rules: readonly Rule[], fallback: number, row: Partial<Record<Rule['col'], string | null | undefined>>): number {
  for (const r of rules) if (row[r.col] === r.eq) return r.rank;
  return fallback;
}

/** Literal-only CASE (the rule table is code, never user input — no injection surface). */
function caseSql(alias: string, rules: readonly Rule[], fallback: number): Prisma.Sql {
  const whens = rules.map((r) => `WHEN ${alias}."${r.col}" = '${r.eq}' THEN ${r.rank}`).join(' ');
  return Prisma.raw(`CASE ${whens} ELSE ${fallback} END`);
}

export const RECCE_RANK_SQL = caseSql('r', RECCE_RULES, RECCE_ELSE);
/**
 * Per-install rank — the SHARED outcome rule (common/install-outcome; owner 2026-11-15, used by every
 * metric + the drill-down badge): audited (AUDIT_APPROVED, or AUDIT_REJECTED overruled by HO) → AUDITED;
 * else INSTALLED (in-flight, or a rejection HO has not overruled — still installed coverage on the map).
 */
export const INSTALL_RANK_SQL = Prisma.sql`CASE WHEN ${installAuditedSql('i')} THEN ${Prisma.raw(String(RANK.AUDITED))} ELSE ${Prisma.raw(String(RANK.INSTALLED))} END`;

/** TS mirror of one recce's SQL rank. */
export function recceGeoRank(r: { status?: string | null; hoReviewStatus?: string | null }): number {
  return evalRules(RECCE_RULES, RECCE_ELSE, r);
}
/** TS mirror of one installation's SQL rank (the same shared predicate). */
export function installGeoRank(i: { status?: string | null; hoReviewStatus?: string | null }): number {
  return isInstallAudited(i) ? RANK.AUDITED : RANK.INSTALLED;
}

/** TS mirror of the SQL `GREATEST(COALESCE(MAX(install),0), COALESCE(MAX(recce),0))`. */
export function geoStageIndex(
  recces: { status?: string | null; hoReviewStatus?: string | null }[],
  installs: { status?: string | null; hoReviewStatus?: string | null }[],
): number {
  let best: number = RANK.NONE;
  for (const r of recces) best = Math.max(best, recceGeoRank(r));
  for (const i of installs) best = Math.max(best, installGeoRank(i));
  return best;
}

/** The read-scope slice the geo SQL needs (a subset of AnalyticsService's Scope). */
export interface GeoScope {
  clientId: string | undefined;
  vendorId: string | null;
  isAsm: boolean;
  asmUserId: string;
}

/** Site-level scope predicate — EXACTLY `resolveScope().site` (tenant · vendor fleet · ASM territory). */
export function geoSiteScopeSql(s: GeoScope): Prisma.Sql {
  const conds: Prisma.Sql[] = [];
  if (s.clientId !== undefined) conds.push(Prisma.sql`"clientId" = ${s.clientId}`);
  if (s.vendorId) conds.push(Prisma.sql`"vendorId" = ${s.vendorId}`);
  if (s.isAsm) conds.push(Prisma.sql`"asmUserId" = ${s.asmUserId}`);
  return conds.length ? Prisma.join(conds, ' AND ') : Prisma.sql`TRUE`;
}

export interface GeoRow {
  id: string;
  lat: number;
  lng: number;
  stage: number;
  total: number;
}

/**
 * The one geo aggregate. Scoped sites with coords are materialised once (`s`), recces/installs are
 * reduced to one rank per site (`rr`/`ir`, hash-joined to `s` — no per-site row ever leaves Postgres),
 * and `total` is the full match count before the LIMIT (cap + 1 rows → truncation detection).
 * `stage=install` INNER-joins `ir` (= today's `installs: { some: {} }`). Ordered by outlet code like
 * before, so a truncated map is deterministic.
 */
export function geoSql(s: GeoScope, stage: 'recce' | 'install', limit: number): Prisma.Sql {
  const installJoin = stage === 'install' ? Prisma.sql`JOIN` : Prisma.sql`LEFT JOIN`;
  return Prisma.sql`
WITH s AS (
  SELECT "id", "code", "lat", "lng" FROM "sites"
  WHERE ${geoSiteScopeSql(s)} AND "lat" IS NOT NULL AND "lng" IS NOT NULL
),
rr AS (
  SELECT r."siteId", MAX(${RECCE_RANK_SQL}) AS rk
  FROM "recces" r JOIN s ON s."id" = r."siteId"
  GROUP BY r."siteId"
),
ir AS (
  SELECT i."siteId", MAX(${INSTALL_RANK_SQL}) AS rk
  FROM "installations" i JOIN s ON s."id" = i."siteId"
  GROUP BY i."siteId"
)
SELECT s."id",
       round(s."lat", 6)::float8 AS "lat",
       round(s."lng", 6)::float8 AS "lng",
       GREATEST(COALESCE(ir.rk, 0), COALESCE(rr.rk, 0))::int AS "stage",
       (COUNT(*) OVER ())::int AS "total"
FROM s
LEFT JOIN rr ON rr."siteId" = s."id"
${installJoin} ir ON ir."siteId" = s."id"
ORDER BY s."code", s."id"
LIMIT ${limit}`;
}

/** Raw rows → the compact contract payload. */
export function geoPayload(rows: GeoRow[], cap: number) {
  const truncated = rows.length > cap;
  const page = truncated ? rows.slice(0, cap) : rows;
  const points: [string, number, number, number][] = page.map((r) => [r.id, Number(r.lat), Number(r.lng), Number(r.stage)]);
  return {
    stages: [...GEO_STAGES],
    points,
    total: rows.length ? Number(rows[0].total) : 0,
    truncated,
  };
}
