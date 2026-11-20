import {
  BadRequestException, ConflictException, Injectable, NotFoundException,
} from '@nestjs/common';
import { Prisma, Site, SiteStatus } from '@prisma/client';
import * as XLSX from 'xlsx';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope, vendorScope, platformWide } from '../common/tenant-scope';
import { aoaToSheetSafe } from '../common/xlsx';
import { CreateSiteDto } from './dto/create-site.dto';
import { UpdateSiteDto } from './dto/update-site.dto';
import { ListSitesDto, parseLatLngPair } from './dto/list-sites.dto';
import { ASM_REJECTED_WHERE, closedSiteIds, isAsmRejected, isSiteClosedByAsm } from '../common/asm-rejected';
import {
  OUTLET_CODE_TAKEN_MESSAGE, findSitesByOutletCodes, mapOutletCodeUniqueError, normalizeOutletCode,
} from '../common/outlet-code';
import { isReservedOutletCode, RESERVED_PREFIX_MESSAGE } from '../common/provisional-code';
import {
  SITE_UPLOAD_HEADERS, SITE_DEACTIVATE_HEADERS, NEARBY_DEFAULT_RADIUS_KM, NEARBY_MAX_RADIUS_KM,
  NEARBY_MAX_RESULTS, NEARBY_MIN_RADIUS_KM, NEARBY_MAX_CANDIDATES, NEARBY_CANDIDATE_SHRINK_STEPS,
  NEARBY_MAX_OWN_WORK,
} from './sites.constants';
import { siteAuditSnapshot, type SiteSnapshotSource } from './site-snapshot';
import { siteNearbyStage, type NearbyStage } from './nearby-stage';

/** The per-outlet work flags on a nearby row (see SitesService.nearbyWorkFlags). */
export interface NearbyWorkFlags {
  recceToDo: boolean;
  hasRejectedRecce: boolean;
  asmRejectedFinal: boolean;
  readyToInstall: boolean;
  /** The outlet's execution stage for the All-tab pin colour (see ./nearby-stage). */
  stage: NearbyStage;
}
const NO_WORK_FLAGS: NearbyWorkFlags = {
  recceToDo: true, hasRejectedRecce: false, asmRejectedFinal: false, readyToInstall: false,
  stage: 'RECCE_PENDING',
};

/** Great-circle distance in metres (haversine, mean Earth radius). */
export function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * A lat/lng box that CONTAINS the circle of `radiusKm` around `c` (a cheap SQL prefilter; the exact
 * haversine runs after). Degrees use the SAME Earth radius as {@link haversineMeters} (1° ≈ 111.19
 * km; 1° lng ≈ that·cos(lat), cos floored so the box stays finite near the poles), widened by 2% — the
 * true longitude extent of a spherical cap (asin(sin(r/R)/cos φ)) is a touch wider than r/(R·cos φ),
 * and the box must never clip a point the circle contains. Clamped to valid ranges; no antimeridian wrap.
 */
export function boundingBox(c: { lat: number; lng: number }, radiusKm: number) {
  const KM_PER_DEG = (6371 * Math.PI) / 180;
  const SAFETY = 1.02;
  const dLat = (radiusKm / KM_PER_DEG) * SAFETY;
  const cosLat = Math.max(Math.cos((c.lat * Math.PI) / 180), 0.01);
  const dLng = (radiusKm / (KM_PER_DEG * cosLat)) * SAFETY;
  const pad = 1e-6;
  return {
    minLat: Math.max(-90, c.lat - dLat - pad),
    maxLat: Math.min(90, c.lat + dLat + pad),
    minLng: Math.max(-180, c.lng - dLng - pad),
    maxLng: Math.min(180, c.lng + dLng + pad),
  };
}

/**
 * An OPTIONAL nullable outlet text field (phone/region/state/cluster/town/rsName/asmIdCode/channel/
 * address/pincode): a blank or whitespace-only value is stored as NULL, never ''. The edit form sends
 * a trimmed '' for a cleared field; storing '' would sort it FIRST under the Recce Report's
 * `nulls: 'last'` ordering and read as "set". Non-blank values are stored as sent. Mirrors the bulk
 * upload engine and the manual-recce outlet create, which already store NULL for blanks. Migration
 * 20261118120000_normalize_blank_site_fields cleaned the '' rows written before this.
 */
export function blankToNull(v: string | null | undefined): string | null {
  return v == null || v.trim() === '' ? null : v;
}

// The outlet BULK upload / bulk deactivate are background jobs (docs/plans/
// OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md): POST /sites/bulk-upload|bulk-deactivate → BulkJobsService,
// the parse/validate/save engine → ../bulk-jobs/site-bulk.engine.ts. Only the templates live here.

/**
 * Wave-1 Site master service — CRUD + Excel bulk-ingestion + role-scoped listing.
 *
 * SCOPING (the Wave-1 security concern) is centralised in {@link scopedWhere}: every
 * read/write funnels through it so a vendor-role login can NEVER see or touch another
 * vendor's (or tenant's) sites. A vendor role with no resolvable vendor FAILS CLOSED
 * (returns nothing / 404) — never an unscoped read.
 */
@Injectable()
export class SitesService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Scoping ────────────────────────────────────────────────────────────────────
  /**
   * The base `where` a caller is confined to, or `null` = FAIL-CLOSED (match nothing).
   *
   *  - VENDOR_FIELD / VENDOR_HO → tenant AND `vendorId = vendorScope(user)`; a vendor
   *    role whose token yields no vendorId returns `null` (deny) — never tenant-wide.
   *  - ASM → tenant AND `asmUserId = user.sub`.
   *  - CLIENT_ADMIN → tenant-wide (`tenantScope`).
   *  - GIFSY_ADMIN → platform-wide when un-assumed (`tenantScope` → undefined ⇒ no
   *    clientId filter), else the assumed tenant.
   */
  private scopedWhere(user: JwtPayload): Prisma.SiteWhereInput | null {
    const where: Prisma.SiteWhereInput = {};
    const scope = tenantScope(user); // undefined only for un-assumed GIFSY_ADMIN
    if (scope !== undefined) where.clientId = scope;

    if (user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO') {
      const v = vendorScope(user);
      if (!v) return null; // fail-closed: a vendor role must never read unscoped
      where.vendorId = v;
    } else if (user.role === 'ASM') {
      where.asmUserId = user.sub;
    }
    return where;
  }

  /** Is this caller confined to a single vendor (so a vendorId filter can't widen it)? */
  private isVendorRole(user: JwtPayload): boolean {
    return user.role === 'VENDOR_FIELD' || user.role === 'VENDOR_HO';
  }

  // ── List / search / filter ───────────────────────────────────────────────────
  async list(user: JwtPayload, q: ListSitesDto) {
    // `radiusKm` only means something with `near` — reject rather than silently ignore it.
    if (q.radiusKm !== undefined && q.near === undefined) {
      throw new BadRequestException('radiusKm requires near=<lat>,<lng>');
    }
    if (q.near !== undefined) return this.nearby(user, q);

    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const where = this.listWhere(user, q);
    // Fail-closed: a vendor role with no vendor scope reads NOTHING (no query issued).
    if (where === null) return { sites: [], total: 0, page, limit };

    const [rows, total] = await Promise.all([
      this.prisma.site.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
        // On the "Recce to do" list, also flag which outlets are here because their APP recce was
        // REJECTED (vs never recced) — the field screen marks those for re-capture. Only joined for
        // that query (take:1, id-only) so other list callers are unaffected.
        ...(q.pendingRecce
          ? {
              include: {
                recces: {
                  where: { recceMode: 'APP' as const, status: 'REJECTED' as const },
                  select: { id: true },
                  take: 1,
                },
              },
            }
          : {}),
      }),
      this.prisma.site.count({ where }),
    ]);
    const sites = await this.decorateListRows(user, rows);
    return { sites, total, page, limit };
  }

  /**
   * Nearby: the caller's outlets within `radiusKm` of `near`, nearest first, each with
   * `distanceMeters`. EXACTLY the same `where` as the plain list ({@link listWhere} — tenant, vendor
   * fleet pin, ASM pin, ACTIVE-only for non-admins, rs/beat/name/pendingRecce/D6 filters) plus a
   * lat/lng BOUNDING BOX (index-friendly range on ("clientId", lat, lng); also drops outlets with no
   * coordinates, since NULL never satisfies a range). Steps:
   *   1. candidates in the box — id + lat + lng only, at most NEARBY_MAX_CANDIDATES rows per read
   *      ({@link circleCandidates}) — then the exact haversine distance in JS (the box's corners are
   *      outside the circle), sorted by distance (id tiebreak). Done twice in parallel: for ALL outlets
   *      and for the "Recce to do" subset; plus the caller's own ready-to-install / re-capture work
   *      ({@link ownNearbyWork}).
   *   2. rows = nearest NEARBY_MAX_RESULTS overall ∪ nearest NEARBY_MAX_RESULTS to-do ∪ ALL the caller's
   *      own work inside the radius (so the Install / Recce tabs never read 0 while work exists); the
   *      full rows, re-filtered by the same `where` (a row that changed between reads drops out),
   *      returned in distance order with the usual flags.
   * `total` / `counts.all` = outlets inside the radius; `counts.recceToDo` / `counts.readyToInstall` =
   * per-tab totals computed BEFORE the cap; `readyToInstallOutside` = the caller's ready outlets NOT on
   * this map (beyond the radius or no geotag); `truncated` = a tab shows fewer than its count, or the
   * candidate cap was hit (`candidatesCapped` — totals are then lower bounds). `page`/`limit` ignored.
   * Box math assumes no antimeridian crossing (lng clamped to ±180) — fine for the India deployment.
   */
  private async nearby(user: JwtPayload, q: ListSitesDto) {
    const center = parseLatLngPair(q.near);
    // The DTO already validated it; this is defence-in-depth for a direct service call.
    if (!center) throw new BadRequestException('near must be "<lat>,<lng>"');
    const radiusKm = q.radiusKm ?? NEARBY_DEFAULT_RADIUS_KM;
    if (!(radiusKm >= NEARBY_MIN_RADIUS_KM && radiusKm <= NEARBY_MAX_RADIUS_KM)) {
      throw new BadRequestException(`radiusKm must be between ${NEARBY_MIN_RADIUS_KM} and ${NEARBY_MAX_RADIUS_KM}`);
    }
    const empty = {
      sites: [], total: 0, page: 1, limit: NEARBY_MAX_RESULTS, truncated: false,
      counts: { all: 0, recceToDo: 0, readyToInstall: 0 }, readyToInstallOutside: 0, candidatesCapped: false,
      near: center, radiusKm,
    };

    const where = this.listWhere(user, q);
    if (where === null) return empty; // fail-closed vendor: no query issued
    // The "Recce to do" where (same filters + the pendingRecce/D6 rule) — its own candidate read, so the
    // Recce tab shows the NEAREST to-do outlets even when 500 nearer outlets are already recced (H1).
    const todoWhere = q.pendingRecce ? where : this.listWhere(user, { ...q, pendingRecce: true });

    const box = boundingBox(center, radiusKm);
    const boxed: Prisma.SiteWhereInput = {
      ...where,
      lat: { gte: box.minLat, lte: box.maxLat },
      lng: { gte: box.minLng, lte: box.maxLng },
    };
    const radiusM = radiusKm * 1000;
    const [all, todo, own] = await Promise.all([
      this.circleCandidates(where, center, radiusKm),
      todoWhere ? this.circleCandidates(todoWhere, center, radiusKm) : { inside: [], capped: false },
      this.ownNearbyWork(user, where, center, radiusM),
    ]);

    // Rows = the nearest N overall (All tab) ∪ the nearest N to-do (Recce tab) ∪ EVERY one of the
    // caller's own ready-to-install / re-capture outlets inside the radius (Install tab + re-capture),
    // so no tab reads 0 while its work exists. Re-sorted nearest-first.
    const dById = new Map<string, number>();
    for (const t of all.inside.slice(0, NEARBY_MAX_RESULTS)) dById.set(t.id, t.d);
    for (const t of todo.inside.slice(0, NEARBY_MAX_RESULTS)) dById.set(t.id, t.d);
    for (const t of own.inside) dById.set(t.id, t.d);
    const top = [...dById.entries()]
      .map(([id, d]) => ({ id, d }))
      .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const candidatesCapped = all.capped || todo.capped;
    const counts = {
      all: all.inside.length,
      recceToDo: todo.inside.length,
      readyToInstall: own.readyInside,
    };
    const meta = {
      total: all.inside.length,
      page: 1,
      limit: NEARBY_MAX_RESULTS,
      truncated: candidatesCapped || all.inside.length > NEARBY_MAX_RESULTS || todo.inside.length > NEARBY_MAX_RESULTS,
      counts,
      readyToInstallOutside: own.readyOutside,
      candidatesCapped,
      near: center,
      radiusKm,
    };
    if (top.length === 0) return { ...empty, ...meta, sites: [] };

    const rows = await this.prisma.site.findMany({
      where: { AND: [boxed, { id: { in: top.map((t) => t.id) } }] },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered = top.flatMap((t) => {
      const r = byId.get(t.id);
      return r ? [{ row: r, d: t.d }] : [];
    });
    const flags = await this.nearbyWorkFlags(user, ordered.map((o) => o.row.id));
    const sites = ordered.map(({ row, d }) => ({
      ...row,
      ...(flags.get(row.id) ?? NO_WORK_FLAGS),
      distanceMeters: Math.round(d),
    }));
    return { sites, ...meta };
  }

  /**
   * The outlets matching `where` inside the circle, nearest first (id + distance only). The box read is
   * capped at NEARBY_MAX_CANDIDATES rows (security: a 50 km box in a dense area / a platform-wide admin
   * must never pull tens of thousands of rows). When the cap is hit, the circle's AREA is halved and
   * re-read (≤ NEARBY_CANDIDATE_SHRINK_STEPS times): every outlet nearer than the shrunk radius is still
   * returned, so the nearest-N stays exact; `capped` tells the caller the totals are lower bounds.
   */
  private async circleCandidates(
    where: Prisma.SiteWhereInput, center: { lat: number; lng: number }, radiusKm: number,
  ): Promise<{ inside: { id: string; d: number }[]; capped: boolean }> {
    let r = radiusKm;
    let capped = false;
    for (let step = 0; ; step += 1) {
      const box = boundingBox(center, r);
      let rows = await this.prisma.site.findMany({
        where: { ...where, lat: { gte: box.minLat, lte: box.maxLat }, lng: { gte: box.minLng, lte: box.maxLng } },
        select: { id: true, lat: true, lng: true },
        take: NEARBY_MAX_CANDIDATES + 1,
      });
      const over = rows.length > NEARBY_MAX_CANDIDATES;
      if (over && step < NEARBY_CANDIDATE_SHRINK_STEPS) {
        capped = true;
        r *= Math.SQRT1_2; // halve the area, re-read
        continue;
      }
      let radiusM = r * 1000;
      if (over) {
        // Still over the cap after the last shrink: an unordered `take` would keep an ARBITRARY 20k of
        // the box. Prisma can't ORDER BY a distance expression, so read the rows NEAREST IN LATITUDE
        // instead — half the budget north of the centre (lat asc), half south (lat desc), same `where`.
        // Every row whose |Δlat| is below the smaller of the two sides' last |Δlat| is then present,
        // and great-circle distance ≥ R·|Δlat|, so every outlet nearer than that cutoff is present:
        // the circle is shrunk to the cutoff and the nearest-N stays exact.
        capped = true;
        const half = Math.floor(NEARBY_MAX_CANDIDATES / 2);
        const sel = { id: true, lat: true, lng: true } as const;
        const lngRange = { gte: box.minLng, lte: box.maxLng };
        const [northRows, southRows] = await Promise.all([
          this.prisma.site.findMany({
            where: { ...where, lat: { gte: center.lat, lte: box.maxLat }, lng: lngRange },
            select: sel, orderBy: [{ lat: 'asc' }, { id: 'asc' }], take: half,
          }),
          this.prisma.site.findMany({
            where: { ...where, lat: { gte: box.minLat, lt: center.lat }, lng: lngRange },
            select: sel, orderBy: [{ lat: 'desc' }, { id: 'asc' }], take: half,
          }),
        ]);
        const cutDeg = (side: typeof northRows) =>
          side.length < half ? Infinity : Math.abs(Number(side[side.length - 1].lat) - center.lat);
        const cutM = (Math.min(cutDeg(northRows), cutDeg(southRows)) * Math.PI / 180) * 6_371_000;
        // strict `<` below: rows exactly AT the cutoff latitude may be missing from a full side
        radiusM = Math.min(radiusM, cutM - 1e-6);
        rows = [...northRows, ...southRows];
      }
      const inside: { id: string; d: number }[] = [];
      for (const c of rows) {
        if (c.lat == null || c.lng == null) continue;
        const d = haversineMeters(center, { lat: Number(c.lat), lng: Number(c.lng) });
        if (Number.isFinite(d) && d <= radiusM) inside.push({ id: c.id, d });
      }
      inside.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { inside, capped };
    }
  }

  /**
   * The CALLER's own outstanding work near them: outlets (scoped by the same site `where`) where their
   * recce is ASM+HO approved and not installed (ready to install), or their APP recce was HO-rejected
   * (re-capturable — an ASM rejection is final, D6). Returned so nearby ALWAYS includes these inside the
   * radius (`inside`), plus how many ready-to-install outlets are inside vs NOT on this map (beyond the
   * radius or without a geotag) for the "+N farther — see My Work" pointer. Submitter-scoped (small);
   * bounded at NEARBY_MAX_OWN_WORK rows as defence-in-depth.
   */
  private async ownNearbyWork(
    user: JwtPayload, where: Prisma.SiteWhereInput, center: { lat: number; lng: number }, radiusM: number,
  ): Promise<{ inside: { id: string; d: number }[]; readyInside: number; readyOutside: number }> {
    const clientId = tenantScope(user);
    const recces = await this.prisma.recce.findMany({
      where: {
        ...(clientId !== undefined ? { clientId } : {}),
        submittedById: user.sub,
        site: where,
        OR: [
          { status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: { is: null } },
          { recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'REJECTED' },
        ],
      },
      select: {
        siteId: true, status: true,
        site: { select: { lat: true, lng: true } },
      },
      take: NEARBY_MAX_OWN_WORK,
    });
    const insideD = new Map<string, number>();
    const readyIn = new Set<string>();
    const readyOut = new Set<string>();
    for (const r of recces) {
      const lat = r.site?.lat;
      const lng = r.site?.lng;
      const d = lat != null && lng != null
        ? haversineMeters(center, { lat: Number(lat), lng: Number(lng) })
        : Number.NaN;
      const isInside = Number.isFinite(d) && d <= radiusM;
      if (isInside) insideD.set(r.siteId, d);
      if (r.status === 'APPROVED') (isInside ? readyIn : readyOut).add(r.siteId);
    }
    // An outlet ready inside is never also counted "outside" (dedupe by outlet).
    for (const id of readyIn) readyOut.delete(id);
    return {
      inside: [...insideD.entries()].map(([id, d]) => ({ id, d })),
      readyInside: readyIn.size,
      readyOutside: readyOut.size,
    };
  }

  /**
   * Per-outlet work flags for the nearby rows — ONE batched, tenant-pinned recce read (≤ 2×500 site ids
   * plus the caller's own work, all from the already-scoped rows) — so the Nearby map's three tabs (All / Recce to do /
   * Install) are all served by the single nearby request:
   *  - `recceToDo`        — EXACTLY the `pendingRecce` list rule: no recce at all, OR an APP recce
   *                         REJECTED, AND not closed by an ASM rejection (D6);
   *  - `hasRejectedRecce` — has an APP REJECTED recce (the to-do list's re-capture marker);
   *  - `asmRejectedFinal` — D6 site semantics (the APP flow is closed by an ASM rejection);
   *  - `readyToInstall`   — the CALLER's own recce here is ASM- AND HO-approved with no installation
   *                         yet (the field My Work "Ready to install" group: `GET /recce` is the rep's
   *                         own recces, classified READY_TO_INSTALL).
   *  - `stage`            — the outlet's execution stage for the All-tab pin colour (Recce pending /
   *                         In review / Installation pending / Installed — {@link siteNearbyStage}),
   *                         folded from the SAME recce read (no extra query). Scope = the outlet's
   *                         recces, exactly like the other flags: the site ids are already vendor/ASM/
   *                         tenant-scoped and every recce read is tenant-pinned, so it reflects only
   *                         work at outlets the caller can see.
   */
  private async nearbyWorkFlags(user: JwtPayload, siteIds: string[]): Promise<Map<string, NearbyWorkFlags>> {
    const out = new Map<string, NearbyWorkFlags>();
    if (siteIds.length === 0) return out;
    const clientId = tenantScope(user);
    const recces = await this.prisma.recce.findMany({
      where: { ...(clientId !== undefined ? { clientId } : {}), siteId: { in: siteIds } },
      select: {
        siteId: true, recceMode: true, status: true, hoReviewStatus: true, submittedById: true,
        installation: { select: { id: true } },
      },
    });
    const bySite = new Map<string, typeof recces>();
    for (const r of recces) {
      const list = bySite.get(r.siteId);
      if (list) list.push(r);
      else bySite.set(r.siteId, [r]);
    }
    for (const id of siteIds) {
      const list = bySite.get(id) ?? [];
      const hasRejectedRecce = list.some((r) => r.recceMode === 'APP' && r.status === 'REJECTED');
      const asmRejectedFinal = list.some((r) => isAsmRejected(r));
      out.set(id, {
        recceToDo: (list.length === 0 || hasRejectedRecce) && !asmRejectedFinal,
        hasRejectedRecce,
        asmRejectedFinal,
        readyToInstall: list.some(
          (r) => r.submittedById === user.sub && r.status === 'APPROVED' && r.hoReviewStatus === 'APPROVED' && !r.installation,
        ),
        stage: siteNearbyStage(list),
      });
    }
    return out;
  }

  /** The list's per-row flags: `hasRejectedRecce` (pendingRecce join) + D6 `asmRejectedFinal`. */
  private async decorateListRows<R extends { id: string }>(user: JwtPayload, rows: R[]) {
    // D6: which of these outlets have their APP flow CLOSED by an ASM rejection — ONE batched query (no
    // N+1), tenant-pinned; the ids come from the already-scoped rows (vendor/ASM pin held).
    const closed = await closedSiteIds(this.prisma, tenantScope(user), rows.map((r) => r.id));
    return rows.map((r) => {
      const rel = (r as { recces?: unknown[] }).recces;
      const hasRejectedRecce = Array.isArray(rel) && rel.length > 0;
      // Strip the relation used only to derive the flag; return a clean Site row + the flags.
      const { recces: _recces, ...site } = r as R & { recces?: unknown[] };
      void _recces;
      // asmRejectedFinal (SITE semantics): the APP flow at this outlet is closed by an ASM rejection —
      // the card shows "App recce rejected by ASM (final)" (no app recce action; manual still possible).
      return { ...site, hasRejectedRecce, asmRejectedFinal: closed.has(r.id) };
    });
  }

  /**
   * The full list `where` — the caller's scope ({@link scopedWhere}) AND every query filter — or
   * `null` = FAIL-CLOSED. Shared by the paged list and the nearby query so they can never diverge.
   */
  private listWhere(user: JwtPayload, q: ListSitesDto): Prisma.SiteWhereInput | null {
    const scope = this.scopedWhere(user);
    if (scope === null) return null;

    const where: Prisma.SiteWhereInput = { ...scope };
    if (q.name) where.name = { contains: q.name, mode: 'insensitive' };
    if (q.code) where.code = { contains: q.code, mode: 'insensitive' };
    if (q.town) where.town = { contains: q.town, mode: 'insensitive' };
    // RS code + Beat are EXACT case-insensitive matches (the field app picks one value from
    // a dependent drop-down, not a substring). The field app is the only consumer passing
    // these; the admin list does not filter on rsCode, so no substring behaviour is lost.
    if (q.rsCode) where.rsCode = { equals: q.rsCode, mode: 'insensitive' };
    // Beat: a non-empty `beatNames` multi-select wins — matched CASE-INSENSITIVELY (an OR of
    // insensitive equals, AND-ed with the other top-level scalar pins). Bulk-uploaded beat data can
    // carry mixed casing ("MG Road" vs "mg road"); an exact `{ in }` would silently hide pending
    // recces under the other casing, so we mirror the legacy single-beat insensitive match.
    // Otherwise the legacy single `beatName` keeps its insensitive match (back-compat). Else: none.
    if (Array.isArray(q.beatNames) && q.beatNames.length > 0) {
      where.OR = q.beatNames.map((b) => ({ beatName: { equals: b, mode: 'insensitive' } }));
    } else if (q.beatName) {
      where.beatName = { equals: q.beatName, mode: 'insensitive' };
    }
    // Visibility by status: a DEACTIVATED (INACTIVE) outlet is ADMIN-ONLY. Field / ASM / vendor-HO
    // roles are hard-pinned to ACTIVE outlets — a `status` filter they pass is ignored, so a
    // deactivated outlet can never surface in the field list, the nearby map, or the recce picker.
    // Admins may filter by status (validated to a SiteStatus by the DTO) and see all by default.
    const isAdmin = user.role === 'CLIENT_ADMIN' || user.role === 'GIFSY_ADMIN';
    if (isAdmin) {
      if (q.status) where.status = q.status;
    } else {
      where.status = SiteStatus.ACTIVE;
    }
    // Apply the vendorId filter only when the caller is NOT already vendor-pinned —
    // otherwise it could override the security pin and leak a sibling vendor's fleet.
    if (q.vendorId && !this.isVendorRole(user)) where.vendorId = q.vendorId;
    // "Recce to do": outlets that still owe a recce. An outlet qualifies if it has NO recce at
    // all, OR its APP recce was REJECTED — a rejected recce is re-captured from this list (the
    // field "Recce to do" screen), not the Installation screen. Composed as an OR AND-ed onto the
    // scope. CRITICAL: a multi-beat `beatNames` filter above may already have set `where.OR`;
    // overwriting it would silently drop the beat filter. So both OR groups are pushed into
    // `where.AND` as their own `{ OR: [...] }` entries (AND-ed together), preserving the beat +
    // name + scope filters. Applied to both findMany and count.
    if (q.pendingRecce) {
      const pendingRecceOr: Prisma.SiteWhereInput[] = [
        { recces: { none: {} } },
        { recces: { some: { recceMode: 'APP', status: 'REJECTED' } } },
      ];
      const andClauses: Prisma.SiteWhereInput[] = Array.isArray(where.AND)
        ? [...where.AND]
        : where.AND
          ? [where.AND]
          : [];
      // Move an existing beat-OR into AND so the pendingRecce-OR below can't clobber it.
      if (where.OR) {
        andClauses.push({ OR: where.OR as Prisma.SiteWhereInput[] });
        delete where.OR;
      }
      andClauses.push({ OR: pendingRecceOr });
      // D6: an outlet whose APP flow is CLOSED by an ASM rejection (it carries an ASM-rejected recce —
      // the shared common/asm-rejected marker) owes no app recce, so it is NOT "recce to do" (manual
      // recces there remain possible from the manual flow). Applied to both findMany AND count, so the
      // field "N to do" total excludes it too.
      andClauses.push({ NOT: { recces: { some: { ...ASM_REJECTED_WHERE } } } });
      where.AND = andClauses;
    }
    return where;
  }

  // ── Filter drop-down options (RS code → Beat, scoped like list) ─────────────────
  /**
   * Distinct, sorted RS codes — each WITH a representative RS name — among the caller's SCOPED
   * sites, the source for the field app's RS-code drop-down (which now shows code + name).
   * Scoped identically to {@link list} (vendor pin for a vendor role, tenant pin, ACTIVE-only
   * for non-admins) and FAILS CLOSED for a vendor with no scope (empty array, NO query).
   * Rows whose rsCode is null/empty/whitespace are dropped. `distinct: ['rsCode']` keeps ONE
   * row per code, so a code that appears with multiple names in dirty data contributes a single
   * accepted representative name. The orderBy must START with the distinct column.
   */
  async rsCodeOptions(
    user: JwtPayload,
  ): Promise<{ rsCodes: Array<{ code: string; name: string | null }> }> {
    const scope = this.scopedWhere(user);
    if (scope === null) return { rsCodes: [] }; // fail-closed: no scope → no query
    const where: Prisma.SiteWhereInput = { ...scope };
    const isAdmin = user.role === 'CLIENT_ADMIN' || user.role === 'GIFSY_ADMIN';
    if (!isAdmin) where.status = SiteStatus.ACTIVE;

    const rows = await this.prisma.site.findMany({
      where,
      distinct: ['rsCode'],
      select: { rsCode: true, rsName: true },
      orderBy: [{ rsCode: 'asc' }],
    });
    const rsCodes = rows
      .filter((r): r is { rsCode: string; rsName: string | null } =>
        !!r.rsCode && r.rsCode.trim() !== '')
      .map((r) => ({ code: r.rsCode, name: r.rsName ?? null }))
      .sort((a, b) => a.code.localeCompare(b.code));
    return { rsCodes };
  }

  /**
   * Distinct, sorted Beat names among the caller's SCOPED sites whose `rsCode` EXACT-equals
   * the required `rsCode` query param (case-insensitive) — the dependent Beat drop-down.
   * Same scoping + fail-closed behaviour as {@link rsCodeOptions}; a missing rsCode is a 400.
   */
  async beatOptions(user: JwtPayload, rsCode?: string): Promise<{ beats: string[] }> {
    const code = (rsCode ?? '').trim();
    if (!code) throw new BadRequestException('rsCode query parameter is required.');
    const scope = this.scopedWhere(user);
    if (scope === null) return { beats: [] }; // fail-closed: no scope → no query
    const where: Prisma.SiteWhereInput = { ...scope };
    const isAdmin = user.role === 'CLIENT_ADMIN' || user.role === 'GIFSY_ADMIN';
    if (!isAdmin) where.status = SiteStatus.ACTIVE;
    where.rsCode = { equals: code, mode: 'insensitive' };

    const rows = await this.prisma.site.findMany({
      where,
      distinct: ['beatName'],
      select: { beatName: true },
    });
    // The DB `distinct` is case-sensitive, so "MG Road" and "mg road" would both appear. Collapse
    // them case/whitespace-insensitively to ONE representative chip (the field matches beats
    // insensitively too), so a rep can't miss outlets stored under a different casing.
    const seen = new Set<string>();
    const beats = rows
      .map((r) => r.beatName)
      .filter((v): v is string => !!v && v.trim() !== '')
      .filter((v) => {
        const key = v.trim().toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.localeCompare(b));
    return { beats };
  }

  // ── Get one (scoped) ───────────────────────────────────────────────────────────
  /**
   * GET /sites/:id — the scoped outlet + `asmRejectedFinal` (D6: APP flow closed by an ASM rejection). The
   * closed check runs only AFTER the scoped read succeeds, so an out-of-scope id is a plain 404.
   */
  async get(user: JwtPayload, id: string) {
    const site = await this.loadScoped(user, id);
    const asmRejectedFinal = await isSiteClosedByAsm(this.prisma, site.clientId, site.id);
    return { ...site, asmRejectedFinal };
  }

  /** The raw scoped outlet (404 out of scope / fail-closed) — the write paths' loader. */
  private async loadScoped(user: JwtPayload, id: string) {
    const scope = this.scopedWhere(user);
    if (scope === null) throw new NotFoundException('Outlet not found');
    const site = await this.prisma.site.findFirst({ where: { ...scope, id } });
    if (!site) throw new NotFoundException('Outlet not found');
    return site;
  }

  // ── Outlet-ID lookup (warn-and-prefill for the Manual Recce UX) ─────────────────
  /**
   * Resolve an exact Outlet ID (Site.code) within the caller's SCOPE for the Manual Recce
   * warn-and-prefill UX (D6). A VENDOR_FIELD is vendor-pinned (only their own fleet's outlets —
   * never leaking a sibling vendor's outlet name/address/phone); an admin (CLIENT_ADMIN /
   * GIFSY_ADMIN) sees the whole tenant master. Fails closed (`exists:false`) for a vendor with no
   * scope. CASE-INSENSITIVE, trimmed match (common/outlet-code), mirroring the (clientId,
   * lower(code)) unique the attach/create paths key on — so a lookup "exists" iff a submit would
   * attach to that same outlet.
   */
  async lookup(user: JwtPayload, outletId?: string): Promise<{
    exists: boolean;
    site?: {
      id: string; code: string; name: string; address: string | null; phone: string | null;
      pincode: string | null; beatName: string | null; rsName: string | null; gsbAllowed: boolean;
      /** D6: the APP flow at this outlet is closed by an ASM rejection (manual recces still allowed). */
      asmRejectedFinal: boolean;
    };
  }> {
    const code = normalizeOutletCode(outletId);
    if (!code) throw new BadRequestException('outletId query parameter is required.');
    const scope = this.scopedWhere(user);
    if (scope === null) return { exists: false }; // fail-closed: a vendor with no scope sees nothing
    // Exact functional match on lower("code") (index-backed, tenant-pinned when the scope is), then
    // the caller's UNCHANGED scope (tenant / vendor / ASM / ACTIVE) AND-ed on by id.
    const ids = (await findSitesByOutletCodes(this.prisma, [code], tenantScope(user)))
      .map((r) => r.id);
    if (ids.length === 0) return { exists: false };
    const site = await this.prisma.site.findFirst({
      where: { ...scope, id: { in: ids } },
      select: {
        id: true, clientId: true, code: true, name: true, address: true, phone: true,
        pincode: true, beatName: true, rsName: true, gsbAllowed: true,
      },
    });
    if (!site) return { exists: false };
    // Checked only for a site already resolved within the caller's scope (no existence leak), on the
    // site's OWN tenant (an un-assumed operator's token clientId is not the outlet's tenant).
    const { clientId: siteClientId, ...publicSite } = site;
    const asmRejectedFinal = await isSiteClosedByAsm(this.prisma, siteClientId, site.id);
    return { exists: true, site: { ...publicSite, asmRejectedFinal } };
  }

  // ── Create ─────────────────────────────────────────────────────────────────────
  async create(user: JwtPayload, dto: CreateSiteDto) {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    if (platformWide(user)) {
      throw new BadRequestException('Assume a tenant before creating tenant data.');
    }
    const clientId = user.clientId;
    // Outlet ID: stored trimmed (casing kept as entered); unique per tenant case-insensitively.
    const code = normalizeOutletCode(dto.code);
    if (!code) throw new BadRequestException('Outlet ID (code) is required.');
    // The provisional `MAN-` prefix is system-reserved (any case / padding).
    if (isReservedOutletCode(code)) throw new BadRequestException(RESERVED_PREFIX_MESSAGE);
    await this.assertRefsInTenant(clientId, dto.vendorId, dto.asmUserId);
    await this.assertOutletCodeFree(clientId, code);

    let site;
    try {
      site = await this.prisma.site.create({
        data: {
          clientId,
          code,
          name: dto.name,
          phone: blankToNull(dto.phone),
          lat: dto.lat ?? null,
          lng: dto.lng ?? null,
          region: blankToNull(dto.region),
          state: blankToNull(dto.state),
          cluster: blankToNull(dto.cluster),
          town: blankToNull(dto.town),
          rsCode: dto.rsCode ?? null,
          rsName: blankToNull(dto.rsName),
          asmIdCode: blankToNull(dto.asmIdCode),
          beatName: dto.beatName ?? null,
          channel: blankToNull(dto.channel),
          address: blankToNull(dto.address),
          pincode: blankToNull(dto.pincode),
          vendorId: dto.vendorId ?? null,
          asmUserId: dto.asmUserId ?? null,
          gsbAllowed: dto.gsbAllowed ?? false,
          status: (dto.status as SiteStatus) ?? SiteStatus.ACTIVE,
        },
      });
    } catch (e) {
      throw mapOutletCodeUniqueError(e);
    }

    await this.writeAudit(user, 'CREATE', site.id, null, this.snapshot(site));
    return site;
  }

  // ── Update (scoped) ──────────────────────────────────────────────────────────
  async update(user: JwtPayload, id: string, dto: UpdateSiteDto) {
    const existing = await this.loadScoped(user, id); // enforces scope → 404 if out of scope
    await this.assertRefsInTenant(existing.clientId, dto.vendorId, dto.asmUserId);

    const data: Prisma.SiteUpdateInput = {};
    if (dto.code !== undefined) {
      // Re-assigned Outlet ID: trimmed, and must not case-insensitively equal ANOTHER outlet's code
      // in the tenant (a case-only change of the outlet's OWN code is fine — self excluded).
      const code = normalizeOutletCode(dto.code);
      if (!code) throw new BadRequestException('Outlet ID (code) cannot be blank.');
      // Reserved `MAN-` prefix (any case / padding) — except re-sending a provisional outlet's OWN
      // code BYTE-IDENTICAL (an edit-form round-trip), which assigns nothing new. A case-variant
      // (`MAN-x` → `man-x`) is refused: it would silently stop being provisional.
      if (isReservedOutletCode(code) && code !== existing.code) {
        throw new BadRequestException(RESERVED_PREFIX_MESSAGE);
      }
      await this.assertOutletCodeFree(existing.clientId, code, existing.id);
      data.code = code;
    }
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.phone !== undefined) data.phone = blankToNull(dto.phone);
    if (dto.lat !== undefined) data.lat = dto.lat;
    if (dto.lng !== undefined) data.lng = dto.lng;
    if (dto.region !== undefined) data.region = blankToNull(dto.region);
    if (dto.state !== undefined) data.state = blankToNull(dto.state);
    if (dto.cluster !== undefined) data.cluster = blankToNull(dto.cluster);
    if (dto.town !== undefined) data.town = blankToNull(dto.town);
    if (dto.rsCode !== undefined) data.rsCode = dto.rsCode;
    if (dto.rsName !== undefined) data.rsName = blankToNull(dto.rsName);
    if (dto.asmIdCode !== undefined) data.asmIdCode = blankToNull(dto.asmIdCode);
    if (dto.beatName !== undefined) data.beatName = dto.beatName;
    if (dto.channel !== undefined) data.channel = blankToNull(dto.channel);
    if (dto.address !== undefined) data.address = blankToNull(dto.address);
    if (dto.pincode !== undefined) data.pincode = blankToNull(dto.pincode);
    if (dto.gsbAllowed !== undefined) data.gsbAllowed = dto.gsbAllowed;
    if (dto.vendorId !== undefined) {
      data.vendor = dto.vendorId ? { connect: { id: dto.vendorId } } : { disconnect: true };
    }
    if (dto.asmUserId !== undefined) {
      data.asm = dto.asmUserId ? { connect: { id: dto.asmUserId } } : { disconnect: true };
    }
    if (dto.status !== undefined) data.status = dto.status as SiteStatus;

    let updated;
    try {
      updated = await this.prisma.site.update({ where: { id }, data });
    } catch (e) {
      throw mapOutletCodeUniqueError(e);
    }

    await this.writeAudit(user, 'UPDATE', id, this.snapshot(existing), this.snapshot(updated));
    return updated;
  }

  // ── Deactivate (scoped soft-delete) ──────────────────────────────────────────
  async deactivate(user: JwtPayload, id: string) {
    const existing = await this.loadScoped(user, id); // enforces scope
    return this.performDeactivate(user, existing);
  }

  /**
   * The single-record soft-delete: flip status → INACTIVE and write the `DEACTIVATE` audit entry
   * (action UPDATE, old/new snapshot, metadata { clientId, event: 'DEACTIVATE' }). The bulk-deactivate
   * JOB (bulk-jobs/site-bulk.engine.ts) does the SAME two writes set-based — keep them in lock-step.
   * Callers are responsible for scoping (resolving `existing` within the caller's tenant/scope).
   */
  private async performDeactivate(user: JwtPayload, existing: Site) {
    const updated = await this.prisma.site.update({
      where: { id: existing.id },
      data: { status: SiteStatus.INACTIVE },
    });
    await this.writeAudit(
      user, 'UPDATE', existing.id, this.snapshot(existing), this.snapshot(updated),
      { event: 'DEACTIVATE' },
    );
    return updated;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────
  /** A blank single-sheet .xlsx (header row only) — the sites bulk-upload download template. */
  buildUploadTemplate(): Buffer {
    const headers = [...SITE_UPLOAD_HEADERS];
    const ws = aoaToSheetSafe([headers]);
    ws['!cols'] = headers.map((h) => ({ wch: h.length + 8 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /** A blank single-sheet .xlsx (header row only) — the bulk-deactivate download template. */
  buildDeactivateTemplate(): Buffer {
    const headers = [...SITE_DEACTIVATE_HEADERS];
    const ws = aoaToSheetSafe([headers]);
    ws['!cols'] = headers.map((h) => ({ wch: h.length + 8 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /** Assert a referenced vendor / ASM belongs to the same tenant (and ASM is an ASM). */
  private async assertRefsInTenant(
    clientId: string,
    vendorId?: string,
    asmUserId?: string,
  ): Promise<void> {
    if (vendorId) {
      const vendor = await this.prisma.vendor.findFirst({
        where: { id: vendorId, clientId }, select: { id: true },
      });
      if (!vendor) throw new BadRequestException('vendorId is not a vendor in this tenant');
    }
    if (asmUserId) {
      const asm = await this.prisma.user.findFirst({
        where: { id: asmUserId, clientId }, select: { id: true, role: true },
      });
      if (!asm) throw new BadRequestException('asmUserId is not a user in this tenant');
      if (asm.role !== 'ASM') throw new BadRequestException('asmUserId must reference an ASM user');
    }
  }

  /**
   * 409 if ANOTHER outlet in the tenant already holds this Outlet ID case-insensitively (`k1` vs
   * `K1`). The pre-check gives a clean answer; the DB (clientId, lower(code)) unique closes the race
   * (its P2002 is mapped to the same 409 by {@link mapOutletCodeUniqueError}).
   */
  private async assertOutletCodeFree(clientId: string, code: string, excludeId?: string): Promise<void> {
    // Exact functional match on lower("code") within the tenant (index-backed); self excluded.
    const clash = (await findSitesByOutletCodes(this.prisma, [code], clientId))
      .some((r) => r.id !== excludeId);
    if (clash) throw new ConflictException(OUTLET_CODE_TAKEN_MESSAGE);
  }

  /** Plain (Decimal-free) snapshot for the audit trail — shared with the bulk-deactivate job. */
  private snapshot(site: SiteSnapshotSource): Prisma.InputJsonValue {
    return siteAuditSnapshot(site);
  }

  /** Append-only audit write (chassis AuditLog pattern). */
  private writeAudit(
    user: JwtPayload,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    entityId: string,
    oldValues: Prisma.InputJsonValue | null,
    newValues: Prisma.InputJsonValue | null,
    extraMeta?: Record<string, unknown>,
  ) {
    return this.prisma.auditLog.create({
      data: {
        action,
        entityType: 'SITE',
        entityId,
        actorId: user.sub,
        oldValues: oldValues ?? Prisma.JsonNull,
        newValues: newValues ?? Prisma.JsonNull,
        metadata: { clientId: user.clientId, ...(extraMeta ?? {}) },
      },
    });
  }
}
