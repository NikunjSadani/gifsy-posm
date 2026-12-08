import { ServiceUnavailableException } from '@nestjs/common';
import {
  AuditAssignmentService,
  ASSIGNMENT_BUSY_MESSAGE,
  isAssignmentLockTimeout,
} from './audit-assignment.service';

/**
 * Multi-auditor split engine (docs/plans/MULTI-AUDITOR-PLAN.md §4) — proofs against a small
 * in-memory fake of the Prisma transaction client (users, installations, rotation, audit log), so the
 * assertions are about OUTCOMES (who holds what), not call order. Dates are relative to now.
 */

type Row = Record<string, any>;

const now = Date.now();
const minsAgo = (m: number) => new Date(now - m * 60_000);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('not' in cond) return v !== cond.not;
      if ('in' in cond) return (cond.in as unknown[]).includes(v);
      throw new Error(`unsupported where on ${k}`);
    }
    return (v ?? null) === cond;
  });
}

function sortBy(rows: Row[], orderBy: Row[] = []): Row[] {
  return [...rows].sort((a, b) => {
    for (const o of orderBy) {
      const [k, dir] = Object.entries(o)[0] as [string, 'asc' | 'desc'];
      const av = a[k] instanceof Date ? a[k].getTime() : a[k];
      const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
      if (av < bv) return dir === 'asc' ? -1 : 1;
      if (av > bv) return dir === 'asc' ? 1 : -1;
    }
    return 0;
  });
}

function makeDb() {
  const users: Row[] = [];
  const installs: Row[] = [];
  const rotation = new Map<string, string | null>();
  const logs: Row[] = [];
  const calls: string[] = [];

  const tx = {
    $executeRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(`lock:${strings.join('?')}:${values.join(',')}`);
      return Promise.resolve(1);
    }),
    $executeRawUnsafe: jest.fn((sql: string) => {
      calls.push(`set:${sql}`);
      return Promise.resolve(0);
    }),
    user: {
      findMany: jest.fn(async ({ where, orderBy }: Row) => {
        calls.push('user.findMany');
        return sortBy(users.filter((u) => matches(u, where)), orderBy).map((u) => ({ ...u }));
      }),
      findUnique: jest.fn(async ({ where }: Row) => {
        const u = users.find((x) => x.id === where.id);
        return u ? { ...u } : null;
      }),
    },
    auditorRotation: {
      findUnique: jest.fn(async ({ where }: Row) => {
        calls.push('rotation.read');
        return rotation.has(where.clientId) ? { clientId: where.clientId, lastAuditorId: rotation.get(where.clientId) } : null;
      }),
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        rotation.set(where.clientId, rotation.has(where.clientId) ? update.lastAuditorId : create.lastAuditorId);
        return {};
      }),
    },
    installation: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const i = installs.find((x) => matches(x, where));
        return i ? { ...i } : null;
      }),
      findMany: jest.fn(async ({ where, orderBy }: Row) =>
        sortBy(installs.filter((i) => matches(i, where)), orderBy).map((i) => ({ ...i }))),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const hit = installs.filter((i) => matches(i, where));
        for (const i of hit) Object.assign(i, data);
        return { count: hit.length };
      }),
    },
    auditLog: {
      createMany: jest.fn(async ({ data }: Row) => {
        logs.push(...data);
        return { count: data.length };
      }),
    },
  };

  let seq = 0;
  const addAuditor = (id: string, over: Row = {}) => {
    seq += 1;
    users.push({ id, clientId: 'c1', role: 'AUDITOR', isActive: true, createdAt: minsAgo(10_000 - seq), ...over });
  };
  const addInstall = (id: string, over: Row = {}) => {
    seq += 1;
    installs.push({
      id, clientId: 'c1', status: 'SUBMITTED', reclassifyStatus: 'NONE', reclassifyProposedById: null,
      assignedAuditorId: null, assignedAt: null, receivedAt: minsAgo(5_000 - seq), ...over,
    });
  };
  const holds = (auditorId: string | null) =>
    installs.filter((i) => i.status === 'SUBMITTED' && (i.assignedAuditorId ?? null) === auditorId).map((i) => i.id);
  const counts = (...ids: string[]) => ids.map((id) => holds(id).length);

  return { tx, users, installs, rotation, logs, calls, addAuditor, addInstall, holds, counts };
}

const svc = new AuditAssignmentService();
const asTx = (tx: unknown) => tx as never;

describe('AuditAssignmentService — advisory lock', () => {
  it('every public method takes the per-tenant advisory lock FIRST (after a SET LOCAL lock_timeout at most)', async () => {
    for (const run of [
      (s: AuditAssignmentService, tx: never) => s.assignNext(tx, 'c1', 'i1'),
      (s: AuditAssignmentService, tx: never) => s.rebalance(tx, 'c1'),
      (s: AuditAssignmentService, tx: never) => s.auditorLeft(tx, 'c1', 'a1'),
      (s: AuditAssignmentService, tx: never) => s.assignRecheck(tx, 'c1', 'i1'),
      (s: AuditAssignmentService, tx: never) => s.lockTenant(tx, 'c1'),
    ]) {
      const db = makeDb();
      db.addAuditor('a1');
      db.addInstall('i1');
      await run(svc, asTx(db.tx));
      const first = db.calls.filter((c) => !c.startsWith('set:'))[0];
      expect(first).toMatch(/^lock:.*pg_advisory_xact_lock\(hashtext\('audit-assign:' \|\| \?/);
      expect(first).toContain(':c1');
      const lockAt = db.calls.indexOf(first);
      expect(db.calls.slice(0, lockAt).every((c) => c.startsWith('set:'))).toBe(true);
    }
  });

  it('SHORT request paths (assignNext, assignRecheck) SET LOCAL lock_timeout right before the lock; admin paths do not', async () => {
    for (const [run, short] of [
      [(s: AuditAssignmentService, tx: never) => s.assignNext(tx, 'c1', 'i1'), true],
      [(s: AuditAssignmentService, tx: never) => s.assignRecheck(tx, 'c1', 'i1'), true],
      [(s: AuditAssignmentService, tx: never) => s.rebalance(tx, 'c1'), false],
      [(s: AuditAssignmentService, tx: never) => s.auditorLeft(tx, 'c1', 'a1'), false],
      [(s: AuditAssignmentService, tx: never) => s.lockTenant(tx, 'c1'), false],
    ] as const) {
      const db = makeDb();
      db.addAuditor('a1');
      db.addInstall('i1');
      await run(svc, asTx(db.tx));
      if (short) {
        expect(db.calls[0]).toBe("set:SET LOCAL lock_timeout = '10s'");
        expect(db.calls[1]).toMatch(/^lock:/);
      } else {
        expect(db.calls.some((c) => c.startsWith('set:'))).toBe(false);
      }
    }
  });

  it('a lock timeout on a short path → ServiceUnavailableException with the retry message (never a raw 500)', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addInstall('i1');
    const pgErr = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    db.tx.$executeRaw.mockRejectedValueOnce(pgErr);
    const err = await svc.assignNext(asTx(db.tx), 'c1', 'i1').catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.message).toBe(ASSIGNMENT_BUSY_MESSAGE);
    expect(ASSIGNMENT_BUSY_MESSAGE).toBe('Work is being re-shared between auditors — please try again in a moment.');
  });

  it('recognises the lock timeout however the driver wraps it (Prisma P2010 meta / cause chain / message)', () => {
    expect(isAssignmentLockTimeout({ code: 'P2010', meta: { code: '55P03' } })).toBe(true);
    expect(isAssignmentLockTimeout({ cause: { cause: { code: '55P03' } } })).toBe(true);
    expect(isAssignmentLockTimeout(new Error('canceling statement due to lock timeout'))).toBe(true);
    expect(isAssignmentLockTimeout(new Error('unique constraint'))).toBe(false);
    expect(isAssignmentLockTimeout(null)).toBe(false);
  });

  it('other lock errors propagate unchanged', async () => {
    const db = makeDb();
    db.addInstall('i1');
    db.tx.$executeRaw.mockRejectedValueOnce(new Error('connection reset'));
    await expect(svc.assignNext(asTx(db.tx), 'c1', 'i1')).rejects.toThrow('connection reset');
  });
});

describe('AuditAssignmentService — set-based moves (big tenants hold the lock briefly)', () => {
  it('rebalance of 300 unassigned items over 3 auditors → one UPDATE per receiver, ONE audit-log insert', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 300; k++) db.addInstall(`u${k}`);
    const res = await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.counts('a1', 'a2', 'a3')).toEqual([100, 100, 100]);
    expect(db.tx.installation.updateMany.mock.calls.length).toBeLessThanOrEqual(3);
    expect(db.tx.auditLog.createMany).toHaveBeenCalledTimes(1);
    expect(db.logs).toHaveLength(300);
    expect(res).toEqual({ moved: 300, unassigned: 0 });
  });

  it('every set-based UPDATE keeps the per-row guards (tenant, SUBMITTED, not reclassify-PENDING, still held by `from`)', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    for (let k = 0; k < 5; k++) db.addInstall(`u${k}`);
    await svc.rebalance(asTx(db.tx), 'c1');
    for (const [arg] of db.tx.installation.updateMany.mock.calls) {
      expect(arg.where).toMatchObject({
        clientId: 'c1', status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: null,
      });
      expect(arg.where.id.in.length).toBeGreaterThan(1);
    }
  });

  it('auditorLeft of 300 items over 3 remaining auditors → one UPDATE per receiver, ONE audit-log insert', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3', 'a4'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 300; k++) db.addInstall(`l${k}`, { assignedAuditorId: 'a4' });
    db.users.find((u) => u.id === 'a4')!.isActive = false;
    const res = await svc.auditorLeft(asTx(db.tx), 'c1', 'a4');
    expect(db.counts('a1', 'a2', 'a3')).toEqual([100, 100, 100]);
    expect(db.tx.installation.updateMany.mock.calls.length).toBeLessThanOrEqual(3);
    expect(db.tx.auditLog.createMany).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ moved: 300, unassigned: 0 });
  });

  it('an item settled concurrently (after the read) is skipped and NOT logged; the rest still move', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 6; k++) db.addInstall(`l${k}`, { assignedAuditorId: 'a3' });
    db.users.find((u) => u.id === 'a3')!.isActive = false;
    settleAfterRead(db, 'l2');
    const res = await svc.auditorLeft(asTx(db.tx), 'c1', 'a3');
    expect(res.moved).toBe(5);
    expect(db.logs.map((l) => l.entityId).sort()).toEqual(['l0', 'l1', 'l3', 'l4', 'l5']);
    expect(db.installs.find((i) => i.id === 'l2')!.assignedAuditorId).toBe('a3'); // audited — stays credited
  });
});

/** Simulate an auditor settling `id` between the engine's read and its UPDATE. */
function settleAfterRead(db: ReturnType<typeof makeDb>, id: string) {
  const orig = db.tx.installation.findMany.getMockImplementation()!;
  db.tx.installation.findMany.mockImplementationOnce(async (args: Row) => {
    const rows = await orig(args);
    db.installs.find((i) => i.id === id)!.status = 'AUDIT_APPROVED';
    return rows;
  });
}

describe('AuditAssignmentService.rebalance — a failed move does not use up the receiver\'s turn (finding 7)', () => {
  it('2 auditors, 4 unassigned, the OLDEST settles mid-rebalance → a1 still fills to 2 (u1,u2), a2 gets u3', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 4; k++) db.addInstall(`u${k}`);
    settleAfterRead(db, 'u0');
    const res = await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.holds('a1')).toEqual(['u1', 'u2']);
    expect(db.holds('a2')).toEqual(['u3']);
    expect(res).toEqual({ moved: 3, unassigned: 0 });
    expect(db.logs).toHaveLength(3);
  });
});

describe('AuditAssignmentService.assignNext — stranded unassigned work is picked up (finding 3)', () => {
  it('unassigned pending items (e.g. created before deploy) are dealt OLDEST first, then the new item', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    db.addInstall('s0');
    db.addInstall('s1');
    db.addInstall('s2');
    db.addInstall('pend', { reclassifyStatus: 'PENDING' }); // with HO — never placed
    db.addInstall('done', { status: 'AUDIT_APPROVED' }); // audited — never placed
    db.addInstall('new1');
    const to = await svc.assignNext(asTx(db.tx), 'c1', 'new1', 'vf1');
    expect(db.installs.map((i) => [i.id, i.assignedAuditorId])).toEqual([
      ['s0', 'a1'], ['s1', 'a2'], ['s2', 'a1'], ['pend', null], ['done', null], ['new1', 'a2'],
    ]);
    expect(to).toBe('a2');
    expect(db.rotation.get('c1')).toBe('a2');
    expect(db.logs.map((l) => [l.entityId, l.metadata.reason])).toEqual([
      ['s0', 'NEW'], ['s1', 'NEW'], ['s2', 'NEW'], ['new1', 'NEW'],
    ]);
  });

  it('0 active auditors → stranded items stay unassigned (nothing moves)', async () => {
    const db = makeDb();
    db.addInstall('s0');
    db.addInstall('new1');
    await svc.assignNext(asTx(db.tx), 'c1', 'new1');
    expect(db.holds(null)).toEqual(['s0', 'new1']);
    expect(db.logs).toHaveLength(0);
  });
});

describe('AuditAssignmentService.assignNext (new work, take turns)', () => {
  it('100 items over 4 auditors → 25 each, in rotation order', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3', 'a4'].forEach((a) => db.addAuditor(a));
    // Each item is submitted (and assigned) before the next arrives — as in production.
    for (let k = 0; k < 100; k++) {
      db.addInstall(`i${k}`);
      await svc.assignNext(asTx(db.tx), 'c1', `i${k}`, 'vf1');
    }
    expect(db.counts('a1', 'a2', 'a3', 'a4')).toEqual([25, 25, 25, 25]);
    expect(db.installs[0].assignedAuditorId).toBe('a1');
    expect(db.installs[1].assignedAuditorId).toBe('a2');
    expect(db.installs[4].assignedAuditorId).toBe('a1');
    expect(db.installs[0].assignedAt).toBeInstanceOf(Date);
    expect(db.rotation.get('c1')).toBe('a4');
  });

  it('rotation order is createdAt then id; inactive users and other roles never get work', async () => {
    const db = makeDb();
    const t = minsAgo(100);
    db.users.push(
      { id: 'b', clientId: 'c1', role: 'AUDITOR', isActive: true, createdAt: t },
      { id: 'a', clientId: 'c1', role: 'AUDITOR', isActive: true, createdAt: t },
      { id: 'x', clientId: 'c1', role: 'AUDITOR', isActive: false, createdAt: minsAgo(200) },
      { id: 'y', clientId: 'c1', role: 'AUDITOR_ADMIN', isActive: true, createdAt: minsAgo(300) },
      { id: 'z', clientId: 'c2', role: 'AUDITOR', isActive: true, createdAt: minsAgo(400) },
    );
    for (const i of ['i1', 'i2', 'i3']) {
      db.addInstall(i);
      await svc.assignNext(asTx(db.tx), 'c1', i);
    }
    expect(db.installs.map((i) => i.assignedAuditorId)).toEqual(['a', 'b', 'a']);
  });

  it('0 active auditors → stays unassigned (no throw), nothing logged', async () => {
    const db = makeDb();
    db.addInstall('i1');
    await expect(svc.assignNext(asTx(db.tx), 'c1', 'i1')).resolves.toBeNull();
    expect(db.installs[0].assignedAuditorId).toBeNull();
    expect(db.logs).toHaveLength(0);
  });

  it('logs INSTALLATION_ASSIGNED with {from, to, reason: NEW}', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addInstall('i1');
    await svc.assignNext(asTx(db.tx), 'c1', 'i1', 'vf1');
    expect(db.logs).toHaveLength(1);
    expect(db.logs[0]).toMatchObject({
      actorId: 'vf1', action: 'UPDATE', entityType: 'INSTALLATION', entityId: 'i1',
      metadata: { clientId: 'c1', event: 'INSTALLATION_ASSIGNED', from: null, to: 'a1', reason: 'NEW' },
    });
  });

  it('lastAuditorId gone inactive → starts at the first auditor sorting after where it was', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3', 'a4'].forEach((a) => db.addAuditor(a));
    db.users.find((u) => u.id === 'a2')!.isActive = false;
    db.rotation.set('c1', 'a2');
    db.addInstall('i1');
    await svc.assignNext(asTx(db.tx), 'c1', 'i1');
    expect(db.installs[0].assignedAuditorId).toBe('a3');
  });

  it('lastAuditorId was the LAST in order and is now inactive → wraps to the first', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3'].forEach((a) => db.addAuditor(a));
    db.users.find((u) => u.id === 'a3')!.isActive = false;
    db.rotation.set('c1', 'a3');
    db.addInstall('i1');
    await svc.assignNext(asTx(db.tx), 'c1', 'i1');
    expect(db.installs[0].assignedAuditorId).toBe('a1');
  });

  it('lastAuditorId no longer exists at all → starts at index 0', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    db.rotation.set('c1', 'deleted-user');
    db.addInstall('i1');
    await svc.assignNext(asTx(db.tx), 'c1', 'i1');
    expect(db.installs[0].assignedAuditorId).toBe('a1');
  });
});

describe('AuditAssignmentService.rebalance (an auditor joins — rule 2)', () => {
  it('10 items / 4 auditors → 3,3,2,2 and the next new item goes to the first "2"', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    // 10 items arrive while only a1 exists.
    for (let k = 0; k < 10; k++) {
      db.addInstall(`i${k}`);
      await svc.assignNext(asTx(db.tx), 'c1', `i${k}`);
    }
    ['a2', 'a3', 'a4'].forEach((a) => db.addAuditor(a));
    await svc.rebalance(asTx(db.tx), 'c1', 'admin1');
    // Owner 2026-12-08 (finding 4): the extras go to whoever ALREADY holds more (a1 keeps 3 → fewest
    // moves); ties broken in rotation order (a1 was last → a2, a3, a4): a2 gets the other extra.
    expect(db.counts('a1', 'a2', 'a3', 'a4')).toEqual([3, 3, 2, 2]);
    expect(db.logs.filter((l) => l.metadata.reason === 'REBALANCE_JOIN')).toHaveLength(7); // a1 gives exactly 10 - 3
    // The next new item goes to the first auditor (in rotation order) WITHOUT an extra: a3.
    db.addInstall('new1');
    await svc.assignNext(asTx(db.tx), 'c1', 'new1');
    expect(db.installs.find((i) => i.id === 'new1')!.assignedAuditorId).toBe('a3');
  });

  it('owner rule (finding 4): A=3, B=2, C joins → A gives 1 to C → 2/2/1, exactly ONE move', async () => {
    const db = makeDb();
    ['A', 'B'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 3; k++) db.addInstall(`a${k}`, { assignedAuditorId: 'A' });
    for (let k = 0; k < 2; k++) db.addInstall(`b${k}`, { assignedAuditorId: 'B' });
    db.rotation.set('c1', 'B');
    db.addAuditor('C');
    const res = await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.counts('A', 'B', 'C')).toEqual([2, 2, 1]);
    expect(res).toEqual({ moved: 1, unassigned: 0 });
    expect(db.logs).toHaveLength(1);
    expect(db.logs[0]).toMatchObject({ entityId: 'a2', metadata: { from: 'A', to: 'C', reason: 'REBALANCE_JOIN' } });
    // C (fewest) takes the next new item.
    db.addInstall('new1');
    expect(await svc.assignNext(asTx(db.tx), 'c1', 'new1')).toBe('C');
  });

  it('finding 4 tie-break: equal holders → rotation order decides who keeps the extra', async () => {
    const db = makeDb();
    ['A', 'B'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 3; k++) db.addInstall(`a${k}`, { assignedAuditorId: 'A' });
    for (let k = 0; k < 3; k++) db.addInstall(`b${k}`, { assignedAuditorId: 'B' });
    db.addInstall('x0', { assignedAuditorId: 'A' }); // A=4, B=3 … make it a tie instead:
    db.installs.find((i) => i.id === 'x0')!.status = 'AUDIT_APPROVED';
    db.rotation.set('c1', 'A'); // rotation starts at B
    db.addAuditor('C');
    db.addAuditor('D');
    // total 6 / 4 → base 1, extra 2. A and B tie at 3 → both get the extras: 2/2/1/1, 2 moves.
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.counts('A', 'B', 'C', 'D')).toEqual([2, 2, 1, 1]);
    expect(db.logs).toHaveLength(2);
  });

  it('fresh rotation: 10 / 4 → 3,3,2,2 (a1,a2 get the extras) and the next item goes to a3', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3', 'a4'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 10; k++) db.addInstall(`i${k}`); // all unassigned
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.counts('a1', 'a2', 'a3', 'a4')).toEqual([3, 3, 2, 2]);
    db.addInstall('new1');
    await svc.assignNext(asTx(db.tx), 'c1', 'new1');
    expect(db.installs.find((i) => i.id === 'new1')!.assignedAuditorId).toBe('a3');
  });

  it('moves the MINIMUM: over-target auditors give away only their NEWEST items; assignedAt resets', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addAuditor('a2');
    const old = minsAgo(999);
    for (let k = 0; k < 6; k++) db.addInstall(`x${k}`, { assignedAuditorId: 'a1', assignedAt: old });
    for (let k = 0; k < 2; k++) db.addInstall(`y${k}`, { assignedAuditorId: 'a2', assignedAt: old });
    db.rotation.set('c1', 'a2');
    db.addAuditor('a3');
    await svc.rebalance(asTx(db.tx), 'c1');
    // total 8 / 3 → base 2, extra 2: the extras go to the biggest holders (a1:6, a2:2) → a1:3, a2:3,
    // a3:2. a1 gives its 3 newest (a3 takes 2, a2 takes 1).
    expect(db.counts('a1', 'a2', 'a3')).toEqual([3, 3, 2]);
    expect(db.holds('a1')).toEqual(['x0', 'x1', 'x2']); // oldest kept
    expect([...db.holds('a3'), ...db.holds('a2').filter((id) => id.startsWith('x'))].sort()).toEqual(['x3', 'x4', 'x5']);
    expect(db.logs).toHaveLength(3); // exactly the moved items, nothing else
    for (const id of ['x3', 'x4', 'x5']) {
      const i = db.installs.find((r) => r.id === id)!;
      expect(i.assignedAt.getTime()).toBeGreaterThan(old.getTime());
    }
    expect(db.installs.find((r) => r.id === 'x0')!.assignedAt).toBe(old);
    expect(db.logs[0]).toMatchObject({
      metadata: { event: 'INSTALLATION_REASSIGNED', from: 'a1', to: 'a3', reason: 'REBALANCE_JOIN' },
    });
  });

  it('unassigned items are placed first (oldest first) before anyone gives work away', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addInstall('u0'); // unassigned (oldest)
    db.addInstall('u1');
    db.addInstall('h0', { assignedAuditorId: 'a1' });
    db.addInstall('h1', { assignedAuditorId: 'a1' });
    db.addAuditor('a2');
    db.rotation.set('c1', 'a1');
    await svc.rebalance(asTx(db.tx), 'c1');
    // total 4 / 2 = 2 each; a1 already holds 2 → keeps them; a2 takes the two unassigned.
    expect(db.holds('a1')).toEqual(['h0', 'h1']);
    expect(db.holds('a2')).toEqual(['u0', 'u1']);
    expect(db.logs.map((l) => l.metadata.event)).toEqual(['INSTALLATION_ASSIGNED', 'INSTALLATION_ASSIGNED']);
  });

  it('items held by a user who is no longer an active auditor are treated as unassigned', async () => {
    const db = makeDb();
    db.addAuditor('gone', { isActive: false });
    db.addAuditor('a1');
    db.addInstall('o1', { assignedAuditorId: 'gone' });
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.holds('a1')).toEqual(['o1']);
  });

  it('re-checks are never moved but DO count toward their auditor\'s total; reclassify-PENDING ignored', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    for (let k = 0; k < 4; k++) {
      db.addInstall(`r${k}`, { assignedAuditorId: 'a1', reclassifyProposedById: 'a1', reclassifyStatus: 'APPROVED' });
    }
    db.addInstall('m0', { assignedAuditorId: 'a1' });
    db.addInstall('m1', { assignedAuditorId: 'a1' });
    db.addInstall('p0', { assignedAuditorId: 'a1', reclassifyStatus: 'PENDING' }); // with HO — untouched
    db.rotation.set('c1', 'a1');
    db.addAuditor('a2');
    await svc.rebalance(asTx(db.tx), 'c1');
    // total counted = 6 → 3 each. a1 must shed 3 but only 2 are movable → both movable go.
    expect(db.holds('a2').sort()).toEqual(['m0', 'm1']);
    expect(db.holds('a1').sort()).toEqual(['p0', 'r0', 'r1', 'r2', 'r3']);
  });

  it('a re-check whose owner is no longer active is movable (it would otherwise be stranded)', async () => {
    const db = makeDb();
    db.addAuditor('gone', { isActive: false });
    db.addAuditor('a1');
    db.addInstall('r0', { assignedAuditorId: null, reclassifyProposedById: 'gone', reclassifyStatus: 'APPROVED' });
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.holds('a1')).toEqual(['r0']);
  });

  it('already balanced → moves nothing and logs nothing', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addAuditor('a2');
    db.addInstall('i0', { assignedAuditorId: 'a1' });
    db.addInstall('i1', { assignedAuditorId: 'a2' });
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.logs).toHaveLength(0);
    expect(db.tx.installation.updateMany).not.toHaveBeenCalled();
  });

  it('0 active auditors → no-op', async () => {
    const db = makeDb();
    db.addInstall('i0');
    await expect(svc.rebalance(asTx(db.tx), 'c1')).resolves.toMatchObject({ moved: 0 });
    expect(db.installs[0].assignedAuditorId).toBeNull();
  });

  it('only SUBMITTED items are considered (audited items stay credited where they are)', async () => {
    const db = makeDb();
    db.addAuditor('a1');
    db.addInstall('done', { status: 'AUDIT_APPROVED', assignedAuditorId: 'a1' });
    db.addInstall('done2', { status: 'AUDIT_APPROVED', assignedAuditorId: 'a1' });
    db.addAuditor('a2');
    await svc.rebalance(asTx(db.tx), 'c1');
    expect(db.installs.every((i) => i.assignedAuditorId === 'a1')).toBe(true);
  });
});

describe('AuditAssignmentService.auditorLeft (rule 5)', () => {
  it('their pending items are dealt OLDEST first, taking turns, across the remaining auditors', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3'].forEach((a) => db.addAuditor(a));
    for (let k = 0; k < 5; k++) db.addInstall(`l${k}`, { assignedAuditorId: 'a2' });
    db.addInstall('pend', { assignedAuditorId: 'a2', reclassifyStatus: 'PENDING' });
    db.addInstall('done', { assignedAuditorId: 'a2', status: 'AUDIT_APPROVED' });
    db.users.find((u) => u.id === 'a2')!.isActive = false;
    db.rotation.set('c1', 'a2');
    await svc.auditorLeft(asTx(db.tx), 'c1', 'a2', 'admin1');
    // after a2 comes a3, then a1 …
    expect(db.installs.slice(0, 5).map((i) => i.assignedAuditorId)).toEqual(['a3', 'a1', 'a3', 'a1', 'a3']);
    // reclassify-PENDING stays (HO has it); audited items stay credited.
    expect(db.installs.find((i) => i.id === 'pend')!.assignedAuditorId).toBe('a2');
    expect(db.installs.find((i) => i.id === 'done')!.assignedAuditorId).toBe('a2');
    expect(db.rotation.get('c1')).toBe('a3');
    expect(db.logs).toHaveLength(5);
    expect(db.logs[0]).toMatchObject({
      actorId: 'admin1', metadata: { event: 'INSTALLATION_REASSIGNED', from: 'a2', to: 'a3', reason: 'AUDITOR_LEFT' },
    });
  });

  it('works even if called while the leaving user is still an active AUDITOR row (excluded)', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    db.addInstall('l0', { assignedAuditorId: 'a1' });
    await svc.auditorLeft(asTx(db.tx), 'c1', 'a1');
    expect(db.holds('a2')).toEqual(['l0']);
  });

  it('nobody left → items become unassigned, and every one is logged', async () => {
    const db = makeDb();
    db.addAuditor('a1', { isActive: false });
    db.addInstall('l0', { assignedAuditorId: 'a1', assignedAt: minsAgo(5) });
    db.addInstall('l1', { assignedAuditorId: 'a1', assignedAt: minsAgo(5) });
    const res = await svc.auditorLeft(asTx(db.tx), 'c1', 'a1');
    expect(db.holds(null)).toEqual(['l0', 'l1']);
    expect(db.installs[0].assignedAt).toBeNull();
    expect(res).toMatchObject({ moved: 0, unassigned: 2 });
    expect(db.logs.map((l) => l.metadata)).toEqual([
      expect.objectContaining({ from: 'a1', to: null, reason: 'AUDITOR_LEFT' }),
      expect.objectContaining({ from: 'a1', to: null, reason: 'AUDITOR_LEFT' }),
    ]);
  });
});

describe('AuditAssignmentService.assignRecheck (rule 7)', () => {
  it('goes back to the proposing auditor when still active (assignedAt reset)', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    const old = minsAgo(60);
    db.addInstall('i1', { assignedAuditorId: 'a1', assignedAt: old, reclassifyProposedById: 'a1', reclassifyStatus: 'APPROVED' });
    await svc.assignRecheck(asTx(db.tx), 'c1', 'i1', 'ho1');
    expect(db.installs[0].assignedAuditorId).toBe('a1');
    expect(db.installs[0].assignedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(db.rotation.has('c1')).toBe(false); // no turn consumed
  });

  it('proposer no longer active → assigned like new work (next in rotation), logged RECHECK', async () => {
    const db = makeDb();
    ['a1', 'a2', 'a3'].forEach((a) => db.addAuditor(a));
    db.users.find((u) => u.id === 'a1')!.isActive = false;
    db.rotation.set('c1', 'a2');
    db.addInstall('i1', { assignedAuditorId: 'a1', reclassifyProposedById: 'a1', reclassifyStatus: 'APPROVED' });
    await svc.assignRecheck(asTx(db.tx), 'c1', 'i1', 'ho1');
    expect(db.installs[0].assignedAuditorId).toBe('a3');
    expect(db.rotation.get('c1')).toBe('a3');
    expect(db.logs[0]).toMatchObject({
      actorId: 'ho1', metadata: { event: 'INSTALLATION_REASSIGNED', from: 'a1', to: 'a3', reason: 'RECHECK' },
    });
  });

  it('proposer was HO (not an auditor) but the current assignee is an active auditor → stays with them', async () => {
    const db = makeDb();
    ['a1', 'a2'].forEach((a) => db.addAuditor(a));
    db.users.push({ id: 'ho1', clientId: 'c1', role: 'CLIENT_ADMIN', isActive: true, createdAt: minsAgo(1) });
    db.addInstall('i1', { assignedAuditorId: 'a2', reclassifyProposedById: 'ho1', reclassifyStatus: 'APPROVED' });
    await svc.assignRecheck(asTx(db.tx), 'c1', 'i1', 'ho1');
    expect(db.installs[0].assignedAuditorId).toBe('a2');
    expect(db.logs).toHaveLength(0);
  });

  it('proposer inactive and no auditors at all → unassigned (logged)', async () => {
    const db = makeDb();
    db.addAuditor('a1', { isActive: false });
    db.addInstall('i1', { assignedAuditorId: 'a1', reclassifyProposedById: 'a1', reclassifyStatus: 'APPROVED' });
    await svc.assignRecheck(asTx(db.tx), 'c1', 'i1');
    expect(db.installs[0].assignedAuditorId).toBeNull();
    expect(db.logs[0]).toMatchObject({ metadata: { from: 'a1', to: null, reason: 'RECHECK' } });
  });
});
