import { config } from 'dotenv';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { findSitesByOutletCodesBulk } from './outlet-code';

config({ path: join(__dirname, '..', '..', '.env'), quiet: true } as never);

/**
 * DB-GATED integration test (real local Postgres) for the staging hang of 2026-11-14: with 17k existing
 * outlets and a small work_mem (Cloud SQL staging = 4 MB), the old
 *   lower("code") IN (SELECT lower(x) FROM unnest($2))
 * fell back to a NON-hashed per-row SubPlan (quadratic; ACTIVE 13+ min). The JOIN form must plan as a
 * join (index nested loop / hash join) and finish fast even at work_mem = 64kB.
 *
 * Seeds 17,000 `ZZDB-*` outlets in the kwality tenant and deletes them afterwards. Skipped in the
 * normal gate; run with:  npm --prefix api test -- outlet-code.db-it --globals '{"BULK_DB_IT":true}'
 */
const run = process.env.DATABASE_URL && (globalThis as { BULK_DB_IT?: boolean }).BULK_DB_IT ? describe : describe.skip;
const N = 17_000;
const PREFIX = 'ZZDB-';

/** The pre-fix query, kept here ONLY to EXPLAIN it (never executed). */
const OLD_SQL = (clientId: string, keys: string[]) =>
  Prisma.sql`SELECT "id", "code" FROM "sites" WHERE "clientId" = ${clientId} AND lower("code") IN (SELECT lower(x) FROM unnest(${keys}::text[]) AS x)`;

run('findSitesByOutletCodesBulk on real Postgres with a tiny work_mem (17k keys × 17k outlets)', () => {
  const prisma = new PrismaService();
  let cid = '';
  const keys = Array.from({ length: N }, (_, i) => `${PREFIX}${i}`.toLowerCase()); // case-variants of stored codes

  const plan = async (work_mem: string, sql: Prisma.Sql, analyze: boolean) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL work_mem = '${work_mem}'`);
      const rows = await tx.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
        `EXPLAIN ${analyze ? '(ANALYZE, BUFFERS) ' : ''}${sql.text}`, ...sql.values);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    }, { timeout: 120_000 });

  /** The NEW implementation's exact SQL statements, captured from the real function. */
  const newSqls = async () => {
    const captured: Prisma.Sql[] = [];
    await findSitesByOutletCodesBulk({ $queryRaw: async (s: Prisma.Sql) => { captured.push(s); return []; } } as never, keys, cid);
    return captured;
  };

  const seed = () => prisma.$executeRaw(Prisma.sql`
      INSERT INTO "sites" ("id","clientId","code","name","status","gsbAllowed","createdAt","updatedAt")
      SELECT 'zzdb' || g, ${cid}, ${PREFIX} || g, 'Outlet ' || g, 'ACTIVE'::"SiteStatus", false, now(), now()
      FROM generate_series(0, ${N - 1}) AS g`);
  const unseed = () => prisma.$executeRaw(Prisma.sql`DELETE FROM "sites" WHERE "clientId" = ${cid} AND "code" LIKE ${PREFIX + '%'}`);

  beforeAll(async () => {
    cid = (await prisma.client.findUnique({ where: { slug: 'kwality' }, select: { id: true } }))!.id;
    const [{ v }] = await prisma.$queryRawUnsafe<Array<{ v: string }>>('SELECT version() AS v');
    // eslint-disable-next-line no-console
    console.log(`Postgres: ${v}`);
    await unseed();
    // STALE STATISTICS, as on staging: the deactivate ran seconds after a 17k upload, before
    // autovacuum's ANALYZE — so stats describe the table WITHOUT the 17k new outlets.
    await prisma.$executeRawUnsafe('ANALYZE "sites"');
    await seed();
  }, 120_000);

  afterAll(async () => {
    await unseed();
    await prisma.$disconnect();
  }, 60_000);

  // Order matters: the stale-stats cases run first (before any ANALYZE), the fresh-stats ones after.
  it.each([
    ['stale stats', '4MB'], ['stale stats', '64kB'], ['fresh stats', '4MB'], ['fresh stats', '64kB'],
  ])('%s, work_mem=%s: NEW finds all 17k fast with no join/SubPlan to mis-plan (OLD plan printed)', async (stats, wm) => {
    if (stats === 'fresh stats') await prisma.$executeRawUnsafe('ANALYZE "sites"');
    const oldPlan = await plan(wm, OLD_SQL(cid, keys), false); // EXPLAIN only — never run to completion
    const sqls = await newSqls();
    const newPlans: string[] = [];
    for (const s of sqls) newPlans.push(await plan(wm, s, true));
    // eslint-disable-next-line no-console
    console.log(`\n===== ${stats}, work_mem=${wm} — OLD (EXPLAIN only) =====\n${oldPlan}\n` +
      newPlans.map((p, i) => `===== ${stats}, work_mem=${wm} — NEW query ${i + 1}/${newPlans.length} (EXPLAIN ANALYZE) =====\n${p}`).join('\n'));

    for (const p of newPlans) {
      expect(p).not.toMatch(/SubPlan|Join|Nested Loop/); // single-relation scans only — nothing to mis-plan
      expect(Number(/Execution Time: ([\d.]+) ms/.exec(p)![1])).toBeLessThan(2000);
    }

    const t0 = Date.now();
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL work_mem = '${wm}'`);
      return findSitesByOutletCodesBulk(tx, keys, cid);
    });
    expect(rows).toHaveLength(N);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 180_000);
});
