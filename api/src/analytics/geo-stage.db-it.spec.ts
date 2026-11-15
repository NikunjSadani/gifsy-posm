import { config } from 'dotenv';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsService } from './analytics.service';
import { GEO_STAGES, geoSql } from './geo-stage';
import { funnelStageToGeo, siteFunnelStage } from '../common/drilldown-record';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

config({ path: join(__dirname, '..', '..', '.env'), quiet: true } as never);

/**
 * DB-GATED integration test (real local Postgres) for the SQL geo aggregate. Each block runs in its
 * OWN throwaway tenant, wiped before (leftovers of an aborted run) and after:
 *
 *  1. PARITY (`zz-geo-it`) — one outlet per ladder combination (0–2 recces over every status ×
 *     hoReviewStatus, app + manual, × 0–2 installs over every status × hoReviewStatus), then asserts the
 *     real SQL stage == the drill-down badge ladder (`siteFunnelStage` with the FULL install shape →
 *     `funnelStageToGeo`) for EVERY outlet. Plus scope (tenant / vendor fleet / ASM), stage=install, the
 *     pin-detail endpoint + 404, and the cap.
 *  2. PERF (`zz-geo-perf`) — exactly 40,000 outlets (+ recces/installs) → EXPLAIN (ANALYZE, BUFFERS)
 *     printed, time < 2 s, not truncated.
 *
 * Skipped in the normal gate; run with:
 *   npm --prefix api test -- geo-stage.db-it --globals '{"BULK_DB_IT":true}'
 */
const run = process.env.DATABASE_URL && (globalThis as { BULK_DB_IT?: boolean }).BULK_DB_IT ? describe : describe.skip;

const RECCE_STATUSES = ['SUBMITTED', 'APPROVED', 'REJECTED'] as const;
const HO = ['NONE', 'PENDING', 'APPROVED', 'REJECTED'] as const;
const INSTALL_STATUSES = ['SUBMITTED', 'AUDIT_APPROVED', 'AUDIT_REJECTED'] as const;
type R = { status: (typeof RECCE_STATUSES)[number]; hoReviewStatus: (typeof HO)[number] };
type I = { status: (typeof INSTALL_STATUSES)[number]; hoReviewStatus: (typeof HO)[number] };
const recceStates: R[] = RECCE_STATUSES.flatMap((status) => HO.map((hoReviewStatus) => ({ status, hoReviewStatus })));
const installStates: I[] = INSTALL_STATUSES.flatMap((status) => HO.map((hoReviewStatus) => ({ status, hoReviewStatus })));
const upTo2 = <T>(xs: readonly T[]): T[][] => [[], ...xs.map((a) => [a]), ...xs.flatMap((a) => xs.map((b) => [a, b]))];

const chunks = <T>(xs: T[], n = 5_000): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

run('geo SQL aggregate on real Postgres', () => {
  const prisma = new PrismaService();
  const svc = new AnalyticsService(prisma, {} as never);

  const analyze = async () => {
    for (const t of ['sites', 'recces', 'installations']) await prisma.$executeRawUnsafe(`ANALYZE "${t}"`);
  };

  /** Remove a test tenant and everything under it (children first: installations → recces → sites). */
  const wipeTenant = async (slug: string) => {
    const c = await prisma.client.findUnique({ where: { slug }, select: { id: true } });
    if (!c) return;
    await prisma.installation.deleteMany({ where: { clientId: c.id } });
    await prisma.recce.deleteMany({ where: { clientId: c.id } });
    await prisma.site.deleteMany({ where: { clientId: c.id } });
    await prisma.user.deleteMany({ where: { clientId: c.id } });
    await prisma.vendor.deleteMany({ where: { clientId: c.id } });
    await prisma.client.delete({ where: { id: c.id } });
  };

  /** Rows of EARLIER versions of this test, identifiable by their id prefixes, in ANY tenant. */
  const wipeLegacyRows = async () => {
    await prisma.$executeRaw`DELETE FROM "installations" WHERE "siteId" LIKE 'zzgeo%' OR "siteId" LIKE 'zzperf%'`;
    await prisma.$executeRaw`DELETE FROM "recces" WHERE "siteId" LIKE 'zzgeo%' OR "siteId" LIKE 'zzperf%'`;
    await prisma.$executeRaw`DELETE FROM "sites" WHERE "id" LIKE 'zzgeo%' OR "id" LIKE 'zzperf%'`;
  };

  /** A fresh tenant with two vendors, a field user and an ASM. */
  const makeTenant = async (slug: string) => {
    await wipeTenant(slug);
    const cid = (await prisma.client.create({ data: { slug, name: `Geo IT ${slug}` } })).id;
    const vA = (await prisma.vendor.create({ data: { clientId: cid, code: 'VA', name: 'Vendor A' } })).id;
    const vB = (await prisma.vendor.create({ data: { clientId: cid, code: 'VB', name: 'Vendor B' } })).id;
    const field = (await prisma.user.create({ data: { clientId: cid, name: 'Field', role: 'VENDOR_FIELD', vendorId: vA } })).id;
    const asm = (await prisma.user.create({ data: { clientId: cid, name: 'ASM', role: 'ASM' } })).id;
    const u = (over: Partial<JwtPayload>): JwtPayload =>
      ({ sub: 'x', role: 'CLIENT_ADMIN', clientId: cid, phone: '0', name: 'T', ...over }) as JwtPayload;
    return { cid, vA, vB, field, asm, u };
  };

  beforeAll(async () => {
    await wipeLegacyRows();
  }, 300_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe('parity + scope', () => {
    const SLUG = 'zz-geo-it';
    let t: Awaited<ReturnType<typeof makeTenant>>;
    const fixtureIds: string[] = [];

    beforeAll(async () => {
      t = await makeTenant(SLUG);
      const sites: Prisma.SiteCreateManyInput[] = [];
      const recces: Prisma.RecceCreateManyInput[] = [];
      const installs: Prisma.InstallationCreateManyInput[] = [];
      let k = 0;
      for (const rs of upTo2(recceStates)) {
        for (const is of upTo2(installStates)) {
          if (is.length > rs.length) continue; // each install fulfils its own recce
          const id = `zzgeo${k}`;
          fixtureIds.push(id);
          sites.push({
            id, clientId: t.cid, code: `G${String(k).padStart(6, '0')}`, name: `Outlet ${k}`, town: 'T',
            lat: 12 + k / 100_000, lng: 77, vendorId: k % 2 ? t.vA : t.vB, asmUserId: k % 3 ? null : t.asm,
          });
          rs.forEach((r, j) => {
            const rid = `${id}r${j}`;
            // First recce APP (one-per-site partial unique), the second MANUAL — both paths covered.
            recces.push({ id: rid, clientId: t.cid, siteId: id, submittedById: t.field, recceMode: j === 0 ? 'APP' : 'MANUAL', ...r });
            if (is[j]) {
              installs.push({ clientId: t.cid, siteId: id, recceId: rid, submittedById: t.field, receivedAt: new Date(Date.now() - j * 60_000), ...is[j] });
            }
          });
          k++;
        }
      }
      // Coverage gaps the map must skip: a site with no coords, and one with lat only.
      sites.push({ id: 'zzgeoNoCoord', clientId: t.cid, code: 'ZNOCOORD', name: 'No coords' });
      sites.push({ id: 'zzgeoLatOnly', clientId: t.cid, code: 'ZLATONLY', name: 'Lat only', lat: 1 });
      for (const c of chunks(sites)) await prisma.site.createMany({ data: c });
      for (const c of chunks(recces)) await prisma.recce.createMany({ data: c });
      for (const c of chunks(installs)) await prisma.installation.createMany({ data: c });
      await analyze();
    }, 600_000);

    afterAll(async () => {
      await wipeTenant(SLUG);
    }, 300_000);

    it('SQL stage == drill-down badge ladder (siteFunnelStage w/ install hoReviewStatus → funnelStageToGeo) for every combination', async () => {
      const res = await svc.geo(t.u({}), { stage: 'recce' });
      const sqlStage = new Map(res.points.map(([id, , , i]) => [id, res.stages[i]]));
      const ref = await prisma.site.findMany({
        where: { clientId: t.cid, lat: { not: null }, lng: { not: null } },
        select: {
          id: true,
          recces: { select: { status: true, hoReviewStatus: true } },
          installs: { select: { status: true, hoReviewStatus: true } },
        },
      });
      expect(ref.length).toBe(fixtureIds.length);
      expect(res.total).toBe(fixtureIds.length);
      expect(res.truncated).toBe(false);
      const mismatches = ref
        .map((s) => ({ s, want: funnelStageToGeo(siteFunnelStage(s.recces, s.installs)), got: sqlStage.get(s.id) }))
        .filter((m) => m.got !== m.want);
      expect(mismatches).toEqual([]);
      // Every map stage is exercised by the fixtures.
      expect(new Set(sqlStage.values())).toEqual(new Set(GEO_STAGES));
      expect(sqlStage.has('zzgeoNoCoord')).toBe(false);
      expect(sqlStage.has('zzgeoLatOnly')).toBe(false);
    }, 60_000);

    it('owner rule: AUDIT_REJECTED + HO APPROVED → AUDITED; AUDIT_REJECTED + HO REJECTED → INSTALLED (on real SQL)', async () => {
      const res = await svc.geo(t.u({}), { stage: 'install' });
      const byId = new Map(res.points.map(([id, , , i]) => [id, res.stages[i]]));
      const one = async (hoReviewStatus: 'APPROVED' | 'REJECTED') => {
        // Sites whose ONLY install is AUDIT_REJECTED with this HO outcome.
        const s = await prisma.site.findFirst({
          where: {
            clientId: t.cid,
            installs: { some: { status: 'AUDIT_REJECTED', hoReviewStatus }, none: { NOT: { status: 'AUDIT_REJECTED', hoReviewStatus } } },
          },
          select: { id: true },
        });
        return byId.get(s!.id);
      };
      expect(await one('APPROVED')).toBe('AUDITED');
      expect(await one('REJECTED')).toBe('INSTALLED');
    }, 60_000);

    it('stage=install → exactly the sites with an installation', async () => {
      const res = await svc.geo(t.u({}), { stage: 'install' });
      const want = await prisma.site.count({ where: { clientId: t.cid, lat: { not: null }, lng: { not: null }, installs: { some: {} } } });
      expect(res.points.length).toBe(want);
      expect(res.total).toBe(want);
      expect(res.points.every(([, , , i]) => i >= GEO_STAGES.indexOf('INSTALLED'))).toBe(true);
    }, 60_000);

    it('scope: vendor fleet / ASM territory / other tenant', async () => {
      const fleet = await svc.geo(t.u({ role: 'VENDOR_HO', vendorId: t.vA }), {});
      expect(fleet.total).toBe(await prisma.site.count({ where: { clientId: t.cid, vendorId: t.vA, lat: { not: null }, lng: { not: null } } }));
      const fleetIds = new Set((await prisma.site.findMany({ where: { vendorId: t.vA }, select: { id: true } })).map((s) => s.id));
      expect(fleet.points.every(([id]) => fleetIds.has(id))).toBe(true);

      const terr = await svc.geo(t.u({ role: 'ASM', sub: t.asm }), {});
      expect(terr.total).toBe(await prisma.site.count({ where: { clientId: t.cid, asmUserId: t.asm, lat: { not: null }, lng: { not: null } } }));

      const other = await svc.geo(t.u({ clientId: 'no-such-tenant' }), {});
      expect(other).toMatchObject({ total: 0, points: [], truncated: false });
    }, 60_000);

    it('cap: LIMIT cap+1 detects truncation (run with a tiny cap against the real SQL)', async () => {
      const rows = await prisma.$queryRaw<{ id: string; total: number }[]>(
        geoSql({ clientId: t.cid, vendorId: null, isAsm: false, asmUserId: '' }, 'recce', 11),
      );
      expect(rows).toHaveLength(11);
      expect(rows[0].total).toBe(fixtureIds.length);
    }, 60_000);

    it('pin detail: in-scope → detail; other fleet → 404', async () => {
      const id = fixtureIds[1]; // odd index → vendor A
      const d = await svc.geoSite(t.u({ role: 'VENDOR_HO', vendorId: t.vA }), id);
      expect(d).toMatchObject({ siteId: id, vendorName: 'Vendor A' });
      await expect(svc.geoSite(t.u({ role: 'VENDOR_HO', vendorId: t.vB }), id)).rejects.toThrow('Outlet not found');
    }, 60_000);
  });

  describe('perf: exactly 40,000 outlets in a fresh tenant', () => {
    const SLUG = 'zz-geo-perf';
    const N = 40_000;
    let t: Awaited<ReturnType<typeof makeTenant>>;

    beforeAll(async () => {
      t = await makeTenant(SLUG);
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO "sites" ("id","clientId","code","name","lat","lng","vendorId","status","gsbAllowed","createdAt","updatedAt")
        SELECT 'zzperf' || g, ${t.cid}, 'P' || lpad(g::text, 6, '0'), 'Outlet ' || g,
               8 + random() * 25, 68 + random() * 29, CASE WHEN g % 2 = 0 THEN ${t.vA} ELSE ${t.vB} END,
               'ACTIVE'::"SiteStatus", false, now(), now()
        FROM generate_series(1, ${N}) AS g`);
      // ~60% recced (APP), a third of those approved through HO, half of those installed.
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO "recces" ("id","clientId","siteId","submittedById","status","recceMode","hoReviewStatus","updatedAt")
        SELECT 'zzperfr' || g, ${t.cid}, 'zzperf' || g, ${t.field},
               (CASE WHEN g % 3 = 0 THEN 'APPROVED' ELSE 'SUBMITTED' END)::"RecceStatus", 'APP'::"RecceMode",
               (CASE WHEN g % 3 = 0 THEN 'APPROVED' ELSE 'NONE' END)::"HoReviewStatus", now()
        FROM generate_series(1, ${N}) AS g WHERE g % 5 < 3`);
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO "installations" ("id","clientId","siteId","recceId","submittedById","status","updatedAt")
        SELECT 'zzperfi' || g, ${t.cid}, 'zzperf' || g, 'zzperfr' || g, ${t.field},
               (CASE WHEN g % 4 = 0 THEN 'AUDIT_APPROVED' ELSE 'SUBMITTED' END)::"InstallationStatus", now()
        FROM generate_series(1, ${N}) AS g WHERE g % 5 < 3 AND g % 3 = 0 AND g % 2 = 0`);
      await analyze();
      expect(await prisma.site.count({ where: { clientId: t.cid } })).toBe(N);
    }, 600_000);

    afterAll(async () => {
      await wipeTenant(SLUG);
    }, 300_000);

    it.each(['recce', 'install'] as const)('stage=%s: EXPLAIN ANALYZE printed; service call < 2 s', async (stage) => {
      const q = geoSql({ clientId: t.cid, vendorId: null, isAsm: false, asmUserId: '' }, stage, AnalyticsService.GEO_CAP + 1);
      const plan = (await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(`EXPLAIN (ANALYZE, BUFFERS) ${q.text}`, ...q.values))
        .map((r) => r['QUERY PLAN']).join('\n');
      const heap0 = process.memoryUsage().heapUsed;
      const t0 = Date.now();
      const res = await svc.geo(t.u({}), { stage });
      const ms = Date.now() - t0;
      const heapMb = (process.memoryUsage().heapUsed - heap0) / 1e6;
      const bytes = Buffer.byteLength(JSON.stringify(res));
      // eslint-disable-next-line no-console
      console.log(`\n===== geo stage=${stage}: ${res.points.length} points, ${ms} ms, ~${heapMb.toFixed(1)} MB heap, ${(bytes / 1e6).toFixed(2)} MB JSON =====\n${plan}`);
      expect(res.truncated).toBe(false);
      if (stage === 'recce') expect(res.total).toBe(N);
      expect(Number(/Execution Time: ([\d.]+) ms/.exec(plan)![1])).toBeLessThan(2000);
      expect(ms).toBeLessThan(2000);
    }, 120_000);
  });
});
