import { BadRequestException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { SitesService, boundingBox, haversineMeters } from './sites.service';
import { ListSitesDto, parseLatLngPair } from './dto/list-sites.dto';
import { NEARBY_MAX_CANDIDATES, NEARBY_MAX_RESULTS } from './sites.constants';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * GET /v1/sites?near=<lat>,<lng>&radiusKm=<r> — the field Nearby map's single-request query
 * (replaces draining every outlet page by page, which tripped the throttler on a 13k-outlet tenant).
 */

const CENTER = { lat: 19.076, lng: 72.8777 }; // Mumbai
/** A point `meters` due north of CENTER (1° lat ≈ 111,195 m on the haversine sphere). */
const north = (meters: number) => ({ lat: CENTER.lat + meters / 111_195, lng: CENTER.lng });

/** `todo: false` = the outlet does NOT match the pendingRecce ("Recce to do") where (default: matches). */
type Row = { id: string; lat: string | null; lng: string | null; todo?: boolean; [k: string]: unknown };
type FakeRecce = {
  siteId: string; recceMode: string; status: string; hoReviewStatus: string; submittedById: string;
  installation: { id: string } | null;
};

/** Is this a pendingRecce ("Recce to do") site where? (listWhere pushes the to-do OR into `AND`.) */
const isPendingWhere = (where: any) =>
  Array.isArray(where.AND) && where.AND.some((c: any) => Array.isArray(c.OR) && c.OR.some((o: any) => o.recces));

/**
 * A fake Prisma that honours the bounding box, `take`, the to-do where and id-IN of the nearby reads,
 * so the tests exercise the real distance filtering / sorting / capping / prioritising. `rows` are the
 * outlets inside the caller's scope; `recces` back both the work-flag read and the caller's-own read.
 */
function makePrisma(rows: Row[], recces: FakeRecce[] = []) {
  const inBox = (where: any, r: Row) => {
    const lat = r.lat == null ? null : Number(r.lat);
    const lng = r.lng == null ? null : Number(r.lng);
    if (lat == null || lng == null) return false; // NULL never satisfies a range
    return lat >= where.lat.gte
      && (where.lat.lte === undefined || lat <= where.lat.lte)
      && (where.lat.lt === undefined || lat < where.lat.lt)
      && lng >= where.lng.gte && lng <= where.lng.lte;
  };
  const findMany = jest.fn().mockImplementation(async (args: any) => {
    if (args.select) {
      const hits = rows
        .filter((r) => inBox(args.where, r) && (!isPendingWhere(args.where) || r.todo !== false))
        .map(({ id, lat, lng }) => ({ id, lat, lng }));
      const latDir = args.orderBy?.[0]?.lat;
      if (latDir) {
        const s = latDir === 'asc' ? 1 : -1;
        hits.sort((a, b) => s * (Number(a.lat) - Number(b.lat)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      return typeof args.take === 'number' ? hits.slice(0, args.take) : hits;
    }
    if (!Array.isArray(args.where.AND)) return []; // the plain paged list
    const [boxed, idIn] = args.where.AND;
    const ids: string[] = idIn.id.in;
    // Return in a scrambled order — the service must re-order by distance.
    return rows.filter((r) => ids.includes(r.id) && inBox(boxed, r)).reverse();
  });
  const count = jest.fn().mockResolvedValue(0);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const recceFindMany = jest.fn().mockImplementation(async (args: any) => {
    if (args.where.submittedById) {
      // The caller's OWN ready-to-install / re-capturable recces (scope = the outlets in `rows`).
      return recces
        .filter((r) => r.submittedById === args.where.submittedById && byId.has(r.siteId))
        .filter((r) =>
          (r.status === 'APPROVED' && r.hoReviewStatus === 'APPROVED' && !r.installation) ||
          (r.recceMode === 'APP' && r.status === 'REJECTED' && r.hoReviewStatus === 'REJECTED'))
        .map((r) => ({ ...r, site: { lat: byId.get(r.siteId)!.lat, lng: byId.get(r.siteId)!.lng } }));
    }
    const ids: string[] = args.where.siteId.in;
    return recces.filter((r) => ids.includes(r.siteId));
  });
  const prisma = { site: { findMany, count }, recce: { findMany: recceFindMany } } as unknown as PrismaService;
  return { prisma, findMany, count, recceFindMany };
}
/** The full-row (second-step) site read — the one without a `select`. */
const fullRowCall = (findMany: jest.Mock) => findMany.mock.calls.find((c: any[]) => !c[0].select)![0];
const fr = (siteId: string, o: Partial<FakeRecce> = {}): FakeRecce => ({
  siteId, recceMode: 'APP', status: 'SUBMITTED', hoReviewStatus: 'NONE', submittedById: 'u1', installation: null, ...o,
});

const user = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'u1', role: 'VENDOR_FIELD', vendorId: 'v1', clientId: 'c1', name: 'T', ...over,
});
const row = (id: string, p: { lat: number; lng: number } | null): Row => ({
  id, lat: p ? String(p.lat) : null, lng: p ? String(p.lng) : null, name: id,
});
const near = `${CENTER.lat},${CENTER.lng}`;

describe('SitesService.list — nearby (near + radiusKm)', () => {
  it('returns only outlets inside the radius, nearest first, with distanceMeters', async () => {
    const { prisma } = makePrisma([
      row('far', north(1500)),
      row('mid', north(600)),
      row('close', north(100)),
      row('edge-out', north(1010)),
    ]);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 1 } as ListSitesDto);
    expect(res.sites.map((s: any) => s.id)).toEqual(['close', 'mid']);
    expect(res.sites[0].distanceMeters).toBeCloseTo(100, -1);
    expect(res.sites[1].distanceMeters).toBeCloseTo(600, -1);
    expect(res.total).toBe(2);
    expect(res.truncated).toBe(false);
    expect(res.radiusKm).toBe(1);
  });

  it('defaults the radius to 2 km', async () => {
    const { prisma } = makePrisma([row('a', north(1900)), row('b', north(2100))]);
    const res: any = await new SitesService(prisma).list(user(), { near } as ListSitesDto);
    expect(res.radiusKm).toBe(2);
    expect(res.sites.map((s: any) => s.id)).toEqual(['a']);
  });

  it('excludes outlets with no coordinates', async () => {
    const { prisma } = makePrisma([row('nogeo', null), row('geo', north(10))]);
    const res: any = await new SitesService(prisma).list(user(), { near } as ListSitesDto);
    expect(res.sites.map((s: any) => s.id)).toEqual(['geo']);
  });

  it(`caps at ${NEARBY_MAX_RESULTS} nearest and flags truncated with the true total`, async () => {
    const rows = Array.from({ length: NEARBY_MAX_RESULTS + 20 }, (_, i) => row(`s${i}`, north(i + 1)));
    const { prisma, findMany } = makePrisma(rows);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    expect(res.sites).toHaveLength(NEARBY_MAX_RESULTS);
    expect(res.total).toBe(NEARBY_MAX_RESULTS + 20);
    expect(res.truncated).toBe(true);
    // The kept rows are the NEAREST ones, in distance order.
    expect(res.sites[0].id).toBe('s0');
    expect(res.sites[NEARBY_MAX_RESULTS - 1].id).toBe(`s${NEARBY_MAX_RESULTS - 1}`);
    // Step 2 fetches only the capped ids.
    expect(fullRowCall(findMany).where.AND[1].id.in).toHaveLength(NEARBY_MAX_RESULTS);
    expect(res.counts).toEqual({ all: NEARBY_MAX_RESULTS + 20, recceToDo: NEARBY_MAX_RESULTS + 20, readyToInstall: 0 });
  });

  // H1: the 500 cap must not empty the Install / Recce tabs when that work sits beyond the 500 nearest.
  it('the caller\'s ready-to-install outlets and the nearest recce-to-do outlets are included beyond the 500 nearest; per-tab counts are pre-cap', async () => {
    const rows: Row[] = Array.from({ length: 520 }, (_, i) => row(`s${i}`, north(i + 1)));
    // s0..s509: already recced by someone else (not to-do, not ready). s510..s514: to-do (no recce).
    // s515..s519: the caller's own ASM+HO-approved, not-installed recces (ready to install).
    const recces: FakeRecce[] = [];
    for (let i = 0; i < 510; i += 1) {
      rows[i].todo = false;
      recces.push(fr(`s${i}`, { submittedById: 'someone-else' }));
    }
    for (let i = 515; i < 520; i += 1) {
      rows[i].todo = false;
      recces.push(fr(`s${i}`, { status: 'APPROVED', hoReviewStatus: 'APPROVED' }));
    }
    const { prisma } = makePrisma(rows, recces);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    const todo = res.sites.filter((s: any) => s.recceToDo).map((s: any) => s.id);
    const ready = res.sites.filter((s: any) => s.readyToInstall).map((s: any) => s.id);
    expect(todo).toEqual(['s510', 's511', 's512', 's513', 's514']);
    expect(ready).toEqual(['s515', 's516', 's517', 's518', 's519']);
    expect(res.counts).toEqual({ all: 520, recceToDo: 5, readyToInstall: 5 });
    expect(res.total).toBe(520);
    expect(res.truncated).toBe(true); // the All tab shows the 500 nearest of 520
    // Still nearest-first overall.
    const d = res.sites.map((s: any) => s.distanceMeters);
    expect([...d].sort((a, b) => a - b)).toEqual(d);
  });

  it('the caller\'s re-capturable (HO-rejected APP) outlet is always included even past 500 nearer to-do outlets', async () => {
    const rows: Row[] = Array.from({ length: 511 }, (_, i) => row(`s${i}`, north(i + 1)));
    const recces = [fr('s510', { status: 'REJECTED', hoReviewStatus: 'REJECTED' })];
    const { prisma } = makePrisma(rows, recces);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    const s510 = res.sites.find((s: any) => s.id === 's510');
    expect(s510).toMatchObject({ recceToDo: true, hasRejectedRecce: true });
    expect(res.counts.recceToDo).toBe(511);
  });

  // M1: ready-to-install work outside the loaded area is counted so the map can point to My Work.
  it('counts the caller\'s ready-to-install outlets OUTSIDE the radius (incl. ones with no geotag)', async () => {
    const rows = [row('in', north(100)), row('far', north(5000)), row('nogeo', null), row('other', north(6000))];
    const ready = { status: 'APPROVED', hoReviewStatus: 'APPROVED' };
    const recces = [fr('in', ready), fr('far', ready), fr('nogeo', ready), fr('other', { ...ready, submittedById: 'x' })];
    const { prisma, recceFindMany } = makePrisma(rows, recces);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    expect(res.readyToInstallOutside).toBe(2);
    expect(res.counts.readyToInstall).toBe(1);
    expect(res.sites.map((s: any) => s.id)).toEqual(['in']);
    // The caller's-own read is submitter + tenant pinned and scoped by the same site where.
    const own = recceFindMany.mock.calls.find((c: any[]) => c[0].where.submittedById)![0];
    expect(own.where.submittedById).toBe('u1');
    expect(own.where.clientId).toBe('c1');
    expect(own.where.site).toMatchObject({ vendorId: 'v1', clientId: 'c1', status: 'ACTIVE' });
    expect(typeof own.take).toBe('number');
  });

  // Security MEDIUM 2: a 25 km box in a dense area / a platform-wide admin must not read unbounded rows.
  it(`caps the candidate rows read from the DB at ${NEARBY_MAX_CANDIDATES} (take), shrinks the circle, and flags truncated`, async () => {
    const n = NEARBY_MAX_CANDIDATES + 1;
    // Spread over 0..1990 m north (all inside a 2 km radius).
    const rows = Array.from({ length: n }, (_, i) => row(`s${i}`, north(1 + (i * 1989) / n)));
    const { prisma, findMany } = makePrisma(rows);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    const candidateCalls = findMany.mock.calls.filter((c: any[]) => c[0].select);
    for (const c of candidateCalls) expect(c[0].take).toBe(NEARBY_MAX_CANDIDATES + 1);
    expect(res.candidatesCapped).toBe(true);
    expect(res.truncated).toBe(true);
    // The kept rows are still the true nearest (the shrunk circle holds every nearer outlet).
    expect(res.sites[0].id).toBe('s0');
    expect(res.sites).toHaveLength(NEARBY_MAX_RESULTS);
    expect(res.sites[NEARBY_MAX_RESULTS - 1].id).toBe(`s${NEARBY_MAX_RESULTS - 1}`);
  });

  it('still over the cap after the LAST shrink → keeps the NEAREST (latitude-ordered reads), not an arbitrary 20k', async () => {
    // > NEARBY_MAX_CANDIDATES outlets inside even the smallest shrunk circle (2 km → 0.5 km), split
    // north/south of the centre, and listed FARTHEST-FIRST so an unordered `take` would drop the nearest.
    const n = NEARBY_MAX_CANDIDATES + 2_000;
    const rows: Row[] = Array.from({ length: n }, (_, i) => {
      const m = 1 + (i * 399) / n; // 1..400 m
      return row(`s${i}`, i % 2 === 0 ? north(m) : north(-m));
    }).reverse();
    const { prisma, findMany } = makePrisma(rows);
    const res: any = await new SitesService(prisma).list(user(), { near, radiusKm: 2 } as ListSitesDto);
    expect(res.candidatesCapped).toBe(true);
    expect(res.sites).toHaveLength(NEARBY_MAX_RESULTS);
    // exactly the 500 nearest, nearest first (s0 is the nearest; ids rise with distance)
    expect(res.sites.map((s: any) => s.id)).toEqual(Array.from({ length: NEARBY_MAX_RESULTS }, (_, i) => `s${i}`));
    // every candidate read stays within the row budget, and the final reads are ordered by latitude
    const candidateCalls = findMany.mock.calls.filter((c: any[]) => c[0].select).map((c: any[]) => c[0]);
    const ordered = candidateCalls.filter((a: any) => a.orderBy);
    expect(ordered.map((a: any) => a.orderBy[0].lat).sort()).toEqual(['asc', 'asc', 'desc', 'desc']); // all + to-do
    for (const a of ordered) expect(a.take).toBe(NEARBY_MAX_CANDIDATES / 2);
    for (const a of candidateCalls) expect(a.take).toBeLessThanOrEqual(NEARBY_MAX_CANDIDATES + 1);
    // the ordered reads keep the same scope where
    for (const a of ordered) expect(a.where).toMatchObject({ vendorId: 'v1', clientId: 'c1', status: 'ACTIVE' });
  });

  it('preserves the vendor fleet pin, tenant pin and ACTIVE-only on BOTH reads', async () => {
    const { prisma, findMany } = makePrisma([row('a', north(10))]);
    await new SitesService(prisma).list(user({ vendorId: 'v9' }), { near, vendorId: 'v-other' } as ListSitesDto);
    const cand = findMany.mock.calls[0][0].where;
    expect(cand.vendorId).toBe('v9'); // a vendorId filter can't widen a vendor's fleet
    expect(cand.clientId).toBe('c1');
    expect(cand.status).toBe('ACTIVE');
    expect(cand.lat.gte).toBeLessThan(CENTER.lat);
    expect(cand.lng.lte).toBeGreaterThan(CENTER.lng);
    const full = fullRowCall(findMany).where.AND[0];
    expect(full.vendorId).toBe('v9');
    expect(full.clientId).toBe('c1');
    expect(full.status).toBe('ACTIVE');
  });

  it('ASM pin is preserved', async () => {
    const { prisma, findMany } = makePrisma([]);
    await new SitesService(prisma).list(user({ role: 'ASM', sub: 'asm-7', vendorId: undefined }), { near } as ListSitesDto);
    expect(findMany.mock.calls[0][0].where.asmUserId).toBe('asm-7');
  });

  it('vendor role with NO vendorId → fail-closed: nothing, no query', async () => {
    const { prisma, findMany, recceFindMany } = makePrisma([row('a', north(10))]);
    const res: any = await new SitesService(prisma).list(user({ vendorId: undefined }), { near } as ListSitesDto);
    expect(res.sites).toEqual([]);
    expect(res.total).toBe(0);
    expect(res.counts).toEqual({ all: 0, recceToDo: 0, readyToInstall: 0 });
    expect(res.readyToInstallOutside).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
    expect(recceFindMany).not.toHaveBeenCalled();
  });

  it('pendingRecce (still supported) keeps the to-do OR + the D6 exclusion + rs filter', async () => {
    const { prisma, findMany } = makePrisma([row('a', north(10))]);
    await new SitesService(prisma).list(user(), { near, pendingRecce: true, rsCode: 'RS1' } as ListSitesDto);
    const cand = findMany.mock.calls[0][0].where;
    expect(cand.rsCode).toEqual({ equals: 'RS1', mode: 'insensitive' });
    expect(cand.AND).toEqual(expect.arrayContaining([
      { OR: [{ recces: { none: {} } }, { recces: { some: { recceMode: 'APP', status: 'REJECTED' } } }] },
      { NOT: { recces: { some: { recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'NONE' } } } },
    ]));
  });

  it('work flags (recceToDo / readyToInstall / asmRejectedFinal / hasRejectedRecce) come from ONE batched, tenant-pinned recce read', async () => {
    const r = fr;
    const { prisma, recceFindMany } = makePrisma([
      row('fresh', north(10)), row('rejected', north(20)), row('closed', north(30)),
      row('mine-ready', north(40)), row('other-ready', north(50)), row('installed', north(60)), row('awaiting-ho', north(70)),
    ], [
      r('rejected', { status: 'REJECTED', hoReviewStatus: 'REJECTED' }), // HO-rejected → re-capture
      r('closed', { status: 'REJECTED', hoReviewStatus: 'NONE' }),       // ASM-rejected → D6 closed
      r('mine-ready', { status: 'APPROVED', hoReviewStatus: 'APPROVED' }),
      r('other-ready', { status: 'APPROVED', hoReviewStatus: 'APPROVED', submittedById: 'someone-else' }),
      r('installed', { status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'i1' } }),
      r('awaiting-ho', { status: 'APPROVED', hoReviewStatus: 'PENDING' }),
    ]);
    const res: any = await new SitesService(prisma).list(user(), { near } as ListSitesDto);
    // Exactly TWO recce reads, both tenant-pinned: the caller's own (prioritised) work + ONE batched flags read.
    expect(recceFindMany).toHaveBeenCalledTimes(2);
    for (const c of recceFindMany.mock.calls) expect(c[0].where.clientId).toBe('c1');
    const flags = Object.fromEntries(res.sites.map((s: any) => [s.id, [s.recceToDo, s.readyToInstall, s.asmRejectedFinal, s.hasRejectedRecce]]));
    expect(flags).toEqual({
      fresh:         [true, false, false, false],
      rejected:      [true, false, false, true],
      closed:        [false, false, true, true],
      'mine-ready':  [false, true, false, false],
      'other-ready': [false, false, false, false],
      installed:     [false, false, false, false],
      'awaiting-ho': [false, false, false, false],
    });
  });

  it('each row carries its execution `stage` (4 buckets, multi-recce = outstanding work first) from the SAME batched recce read', async () => {
    const r = fr;
    const { prisma, recceFindMany } = makePrisma([
      row('fresh', north(10)), row('ho-rejected', north(20)), row('asm-final', north(30)),
      row('awaiting-asm', north(40)), row('awaiting-ho', north(50)), row('manual-ho', north(60)),
      row('ready', north(70)), row('installed', north(80)), row('multi', north(90)), row('multi-installed', north(100)),
      row('installed-in-review', north(110)), row('installed-old-rejected', north(120)),
    ], [
      r('ho-rejected', { status: 'REJECTED', hoReviewStatus: 'REJECTED' }),
      r('asm-final', { status: 'REJECTED', hoReviewStatus: 'NONE' }),
      r('awaiting-asm', { status: 'SUBMITTED', hoReviewStatus: 'NONE' }),
      r('awaiting-ho', { status: 'APPROVED', hoReviewStatus: 'PENDING' }),
      r('manual-ho', { recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING' }),
      // Ready for ANYONE's recce (stage is outlet-level; readyToInstall stays the caller's own).
      r('ready', { status: 'APPROVED', hoReviewStatus: 'APPROVED', submittedById: 'someone-else' }),
      r('installed', { status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'i1' } }),
      // Unlimited manual recces: rejected app + manual in review + manual fully approved → outstanding
      // work first = Installation pending.
      r('multi', { status: 'REJECTED', hoReviewStatus: 'NONE' }),
      r('multi', { recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING' }),
      r('multi', { recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED' }),
      // Installed outlet + a newer approved-not-installed manual recce → Installation pending (matches
      // the pin's "Start installation" action), not Installed.
      r('multi-installed', { recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED' }),
      r('multi-installed', { recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'i2' } }),
      // Installed + a manual recce awaiting HO → In review.
      r('installed-in-review', { status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'i3' } }),
      r('installed-in-review', { recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING' }),
      // Installed + an old rejected recce → still Installed (a rejection never overrides progress).
      r('installed-old-rejected', { status: 'REJECTED', hoReviewStatus: 'NONE' }),
      r('installed-old-rejected', { recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'i4' } }),
    ]);
    const res: any = await new SitesService(prisma).list(user(), { near } as ListSitesDto);
    expect(Object.fromEntries(res.sites.map((s: any) => [s.id, s.stage]))).toEqual({
      fresh: 'RECCE_PENDING',
      'ho-rejected': 'RECCE_PENDING',
      'asm-final': 'RECCE_PENDING',
      'awaiting-asm': 'IN_REVIEW',
      'awaiting-ho': 'IN_REVIEW',
      'manual-ho': 'IN_REVIEW',
      ready: 'INSTALLATION_PENDING',
      installed: 'INSTALLED',
      multi: 'INSTALLATION_PENDING',
      'multi-installed': 'INSTALLATION_PENDING',
      'installed-in-review': 'IN_REVIEW',
      'installed-old-rejected': 'INSTALLED',
    });
    // No extra query for the stage: still the caller's-own read + ONE batched flags read.
    expect(recceFindMany).toHaveBeenCalledTimes(2);
  });

  it('stage is scoped: the flags/stage read is tenant-pinned and limited to the caller\'s scoped outlet ids — another fleet\'s outlet work never colours a pin', async () => {
    // 'theirs' is NOT in the caller's scoped rows (another vendor's fleet), but has an installation.
    const { prisma, recceFindMany } = makePrisma(
      [row('mine', north(10))],
      [fr('theirs', { status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { id: 'iX' }, submittedById: 'other-vendor-rep' })],
    );
    const res: any = await new SitesService(prisma).list(user(), { near } as ListSitesDto);
    expect(res.sites.map((s: any) => [s.id, s.stage])).toEqual([['mine', 'RECCE_PENDING']]);
    const flagsRead = recceFindMany.mock.calls.find((c: any[]) => !c[0].where.submittedById)![0];
    expect(flagsRead.where.clientId).toBe('c1');
    expect(flagsRead.where.siteId.in).toEqual(['mine']);
  });

  it('radiusKm without near → 400', async () => {
    const { prisma } = makePrisma([]);
    await expect(new SitesService(prisma).list(user(), { radiusKm: 1 } as ListSitesDto))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('the plain (non-nearby) list is unchanged: one paged read + count, no bounding box', async () => {
    const { prisma, findMany, count } = makePrisma([]);
    await new SitesService(prisma).list(user(), {});
    expect(findMany.mock.calls[0][0].where.lat).toBeUndefined();
    expect(findMany.mock.calls[0][0].take).toBe(50);
    expect(count).toHaveBeenCalledTimes(1);
  });
});

describe('nearby geometry helpers', () => {
  it('the bounding box always contains the circle (N/S/E/W extremes, incl. high latitude)', () => {
    for (const c of [CENTER, { lat: 60, lng: 10 }, { lat: -33.9, lng: 18.4 }]) {
      for (const r of [0.1, 1, 25]) {
        const b = boundingBox(c, r);
        const R = 6_371_000;
        const dLat = ((r * 1000) / R) * (180 / Math.PI);
        // the circle's exact longitude half-width at this latitude
        const dLng = Math.asin(Math.sin((r * 1000) / R) / Math.cos((c.lat * Math.PI) / 180)) * (180 / Math.PI);
        expect(b.minLat).toBeLessThanOrEqual(c.lat - dLat);
        expect(b.maxLat).toBeGreaterThanOrEqual(c.lat + dLat);
        expect(b.minLng).toBeLessThanOrEqual(c.lng - dLng);
        expect(b.maxLng).toBeGreaterThanOrEqual(c.lng + dLng);
      }
    }
  });

  it('haversine is ~111.2 km per degree of latitude', () => {
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111_195, -1);
  });
});

describe('ListSitesDto — near / radiusKm validation (400s)', () => {
  const errs = async (q: Record<string, unknown>) =>
    (await validate(plainToInstance(ListSitesDto, q))).map((e) => e.property);

  it('accepts a valid pair + radius', async () => {
    expect(await errs({ near: '19.07,72.87', radiusKm: '2.5' })).toEqual([]);
    expect(await errs({ near: ' -33.9 , 18.4 ' })).toEqual([]);
  });

  it.each(['abc', '19.07', '91,72', '19,181', '19,72,1', '', '1e3,2'])('rejects near=%p', async (near) => {
    expect(await errs({ near })).toContain('near');
  });

  it.each(['0.05', '51', 'x', '-1'])('rejects radiusKm=%p', async (radiusKm) => {
    expect(await errs({ near: '19,72', radiusKm })).toContain('radiusKm');
  });

  it.each(['25', '50'])('accepts the 25 / 50 km chips (radiusKm=%p)', async (radiusKm) => {
    expect(await errs({ near: '19,72', radiusKm })).toEqual([]);
  });

  it('parseLatLngPair parses + range-checks', () => {
    expect(parseLatLngPair('19.5,72.25')).toEqual({ lat: 19.5, lng: 72.25 });
    expect(parseLatLngPair('-90,180')).toEqual({ lat: -90, lng: 180 });
    expect(parseLatLngPair('90.1,0')).toBeNull();
    expect(parseLatLngPair(42)).toBeNull();
  });
});
