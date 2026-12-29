import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { tenantScope, platformWide } from '../common/tenant-scope';
import { normalizeIndianPhone } from '../common/phone';
import { hashPassword, normalizeEmail, MIN_PASSWORD_LENGTH } from '../common/password';
import { toActivityItem, type UserActivityItem } from './user-activity';
import { cuid } from '../common/cuid';
import { UserActivityQueryDto } from './dto/user-activity-query.dto';
import { aoaToSheetSafe } from '../common/xlsx';
import { BulkUploadResult } from '../common/bulk-result';
import { CreateUserDto, ManagedRole, MANAGED_ROLES } from './dto/create-user.dto';
import { AuditAssignmentService } from '../audit-assignment/audit-assignment.service';
import { UpdateUserDto } from './dto/update-user.dto';
import {
  USER_UPLOAD_HEADERS,
  USER_UPLOAD_REQUIRED_HEADERS,
  USER_ERROR_HEADERS,
  USER_DEACTIVATE_HEADERS,
  USER_DEACTIVATE_REQUIRED_HEADERS,
  USER_DEACTIVATE_ERROR_HEADERS,
  USER_DEACTIVATE_SUCCESS_HEADERS,
} from './users.constants';

/** A row of the bulk-deactivate rejection report — a bad / missing / unknown email + reason. */
interface UserDeactivateErrorRow {
  rowNumber: number;
  email: string;
  reason: string;
}

/** A row of the bulk-deactivate success report — email, name, and the action taken. */
interface UserDeactivateSuccessRow {
  email: string;
  name: string;
  action: 'Deactivated' | 'Already inactive';
}

/** A rejected bulk-upload row — echoes the source cells plus the reason. */
interface UserErrorRow {
  rowNumber: number;
  email: string;
  name: string;
  role: string;
  phone: string;
  vendor_code: string;
  promoter_code: string;
  asm_id: string;
  require_password_change: string;
  error_remarks: string;
}

/**
 * Bulk-upload `require_password_change` cell → true / false, or `'invalid'`. Blank (or column absent)
 * = true (the default: an admin-set password must be changed at first sign-in). Owner decision 7.
 */
export function parseRequirePasswordChange(raw: string): boolean | 'invalid' {
  const v = raw.trim().toLowerCase();
  if (v === '' || v === 'yes' || v === 'y' || v === 'true' || v === '1') return true;
  if (v === 'no' || v === 'n' || v === 'false' || v === '0') return false;
  return 'invalid';
}

/**
 * Interactive-transaction limits for a user write that may also re-share pending audit work (a
 * rebalance can move a few hundred installations, one guarded UPDATE + log row each).
 */
const USER_WRITE_TX = { maxWait: 10_000, timeout: 60_000 } as const;

/** F2: hard cap on data rows per bulk upload — bounds per-request work on an untrusted file. */
const MAX_USER_UPLOAD_ROWS = 5000;

const VENDOR_ROLES: ReadonlySet<string> = new Set(['VENDOR_FIELD', 'VENDOR_HO']);
const isVendorRole = (role: string) => VENDOR_ROLES.has(role);

/** 400 when an admin sends `password` while editing their OWN account (final audit 2026-12-29). */
export const OWN_PASSWORD_VIA_CHANGE_PASSWORD = 'Use Change password to change your own password.';

/** JSON-safe snapshot for AuditLog (Dates → ISO strings; strips undefined). */
const toJson = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

/** Never leak the session kill-switch / internal columns to an admin client. */
const PUBLIC_SELECT = {
  id: true,
  clientId: true,
  email: true,
  phone: true,
  name: true,
  role: true,
  vendorId: true,
  promoterCode: true,
  asmIdCode: true,
  isActive: true,
  // Read-only to the admin UI ("Must change password" badge); set only by the password flows.
  mustChangePassword: true,
  // Read-only to the admin UI ("No email reset" pill) — owner decision 8.
  emailResetAllowed: true,
  createdAt: true,
  updatedAt: true,
  // NOTE: passwordHash / lockout fields are deliberately NEVER selected into the admin payload.
} satisfies Prisma.UserSelect;

/**
 * Admin management of all human logins (CLIENT_ADMIN / ASM / AUDITOR / AUDITOR_ADMIN / VENDOR_HO /
 * VENDOR_FIELD).
 *
 * Invariants enforced HERE (so create AND update share them — not just DTO shape):
 *  - a VENDOR_FIELD / VENDOR_HO user MUST be tied to a vendorId that exists in the same tenant;
 *  - a non-vendor role MUST NOT carry a vendorId;
 *  - (clientId, phone) is unique → a duplicate is a friendly 409.
 *
 * Tenancy: writes pin clientId to the caller; reads + by-id lookups scope by tenantScope(user)
 * (un-assumed GIFSY_ADMIN = platform-wide). Deactivate flips isActive=false AND immediately
 * evicts every live session via AuthService.invalidateAllSessions (re-audit-required eviction).
 * Every mutation appends an AuditLog row.
 */
/** The activity feed reads at most this many newest audit rows per request. */
export const ACTIVITY_SCAN_CAP = 20_000;

/**
 * A `from` / `to` filter (`YYYY-MM-DD`, an IST calendar day) → a Date: start 00:00 / end 23:59:59.999
 * IST. Anything else (the DTO already refuses it) → undefined.
 */
export function activityBound(v: string | undefined, edge: 'start' | 'end'): Date | undefined {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}+05:30`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly assignment: AuditAssignmentService,
  ) {}

  /**
   * Multi-auditor split (MULTI-AUDITOR-PLAN §4.2 / §4.3), run INSIDE the user write's transaction:
   * a user who BECOMES an active AUDITOR (created, re-activated, role changed in) triggers a rebalance;
   * an active AUDITOR who STOPS being one (deactivated, role changed away) has their pending work dealt
   * to the remaining auditors. Anything else (incl. AUDITOR_ADMIN, which never holds audit work) is a no-op.
   */
  private async syncAuditorWork(
    tx: Prisma.TransactionClient,
    actor: JwtPayload,
    clientId: string,
    userId: string,
    before: { role: string; isActive: boolean } | null,
    after: { role: string; isActive: boolean },
  ): Promise<void> {
    const was = !!before && before.role === 'AUDITOR' && before.isActive;
    const is = after.role === 'AUDITOR' && after.isActive;
    if (!was && is) await this.assignment.rebalance(tx, clientId, actor.sub);
    else if (was && !is) await this.assignment.auditorLeft(tx, clientId, userId, actor.sub);
  }

  /**
   * Lock-then-read for an EXISTING user write (multi-auditor findings 2 + 5), first thing in the tx:
   *  - when the user is (per the pre-read) or will become an AUDITOR, take the tenant assignment lock
   *    BEFORE touching the user row — the engine always locks first and then reads/updates rows, so
   *    the same order here rules out an advisory-lock ↔ row-lock deadlock;
   *  - then re-read role / isActive INSIDE the tx (the pre-read is outside it and may be stale); if the
   *    fresh row turns out to be an AUDITOR and we had not locked yet, lock now (still before any row
   *    write) and read again. The fresh state is the `before` for {@link syncAuditorWork}.
   */
  private async lockAndReadAuditorState(
    tx: Prisma.TransactionClient,
    clientId: string,
    userId: string,
    mayBeAuditor: boolean,
  ): Promise<{ role: string; isActive: boolean }> {
    const read = () =>
      tx.user.findFirst({ where: { id: userId, clientId }, select: { role: true, isActive: true } });
    let locked = false;
    if (mayBeAuditor) {
      await this.assignment.lockTenant(tx, clientId);
      locked = true;
    }
    let fresh = await read();
    if (!locked && fresh?.role === 'AUDITOR') {
      await this.assignment.lockTenant(tx, clientId);
      fresh = await read();
    }
    if (!fresh) throw new NotFoundException('User not found');
    return fresh;
  }

  /**
   * `SELECT … FOR UPDATE` on the user row — taken AFTER any tenant assignment lock and BEFORE any
   * reset-token write (the order forgot / reset / change-password share), so the kill-switch stamp taken
   * right after it is later than every transaction this one waited for.
   */
  private async lockUserRow(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
  }

  // ── Reads ──────────────────────────────────────────────────────────────────────

  async list(user: JwtPayload) {
    const scope = tenantScope(user);
    return this.prisma.user.findMany({
      where: {
        ...(scope ? { clientId: scope } : {}),
        // This admin surface manages tenant logins only — the platform operator is not listed.
        role: { not: 'GIFSY_ADMIN' },
      },
      select: PUBLIC_SELECT,
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });
  }

  async get(user: JwtPayload, id: string) {
    return this.findScopedOrThrow(user, id);
  }

  /**
   * GET /users/activity — the user-account activity feed (plan §6b): user created, role / vendor
   * changed, password reset, activated / deactivated, details changed, bulk upload / deactivate, and
   * "logged out of all devices", newest first, from the central AuditLog (derived in
   * {@link toActivityItem}; never a password value or hash). Tenant-scoped like {@link list}: an
   * un-assumed GIFSY_ADMIN reads platform-wide. Rows are matched in the DB by tenant, date, actor and
   * target; the action filter + paging run over the derived items (user-account events are low-volume;
   * the scan is capped at {@link ACTIVITY_SCAN_CAP} newest rows — `truncated` says so).
   */
  async activity(user: JwtPayload, q: UserActivityQueryDto): Promise<{
    items: UserActivityItem[];
    total: number;
    page: number;
    limit: number;
    truncated: boolean;
  }> {
    const page = Math.max(1, q.page ?? 1);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const scope = tenantScope(user);
    const and: Prisma.AuditLogWhereInput[] = [
      {
        OR: [
          { entityType: 'USER', action: { in: ['CREATE', 'UPDATE', 'DELETE', 'IMPORT'] } },
          { entityType: 'SESSION', action: 'LOGOUT', metadata: { path: ['event'], equals: 'logout_all_sessions' } },
        ],
      },
    ];
    if (scope) {
      // USER rows carry metadata.clientId; logout-all rows written before 2026-12-05 don't, so those
      // are matched by the user being in this tenant.
      const tenantUserIds = (await this.prisma.user.findMany({ where: { clientId: scope }, select: { id: true } })).map((u) => u.id);
      and.push({
        OR: [
          { metadata: { path: ['clientId'], equals: scope } },
          { entityType: 'SESSION', entityId: { in: tenantUserIds } },
        ],
      });
    }
    const from = activityBound(q.from, 'start');
    const to = activityBound(q.to, 'end');
    if (from || to) and.push({ createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
    if (q.actorId) and.push({ actorId: q.actorId });
    if (q.targetUserId) and.push({ entityId: q.targetUserId, entityType: { in: ['USER', 'SESSION'] }, action: { not: 'IMPORT' } });

    const rows = await this.prisma.auditLog.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: ACTIVITY_SCAN_CAP + 1,
      select: { id: true, action: true, entityType: true, entityId: true, actorId: true, oldValues: true, newValues: true, metadata: true, createdAt: true },
    });
    const truncated = rows.length > ACTIVITY_SCAN_CAP;
    const scanned = rows.slice(0, ACTIVITY_SCAN_CAP);

    // Resolve the people + vendors the rows mention (scope-pinned: a tenant admin only resolves names
    // within its tenant — GIFSY operators acting inside it appear by their own record).
    const personIds = new Set<string>();
    const vendorIds = new Set<string>();
    for (const r of scanned) {
      if (r.actorId) personIds.add(r.actorId);
      if (r.action !== 'IMPORT') personIds.add(r.entityId);
      for (const v of [r.oldValues, r.newValues]) {
        const vid = v && typeof v === 'object' ? (v as { vendorId?: unknown }).vendorId : undefined;
        if (typeof vid === 'string') vendorIds.add(vid);
      }
    }
    const [people, vendors] = await Promise.all([
      personIds.size
        ? this.prisma.user.findMany({
            where: { id: { in: [...personIds] }, ...(scope ? { OR: [{ clientId: scope }, { role: 'GIFSY_ADMIN' }] } : {}) },
            select: { id: true, name: true, role: true, email: true },
          })
        : Promise.resolve([] as { id: string; name: string; role: string; email: string | null }[]),
      vendorIds.size
        ? this.prisma.vendor.findMany({
            where: { id: { in: [...vendorIds] }, ...(scope ? { clientId: scope } : {}) },
            select: { id: true, code: true, name: true },
          })
        : Promise.resolve([] as { id: string; code: string; name: string }[]),
    ]);
    const peopleById = new Map(people.map((p) => [p.id, p]));
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const vendorLabel = (id: string | null) => {
      if (!id) return null;
      const v = vendorById.get(id);
      return v ? `${v.code} — ${v.name}` : '(unknown vendor)';
    };

    const items = scanned
      .map((r) => toActivityItem(r, peopleById, vendorLabel))
      .filter((i): i is UserActivityItem => i !== null)
      .filter((i) => !q.action || i.actions.includes(q.action));
    return { items: items.slice((page - 1) * limit, page * limit), total: items.length, page, limit, truncated };
  }

  // ── Writes ─────────────────────────────────────────────────────────────────────

  async create(user: JwtPayload, dto: CreateUserDto) {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    this.assertTenantContext(user);
    const clientId = user.clientId; // writes pin to the caller's tenant
    // Email is the login id (unique per tenant); canonicalised to lowercase/trimmed. Phone is now
    // an OPTIONAL contact (E.164-canonical when given). Password is optional at create — a user
    // with no passwordHash cannot log in until an admin sets one.
    const email = normalizeEmail(dto.email);
    const phone = dto.phone ? normalizeIndianPhone(dto.phone) : null;
    const promoterCode = this.cleanPromoterCode(dto.promoterCode);
    await this.assertVendorLinkage(clientId, dto.role, dto.vendorId ?? null);
    const passwordHash = dto.password ? await hashPassword(dto.password) : null;
    // Owner decision 7: the admin may switch the forced first-sign-in change off (default on).
    const mustChange = !!passwordHash && dto.requirePasswordChange !== false;

    try {
      // One transaction: the user row, its activity row, and (a new active AUDITOR) the rebalance of
      // pending audit work — all commit together or not at all.
      return await this.prisma.$transaction(async (tx) => {
        // Deadlock rule (multi-auditor finding 2): a new AUDITOR's tenant lock is taken BEFORE the row.
        if (dto.role === 'AUDITOR') await this.assignment.lockTenant(tx, clientId);
        const created = await tx.user.create({
          data: {
            clientId,
            email,
            phone,
            name: dto.name,
            role: dto.role,
            vendorId: dto.vendorId ?? null,
            promoterCode,
            asmIdCode: dto.asmIdCode ?? null,
            // An admin-set password must be changed by the user at first sign-in (FORGOT-PASSWORD-PLAN)
            // — unless the admin switched that off for this user (requirePasswordChange: false). Owner
            // decision 8: a password the admin hands out (no change required) also means NO reset email.
            ...(passwordHash ? { passwordHash, mustChangePassword: mustChange, emailResetAllowed: mustChange } : {}),
          },
          select: PUBLIC_SELECT,
        });
        // `passwordSet` only says WHETHER a password was set — never a value or hash (activity log);
        // `passwordChangeRequired` (only with a password) says whether a first-sign-in change is forced.
        await this.audit(
          user, 'CREATE', created.id, undefined, created,
          {
            passwordSet: !!passwordHash,
            ...(passwordHash ? { passwordChangeRequired: mustChange, emailResetAllowed: mustChange } : {}),
          },
          tx,
        );
        await this.syncAuditorWork(tx, user, clientId, created.id, null, created);
        return created;
      }, USER_WRITE_TX);
    } catch (e) {
      this.rethrowDuplicate(e, { phone, email, promoterCode });
    }
  }

  async update(user: JwtPayload, id: string, dto: UpdateUserDto) {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes (else its
    // unscoped findScopedOrThrow would match + mutate ANY brand's user, cross-tenant).
    this.assertTenantContext(user);
    // An admin's OWN password goes through Change password (current-password check, lockout, fresh
    // session) — never through Edit user (final audit 2026-12-29). Refused before anything else happens.
    if (id === user.sub && dto.password !== undefined) {
      throw new BadRequestException(OWN_PASSWORD_VIA_CHANGE_PASSWORD);
    }
    const existing = await this.findScopedOrThrow(user, id);

    // Effective role/vendor AFTER the patch — the invariant is checked against the RESULT.
    const nextRole: ManagedRole = (dto.role ?? existing.role) as ManagedRole;
    const nextVendorId: string | null =
      dto.vendorId === undefined ? existing.vendorId : dto.vendorId;
    await this.assertVendorLinkage(existing.clientId, nextRole, nextVendorId);

    // Canonicalise a supplied phone to E.164 (or null to clear); undefined = leave unchanged.
    const nextPhone =
      dto.phone !== undefined ? (dto.phone ? normalizeIndianPhone(dto.phone) : null) : undefined;
    // Email + password are optional on update: email re-assign (normalized), password = admin reset.
    const nextEmail = dto.email !== undefined ? normalizeEmail(dto.email) : undefined;
    const nextPasswordHash = dto.password ? await hashPassword(dto.password) : undefined;

    // F6: an update that DEACTIVATES or DEMOTES-away-from-CLIENT_ADMIN must not lock the
    // tenant out — block self-target and last-active-admin removal BEFORE mutating.
    const deactivating = dto.isActive === false && existing.isActive;
    const demotingFromAdmin =
      existing.role === 'CLIENT_ADMIN' && nextRole !== 'CLIENT_ADMIN';
    if (deactivating || demotingFromAdmin) {
      await this.assertNotTenantLockout(user, existing);
    }

    try {
      const roleOrVendorChanged =
        nextRole !== existing.role || nextVendorId !== existing.vendorId;
      const passwordChanged = nextPasswordHash !== undefined;
      const emailChanged = nextEmail !== undefined && nextEmail !== existing.email;
      const activeChanged = dto.isActive !== undefined && dto.isActive !== existing.isActive;
      const evict = deactivating || roleOrVendorChanged || passwordChanged;
      // An admin's corrective action kills every outstanding forgot-password link (security audit
      // 2026-12-29): a link mailed before the change must not undo it.
      const killResetLinks = passwordChanged || emailChanged || activeChanged || roleOrVendorChanged;
      // A password here is always for SOMEONE ELSE (an own-password edit was refused above). Owner
      // decision 7: it forces a change at next sign-in unless the admin sent requirePasswordChange: false
      // WITH the password. The field alone (no password) is ignored.
      const mustChange = passwordChanged && dto.requirePasswordChange !== false;
      // One transaction: the user write, its activity row, the multi-auditor re-share (an auditor
      // joining via role change / re-activation → rebalance; leaving via role change / deactivation →
      // their pending work is dealt to the others), the reset-link kill and the session eviction.
      const updated = await this.prisma.$transaction(async (tx) => {
        const before = await this.lockAndReadAuditorState(
          tx,
          existing.clientId,
          existing.id,
          existing.role === 'AUDITOR' || nextRole === 'AUDITOR',
        );
        // Lock the user row (after any tenant lock — the shared order), THEN take the kill-switch stamp:
        // it is later than anything a transaction we waited for (e.g. a change-password that re-issued a
        // session) committed, so that session is revoked here too (final audit 2026-12-29).
        await this.lockUserRow(tx, existing.id);
        const stamp = new Date();
        const row = await tx.user.update({
          where: { id: existing.id },
          data: {
            ...(nextPhone !== undefined ? { phone: nextPhone } : {}),
            ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            // An admin password reset also clears any brute-force lockout state, and the user must
            // choose their own password at next sign-in (mustChangePassword) — unless the admin chose
            // requirePasswordChange: false (flag written false, so an earlier forced change is lifted).
            ...(nextPasswordHash !== undefined
              ? {
                  passwordHash: nextPasswordHash, failedLoginAttempts: 0, lockedUntil: null,
                  // Owner decision 8: emailResetAllowed follows requirePasswordChange. When it turns false
                  // the outstanding links die below (a password change always kills them).
                  mustChangePassword: mustChange, emailResetAllowed: mustChange,
                }
              : {}),
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.role !== undefined ? { role: dto.role } : {}),
            ...(dto.vendorId !== undefined ? { vendorId: dto.vendorId } : {}),
            ...(dto.promoterCode !== undefined
              ? { promoterCode: this.cleanPromoterCode(dto.promoterCode) }
              : {}),
            ...(dto.asmIdCode !== undefined ? { asmIdCode: dto.asmIdCode } : {}),
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          },
          select: PUBLIC_SELECT,
        });
        // The activity log (GET /users/activity) needs to SEE a password reset — PUBLIC_SELECT never
        // carries the hash, so the before/after alone can't show it. Recorded as a flag only (no value).
        await this.audit(
          user,
          'UPDATE',
          row.id,
          existing,
          row,
          {
            passwordReset: passwordChanged,
            sessionsRevoked: evict,
            ...(passwordChanged ? { passwordChangeRequired: mustChange, emailResetAllowed: mustChange } : {}),
          },
          tx,
        );
        await this.syncAuditorWork(tx, user, existing.clientId, row.id, before, row);
        if (killResetLinks) {
          await tx.passwordResetToken.updateMany({ where: { userId: row.id, usedAt: null }, data: { usedAt: stamp } });
        }
        // Session-eviction triggers (immediate enforcement, not merely within the access-token TTL),
        // INSIDE the transaction so the change and the eviction commit together. A reactivation
        // (false→true) needs no eviction; otherwise evict when:
        //  - the update DEACTIVATES (isActive true→false), OR
        //  - the effective role OR vendorId ACTUALLY CHANGES (F4) — a demotion / vendor
        //    re-scope must bite now, so a stale token can't keep acting under the old grant.
        //  - a PASSWORD RESET — the primary response to a compromised/offboarded account, so every
        //    existing session (incl. a stolen refresh token) MUST die, not merely the credential.
        // The stamp is monotonic (never moves an existing later stamp backwards).
        if (evict) await this.authService.invalidateAllSessions(row.id, tx, stamp);
        return row;
      }, USER_WRITE_TX);
      if (evict) {
        // A session a concurrent refresh minted while the transaction was open could not see the stamp.
        await this.sweepAfterCommit(updated.id);
      }
      return updated;
    } catch (e) {
      this.rethrowDuplicate(e, {
        phone: nextPhone !== undefined ? nextPhone : existing.phone,
        email: nextEmail !== undefined ? nextEmail : existing.email,
        promoterCode: this.cleanPromoterCode(dto.promoterCode),
      });
    }
  }

  /**
   * Soft-deactivate: isActive=false AND invalidate ALL sessions so the disabled login is evicted
   * immediately (not merely within the access-token TTL). Never a hard delete.
   */
  async deactivate(user: JwtPayload, id: string) {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    this.assertTenantContext(user);
    const existing = await this.findScopedOrThrow(user, id);
    // F6: never let a caller deactivate themselves, nor strip the tenant's last active admin.
    await this.assertNotTenantLockout(user, existing);
    return this.performDeactivate(user, existing);
  }

  /**
   * The SHARED deactivation mechanism used by BOTH the single `deactivate()` and the bulk-deactivate
   * upload: flip isActive=false, audit DELETE, and IMMEDIATELY evict every live session (so a
   * disabled login is cut off at once, not merely within the access-token TTL). NOTE: in POSM
   * `(clientId, phone)` is a FULL unique, not a partial-on-active index, so deactivation does NOT
   * free the phone for reuse — phone is only an optional contact here (login is email+password).
   * Callers must have already resolved `existing` within
   * the caller's tenant AND run the self / last-admin lockout guards; this method performs no guard
   * of its own. Never inline a bare isActive update elsewhere — route through here so the eviction +
   * audit are never skipped.
   */
  private async performDeactivate(
    user: JwtPayload,
    existing: { id: string; clientId: string; role: string; isActive: boolean },
  ) {
    // One transaction: the flip, its activity row, and (an active AUDITOR leaving) dealing their
    // pending audit work to the remaining auditors (MULTI-AUDITOR-PLAN §4.3).
    let revoked = 0;
    const updated = await this.prisma.$transaction(async (tx) => {
      // Lock (an AUDITOR) BEFORE the row write, then re-read the state inside the tx (findings 2 + 5).
      const before = await this.lockAndReadAuditorState(tx, existing.clientId, existing.id, existing.role === 'AUDITOR');
      // User row lock, then the stamp (same rule as update — later than any transaction we waited for).
      await this.lockUserRow(tx, existing.id);
      const stamp = new Date();
      const row = await tx.user.update({
        where: { id: existing.id },
        data: { isActive: false },
        select: PUBLIC_SELECT,
      });
      await this.audit(user, 'DELETE', row.id, existing, row, { sessionsRevoked: true }, tx);
      await this.syncAuditorWork(tx, user, existing.clientId, row.id, before, row);
      // Outstanding forgot-password links die with the deactivation (security audit 2026-12-29).
      await tx.passwordResetToken.updateMany({ where: { userId: row.id, usedAt: null }, data: { usedAt: stamp } });
      // Eviction wiring — stamp sessionsInvalidBefore + revoke live sessions, in the SAME transaction.
      revoked = await this.authService.invalidateAllSessions(row.id, tx, stamp);
      return row;
    }, USER_WRITE_TX);
    await this.sweepAfterCommit(updated.id);
    this.logger.log(`Deactivated user ${updated.id} — ${revoked} live session(s) revoked`);
    return updated;
  }

  /**
   * After a user write that evicted sessions commits: revoke any live session a concurrent refresh minted
   * while the transaction was open (bounded by the commit instant). Best-effort — the in-transaction stamp
   * already kills such a session at its next request / refresh; this only closes the window sooner.
   * Logged on failure.
   */
  private async sweepAfterCommit(userId: string): Promise<void> {
    try {
      await this.authService.sweepSessionsAfterCommit(userId, { createdAtOrBefore: new Date() });
    } catch (e) {
      this.logger.error(`user ${userId}: post-commit session sweep failed: ${String(e)}`);
    }
  }

  // ── Bulk upload (Excel) ────────────────────────────────────────────────────────

  /**
   * Excel bulk-ingestion of logins. Mirrors the sites bulk-upload (case-insensitive headers,
   * per-row validation, base64 rejection report, 5 MB / 5000-row caps, one $transaction).
   *
   * KEY SAFETY DIFFERENCE (auth-sensitive path): this is an UPSERT by (clientId, email), but for an
   * EXISTING email it writes ONLY name / phone / promoter_code / asm_id — role, vendor, active-state
   * AND PASSWORD are NEVER changed by upload (a password cell on an existing email is ignored and counted
   * in `passwordsIgnoredForExisting`; owner decision 2026-12-29 — reset one via Edit user). That avoids
   * the mass session-eviction / last-admin lockout / account-takeover hazards the single-record update
   * guards against. New emails are created with the full role/vendor/promoter/password payload (an
   * uploaded password marks the new login mustChangePassword, unless its `require_password_change`
   * cell says no — owner decision 7; an unrecognised value rejects the row).
   */
  async bulkUpload(user: JwtPayload, file: Express.Multer.File | undefined) {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    this.assertTenantContext(user);
    if (!file) {
      throw new BadRequestException(
        'No file provided. Attach an .xlsx or .xls file with the field name "file".',
      );
    }
    const clientId = user.clientId;
    const extension = (file.originalname.split('.').pop() ?? '').toLowerCase();
    if (!['xlsx', 'xls'].includes(extension)) {
      throw new BadRequestException(
        'Invalid file type. Please upload an .xlsx or .xls file using the downloaded template.',
      );
    }

    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(file.buffer, { type: 'buffer', cellDates: false });
    } catch {
      throw new BadRequestException('Could not parse the Excel file. Please use the template.');
    }
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) throw new BadRequestException('The Excel file appears to be empty.');

    const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(
      workbook.Sheets[sheetName],
      { raw: true, defval: '' },
    );
    if (rows.length === 0) {
      throw new BadRequestException('The Excel file has no data rows (only a header row found).');
    }

    const fileKeys = Object.keys(rows[0]).map((k) => k.trim().toLowerCase());
    const missing = USER_UPLOAD_REQUIRED_HEADERS.filter((h) => !fileKeys.includes(h));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Missing required columns: ${missing.join(', ')}. Please use the downloaded template.`,
      );
    }
    if (rows.length > MAX_USER_UPLOAD_ROWS) {
      throw new BadRequestException(
        `Too many rows (${rows.length}). The maximum per upload is ${MAX_USER_UPLOAD_ROWS}. ` +
          'Please split the file and upload in batches.',
      );
    }

    // Preload the tenant's vendors + existing logins ONCE — so per-row resolution and the
    // email/phone/promoter-code collision checks are in-memory (not N queries), and we can tell a
    // create from an update (by email, the login id). A SEPARATE set of GIFSY_ADMIN emails in this
    // tenant is loaded so a sheet row can never upsert (and overwrite) an operator account — the
    // single-record path excludes GIFSY_ADMIN, and the bulk upsert (keyed only on clientId_email)
    // must honour the same exclusion.
    const [vendors, existingUsers, gifsyAdmins] = await Promise.all([
      this.prisma.vendor.findMany({ where: { clientId }, select: { id: true, code: true, isActive: true } }),
      this.prisma.user.findMany({
        where: { clientId, role: { not: 'GIFSY_ADMIN' } },
        // id/name/asmIdCode/role feed the per-user activity rows (before → after of what the upload changes).
        select: { id: true, email: true, name: true, phone: true, promoterCode: true, asmIdCode: true, role: true },
      }),
      this.prisma.user.findMany({
        where: { clientId, role: 'GIFSY_ADMIN' },
        select: { email: true },
      }),
    ]);
    const vendorByCode = new Map(vendors.map((v) => [v.code.toLowerCase(), v]));
    // owner maps: key(lower) → email, so a collision with a DIFFERENT user is detectable.
    const phoneOwner = new Map<string, string>();
    const promoterOwner = new Map<string, string>();
    const existingEmails = new Set<string>(); // emails that already exist (→ this row is an UPDATE)
    const existingByEmail = new Map<string, (typeof existingUsers)[number]>();
    for (const u of existingUsers) {
      if (u.email) existingEmails.add(u.email.toLowerCase());
      if (u.email) existingByEmail.set(u.email.toLowerCase(), u);
      if (u.phone) phoneOwner.set(u.phone.toLowerCase(), (u.email ?? '').toLowerCase());
      if (u.promoterCode) promoterOwner.set(u.promoterCode.toLowerCase(), (u.email ?? '').toLowerCase());
    }
    const reservedEmails = new Set(gifsyAdmins.map((u) => (u.email ?? '').toLowerCase()).filter(Boolean));

    interface Ok {
      email: string; name: string; role: ManagedRole; phone: string | null; vendorId: string | null;
      promoterCode: string | null; asmIdCode: string | null; passwordRaw: string | null;
      requirePasswordChange: boolean; phonePresent: boolean; promoterPresent: boolean; asmIdPresent: boolean;
    }
    const successRows: Ok[] = [];
    const errorRows: UserErrorRow[] = [];
    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();
    const seenPromoters = new Set<string>();
    // Simple email shape check (the DTO uses class-validator IsEmail; mirror a practical subset here).
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    for (let i = 0; i < rows.length; i++) {
      const rowNumber = i + 2; // row 1 = header
      const lower: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rows[i])) lower[k.trim().toLowerCase()] = v;
      const get = (key: string): string => String(lower[key] ?? '').trim();

      const emailRaw = get('email');
      const name = get('name');
      const roleRaw = get('role');
      const phoneRaw = get('phone');
      const vendorCode = get('vendor_code');
      const promoterCode = get('promoter_code');
      const asmIdCode = get('asm_id');
      const requireChangeRaw = get('require_password_change');
      // Password is read RAW (not trimmed) so it matches login exactly — login compares the
      // submitted password untrimmed, so trimming here would store a value that can never be typed.
      const passwordRaw = String(lower['password'] ?? ''); // never echoed into the error report

      const addError = (reason: string) =>
        errorRows.push({
          rowNumber, email: emailRaw, name, role: roleRaw, phone: phoneRaw,
          vendor_code: vendorCode, promoter_code: promoterCode, asm_id: asmIdCode,
          require_password_change: requireChangeRaw, error_remarks: reason,
        });

      // Email — required, well-formed, unique within the file.
      if (!emailRaw) { addError('email is required'); continue; }
      const email = normalizeEmail(emailRaw);
      if (!emailRe.test(email)) { addError(`Invalid email "${emailRaw}"`); continue; }
      if (reservedEmails.has(email)) {
        addError(`Email "${emailRaw}" belongs to a platform operator account and cannot be set via upload`); continue;
      }
      if (seenEmails.has(email)) {
        addError(`Duplicate email "${emailRaw}" appears more than once in this file`); continue;
      }
      if (!name) { addError('name is required'); continue; }
      if (!roleRaw) { addError('role is required'); continue; }
      const role = roleRaw.toUpperCase();
      if (!(MANAGED_ROLES as readonly string[]).includes(role)) {
        addError(`Invalid role "${roleRaw}" (allowed: ${MANAGED_ROLES.join(', ')})`); continue;
      }

      // Phone — OPTIONAL now; validate only when supplied; collision checked vs a different user.
      let phone: string | null = null;
      if (phoneRaw) {
        const digits = phoneRaw.replace(/\D/g, '');
        const last10 = digits.length > 10 ? digits.slice(-10) : digits;
        if (last10.length !== 10 || !/^[6-9]/.test(last10)) {
          addError(`Invalid phone "${phoneRaw}" (must be a 10-digit Indian mobile)`); continue;
        }
        phone = normalizeIndianPhone(phoneRaw);
        if (seenPhones.has(phone)) {
          addError(`Duplicate phone "${phoneRaw}" appears more than once in this file`); continue;
        }
        const owner = phoneOwner.get(phone.toLowerCase());
        if (owner && owner !== email) {
          addError(`Phone "${phoneRaw}" is already assigned to another user in this tenant`); continue;
        }
      }

      // Password — OPTIONAL; min length when supplied.
      if (passwordRaw && passwordRaw.length < MIN_PASSWORD_LENGTH) {
        addError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`); continue;
      }
      // require_password_change — OPTIONAL yes/no (blank / column absent = yes). Validated on EVERY row
      // (a typo is never silently read as yes), but it only takes effect for a NEW login with a password.
      const requirePasswordChange = parseRequirePasswordChange(requireChangeRaw);
      if (requirePasswordChange === 'invalid') {
        addError('require_password_change must be yes or no'); continue;
      }

      // Vendor-linkage invariant: vendor roles REQUIRE an active tenant vendor; others must not.
      const isVendor = role === 'VENDOR_FIELD' || role === 'VENDOR_HO';
      let vendorId: string | null = null;
      if (isVendor) {
        if (!vendorCode) { addError(`A ${role} user requires vendor_code`); continue; }
        const v = vendorByCode.get(vendorCode.toLowerCase());
        if (!v) { addError(`Vendor code "${vendorCode}" not found in this tenant`); continue; }
        if (!v.isActive) { addError(`Vendor code "${vendorCode}" is inactive`); continue; }
        vendorId = v.id;
      } else if (vendorCode) {
        addError(`A ${role} user must not have a vendor_code`); continue;
      }

      // Promoter code: within-file de-dup + collision with a DIFFERENT existing user.
      let promoter: string | null = null;
      if (promoterCode) {
        const key = promoterCode.toLowerCase();
        if (seenPromoters.has(key)) {
          addError(`Duplicate promoter_code "${promoterCode}" appears more than once in this file`); continue;
        }
        const owner = promoterOwner.get(key);
        if (owner && owner !== email) {
          addError(`Promoter code "${promoterCode}" is already assigned to another user in this tenant`); continue;
        }
        promoter = promoterCode;
      }

      // An EXISTING login's role is never changed by upload (auth-safety rule above). If the sheet asks
      // for a different role, say so loudly — the row's other fields are still saved as usual.
      const existingRow = existingByEmail.get(email);
      if (existingRow?.role && existingRow.role !== role) {
        addError('Role not changed by upload — use Edit user');
      }

      seenEmails.add(email);
      if (phone) seenPhones.add(phone);
      if (promoter) seenPromoters.add(promoter.toLowerCase());
      successRows.push({
        email, name, role: role as ManagedRole, phone, vendorId,
        promoterCode: promoter, asmIdCode: asmIdCode || null, passwordRaw: passwordRaw || null,
        requirePasswordChange, phonePresent: phoneRaw !== '', promoterPresent: promoterCode !== '',
        asmIdPresent: asmIdCode !== '',
      });
    }

    // Hash the supplied passwords (in parallel) — for NEW logins ONLY (owner decision 2026-12-29): a row
    // whose email already exists never changes that user's password (no hash, no mustChangePassword, no
    // session eviction, no reset-link kill); it is counted in `passwordsIgnoredForExisting` so the upload
    // summary can say so. Rows without a password create a login that cannot sign in until an admin sets one.
    const passwordHashes = await Promise.all(
      successRows.map((r) =>
        r.passwordRaw && !existingEmails.has(r.email) ? hashPassword(r.passwordRaw) : Promise.resolve(null),
      ),
    );
    const passwordsIgnoredForExisting = successRows.filter(
      (r) => r.passwordRaw && existingEmails.has(r.email),
    ).length;

    const batchId = randomUUID();
    /** Set when the post-batch multi-auditor re-share fails (the users are saved regardless). */
    let rebalanceMessage: string | null = null;
    const auditData: Prisma.AuditLogCreateInput = {
      action: 'IMPORT', entityType: 'USER', entityId: batchId, actorId: user.sub,
      metadata: {
        event: 'USER_BULK_UPLOAD', clientId, fileName: file.originalname,
        rowCount: rows.length, successCount: successRows.length, errorCount: errorRows.length,
      } as Prisma.InputJsonValue,
    };

    if (successRows.length > 0) {
      // New logins get an app-generated id up front so their activity rows can be written in the SAME
      // transaction as the upserts (all-or-nothing: no user change without its log row, and vice versa).
      const newIds = successRows.map((r) => (existingEmails.has(r.email) ? null : cuid()));
      const ops: Prisma.PrismaPromise<unknown>[] = successRows.map((r, i) => {
        const passwordHash = passwordHashes[i];
        return this.prisma.user.upsert({
          where: { clientId_email: { clientId, email: r.email } },
          create: {
            ...(newIds[i] ? { id: newIds[i]! } : {}),
            clientId, email: r.email, name: r.name, role: r.role,
            phone: r.phone, vendorId: r.vendorId, promoterCode: r.promoterCode,
            asmIdCode: r.asmIdCode,
            // Forced first-sign-in change unless the row says require_password_change = no (decision 7);
            // "no" also means no forgot-password email for this login (decision 8).
            ...(passwordHash
              ? { passwordHash, mustChangePassword: r.requirePasswordChange, emailResetAllowed: r.requirePasswordChange }
              : {}),
          },
          // SAFETY: an existing login is updated for name / phone / promoter / asm_id ONLY (each
          // present-gated so a blank cell preserves the current value). role / vendor / isActive and the
          // PASSWORD are intentionally never written here (a password cell is ignored for existing users).
          update: {
            name: r.name,
            ...(r.phonePresent ? { phone: r.phone } : {}),
            ...(r.promoterPresent ? { promoterCode: r.promoterCode } : {}),
            // asm_id is an informational, non-auth-sensitive label — unlike role/vendor/active it
            // carries no eviction/lockout hazard, so it IS written on the existing-user update branch
            // too (present-gated: a blank cell preserves the current value).
            ...(r.asmIdPresent ? { asmIdCode: r.asmIdCode } : {}),
          },
        });
      });
      // Per-user activity rows (GET /users/activity): every login the upload CREATED, and every existing
      // login it actually CHANGED (name / phone / employee ID / ASM Id) with before → after of just those
      // fields. An unchanged existing row writes nothing. Non-secret only: a password is a flag
      // (passwordSet, new logins only), never a value or hash.
      const perUser = successRows.flatMap((r, i): Prisma.AuditLogCreateManyInput[] => {
        const pw = !!passwordHashes[i];
        if (newIds[i]) {
          return [{
            actorId: user.sub,
            action: 'CREATE' as const,
            entityType: 'USER',
            entityId: newIds[i]!,
            newValues: toJson({
              id: newIds[i], email: r.email, name: r.name, role: r.role, vendorId: r.vendorId, isActive: true,
              phone: r.phone, promoterCode: r.promoterCode, asmIdCode: r.asmIdCode || null,
            }),
            metadata: {
              clientId, source: 'BULK_UPLOAD', batchId, passwordSet: pw,
              ...(pw ? { passwordChangeRequired: r.requirePasswordChange, emailResetAllowed: r.requirePasswordChange } : {}),
            } as Prisma.InputJsonValue,
          }];
        }
        const before = existingByEmail.get(r.email);
        if (!before?.id) return [];
        const oldV: Record<string, unknown> = {};
        const newV: Record<string, unknown> = {};
        const diff = (k: string, from: unknown, to: unknown) => {
          if ((from ?? null) !== (to ?? null)) {
            oldV[k] = from ?? null;
            newV[k] = to ?? null;
          }
        };
        diff('name', before.name, r.name);
        if (r.phonePresent) diff('phone', before.phone, r.phone);
        if (r.promoterPresent) diff('promoterCode', before.promoterCode, r.promoterCode);
        if (r.asmIdPresent) diff('asmIdCode', before.asmIdCode, r.asmIdCode || null);
        if (Object.keys(newV).length === 0) return []; // nothing actually changed → no row
        return [{
          actorId: user.sub,
          action: 'UPDATE' as const,
          entityType: 'USER',
          entityId: before.id,
          oldValues: toJson({ name: before.name, role: before.role, email: before.email, ...oldV }),
          newValues: toJson({ name: r.name, role: before.role, email: r.email, ...newV }),
          metadata: { clientId, source: 'BULK_UPLOAD', batchId } as Prisma.InputJsonValue,
        }];
      });
      if (perUser.length > 0) ops.push(this.prisma.auditLog.createMany({ data: perUser }));
      ops.push(this.prisma.auditLog.create({ data: auditData }));
      try {
        await this.prisma.$transaction(ops);
      } catch (e) {
        // A unique collision the in-memory snapshot couldn't foresee (e.g. a concurrent insert
        // between snapshot and commit) would otherwise throw a raw 500 and roll back the whole
        // batch. Map it to a clear 409 instead of leaking a Prisma error.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new ConflictException(
            'A unique value (email, phone or promoter code) in the file collides with an existing ' +
              'user — likely changed concurrently. Re-download the current data and try again.',
          );
        }
        throw e;
      }

      // No session eviction / reset-link kill here: an upload never changes an EXISTING login's password,
      // role, vendor or active state (owner decision 2026-12-29), and new logins have no sessions/links.

      // Multi-auditor rule 2: NEW logins are created active, and an existing login's role / isActive
      // is never changed by upload — so the only way an upload adds an active AUDITOR is a new row.
      // Re-share pending audit work ONCE for the whole batch (not per row). Runs in its own
      // transaction right after the batch commits (the batch is a sequential array transaction, which
      // cannot host the engine's interactive logic). A failure here is surfaced loudly (never silent) —
      // but NOT as a 500: the logins are already saved, so the normal result (counts + rejection file)
      // is returned with rebalanceFailed + a human message saying how to trigger the re-share again.
      const newAuditors = successRows.filter((r, i) => newIds[i] && r.role === 'AUDITOR').length;
      if (newAuditors > 0) {
        try {
          await this.prisma.$transaction(
            (tx) => this.assignment.rebalance(tx, clientId, user.sub),
            USER_WRITE_TX,
          );
        } catch (e) {
          this.logger.error(`bulk upload ${batchId}: rebalance after ${newAuditors} new auditor(s) FAILED: ${String(e)}`);
          rebalanceMessage =
            `The users were saved, but pending installations could not be shared out to the ${newAuditors} new ` +
            'auditor(s). Deactivate and re-activate one of the new auditors to retry, or contact support.';
        }
      }
    } else {
      await this.prisma.auditLog.create({ data: auditData });
    }

    return {
      batchId,
      rowCount: rows.length,
      successCount: successRows.length,
      errorCount: errorRows.length,
      errorFileBase64: errorRows.length > 0 ? this.buildUserErrorFile(errorRows) : null,
      rebalanceFailed: rebalanceMessage !== null,
      rebalanceMessage,
      // Rows for an EXISTING email that carried a password: the password was ignored (kept as is).
      passwordsIgnoredForExisting,
    };
  }

  // ── Bulk deactivate (Excel) ──────────────────────────────────────────────────────
  /**
   * Excel bulk-DEACTIVATE of logins by email. For each email (tenant-scoped, normalized like the
   * login path): an ACTIVE user is deactivated via the SAME {@link performDeactivate} the single
   * endpoint uses (isActive=false + session eviction); an already-inactive user is a no-op SUCCESS;
   * an unknown email is an ERROR.
   *
   * SAFETY: every guard the single path enforces is preserved — the self-target and last-active-admin
   * lockout guards ({@link assertNotTenantLockout}) run per ACTIVE row and, when they would throw,
   * become an error row instead of aborting the whole batch. GIFSY_ADMIN operator accounts are
   * excluded from resolution (as the single path does), so a sheet row can never disable an operator.
   * Processed SEQUENTIALLY so the last-admin count reflects each committed deactivation.
   */
  async bulkDeactivate(
    user: JwtPayload,
    file: Express.Multer.File | undefined,
  ): Promise<BulkUploadResult> {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    this.assertTenantContext(user);
    if (!file) {
      throw new BadRequestException(
        'No file provided. Attach an .xlsx or .xls file with the field name "file".',
      );
    }
    const clientId = user.clientId;
    const extension = (file.originalname.split('.').pop() ?? '').toLowerCase();
    if (!['xlsx', 'xls'].includes(extension)) {
      throw new BadRequestException(
        'Invalid file type. Please upload an .xlsx or .xls file using the downloaded template.',
      );
    }

    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(file.buffer, { type: 'buffer', cellDates: false });
    } catch {
      throw new BadRequestException('Could not parse the Excel file. Please use the template.');
    }
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) throw new BadRequestException('The Excel file appears to be empty.');

    const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(
      workbook.Sheets[sheetName],
      { raw: true, defval: '' },
    );
    if (rows.length === 0) {
      throw new BadRequestException('The Excel file has no data rows (only a header row found).');
    }

    const fileKeys = Object.keys(rows[0]).map((k) => k.trim().toLowerCase());
    const missing = USER_DEACTIVATE_REQUIRED_HEADERS.filter((h) => !fileKeys.includes(h));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Missing required columns: ${missing.join(', ')}. Please use the downloaded template.`,
      );
    }
    if (rows.length > MAX_USER_UPLOAD_ROWS) {
      throw new BadRequestException(
        `Too many rows (${rows.length}). The maximum per upload is ${MAX_USER_UPLOAD_ROWS}. ` +
          'Please split the file and upload in batches.',
      );
    }

    // Preload the matching tenant users ONCE (normalized emails), EXCLUDING GIFSY_ADMIN operators —
    // mirroring findScopedOrThrow, so an operator email resolves to "not found" (never disabled).
    const normalizedEmails = new Set<string>();
    for (const row of rows) {
      const lower: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) lower[k.trim().toLowerCase()] = v;
      const email = String(lower['email'] ?? '').trim();
      if (email) normalizedEmails.add(normalizeEmail(email));
    }
    const users =
      normalizedEmails.size > 0
        ? await this.prisma.user.findMany({
            where: { clientId, role: { not: 'GIFSY_ADMIN' }, email: { in: [...normalizedEmails] } },
            select: { id: true, clientId: true, email: true, role: true, isActive: true, name: true },
          })
        : [];
    const userByEmail = new Map(
      users.filter((u) => u.email).map((u) => [(u.email as string).toLowerCase(), u]),
    );

    const successRows: UserDeactivateSuccessRow[] = [];
    const errorRows: UserDeactivateErrorRow[] = [];
    const seenEmails = new Set<string>(); // within-file de-dup (normalized)

    for (let i = 0; i < rows.length; i++) {
      const rowNumber = i + 2; // row 1 = header
      const lower: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rows[i])) lower[k.trim().toLowerCase()] = v;
      const emailRaw = String(lower['email'] ?? '').trim();

      const addError = (reason: string) => errorRows.push({ rowNumber, email: emailRaw, reason });

      if (!emailRaw) { addError('email is required'); continue; }
      const email = normalizeEmail(emailRaw);
      if (seenEmails.has(email)) {
        addError(`Duplicate email "${emailRaw}" appears more than once in this file`);
        continue;
      }
      seenEmails.add(email);

      const target = userByEmail.get(email);
      if (!target) { addError('user email not found'); continue; }

      if (!target.isActive) {
        successRows.push({ email: emailRaw, name: target.name, action: 'Already inactive' });
        continue;
      }

      // Preserve the single path's guards: self-target + last-active-admin. A throw here becomes an
      // error row (the caller's own email → "cannot deactivate yourself") rather than aborting.
      try {
        await this.assertNotTenantLockout(user, target);
      } catch (e) {
        addError(e instanceof Error ? e.message : 'cannot deactivate this user');
        continue;
      }
      // A transient per-row failure becomes an error row — never aborts the batch, so the rows
      // already committed (deactivated + sessions evicted) are still reported. Retry is idempotent
      // (already-inactive = no-op success) and the lockout guards re-run on retry.
      try {
        await this.performDeactivate(user, target);
        successRows.push({ email: emailRaw, name: target.name, action: 'Deactivated' });
      } catch (e) {
        addError(e instanceof Error ? e.message : 'could not deactivate this user');
      }
    }

    const batchId = randomUUID();
    // Batch-level ingestion audit (the per-user DELETE entries are written by performDeactivate).
    await this.prisma.auditLog.create({
      data: {
        action: 'IMPORT',
        entityType: 'USER',
        entityId: batchId,
        actorId: user.sub,
        metadata: {
          event: 'USER_BULK_DEACTIVATE',
          clientId,
          fileName: file.originalname,
          rowCount: rows.length,
          successCount: successRows.length,
          errorCount: errorRows.length,
        } as Prisma.InputJsonValue,
      },
    });

    return {
      batchId,
      rowCount: rows.length,
      successCount: successRows.length,
      errorCount: errorRows.length,
      errorFileBase64:
        errorRows.length > 0
          ? this.buildBase64Sheet([...USER_DEACTIVATE_ERROR_HEADERS],
              errorRows.map((r) => [r.rowNumber, r.email, r.reason]), 'Errors')
          : null,
      successFileBase64:
        successRows.length > 0
          ? this.buildBase64Sheet([...USER_DEACTIVATE_SUCCESS_HEADERS],
              successRows.map((r) => [r.email, r.name, r.action]), 'Deactivated')
          : null,
    };
  }

  /** A blank single-sheet .xlsx (only an `email` header) — the bulk-deactivate download template. */
  buildDeactivateTemplate(): Buffer {
    const headers = [...USER_DEACTIVATE_HEADERS];
    const ws = aoaToSheetSafe([headers]);
    ws['!cols'] = headers.map((h) => ({ wch: h.length + 8 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /** Shared single-sheet base64 .xlsx builder (CSV-injection-safe via aoaToSheetSafe). */
  private buildBase64Sheet(headers: string[], data: unknown[][], sheet: string): string {
    const ws = aoaToSheetSafe([headers, ...data]);
    ws['!cols'] = headers.map((h) => ({ wch: h === 'error_remarks' ? 60 : h.length + 6 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheet);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return buf.toString('base64');
  }

  /**
   * Build a blank bulk-upload template — a single sheet whose only row is the header contract
   * (the user fills data from row 2). Header-only, so `jsonToSheetSafe` can't be used (it derives
   * headers from the first DATA row); `aoaToSheetSafe` writes the header row directly and keeps the
   * CSV-injection guard. Returned as a Buffer for the controller's StreamableFile.
   */
  buildUploadTemplate(): Buffer {
    const headers = [...USER_UPLOAD_HEADERS];
    const ws = aoaToSheetSafe([headers]);
    ws['!cols'] = headers.map((h) => ({ wch: h.length + 8 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /** Build the base64 rejection report — CSV-injection-safe via aoaToSheetSafe. */
  private buildUserErrorFile(errorRows: UserErrorRow[]): string {
    const headers = [...USER_ERROR_HEADERS];
    const data = errorRows.map((r) => [
      r.rowNumber, r.email, r.name, r.role, r.phone, r.vendor_code, r.promoter_code, r.asm_id,
      r.require_password_change, r.error_remarks,
    ]);
    const ws = aoaToSheetSafe([headers, ...data]);
    ws['!cols'] = headers.map((h) => ({ wch: h === 'error_remarks' ? 60 : h.length + 6 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Errors');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return buf.toString('base64');
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  /**
   * Enforce the vendor-linkage invariant:
   *  - vendor role  → vendorId REQUIRED and must resolve to a vendor in `clientId`;
   *  - non-vendor   → vendorId must be null/absent.
   */
  private async assertVendorLinkage(
    clientId: string,
    role: string,
    vendorId: string | null,
  ): Promise<void> {
    if (isVendorRole(role)) {
      if (!vendorId) {
        throw new BadRequestException(
          `A ${role} user must be linked to a vendor (vendorId is required).`,
        );
      }
      // F7: an inactive (soft-deleted) vendor must not accept new logins — require isActive.
      const vendor = await this.prisma.vendor.findFirst({
        where: { id: vendorId, clientId, isActive: true },
        select: { id: true },
      });
      if (!vendor) {
        throw new BadRequestException('vendorId does not match an active vendor in this tenant.');
      }
    } else if (vendorId) {
      throw new BadRequestException(
        `A ${role} user must not be linked to a vendor (remove vendorId).`,
      );
    }
  }

  /**
   * F8: refuse a tenant-data WRITE from an un-assumed GIFSY_ADMIN (no tenant context — its
   * clientId is the platform tenant). Reads stay platform-wide; only writes are gated. An
   * ASSUMED operator (working inside a brand) and every tenant admin pass.
   */
  private assertTenantContext(user: JwtPayload): void {
    if (platformWide(user)) {
      throw new BadRequestException('Assume a tenant before creating tenant data.');
    }
  }

  /**
   * F6 tenant lock-out guards — for an operation that DEACTIVATES or DEMOTES-away-from
   * CLIENT_ADMIN a target user:
   *  (a) a caller may not deactivate/demote THEMSELVES (compare target id to `user.sub`);
   *  (b) the LAST active CLIENT_ADMIN of the tenant may not be removed (count active admins
   *      in the tenant; the target counts itself, so <= 1 means it is the last).
   */
  private async assertNotTenantLockout(
    user: JwtPayload,
    existing: { id: string; clientId: string; role: string; isActive: boolean },
  ): Promise<void> {
    if (existing.id === user.sub) {
      throw new BadRequestException('You cannot deactivate or demote your own account.');
    }
    if (existing.role === 'CLIENT_ADMIN' && existing.isActive) {
      const activeAdmins = await this.prisma.user.count({
        where: { clientId: existing.clientId, role: 'CLIENT_ADMIN', isActive: true },
      });
      if (activeAdmins <= 1) {
        throw new BadRequestException(
          'Cannot deactivate or demote the last active CLIENT_ADMIN of this tenant.',
        );
      }
    }
  }

  private async findScopedOrThrow(user: JwtPayload, id: string) {
    const scope = tenantScope(user);
    const target = await this.prisma.user.findFirst({
      where: {
        id,
        ...(scope ? { clientId: scope } : {}),
        role: { not: 'GIFSY_ADMIN' },
      },
      select: PUBLIC_SELECT,
    });
    if (!target) throw new NotFoundException('User not found');
    return target;
  }

  /**
   * Normalise a promoter code: trim, and treat an empty string as "cleared" (null). Keeping empty
   * → null means a blank field never trips the (clientId, promoterCode) unique against another
   * blank (Postgres NULLs are distinct) and the column stays truly absent rather than "".
   */
  private cleanPromoterCode(raw: string | undefined): string | null {
    if (raw === undefined) return null;
    const t = raw.trim();
    return t === '' ? null : t;
  }

  /**
   * Map a Prisma P2002 to a friendly 409. There are THREE tenant-unique constraints on User —
   * (clientId, email), (clientId, phone) and (clientId, promoterCode) — so disambiguate by the
   * violated target and name the right field (an email clash must not be reported as a phone clash).
   */
  private rethrowDuplicate(
    e: unknown,
    fields: { phone: string | null; email: string | null; promoterCode: string | null },
  ): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const target = e.meta?.target;
      const hit = (col: string) =>
        Array.isArray(target)
          ? target.includes(col)
          : typeof target === 'string' && target.includes(col);
      if (hit('email')) {
        throw new ConflictException(
          `A user with email "${fields.email ?? ''}" already exists in this tenant.`,
        );
      }
      if (hit('promoterCode')) {
        throw new ConflictException(
          `Promoter code "${fields.promoterCode ?? ''}" is already assigned to another user in this tenant.`,
        );
      }
      throw new ConflictException(
        `A user with phone ${fields.phone ?? ''} already exists in this tenant.`,
      );
    }
    throw e;
  }

  /**
   * One USER AuditLog row. `oldValues`/`newValues` are PUBLIC_SELECT snapshots (never a password or
   * hash); `extra` adds non-secret flags to `metadata` (passwordSet / passwordReset / sessionsRevoked /
   * source) that the user activity log reads. `metadata.clientId` = the tenant the action happened in.
   */
  private async audit(
    user: JwtPayload,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    entityId: string,
    oldValues?: unknown,
    newValues?: unknown,
    extra: Record<string, unknown> = {},
    client: Prisma.TransactionClient = this.prisma,
  ) {
    await client.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType: 'USER',
        entityId,
        ...(oldValues !== undefined ? { oldValues: toJson(oldValues) } : {}),
        ...(newValues !== undefined ? { newValues: toJson(newValues) } : {}),
        metadata: { clientId: user.clientId, ...extra } as Prisma.InputJsonValue,
      },
    });
  }
}
