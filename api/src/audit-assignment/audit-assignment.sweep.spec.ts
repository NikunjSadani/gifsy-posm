import { Logger } from '@nestjs/common';
import { AuditAssignmentSweep } from './audit-assignment.sweep';

/**
 * Finding 3 — one-shot startup sweep: for each tenant with unassigned pending items AND ≥1 active
 * auditor, run rebalance in its own transaction; log counts; never crash boot.
 */
describe('AuditAssignmentSweep (startup catch-up)', () => {
  const make = () => {
    const prisma = {
      installation: { groupBy: jest.fn() },
      user: { groupBy: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown, _opts?: unknown) => cb('TX')),
    };
    const engine = { rebalance: jest.fn() };
    const sweep = new AuditAssignmentSweep(prisma as never, engine as never);
    return { prisma, engine, sweep };
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('rebalances ONLY tenants that have unassigned pending items and ≥1 active auditor, one tx each', async () => {
    const { prisma, engine, sweep } = make();
    prisma.installation.groupBy.mockResolvedValue([
      { clientId: 'c1', _count: { _all: 3 } },
      { clientId: 'c2', _count: { _all: 5 } },
    ]);
    prisma.user.groupBy.mockResolvedValue([{ clientId: 'c1', _count: { _all: 2 } }]);
    engine.rebalance.mockResolvedValue({ moved: 3, unassigned: 0 });
    await sweep.onApplicationBootstrap();
    expect(prisma.installation.groupBy.mock.calls[0][0].where).toEqual({
      status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: null,
    });
    expect(prisma.user.groupBy.mock.calls[0][0].where).toMatchObject({
      clientId: { in: ['c1', 'c2'] }, role: 'AUDITOR', isActive: true,
    });
    expect(engine.rebalance).toHaveBeenCalledTimes(1);
    expect(engine.rebalance).toHaveBeenCalledWith('TX', 'c1', null);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('nothing stranded → no rebalance, no auditor query', async () => {
    const { prisma, engine, sweep } = make();
    prisma.installation.groupBy.mockResolvedValue([]);
    await sweep.onApplicationBootstrap();
    expect(prisma.user.groupBy).not.toHaveBeenCalled();
    expect(engine.rebalance).not.toHaveBeenCalled();
  });

  it('one tenant failing is logged LOUDLY and the others still run; boot never throws', async () => {
    const { prisma, engine, sweep } = make();
    prisma.installation.groupBy.mockResolvedValue([
      { clientId: 'c1', _count: { _all: 1 } },
      { clientId: 'c2', _count: { _all: 1 } },
    ]);
    prisma.user.groupBy.mockResolvedValue([
      { clientId: 'c1', _count: { _all: 1 } },
      { clientId: 'c2', _count: { _all: 1 } },
    ]);
    engine.rebalance.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ moved: 1, unassigned: 0 });
    await expect(sweep.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(engine.rebalance).toHaveBeenCalledTimes(2);
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('c1'));
  });

  it('the discovery query itself failing never crashes boot (logged as an error)', async () => {
    const { prisma, sweep } = make();
    prisma.installation.groupBy.mockRejectedValue(new Error('db down'));
    await expect(sweep.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});
