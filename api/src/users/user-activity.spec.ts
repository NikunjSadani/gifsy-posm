// User activity log (plan §6b): the audit rows users.service writes for every user-account event
// (create, role / vendor change, password reset — never a secret, activate / deactivate, bulk upload /
// deactivate), the derived feed (summary, changes, sensitive flag), tenant scoping, filters + paging,
// and the route's roles.
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as XLSX from 'xlsx';
import { UsersService, activityBound } from './users.service';
import { UsersController } from './users.controller';
import { toActivityItem, SENSITIVE_ROLES, SENSITIVE_RESET_ROLES, type ActivityLogRow, type PersonRef } from './user-activity';
import { RolesGuard } from '../common/guards/roles.guard';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthService } from '../auth/auth.service';
import type { AuditAssignmentService } from '../audit-assignment/audit-assignment.service';

const admin: JwtPayload = { sub: 'adm', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'Priya' };
const owner: JwtPayload = { sub: 'op', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Op' };

/** Recursively assert no secret ever reached an audit row. */
const noSecrets = (data: unknown) => {
  const json = JSON.stringify(data);
  expect(json).not.toMatch(/passwordHash|\$2[aby]\$|secretpass|S3cret-Pass/);
  expect(json).not.toMatch(/"password"\s*:/);
};

function makeSvc() {
  const audit: any[] = [];
  const users: Record<string, any> = {
    ravi: { id: 'ravi', clientId: 'c1', email: 'ravi@k.in', phone: null, name: 'Ravi', role: 'AUDITOR', vendorId: null, promoterCode: null, asmIdCode: null, isActive: true },
  };
  const prisma: any = {
    user: {
      findFirst: jest.fn(async ({ where }) => users[where.id] ?? null),
      create: jest.fn(async ({ data }) => {
        const u = { id: 'newu', isActive: true, promoterCode: null, asmIdCode: null, ...data };
        delete u.passwordHash;
        return u;
      }),
      update: jest.fn(async ({ where, data }) => {
        const { passwordHash: _h, failedLoginAttempts: _f, lockedUntil: _l, ...rest } = data;
        users[where.id] = { ...users[where.id], ...rest };
        return { ...users[where.id] };
      }),
      count: jest.fn(async () => 5),
      findMany: jest.fn(async () => []),
      upsert: jest.fn(),
    },
    vendor: { findFirst: jest.fn(async ({ where }) => ({ id: where.id, clientId: 'c1', isActive: true })), findMany: jest.fn(async () => []) },
    auditLog: {
      create: jest.fn(async ({ data }) => audit.push(data)),
      createMany: jest.fn(async ({ data }) => audit.push(...data)),
      findMany: jest.fn(async () => []),
    },
    passwordResetToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    $queryRaw: jest.fn(async () => []), // the user-row lock in update / deactivate
    // Interactive form → run the callback against the same mock (array form is stubbed per test).
    $transaction: jest.fn(async (arg: unknown): Promise<unknown> =>
      typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : []),
  };
  const auth = {
    invalidateAllSessions: jest.fn(async () => 1),
    sweepSessionsAfterCommit: jest.fn(async () => 0),
  } as unknown as AuthService;
  const assignment = { rebalance: jest.fn(), auditorLeft: jest.fn(), lockTenant: jest.fn() } as unknown as AuditAssignmentService;
  return { svc: new UsersService(prisma as PrismaService, auth, assignment), prisma, audit, auth, assignment };
}

describe('users.service writes an activity-ready audit row for every user-account event', () => {
  it('create: CREATE with the public snapshot + passwordSet flag (no secret)', async () => {
    const { svc, audit } = makeSvc();
    await svc.create(admin, { email: 'new@k.in', name: 'Neha', role: 'CLIENT_ADMIN', password: 'S3cret-Pass' } as never);
    expect(audit[0]).toMatchObject({ action: 'CREATE', entityType: 'USER', actorId: 'adm', metadata: { clientId: 'c1', passwordSet: true } });
    noSecrets(audit);
  });

  it('password reset: UPDATE flagged passwordReset + sessionsRevoked, never the password or hash', async () => {
    const { svc, audit, auth } = makeSvc();
    await svc.update(admin, 'ravi', { password: 'S3cret-Pass' } as never);
    expect(audit[0]).toMatchObject({ action: 'UPDATE', entityId: 'ravi', metadata: { passwordReset: true, sessionsRevoked: true } });
    expect(auth.invalidateAllSessions).toHaveBeenCalledWith('ravi', expect.anything(), expect.any(Date));
    noSecrets(audit);
  });

  it('role / vendor / active changes are in old→new; a plain edit is not flagged as a reset', async () => {
    const { svc, audit } = makeSvc();
    await svc.update(admin, 'ravi', { role: 'ASM' } as never);
    expect(audit[0].oldValues).toMatchObject({ role: 'AUDITOR' });
    expect(audit[0].newValues).toMatchObject({ role: 'ASM' });
    expect(audit[0].metadata).toMatchObject({ passwordReset: false, sessionsRevoked: true });
    await svc.update(admin, 'ravi', { name: 'Ravi K' } as never);
    expect(audit[1].metadata).toMatchObject({ passwordReset: false, sessionsRevoked: false });
  });

  it('deactivate: DELETE with sessionsRevoked', async () => {
    const { svc, audit } = makeSvc();
    await svc.deactivate(admin, 'ravi');
    expect(audit[0]).toMatchObject({ action: 'DELETE', entityId: 'ravi', metadata: { clientId: 'c1', sessionsRevoked: true } });
  });

  it('bulk upload: per-user rows INSIDE the transaction — CREATE for new logins, UPDATE only when something changed', async () => {
    const { svc, prisma } = makeSvc();
    prisma.vendor.findMany.mockResolvedValue([]);
    prisma.user.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.role === 'GIFSY_ADMIN') return [];
      if (where?.email?.in) return [{ id: 'old1' }];
      return [
        { id: 'old1', email: 'old@k.in', name: 'Old Name', phone: null, promoterCode: null, asmIdCode: null, role: 'ASM' },
        { id: 'same1', email: 'same@k.in', name: 'Same One', phone: null, promoterCode: null, asmIdCode: null, role: 'ASM' },
      ];
    });
    prisma.user.upsert.mockImplementation((args: any) => ({ op: 'upsert', args }));
    prisma.auditLog.createMany.mockImplementation((args: any) => ({ op: 'createMany', args }));
    prisma.auditLog.create.mockImplementation((args: any) => ({ op: 'create', args }));
    prisma.$transaction.mockResolvedValue([]);
    const ws = XLSX.utils.aoa_to_sheet([
      ['email', 'name', 'role', 'phone', 'vendor_code', 'promoter_code', 'password'],
      ['new@k.in', 'New One', 'AUDITOR', '', '', '', 'S3cret-Pass'],
      ['old@k.in', 'Old One', 'ASM', '', '', '', 'S3cret-Pass'], // name change; password IGNORED (existing user)
      ['same@k.in', 'Same One', 'ASM', '', '', '', ''], // nothing changes → no activity row
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    const res = await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) } as never);
    expect(res.passwordsIgnoredForExisting).toBe(1);
    const ops = prisma.$transaction.mock.calls[0][0];
    expect(ops.map((o: any) => o.op)).toEqual(['upsert', 'upsert', 'upsert', 'createMany', 'create']); // one transaction
    const newId = ops[0].args.create.id;
    expect(newId).toEqual(expect.any(String));
    const perUser = ops[3].args.data;
    expect(perUser).toEqual([
      expect.objectContaining({ action: 'CREATE', entityId: newId, metadata: expect.objectContaining({ source: 'BULK_UPLOAD', passwordSet: true }) }),
      expect.objectContaining({
        action: 'UPDATE', entityId: 'old1',
        oldValues: expect.objectContaining({ name: 'Old Name' }), newValues: expect.objectContaining({ name: 'Old One' }),
        metadata: expect.not.objectContaining({ passwordReset: true }),
      }),
    ]);
    noSecrets(perUser);
    // The derived feed reads the bulk UPDATE as "name changed" only (the password was not touched).
    const item = toActivityItem({ id: 'x', createdAt: new Date(), actorId: 'adm', entityType: 'USER', ...perUser[1] }, people, vendorLabel)!;
    expect(item.actions).toEqual(['DETAILS_CHANGED']);
    expect(item.changes).toContainEqual({ field: 'name', label: 'Name', from: 'Old Name', to: 'Old One' });
  });
});

// ── Derivation ────────────────────────────────────────────────────────────────

const people = new Map<string, PersonRef>([
  ['adm', { id: 'adm', name: 'Priya', role: 'CLIENT_ADMIN', email: 'p@k.in' }],
  ['ravi', { id: 'ravi', name: 'Ravi', role: 'AUDITOR', email: 'ravi@k.in' }],
]);
const vendorLabel = (id: string | null) => (id ? ({ v1: 'V1 — One', v2: 'V2 — Two' } as Record<string, string>)[id] ?? null : null);
const row = (over: Partial<ActivityLogRow>): ActivityLogRow => ({
  id: 'a1', action: 'UPDATE', entityType: 'USER', entityId: 'ravi', actorId: 'adm',
  oldValues: null, newValues: null, metadata: { clientId: 'c1' }, createdAt: new Date('2026-12-05T06:00:00Z'), ...over,
});

describe('toActivityItem', () => {
  it('password reset → plain-English summary, change without a value', () => {
    const it = toActivityItem(row({ oldValues: { name: 'Ravi', role: 'AUDITOR' }, newValues: { name: 'Ravi', role: 'AUDITOR' }, metadata: { clientId: 'c1', passwordReset: true, sessionsRevoked: true } }), people, vendorLabel)!;
    // D-B: a password reset of an AUDITOR / CLIENT_ADMIN / GIFSY_ADMIN account is sensitive.
    expect(it).toMatchObject({ action: 'PASSWORD_RESET', actorName: 'Priya', actorRole: 'CLIENT_ADMIN', targetName: 'Ravi', targetEmail: 'ravi@k.in', sensitive: true });
    expect(it.summary).toBe('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR) — signed out of all devices');
    expect(it.changes).toEqual([{ field: 'password', label: 'Password', from: null, to: 'reset' }]);
    const asm = new Map(people);
    asm.set('ravi', { id: 'ravi', name: 'Ravi', role: 'ASM', email: 'ravi@k.in' });
    expect(toActivityItem(row({ oldValues: { role: 'ASM' }, newValues: { role: 'ASM' }, metadata: { passwordReset: true } }), asm, vendorLabel)!.sensitive).toBe(false);
    expect(toActivityItem(row({ oldValues: { role: 'CLIENT_ADMIN' }, newValues: { role: 'CLIENT_ADMIN' }, metadata: { passwordReset: true } }), asm, vendorLabel)!.sensitive).toBe(true);
  });

  it('decision 7: admin reset with passwordChangeRequired:false → summary + change say "(no change required)"; true / absent unchanged', () => {
    const snap = { name: 'Ravi', role: 'AUDITOR' };
    const off = toActivityItem(row({ oldValues: snap, newValues: snap, metadata: { clientId: 'c1', passwordReset: true, sessionsRevoked: true, passwordChangeRequired: false } }), people, vendorLabel)!;
    expect(off.summary).toBe('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR) (no change required) — signed out of all devices');
    expect(off.changes).toEqual([{ field: 'password', label: 'Password', from: null, to: 'reset (no change required)' }]);
    expect(off.action).toBe('PASSWORD_RESET');
    noSecrets(off);
    const on = toActivityItem(row({ oldValues: snap, newValues: snap, metadata: { clientId: 'c1', passwordReset: true, sessionsRevoked: true, passwordChangeRequired: true } }), people, vendorLabel)!;
    expect(on.summary).toBe('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR) — signed out of all devices');
    expect(on.changes).toEqual([{ field: 'password', label: 'Password', from: null, to: 'reset' }]);
  });

  it('decision 8: emailResetAllowed:false too → "(no change required, no email reset)" on reset, create and bulk create', () => {
    const snap = { name: 'Ravi', role: 'AUDITOR' };
    const reset = toActivityItem(row({ oldValues: snap, newValues: snap, metadata: { clientId: 'c1', passwordReset: true, sessionsRevoked: true, passwordChangeRequired: false, emailResetAllowed: false } }), people, vendorLabel)!;
    expect(reset.summary).toBe('Priya (CLIENT_ADMIN) reset the password of Ravi (AUDITOR) (no change required, no email reset) — signed out of all devices');
    expect(reset.changes).toEqual([{ field: 'password', label: 'Password', from: null, to: 'reset (no change required, no email reset)' }]);
    const created = toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1', passwordSet: true, passwordChangeRequired: false, emailResetAllowed: false } }), people, vendorLabel)!;
    expect(created.summary).toBe('Priya (CLIENT_ADMIN) created Neha (ASM) with a password (no change required, no email reset)');
    expect(created.changes).toContainEqual({ field: 'password', label: 'Password', from: null, to: 'set (no change required, no email reset)' });
    const bulk = toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1', source: 'BULK_UPLOAD', passwordSet: true, passwordChangeRequired: false, emailResetAllowed: false } }), people, vendorLabel)!;
    expect(bulk.summary).toBe('Priya (CLIENT_ADMIN) created Neha (ASM) with a password (no change required, no email reset) (via bulk upload)');
  });

  it('users.service writes emailResetAllowed into the activity row of an admin reset with no change required', async () => {
    const { svc, audit } = makeSvc();
    await svc.update(admin, 'ravi', { password: 'easypass1', requirePasswordChange: false });
    expect(audit[0].metadata).toMatchObject({ passwordChangeRequired: false, emailResetAllowed: false });
    noSecrets(audit);
  });

  it('decision 7: create with passwordChangeRequired:false → "with a password (no change required)"; true / absent unchanged', () => {
    const off = toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1', passwordSet: true, passwordChangeRequired: false } }), people, vendorLabel)!;
    expect(off.summary).toBe('Priya (CLIENT_ADMIN) created Neha (ASM) with a password (no change required)');
    expect(off.changes).toContainEqual({ field: 'password', label: 'Password', from: null, to: 'set (no change required)' });
    const bulkOff = toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1', source: 'BULK_UPLOAD', passwordSet: true, passwordChangeRequired: false } }), people, vendorLabel)!;
    expect(bulkOff.summary).toBe('Priya (CLIENT_ADMIN) created Neha (ASM) with a password (no change required) (via bulk upload)');
    for (const meta of [{ passwordSet: true, passwordChangeRequired: true }, { passwordSet: true }]) {
      const it = toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1', ...meta } }), people, vendorLabel)!;
      expect(it.summary).toBe('Priya (CLIENT_ADMIN) created Neha (ASM) with a password');
      expect(it.changes).toContainEqual({ field: 'password', label: 'Password', from: null, to: 'set' });
    }
  });

  it('self-service: reset via the emailed link → PASSWORD_CHANGED_BY_USER, actor = the user, sensitive for an AUDITOR', () => {
    const snap = { name: 'Ravi', role: 'AUDITOR', email: 'ravi@k.in' };
    const it = toActivityItem(row({ actorId: 'ravi', oldValues: snap, newValues: snap, metadata: { event: 'password_reset_via_email', clientId: 'c1', sessionsRevoked: true, revoked: 2 } }), people, vendorLabel)!;
    expect(it).toMatchObject({ action: 'PASSWORD_CHANGED_BY_USER', actions: ['PASSWORD_CHANGED_BY_USER'], actorId: 'ravi', targetUserId: 'ravi', sensitive: true });
    expect(it.summary).toBe('Ravi (AUDITOR) reset their password using the emailed link — signed out of all other devices');
    expect(it.changes).toEqual([{ field: 'password', label: 'Password', from: null, to: 'reset via email link' }]);
    noSecrets(it);
  });

  it('self-service: change-password (forced first sign-in vs voluntary) → PASSWORD_CHANGED_BY_USER, not sensitive', () => {
    const snap = { name: 'Ravi', role: 'AUDITOR', email: 'ravi@k.in' };
    const forced = toActivityItem(row({ actorId: 'ravi', oldValues: snap, newValues: snap, metadata: { event: 'password_changed_by_user', clientId: 'c1', forced: true } }), people, vendorLabel)!;
    expect(forced).toMatchObject({ action: 'PASSWORD_CHANGED_BY_USER', sensitive: false });
    expect(forced.summary).toBe('Ravi (AUDITOR) changed the password their administrator set (first sign-in) — signed out of all other devices');
    const voluntary = toActivityItem(row({ actorId: 'ravi', oldValues: snap, newValues: snap, metadata: { event: 'password_changed_by_user', clientId: 'c1', forced: false } }), people, vendorLabel)!;
    expect(voluntary.summary).toBe('Ravi (AUDITOR) changed their password — signed out of all other devices');
  });

  it('legacy rows: create without passwordSet → "password status not recorded"; an unflagged no-change update → "older entry"', () => {
    expect(toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { clientId: 'c1' } }), people, vendorLabel)!.summary)
      .toBe('Priya (CLIENT_ADMIN) created Neha (ASM) (password status not recorded)');
    expect(toActivityItem(row({ oldValues: { name: 'Ravi' }, newValues: { name: 'Ravi' }, metadata: { clientId: 'c1' } }), people, vendorLabel)!.summary)
      .toBe('Priya (CLIENT_ADMIN) saved Ravi (AUDITOR) with no recorded change (older entry)');
    expect(toActivityItem(row({ oldValues: { name: 'Ravi' }, newValues: { name: 'Ravi' }, metadata: { clientId: 'c1', passwordReset: false } }), people, vendorLabel)!.summary)
      .toBe('Priya (CLIENT_ADMIN) saved Ravi (AUDITOR) with no visible change');
  });

  it('role change INTO / OUT OF AUDITOR or CLIENT_ADMIN is sensitive; ASM ↔ VENDOR_HO is not', () => {
    const into = toActivityItem(row({ oldValues: { role: 'ASM' }, newValues: { role: 'CLIENT_ADMIN' } }), people, vendorLabel)!;
    expect(into).toMatchObject({ action: 'ROLE_CHANGED', sensitive: true });
    expect(into.summary).toContain('changed the role of Ravi from ASM to CLIENT_ADMIN');
    expect(toActivityItem(row({ oldValues: { role: 'AUDITOR' }, newValues: { role: 'ASM' } }), people, vendorLabel)!.sensitive).toBe(true);
    expect(toActivityItem(row({ oldValues: { role: 'ASM' }, newValues: { role: 'VENDOR_HO' } }), people, vendorLabel)!.sensitive).toBe(false);
    expect(toActivityItem(row({ action: 'CREATE', newValues: { name: 'Neha', role: 'AUDITOR' }, entityId: 'x' }), people, vendorLabel)!.sensitive).toBe(true);
  });

  it('AUDITOR_ADMIN is sensitive: created as one, role changed into / out of it, and its password reset', () => {
    expect(SENSITIVE_ROLES).toContain('AUDITOR_ADMIN');
    expect(SENSITIVE_RESET_ROLES).toContain('AUDITOR_ADMIN');
    expect(toActivityItem(row({ action: 'CREATE', newValues: { name: 'Lead', role: 'AUDITOR_ADMIN' }, entityId: 'x' }), people, vendorLabel)!.sensitive).toBe(true);
    expect(toActivityItem(row({ oldValues: { role: 'ASM' }, newValues: { role: 'AUDITOR_ADMIN' } }), people, vendorLabel)!.sensitive).toBe(true);
    expect(toActivityItem(row({ oldValues: { role: 'AUDITOR_ADMIN' }, newValues: { role: 'VENDOR_HO' } }), people, vendorLabel)!.sensitive).toBe(true);
    const lead = new Map(people);
    lead.set('ravi', { id: 'ravi', name: 'Ravi', role: 'AUDITOR_ADMIN', email: 'ravi@k.in' });
    expect(toActivityItem(row({ oldValues: { role: 'AUDITOR_ADMIN' }, newValues: { role: 'AUDITOR_ADMIN' }, metadata: { passwordReset: true } }), lead, vendorLabel)!.sensitive).toBe(true);
  });

  it('vendor change, activation, detail edits; several actions in one row', () => {
    const it = toActivityItem(row({
      oldValues: { vendorId: 'v1', isActive: false, phone: '1' },
      newValues: { vendorId: 'v2', isActive: true, phone: '2' },
    }), people, vendorLabel)!;
    expect(it.actions).toEqual(['USER_ACTIVATED', 'VENDOR_CHANGED', 'DETAILS_CHANGED']);
    expect(it.changes).toEqual(expect.arrayContaining([
      { field: 'vendorId', label: 'Vendor', from: 'V1 — One', to: 'V2 — Two' },
      { field: 'isActive', label: 'Status', from: 'Inactive', to: 'Active' },
      { field: 'phone', label: 'Phone', from: '1', to: '2' },
    ]));
  });

  it('create, deactivate, bulk batch rows and logout-all', () => {
    expect(toActivityItem(row({ action: 'CREATE', entityId: 'x', newValues: { name: 'Neha', role: 'ASM' }, metadata: { passwordSet: false } }), people, vendorLabel)!.summary)
      .toBe('Priya (CLIENT_ADMIN) created Neha (ASM) (no password yet — cannot sign in)');
    expect(toActivityItem(row({ action: 'DELETE' }), people, vendorLabel)!).toMatchObject({ action: 'USER_DEACTIVATED', summary: 'Priya (CLIENT_ADMIN) deactivated Ravi (AUDITOR) (signed out of all devices)' });
    const bulk = toActivityItem(row({ action: 'IMPORT', entityId: 'batch', metadata: { event: 'USER_BULK_UPLOAD', fileName: 'u.xlsx', rowCount: 12, successCount: 10, errorCount: 2 } }), people, vendorLabel)!;
    expect(bulk).toMatchObject({ action: 'BULK_UPLOAD', targetUserId: null, summary: 'Priya (CLIENT_ADMIN) bulk-uploaded users from u.xlsx: 12 rows, 10 saved, 2 rejected' });
    const out = toActivityItem(row({ entityType: 'SESSION', action: 'LOGOUT', actorId: 'ravi', metadata: { event: 'logout_all_sessions', revoked: 3 } }), people, vendorLabel)!;
    expect(out).toMatchObject({ action: 'SESSIONS_LOGGED_OUT', summary: 'Ravi (AUDITOR) logged out of all devices (3 sessions ended)' });
    expect(toActivityItem(row({ entityType: 'SESSION', action: 'LOGOUT', metadata: { event: 'logout_session' } }), people, vendorLabel)).toBeNull();
    expect(toActivityItem(row({ entityType: 'SITE' }), people, vendorLabel)).toBeNull();
  });
});

// ── Feed query ───────────────────────────────────────────────────────────────

describe('UsersService.activity', () => {
  const log: ActivityLogRow[] = [
    row({ id: 'r3', createdAt: new Date('2026-12-05T08:00:00Z'), metadata: { clientId: 'c1', passwordReset: true }, oldValues: {}, newValues: {} }),
    row({ id: 'r2', createdAt: new Date('2026-12-04T08:00:00Z'), oldValues: { role: 'ASM' }, newValues: { role: 'AUDITOR' } }),
    row({ id: 'r1', createdAt: new Date('2026-12-03T08:00:00Z'), action: 'CREATE', newValues: { name: 'Ravi', role: 'AUDITOR' } }),
  ];

  it('tenant-pinned query (USER rows by metadata.clientId; legacy logout-all by tenant user ids), newest first', async () => {
    const { svc, prisma } = makeSvc();
    prisma.user.findMany.mockImplementation(async ({ where }: any) =>
      where.id ? [...people.values()].filter((p) => where.id.in.includes(p.id)) : [{ id: 'adm' }, { id: 'ravi' }]);
    prisma.auditLog.findMany.mockResolvedValue(log);
    const res = await svc.activity(admin, {});
    const args = prisma.auditLog.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(args.where.AND).toContainEqual({
      OR: [{ metadata: { path: ['clientId'], equals: 'c1' } }, { entityType: 'SESSION', entityId: { in: ['adm', 'ravi'] } }],
    });
    // Names are resolved within the tenant (plus GIFSY operators acting in it).
    expect(prisma.user.findMany.mock.calls[1][0].where.OR).toEqual([{ clientId: 'c1' }, { role: 'GIFSY_ADMIN' }]);
    expect(res).toMatchObject({ total: 3, page: 1, limit: 50, truncated: false });
    expect(res.items.map((i) => [i.id, i.action, i.sensitive])).toEqual([
      ['r3', 'PASSWORD_RESET', true], ['r2', 'ROLE_CHANGED', true], ['r1', 'USER_CREATED', true],
    ]);
  });

  it('action filter + paging run on the derived items; dates are IST days; actor/target narrow in the DB', async () => {
    const { svc, prisma } = makeSvc();
    prisma.auditLog.findMany.mockResolvedValue(log);
    const res = await svc.activity(admin, { action: 'PASSWORD_RESET', page: 1, limit: 1 });
    expect(res.items.map((i) => i.id)).toEqual(['r3']);
    expect(res.total).toBe(1);
    expect((await svc.activity(admin, { limit: 2, page: 2 })).items.map((i) => i.id)).toEqual(['r1']);
    await svc.activity(admin, { from: '2026-12-04', to: '2026-12-04', actorId: 'adm', targetUserId: 'ravi' });
    const and = prisma.auditLog.findMany.mock.calls.at(-1)[0].where.AND;
    expect(and).toContainEqual({ createdAt: { gte: new Date('2026-12-03T18:30:00.000Z'), lte: new Date('2026-12-04T18:29:59.999Z') } });
    expect(and).toContainEqual({ actorId: 'adm' });
    expect(and).toContainEqual({ entityId: 'ravi', entityType: { in: ['USER', 'SESSION'] }, action: { not: 'IMPORT' } });
    expect(activityBound('nonsense', 'start')).toBeUndefined();
    expect(activityBound('2026-12-04T10:00:00Z', 'start')).toBeUndefined(); // dates only (YYYY-MM-DD)
  });

  it('un-assumed GIFSY_ADMIN reads platform-wide (same as the users list)', async () => {
    const { svc, prisma } = makeSvc();
    await svc.activity(owner, {});
    const and = prisma.auditLog.findMany.mock.calls[0][0].where.AND;
    expect(JSON.stringify(and)).not.toContain('clientId');
  });

  it('route: CLIENT_ADMIN / GIFSY_ADMIN only; ASM / AUDITOR / VENDOR_* → 403', () => {
    const reflector = new Reflector();
    const guard = new RolesGuard(reflector);
    const handler = (UsersController.prototype as any).activity;
    const ctx = (role: string) =>
      ({ getHandler: () => handler, getClass: () => UsersController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;
    for (const role of ['ASM', 'AUDITOR', 'VENDOR_HO', 'VENDOR_FIELD']) expect(() => guard.canActivate(ctx(role))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctx('CLIENT_ADMIN'))).toBe(true);
    expect(guard.canActivate(ctx('GIFSY_ADMIN'))).toBe(true);
  });
});

describe('UserActivityQueryDto', () => {
  it('accepts only YYYY-MM-DD dates and known actions', async () => {
    const { validate } = await import('class-validator');
    const { plainToInstance } = await import('class-transformer');
    const { UserActivityQueryDto } = await import('./dto/user-activity-query.dto');
    const errs = async (o: object) => (await validate(plainToInstance(UserActivityQueryDto, o))).length;
    expect(await errs({ from: '2026-12-01', to: '2026-12-05', action: 'PASSWORD_RESET' })).toBe(0);
    expect(await errs({ from: '2026-12-01T00:00:00Z' })).toBeGreaterThan(0);
    expect(await errs({ to: '05/12/2026' })).toBeGreaterThan(0);
    expect(await errs({ action: 'NOPE' })).toBeGreaterThan(0);
  });
});
