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
import { ListSitesDto } from './dto/list-sites.dto';
import { ASM_REJECTED_WHERE, closedSiteIds, isSiteClosedByAsm } from '../common/asm-rejected';
import {
  OUTLET_CODE_TAKEN_MESSAGE, findSitesByOutletCodes, mapOutletCodeUniqueError, normalizeOutletCode,
} from '../common/outlet-code';
import { isReservedOutletCode, RESERVED_PREFIX_MESSAGE } from '../common/provisional-code';
import { SITE_UPLOAD_HEADERS, SITE_DEACTIVATE_HEADERS } from './sites.constants';
import { siteAuditSnapshot, type SiteSnapshotSource } from './site-snapshot';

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
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const skip = (page - 1) * limit;

    const scope = this.scopedWhere(user);
    // Fail-closed: a vendor role with no vendor scope reads NOTHING (no query issued).
    if (scope === null) return { sites: [], total: 0, page, limit };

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
    // D6: which of this page's outlets have their APP flow CLOSED by an ASM rejection — ONE batched query for the
    // page (no N+1), tenant-pinned; the ids come from the already-scoped rows (vendor/ASM pin held).
    const closed = await closedSiteIds(this.prisma, tenantScope(user), rows.map((r) => r.id));
    const sites = rows.map((r) => {
      const rel = (r as { recces?: unknown[] }).recces;
      const hasRejectedRecce = Array.isArray(rel) && rel.length > 0;
      // Strip the relation used only to derive the flag; return a clean Site row + the flags.
      const { recces: _recces, ...site } = r as typeof r & { recces?: unknown[] };
      void _recces;
      // asmRejectedFinal (SITE semantics): the APP flow at this outlet is closed by an ASM rejection —
      // the card shows "App recce rejected by ASM (final)" (no app recce action; manual still possible).
      return { ...site, hasRejectedRecce, asmRejectedFinal: closed.has(r.id) };
    });
    return { sites, total, page, limit };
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
      pincode: string | null; rsName: string | null; gsbAllowed: boolean;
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
        pincode: true, rsName: true, gsbAllowed: true,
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
          phone: dto.phone ?? null,
          lat: dto.lat ?? null,
          lng: dto.lng ?? null,
          region: dto.region ?? null,
          state: dto.state ?? null,
          cluster: dto.cluster ?? null,
          town: dto.town ?? null,
          rsCode: dto.rsCode ?? null,
          rsName: dto.rsName ?? null,
          asmIdCode: dto.asmIdCode ?? null,
          beatName: dto.beatName ?? null,
          channel: dto.channel ?? null,
          address: dto.address ?? null,
          pincode: dto.pincode ?? null,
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
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.lat !== undefined) data.lat = dto.lat;
    if (dto.lng !== undefined) data.lng = dto.lng;
    if (dto.region !== undefined) data.region = dto.region;
    if (dto.state !== undefined) data.state = dto.state;
    if (dto.cluster !== undefined) data.cluster = dto.cluster;
    if (dto.town !== undefined) data.town = dto.town;
    if (dto.rsCode !== undefined) data.rsCode = dto.rsCode;
    if (dto.rsName !== undefined) data.rsName = dto.rsName;
    if (dto.asmIdCode !== undefined) data.asmIdCode = dto.asmIdCode;
    if (dto.beatName !== undefined) data.beatName = dto.beatName;
    if (dto.channel !== undefined) data.channel = dto.channel;
    if (dto.address !== undefined) data.address = dto.address;
    if (dto.pincode !== undefined) data.pincode = dto.pincode;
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
