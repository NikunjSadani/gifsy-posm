import { config } from 'dotenv';
import { join } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  AuditAssignmentService, ASSIGNMENT_BUSY_MESSAGE, REQUEST_TX_OPTIONS, busyOr,
} from './audit-assignment.service';

config({ path: join(__dirname, '..', '..', '.env'), quiet: true } as never);

/**
 * DB-GATED integration test (real local Postgres) for the multi-auditor split engine: proves the
 * per-tenant advisory lock really serialises concurrent installation submissions (no turn taken
 * twice), and the leave / join / re-check flows end in the right holdings with audit rows written.
 * Runs in its OWN throwaway tenant (`zz-audit-assign-it`), wiped before and after.
 *
 * Skipped in the normal gate; run with:
 *   npx jest src/audit-assignment/audit-assignment.db-it --globals '{"BULK_DB_IT":true}'
 */
const run = process.env.DATABASE_URL && (globalThis as { BULK_DB_IT?: boolean }).BULK_DB_IT ? describe : describe.skip;

const SLUG = 'zz-audit-assign-it';

run('audit assignment on real Postgres', () => {
  const prisma = new PrismaService();
  const engine = new AuditAssignmentService();
  let clientId = '';
  let siteId = '';
  let fieldId = '';
  const auditors: string[] = [];

  const wipe = async () => {
    const c = await prisma.client.findUnique({ where: { slug: SLUG }, select: { id: true } });
    if (!c) return;
    const ids = (await prisma.installation.findMany({ where: { clientId: c.id }, select: { id: true } })).map((i) => i.id);
    await prisma.auditLog.deleteMany({ where: { entityType: 'INSTALLATION', entityId: { in: ids } } });
    await prisma.installation.deleteMany({ where: { clientId: c.id } });
    await prisma.recce.deleteMany({ where: { clientId: c.id } });
    await prisma.site.deleteMany({ where: { clientId: c.id } });
    await prisma.auditorRotation.deleteMany({ where: { clientId: c.id } });
    await prisma.user.deleteMany({ where: { clientId: c.id } });
    await prisma.client.delete({ where: { id: c.id } });
  };

  const holds = async () => {
    const rows = await prisma.installation.groupBy({
      by: ['assignedAuditorId'],
      where: { clientId, status: 'SUBMITTED' },
      _count: { _all: true },
    });
    return Object.fromEntries(rows.map((r) => [r.assignedAuditorId ?? 'none', r._count._all]));
  };

  /** One installation submission: create + assignNext in ONE transaction (as installation.service does). */
  const submit = async (k: number) => {
    // MANUAL recces (an outlet may carry only ONE app recce, but any number of manual ones).
    const recce = await prisma.recce.create({ data: { clientId, siteId, submittedById: fieldId, recceMode: 'MANUAL' } });
    return prisma.$transaction(async (tx) => {
      const inst = await tx.installation.create({
        data: { clientId, siteId, recceId: recce.id, submittedById: fieldId, status: 'SUBMITTED', receivedAt: new Date(Date.now() - (100 - k) * 1000) },
      });
      await engine.assignNext(tx, clientId, inst.id, fieldId);
      return inst.id;
    });
  };

  beforeAll(async () => {
    await wipe();
    const c = await prisma.client.create({ data: { slug: SLUG, name: 'Audit assign IT' } });
    clientId = c.id;
    siteId = (await prisma.site.create({ data: { clientId, code: 'S1', name: 'Site 1' } })).id;
    fieldId = (await prisma.user.create({ data: { clientId, name: 'Field', role: 'VENDOR_FIELD' } })).id;
    for (let k = 0; k < 3; k++) {
      const u = await prisma.user.create({
        data: { clientId, name: `Aud ${k}`, role: 'AUDITOR', createdAt: new Date(Date.now() - (10 - k) * 60_000) },
      });
      auditors.push(u.id);
    }
  });

  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  it('12 CONCURRENT submissions over 3 auditors → exactly 4 each (the lock keeps turns exact)', async () => {
    const ids = await Promise.all(Array.from({ length: 12 }, (_, k) => submit(k)));
    expect(new Set(ids).size).toBe(12);
    expect(await holds()).toEqual({ [auditors[0]]: 4, [auditors[1]]: 4, [auditors[2]]: 4 });
    const logs = await prisma.auditLog.count({
      where: { entityId: { in: ids }, metadata: { path: ['event'], equals: 'INSTALLATION_ASSIGNED' } },
    });
    expect(logs).toBe(12);
  });

  it('an auditor leaves → their 4 are shared 2/2 across the other two (logged AUDITOR_LEFT)', async () => {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: auditors[1] }, data: { isActive: false } });
      await engine.auditorLeft(tx, clientId, auditors[1], 'admin');
    });
    expect(await holds()).toEqual({ [auditors[0]]: 6, [auditors[2]]: 6 });
    const left = await prisma.auditLog.count({
      where: { metadata: { path: ['reason'], equals: 'AUDITOR_LEFT' }, AND: [{ metadata: { path: ['clientId'], equals: clientId } }] },
    });
    expect(left).toBe(4);
  });

  it('they come back → rebalance moves the minimum (2 from each) → 4/4/4', async () => {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: auditors[1] }, data: { isActive: true } });
      await engine.rebalance(tx, clientId, 'admin');
    });
    expect(await holds()).toEqual({ [auditors[0]]: 4, [auditors[1]]: 4, [auditors[2]]: 4 });
    const moved = await prisma.auditLog.count({
      where: { metadata: { path: ['reason'], equals: 'REBALANCE_JOIN' }, AND: [{ metadata: { path: ['clientId'], equals: clientId } }] },
    });
    expect(moved).toBe(4);
  });

  it('a submit blocked behind a long re-share fails FAST with the retry 503 (lock_timeout), and nothing is saved', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => (locked = r));
    // Tx A: an admin path holding the tenant lock (no lock_timeout) — simulates a long rebalance.
    const holder = prisma.$transaction(async (tx) => {
      await engine.lockTenant(tx, clientId);
      locked();
      await held;
    }, { timeout: 30_000 });
    await lockTaken;
    const before = await prisma.installation.count({ where: { clientId } });
    const recce = await prisma.recce.create({ data: { clientId, siteId, submittedById: fieldId, recceMode: 'MANUAL' } });
    const t0 = Date.now();
    const err = await prisma
      .$transaction(async (tx) => {
        const inst = await tx.installation.create({
          data: { clientId, siteId, recceId: recce.id, submittedById: fieldId, status: 'SUBMITTED' },
        });
        await engine.assignNext(tx, clientId, inst.id, fieldId);
      }, REQUEST_TX_OPTIONS)
      .catch((e: unknown) => busyOr(e));
    release();
    await holder;
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as Error).message).toBe(ASSIGNMENT_BUSY_MESSAGE);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(await prisma.installation.count({ where: { clientId } })).toBe(before); // rolled back
    await prisma.recce.delete({ where: { id: recce.id } });
  }, 40_000);

  it('set-based rebalance on real Postgres: 30 unassigned → 10/10/10, one log row per move', async () => {
    const extra: string[] = [];
    for (let k = 0; k < 30; k++) {
      const recce = await prisma.recce.create({ data: { clientId, siteId, submittedById: fieldId, recceMode: 'MANUAL' } });
      extra.push((await prisma.installation.create({
        data: { clientId, siteId, recceId: recce.id, submittedById: fieldId, status: 'SUBMITTED' },
      })).id);
    }
    const res = await prisma.$transaction((tx) => engine.rebalance(tx, clientId, 'admin'));
    expect(res.unassigned).toBe(0);
    expect(await holds()).toEqual({ [auditors[0]]: 14, [auditors[1]]: 14, [auditors[2]]: 14 });
    const logs = await prisma.auditLog.count({ where: { entityId: { in: extra }, metadata: { path: ['reason'], equals: 'REBALANCE_JOIN' } } });
    expect(logs).toBe(30);
  });

  it('a re-check goes back to its proposer; with the proposer gone it goes to the next in turn', async () => {
    const inst = await prisma.installation.findFirstOrThrow({ where: { clientId, assignedAuditorId: auditors[2] } });
    await prisma.installation.update({
      where: { id: inst.id },
      data: { reclassifyProposedById: auditors[2], reclassifyStatus: 'APPROVED' },
    });
    await prisma.$transaction((tx) => engine.assignRecheck(tx, clientId, inst.id, 'ho'));
    expect((await prisma.installation.findUniqueOrThrow({ where: { id: inst.id } })).assignedAuditorId).toBe(auditors[2]);

    await prisma.user.update({ where: { id: auditors[2] }, data: { isActive: false } });
    const to = await prisma.$transaction((tx) => engine.assignRecheck(tx, clientId, inst.id, 'ho'));
    expect([auditors[0], auditors[1]]).toContain(to);
    expect((await prisma.installation.findUniqueOrThrow({ where: { id: inst.id } })).assignedAuditorId).toBe(to);
  });
});
