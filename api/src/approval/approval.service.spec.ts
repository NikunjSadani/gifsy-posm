import { ConflictException, ForbiddenException, NotFoundException, StreamableFile } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Prisma } from '@prisma/client';
import { Readable } from 'node:stream';
import * as XLSX from 'xlsx';
import { ApprovalService } from './approval.service';
import { RejectRecceDto } from './dto/reject-recce.dto';
import { RecordsQueryDto, RecordsStage } from './dto/records-query.dto';
import { RecceModeFilter } from '../common/recce-mode-filter';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';

/**
 * A stub ReportsService for the ApprovalService constructor. The records drill-down export now
 * delegates to `reports.outletExecutionXlsxStream`; every other ApprovalService path ignores it.
 * Returns a jest.fn so the recordsXlsx tests can assert the delegation (user / mode / siteIds).
 */
function makeReports() {
  const outletExecutionXlsxStream = jest.fn(
    (_user: JwtPayload, _q: { mode?: string }, _opts: { siteIds?: Set<string>; onlyRecceIds?: Set<string> }) =>
      Readable.from(['stub-xlsx']),
  );
  return {
    reports: { outletExecutionXlsxStream } as unknown as ReportsService,
    outletExecutionXlsxStream,
  };
}

/** Drain a streamed xlsx to its parsed rows (AOA of the first sheet). */
function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}
async function readStreamedRows(file: StreamableFile): Promise<string[][]> {
  const buf = await collect(file.getStream());
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, blankrows: false, defval: '' });
}

/** A Prisma "record to update/delete does not exist" error — what a 0-row guarded write throws. */
const notFoundError = () =>
  new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
    code: 'P2025',
    clientVersion: 'x',
  } as never);

/**
 * Wave-2 ASM approval — SECURITY + transition proofs.
 * Locks: ASM sees only own-site recces; ASM cannot approve a foreign-site recce (403);
 * reject requires a valid reason code; double-approve → 409; bulk skips out-of-scope.
 */
function makePrisma() {
  const fns: Record<string, any> = {
    recce: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    site: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    installation: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    reccePosm: { count: jest.fn().mockResolvedValue(0), groupBy: jest.fn().mockResolvedValue([]) },
    installPosm: { count: jest.fn().mockResolvedValue(0) },
    posmType: { findMany: jest.fn().mockResolvedValue([]) },
    imageHash: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn().mockResolvedValue({}), createMany: jest.fn().mockResolvedValue({}) },
  };
  // Supports BOTH the array form and the interactive-callback form (bulkApprove uses the latter,
  // passing the same mock object as the tx client).
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(fns)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

const user = (over: Partial<JwtPayload>): JwtPayload => ({
  sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'T', ...over,
});

// ── A tiny IN-MEMORY Prisma: evaluates the where-subset these services build (equality, null,
// {not}, {in}, {isNot}, to-one relation filters, `some` on a to-many, AND/OR/NOT) against fixture
// rows — so tests assert what a query RETURNS, not just the shape of the where. ────────────────
function memMatch(row: any, where: any): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    if (k === 'AND') { if (!(Array.isArray(v) ? v : [v]).every((w) => memMatch(row, w))) return false; continue; }
    if (k === 'OR') { if (!(v as any[]).some((w) => memMatch(row, w))) return false; continue; }
    if (k === 'NOT') { if ((Array.isArray(v) ? v : [v]).some((w) => memMatch(row, w))) return false; continue; }
    const val = row?.[k];
    if (v === null) { if (val != null) return false; continue; }
    if (typeof v === 'object' && !(v instanceof Date)) {
      const o = v as Record<string, any>;
      if ('not' in o) { if (o.not === null ? val == null : val === o.not) return false; continue; }
      if ('in' in o) { if (!o.in.includes(val)) return false; continue; }
      if ('isNot' in o) { if (o.isNot === null ? val == null : !memMatch(val, o.isNot)) return false; continue; }
      if ('some' in o) { if (!Array.isArray(val) || !val.some((x) => memMatch(x, o.some))) return false; continue; }
      if ('none' in o) { if (Array.isArray(val) && val.some((x) => memMatch(x, o.none))) return false; continue; }
      if (val == null || !memMatch(val, o)) return false; // to-one relation filter
      continue;
    }
    if (val !== v) return false;
  }
  return true;
}

/** A recce fixture row (+ its optional installation), carrying its site relation. */
function mkRecce(o: {
  id: string; site: Record<string, any>; recceMode: string; status: string; hoReviewStatus: string;
  approvedById?: string | null; installed?: string;
}) {
  const capturedAt = new Date('2026-10-01T00:00:00Z');
  const base = {
    id: o.id, clientId: o.site.clientId, siteId: o.site.id, site: o.site,
    status: o.status, recceMode: o.recceMode, hoReviewStatus: o.hoReviewStatus,
    approvedById: o.approvedById ?? null, approvedBy: null, reviewedAt: null,
    hoReviewedBy: null, hoReviewedAt: null, submittedBy: { id: 'u1', name: 'F' },
    rejectionReasonCode: null, rejectionReason: null, hoRejectionReasonCode: null, hoRejectionReason: null,
    capturedAt, receivedAt: capturedAt, createdAt: capturedAt, version: 1, observedOutletName: null,
    captureLat: null, captureLng: null, captureAccuracy: null, distanceMeters: null, geoFenceOk: null,
    posms: [] as unknown[],
  };
  const installation = o.installed
    ? {
        id: o.installed, clientId: o.site.clientId, siteId: o.site.id, recceId: o.id, site: o.site,
        status: 'SUBMITTED', hoReviewStatus: 'NONE', capturedAt, receivedAt: capturedAt, createdAt: capturedAt,
        recce: { recceMode: o.recceMode, capturedAt }, posms: [] as unknown[],
        auditedBy: null, auditedAt: null, hoReviewedBy: null, hoReviewedAt: null, isDirect: false,
      }
    : null;
  return { ...base, installation };
}

function makeMemPrisma(data: { recces: ReturnType<typeof mkRecce>[] }) {
  const recces = data.recces;
  const installs = recces.flatMap((r) => (r.installation ? [r.installation] : []));
  const siteMap = new Map<string, any>();
  for (const r of recces) {
    if (!siteMap.has(r.site.id)) {
      siteMap.set(r.site.id, { status: 'ACTIVE', lat: null, lng: null, createdAt: r.createdAt, ...r.site, recces: [] });
    }
    siteMap.get(r.site.id).recces.push(r);
  }
  const sites = [...siteMap.values()];
  const page = (rows: any[], a: any = {}) => {
    let out = rows.filter((r) => memMatch(r, a.where));
    if (a.distinct?.includes('siteId')) {
      const seen = new Set<string>();
      out = out.filter((r) => (seen.has(r.siteId) ? false : (seen.add(r.siteId), true)));
    }
    return out.slice(a.skip ?? 0, a.take != null ? (a.skip ?? 0) + a.take : undefined);
  };
  const model = (rows: any[]) => ({
    findMany: jest.fn(async (a: any = {}) => page(rows, a)),
    findFirst: jest.fn(async (a: any = {}) => rows.find((r) => memMatch(r, a.where)) ?? null),
    count: jest.fn(async (a: any = {}) => rows.filter((r) => memMatch(r, a.where)).length),
    update: jest.fn(),
    updateMany: jest.fn(async () => ({ count: 0 })),
  });
  const fns: Record<string, any> = {
    recce: model(recces),
    installation: model(installs),
    site: model(sites),
    reccePosm: { groupBy: jest.fn(async () => []) },
    posmType: { findMany: jest.fn(async () => []) },
    imageHash: { findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(), createMany: jest.fn() },
  };
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(fns) : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

describe('ApprovalService.listQueue — scoping', () => {
  it('ASM: where pins the tenant AND site.asmUserId = user.sub, status SUBMITTED', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), {});
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.site).toEqual({ asmUserId: 'asm-7' });
    expect(where.status).toBe('SUBMITTED');
  });

  it('CLIENT_ADMIN: tenant-scoped, no site narrowing', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {});
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.site).toBeUndefined();
  });

  it('GIFSY_ADMIN un-assumed: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), {});
    expect(fns.recce.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('ASM site filter merges into (never overwrites) the asm-territory pin', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { town: 'Pune' });
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where.site).toEqual({ asmUserId: 'asm-7', town: { contains: 'Pune', mode: 'insensitive' } });
  });
});

describe('ApprovalService.approve — transition + scope re-check on the mutation', () => {
  it('ASM approves an own-site SUBMITTED recce → APPROVED + stamps approvedById/reviewedAt', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    fns.recce.update.mockResolvedValue({ id: 'r1', status: 'APPROVED' });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1');
    const data = fns.recce.update.mock.calls[0][0].data;
    expect(data.status).toBe('APPROVED');
    expect(data.approvedById).toBe('asm-7');
    expect(data.reviewedAt).toBeInstanceOf(Date);
    // ASM approve hands the recce to the HO review stage (no longer unlocks install directly).
    expect(data.hoReviewStatus).toBe('PENDING');
    const audit = fns.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ action: 'APPROVE', entityType: 'RECCE', entityId: 'r1', actorId: 'asm-7' });
  });

  it('Fix 3: the transition + its audit row run inside ONE $transaction (atomic)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    const order: string[] = [];
    fns.recce.update.mockImplementation(async () => { order.push('update'); return { id: 'r1', status: 'APPROVED' }; });
    fns.auditLog.create.mockImplementation(async () => { order.push('audit'); return {}; });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1');
    // A single transaction wraps both writes, in order (state change then append-only audit).
    expect(fns.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['update', 'audit']);
  });

  it('ASM cannot approve a FOREIGN-site recce → 403, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r9', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'someone-else' } });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r9'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('a recce id outside the caller tenant → 404 (findFirst carried the clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(svc.approve(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'other')).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other', clientId: 'c1' });
  });

  it('double-approve (already APPROVED) → 409, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'APPROVED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('A2: a concurrent approve whose guarded write matches 0 rows → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    // Pre-read still sees SUBMITTED (both racers pass assertSubmitted)...
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    // ...but the status-guarded update matches 0 rows because the winner already flipped it.
    fns.recce.update.mockRejectedValue(notFoundError());
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1'),
    ).rejects.toBeInstanceOf(ConflictException);
    // The write is status-guarded, and the loser writes NO audit row.
    expect(fns.recce.update.mock.calls[0][0].where).toEqual({ id: 'r1', status: 'SUBMITTED' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('A2: a concurrent reject whose guarded write matches 0 rows → 409, NO second audit row', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    fns.recce.update.mockRejectedValue(notFoundError());
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.reject(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1', { reasonCode: 'BLURRY' } as RejectRecceDto),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fns.recce.update.mock.calls[0][0].where).toEqual({ id: 'r1', status: 'SUBMITTED' });
    expect(fns.auditLog.create).not.toHaveBeenCalled();
  });

  it('un-assumed GIFSY_ADMIN approve issues NO clientId filter (platform-wide)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'cX', site: { asmUserId: null } });
    fns.recce.update.mockResolvedValue({ id: 'r1', status: 'APPROVED' });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.approve(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), 'r1');
    expect(fns.recce.findFirst.mock.calls[0][0].where.clientId).toBeUndefined();
  });
});

describe('ApprovalService.reject — transition', () => {
  it('rejects a SUBMITTED recce → REJECTED + reason code, audit REJECT', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'SUBMITTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    fns.recce.update.mockResolvedValue({ id: 'r1', status: 'REJECTED' });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.reject(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1', { reasonCode: 'BLURRY' } as RejectRecceDto);
    const data = fns.recce.update.mock.calls[0][0].data;
    expect(data.status).toBe('REJECTED');
    expect(data.rejectionReasonCode).toBe('BLURRY');
    expect(fns.auditLog.create.mock.calls[0][0].data.action).toBe('REJECT');
  });

  it('reject on an already-REJECTED recce → 409', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'r1', status: 'REJECTED', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.reject(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1', { reasonCode: 'OTHER' } as RejectRecceDto),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('RejectRecceDto — a valid reason code is required', () => {
  it('rejects an unknown reasonCode', async () => {
    const dto = plainToInstance(RejectRecceDto, { reasonCode: 'NOT_A_CODE' });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'reasonCode')).toBe(true);
  });

  it('rejects a missing reasonCode', async () => {
    const dto = plainToInstance(RejectRecceDto, { reason: 'text only' });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'reasonCode')).toBe(true);
  });

  it('accepts a known reasonCode', async () => {
    const dto = plainToInstance(RejectRecceDto, { reasonCode: 'GEO_MISMATCH', reason: 'too far' });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });
});

describe('ApprovalService.bulkApprove — scoped, approve-only, skips out-of-scope', () => {
  it('approves in-scope SUBMITTED recces and SKIPS foreign-site / non-submitted / missing', async () => {
    const { prisma, fns } = makePrisma();
    // First findMany = the scoped candidate read (with site); the second (status APPROVED + select)
    // is the A3 transitioned re-select inside the transaction.
    fns.recce.findMany.mockImplementation((args: any) => {
      if (args?.where?.status === 'APPROVED') return Promise.resolve([{ id: 'ok' }]);
      return Promise.resolve([
        { id: 'ok', status: 'SUBMITTED', site: { asmUserId: 'asm-7' } },
        { id: 'foreign', status: 'SUBMITTED', site: { asmUserId: 'other' } },
        { id: 'done', status: 'APPROVED', site: { asmUserId: 'asm-7' } },
        // 'missing' is absent from the result set entirely.
      ]);
    });
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.bulkApprove(
      user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }),
      { ids: ['ok', 'foreign', 'done', 'missing'] },
    );
    expect(res.approvedIds).toEqual(['ok']);
    expect(res.approvedCount).toBe(1);
    const reasons = Object.fromEntries(res.skipped.map((s) => [s.id, s.reason]));
    expect(reasons).toEqual({ foreign: 'FORBIDDEN', done: 'INVALID_STATUS_APPROVED', missing: 'NOT_FOUND' });
    // Only the approvable id is written, guarded on status SUBMITTED.
    expect(fns.recce.updateMany.mock.calls[0][0].where).toMatchObject({ id: { in: ['ok'] }, status: 'SUBMITTED' });
    // Bulk approve also hands each approved recce to the HO review stage (hoReviewStatus PENDING).
    expect(fns.recce.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'APPROVED', hoReviewStatus: 'PENDING' });
    // Audit rows reflect the transitioned set, not the pre-read candidate list.
    expect(fns.auditLog.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ entityId: 'ok', action: 'APPROVE', entityType: 'RECCE' }),
    ]);
  });

  it('approves nothing when every id is out of scope (no write, no audit)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([{ id: 'foreign', status: 'SUBMITTED', site: { asmUserId: 'other' } }]);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.bulkApprove(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { ids: ['foreign'] });
    expect(res.approvedCount).toBe(0);
    expect(fns.recce.updateMany).not.toHaveBeenCalled();
    expect(fns.auditLog.createMany).not.toHaveBeenCalled();
  });

  it('A3: reports the ACTUAL transitioned count/ids when a race already flipped some candidates', async () => {
    const { prisma, fns } = makePrisma();
    // Both ids pass scope + were SUBMITTED at read time → both candidates.
    // But between the read and the guarded write, a concurrent request flipped 'ok2', so the
    // re-select by THIS call's stamp returns only 'ok1'.
    fns.recce.findMany.mockImplementation((args: any) => {
      if (args?.where?.status === 'APPROVED') return Promise.resolve([{ id: 'ok1' }]);
      return Promise.resolve([
        { id: 'ok1', status: 'SUBMITTED', site: { asmUserId: 'asm-7' } },
        { id: 'ok2', status: 'SUBMITTED', site: { asmUserId: 'asm-7' } },
      ]);
    });
    // The guarded updateMany only flips the row still SUBMITTED.
    fns.recce.updateMany.mockResolvedValue({ count: 1 });
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.bulkApprove(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { ids: ['ok1', 'ok2'] });

    // Count + ids reflect only what THIS call transitioned — never the over-reported candidate list.
    expect(res.approvedIds).toEqual(['ok1']);
    expect(res.approvedCount).toBe(1);
    // The race-skipped candidate is surfaced as skipped, not silently claim-approved.
    expect(res.skipped).toContainEqual({ id: 'ok2', reason: 'INVALID_STATUS_RACE' });
    // Audit rows are appended ONLY for the transitioned id (no phantom 'ok2' APPROVE row).
    const auditData = fns.auditLog.createMany.mock.calls[0][0].data;
    expect(auditData).toHaveLength(1);
    expect(auditData[0]).toMatchObject({ entityId: 'ok1', action: 'APPROVE' });
  });
});

describe('ApprovalService.getRecce — scoped detail read (any status)', () => {
  const recceRow = () => ({
    id: 'r1', status: 'SUBMITTED', version: 1, clientId: 'c1',
    capturedAt: new Date(), receivedAt: new Date(),
    geoFenceOk: true, distanceMeters: null, captureAccuracy: 10, captureLat: null, captureLng: null,
    site: { id: 's1', code: 'A1', name: 'Site A1', town: 'Pune', lat: null, lng: null },
    submittedBy: { id: 'u1', name: 'Field' },
    posms: [],
  });

  it('ASM: findFirst pins tenant + site.asmUserId + id; returns the mapped item', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(recceRow());
    const svc = new ApprovalService(prisma, makeReports().reports);
    const item = await svc.getRecce(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1');
    const where = fns.recce.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ id: 'r1', clientId: 'c1', site: { asmUserId: 'asm-7' } });
    expect(item).toMatchObject({ id: 'r1', status: 'SUBMITTED' });
    expect(item.integrity.duplicatePhoto).toBe(false);
  });

  it('maps per-POSM qualityFlags: normalises a stored object and yields null when absent/legacy', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({
      ...recceRow(),
      posms: [
        {
          id: 'p1', slotNo: 1, posmType: { id: 't1', code: 'A', name: 'Board' },
          dimensions: null, photo: null, markup: null,
          qualityFlags: { blur: true, blank: true, lowLight: false, overexposed: true, lowAccuracy: false },
        },
        // Legacy recce: column was NULL before the feature existed.
        {
          id: 'p2', slotNo: 2, posmType: { id: 't2', code: 'B', name: 'Shelf' },
          dimensions: null, photo: null, markup: null, qualityFlags: null,
        },
      ],
    });
    const svc = new ApprovalService(prisma, makeReports().reports);
    const item = await svc.getRecce(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1');
    expect(item.posms[0].qualityFlags).toEqual({
      blur: true, blank: true, lowLight: false, overexposed: true, lowAccuracy: false,
    });
    expect(item.posms[1].qualityFlags).toBeNull();
  });

  it('an id outside the caller scope (findFirst → null) → 404', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.getRecce(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'x'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('CLIENT_ADMIN: tenant-scoped, no site narrowing', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(recceRow());
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.getRecce(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), 'r1');
    const where = fns.recce.findFirst.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.site).toBeUndefined();
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId filter)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(recceRow());
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.getRecce(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), 'r1');
    expect(fns.recce.findFirst.mock.calls[0][0].where.clientId).toBeUndefined();
  });
});

describe('ApprovalService.waterfall — scoped counts', () => {
  it('ASM: site/recce/install counts all carry the asm-territory pin', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.waterfall(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }));
    expect(fns.site.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-7' });
    expect(fns.recce.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-7' } });
    // ASM-approved recce count = recces an ASM actually signed off (status APPROVED && approvedById
    // set) — NOT a recceMode proxy. A MANUAL / resubmitted-then-HO-approved APP recce leaves
    // approvedById null, so neither is counted.
    expect(fns.recce.count.mock.calls[1][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-7' }, status: 'APPROVED', approvedById: { not: null } });
    // HO-approved / installable count also pins hoReviewStatus APPROVED — the subset that is installable.
    expect(fns.recce.count.mock.calls[2][0].where).toEqual({
      clientId: 'c1', site: { asmUserId: 'asm-7' }, status: 'APPROVED', hoReviewStatus: 'APPROVED',
    });
    // Pending-install: HO-approved recces with no installation of THEIR OWN (recce-level
    // `installation: null`, not site-level) — the ASM site-territory pin survives untouched.
    expect(fns.recce.count.mock.calls[3][0].where).toEqual({
      clientId: 'c1',
      site: { asmUserId: 'asm-7' },
      status: 'APPROVED',
      hoReviewStatus: 'APPROVED',
      installation: null,
    });
    // audited = the SHARED outcome rule (AUDIT_APPROVED or an HO-overruled audit reject).
    expect(fns.installation.count.mock.calls[1][0].where).toMatchObject({
      AND: [{ OR: [{ status: 'AUDIT_APPROVED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }] }],
    });
  });

  it('reports ASM-approved (approved) and HO-approved (hoApproved) as DISTINCT counts', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.count.mockResolvedValue(10);
    // recce.count order: recced, approved (ASM), hoApproved (installable), pendingInstall.
    fns.recce.count
      .mockResolvedValueOnce(8) // recced
      .mockResolvedValueOnce(6) // ASM-approved (status APPROVED)
      .mockResolvedValueOnce(4) // HO-approved (status APPROVED && hoReviewStatus APPROVED)
      .mockResolvedValueOnce(1); // pendingInstall (HO-approved, no installation yet)
    fns.installation.count
      .mockResolvedValueOnce(3) // installed
      .mockResolvedValueOnce(2); // audited
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.waterfall(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }));
    expect(res).toEqual({
      totalSites: 10, recced: 8, approved: 6, hoApproved: 4, installed: 3, audited: 2, pendingInstall: 1,
      // Distinct-outlet coverage for the % tiles (findMany defaults to [] → 0 here).
      sitesRecced: 0, sitesInstalled: 0,
      // Echo of the funnel toggle (omitted → ALL).
      recceMode: 'ALL',
    });
    // hoApproved (4) is a strict subset of approved (6) — never conflated.
    expect(res.hoApproved).toBeLessThanOrEqual(res.approved as number);
  });
});

describe('ApprovalService — R3: the ASM lane excludes MANUAL recces', () => {
  it('listQueue is APP-only (recceMode APP added to the queue where)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), {});
    expect(fns.recce.findMany.mock.calls[0][0].where.recceMode).toBe('APP');
  });

  it('getRecce filters to APP recces (a manual id → 404)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.getRecce(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'x'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.findFirst.mock.calls[0][0].where.recceMode).toBe('APP');
  });

  it('approve on a MANUAL recce → 404 (it belongs to the HO console, never the ASM stage)', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'rM', status: 'SUBMITTED', clientId: 'c1', recceMode: 'MANUAL', site: { asmUserId: 'asm-7' } });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'rM'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('reject on a MANUAL recce → 404, never updates', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue({ id: 'rM', status: 'SUBMITTED', clientId: 'c1', recceMode: 'MANUAL', site: { asmUserId: 'asm-7' } });
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.reject(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'rM', { reasonCode: 'OTHER' } as RejectRecceDto),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('bulkApprove candidate read is APP-only (manual ids never enter the candidate set)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.bulkApprove(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { ids: ['x'] });
    expect(fns.recce.findMany.mock.calls[0][0].where.recceMode).toBe('APP');
  });
});

describe('ApprovalService — resubmitted (HO-bound) recces are excluded from the ASM lane', () => {
  it('listQueue pins hoReviewStatus NONE (a resubmitted SUBMITTED+APP recce is HO-bound, not ASM)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.listQueue(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), {});
    expect(fns.recce.findMany.mock.calls[0][0].where.hoReviewStatus).toBe('NONE');
  });

  it('approve load guard pins hoReviewStatus NONE → a resubmitted recce (PENDING) is a scoped miss (404)', async () => {
    const { prisma, fns } = makePrisma();
    // The hoReviewStatus:'NONE' predicate excludes the resubmitted recce → findFirst returns null.
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.approve(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.findFirst.mock.calls[0][0].where.hoReviewStatus).toBe('NONE');
    expect(fns.recce.update).not.toHaveBeenCalled();
  });

  it('reject load guard also pins hoReviewStatus NONE', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findFirst.mockResolvedValue(null);
    const svc = new ApprovalService(prisma, makeReports().reports);
    await expect(
      svc.reject(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), 'r1', { reasonCode: 'BLURRY' } as RejectRecceDto),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fns.recce.findFirst.mock.calls[0][0].where.hoReviewStatus).toBe('NONE');
  });

  it('bulkApprove candidate read pins hoReviewStatus NONE (resubmitted recces never enter the set)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.bulkApprove(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { ids: ['x'] });
    expect(fns.recce.findMany.mock.calls[0][0].where.hoReviewStatus).toBe('NONE');
  });
});

describe('ApprovalService.records — scoped per-tile drill-down', () => {
  it('outlets: scoped site.findMany (ASM-territory pin) + empty byElementType + null recceId', async () => {
    const { prisma, fns } = makePrisma();
    fns.site.findMany.mockResolvedValue([
      { id: 's1', code: 'A1', name: 'Site A1', town: 'Pune', status: 'ACTIVE' },
    ]);
    fns.site.count.mockResolvedValue(1);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.OUTLETS });
    expect(fns.site.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-7' });
    expect(res.items[0]).toMatchObject({ id: 's1', outletCode: 'A1', outletName: 'Site A1', town: 'Pune', recceId: null, status: 'ACTIVE' });
    // Enriched: outlet universe has no capture/element data; human status label; vendor null on mock.
    expect(res.items[0]).toMatchObject({ recceDate: null, elementSummary: null, dimensions: null, vendorName: null, statusLabel: 'Active' });
    expect(res.byElementType).toEqual([]);
    expect(res).toMatchObject({ total: 1, limit: 50 });
    // Keyset: no page index in the response, and the first page carries no cursor/skip.
    expect(res).not.toHaveProperty('page');
    expect(fns.site.findMany.mock.calls[0][0]).not.toHaveProperty('cursor');
    expect(fns.site.findMany.mock.calls[0][0]).not.toHaveProperty('skip');
    // The outlet stage never touches the element breakdown query.
    expect(fns.reccePosm.groupBy).not.toHaveBeenCalled();
  });

  it('recce: scoped recce.findMany (any status), recceId set only for APP (manual un-linked), newest-first', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      { id: 'r1', status: 'SUBMITTED', recceMode: 'APP', site: { code: 'A1', name: 'Site A1', town: 'Pune' } },
      { id: 'rM', status: 'SUBMITTED', recceMode: 'MANUAL', site: { code: 'A2', name: 'Site A2', town: null } },
    ]);
    fns.recce.count.mockResolvedValue(2);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.RECCE });
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-7' } });
    // STABLE composite order: createdAt (newest-first) + an `id` tiebreaker so pagination is
    // deterministic (no row straddles two pages / gets skipped on page≥2).
    expect(fns.recce.findMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    // APP recce → linkable; MANUAL recce still listed (counts toward the tile) but recceId null.
    expect(res.items[0]).toMatchObject({ id: 'r1', outletCode: 'A1', outletName: 'Site A1', town: 'Pune', recceId: 'r1', status: 'SUBMITTED', statusLabel: 'Submitted' });
    expect(res.items[1]).toMatchObject({ id: 'rM', outletCode: 'A2', outletName: 'Site A2', town: null, recceId: null, status: 'SUBMITTED' });
  });

  it('asm-approved: status APPROVED && approvedById set (manual + resubmitted-then-HO-approved APP excluded)', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.records(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.ASM_APPROVED });
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-7' }, status: 'APPROVED', approvedById: { not: null } });
  });

  it('ho-approved: adds status APPROVED && hoReviewStatus APPROVED', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.HO_APPROVED });
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
  });

  it('pending-install: recce-level installation:null with the ASM site pin preserved; breakdown rides the same where', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.records(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.PENDING_INSTALL });
    const where = {
      clientId: 'c1', site: { asmUserId: 'asm-7' },
      status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: null,
    };
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual(where);
    // The element breakdown is grouped over the SAME scoped recce where (via the parent relation).
    expect(fns.reccePosm.groupBy.mock.calls[0][0].where).toEqual({ recce: where });
  });

  it('installed: scoped installation.findMany; recceId null; breakdown rides installPosm→installation scope', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValue([
      { id: 'i1', status: 'SUBMITTED', site: { code: 'A1', name: 'Site A1', town: 'Pune' } },
    ]);
    fns.installation.count.mockResolvedValue(1);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.INSTALLED });
    const installWhere = { clientId: 'c1', site: { asmUserId: 'asm-7' } };
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual(installWhere);
    expect(res.items[0]).toMatchObject({ id: 'i1', outletCode: 'A1', outletName: 'Site A1', town: 'Pune', recceId: null, status: 'SUBMITTED', statusLabel: 'Submitted', statusTone: 'info' });
    // Installed element lines = ReccePosm rows with a linked InstallPosm whose installation is in scope.
    expect(fns.reccePosm.groupBy.mock.calls[0][0].where).toEqual({ installPosm: { installation: installWhere } });
  });

  it('byElementType: groups element lines by PosmType (code+name, line count) busiest-first', async () => {
    const { prisma, fns } = makePrisma();
    fns.reccePosm.groupBy.mockResolvedValue([
      { posmTypeId: 't1', _count: { _all: 2 } },
      { posmTypeId: 't2', _count: { _all: 5 } },
    ]);
    fns.posmType.findMany.mockResolvedValue([
      { id: 't1', code: 'A', name: 'Board' },
      { id: 't2', code: 'B', name: 'Shelf' },
    ]);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.RECCE });
    expect(res.byElementType).toEqual([
      { code: 'B', name: 'Shelf', count: 5 },
      { code: 'A', name: 'Board', count: 2 },
    ]);
  });

  it('pagination: defaults limit 50, caps limit at 200, and the first page has no cursor/skip', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.RECCE, limit: 9999 });
    expect(res.limit).toBe(200);
    // Keyset first page: a bare `take`, no offset `skip` and no `cursor`.
    const call = fns.recce.findMany.mock.calls[0][0];
    expect(call.take).toBe(200);
    expect(call.cursor).toBeUndefined();
    expect(call.skip).toBeUndefined();
  });

  it('KEYSET next page: afterId seeks PAST the cursor (cursor + skip:1) and SKIPS the element rollup', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.findMany.mockResolvedValue([
      { id: 'r9', status: 'SUBMITTED', recceMode: 'APP', site: { code: 'A9', name: 'Site A9', town: 't' } },
    ]);
    fns.recce.count.mockResolvedValue(10);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), {
      stage: RecordsStage.RECCE,
      afterId: 'r5',
      limit: 50,
    } as any);
    const call = fns.recce.findMany.mock.calls[0][0];
    expect(call.cursor).toEqual({ id: 'r5' });
    expect(call.skip).toBe(1);
    expect(call.take).toBe(50);
    expect(call.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    // The total count still rides along for the FE header…
    expect(res.total).toBe(10);
    // …but a cursor page never re-sums the whole-stage element rollup.
    expect(fns.reccePosm.groupBy).not.toHaveBeenCalled();
    expect(res.byElementType).toEqual([]);
  });

  it('un-assumed GIFSY_ADMIN: platform-wide (no clientId filter) on a records stage', async () => {
    const { prisma, fns } = makePrisma();
    const svc = new ApprovalService(prisma, makeReports().reports);
    await svc.records(user({ role: 'GIFSY_ADMIN', clientId: 'gifsy', assumed: false }), { stage: RecordsStage.RECCE });
    expect(fns.recce.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
  });

  it('ENRICHED recce row: recceDate, vendor, element summary, W×H, human status label', async () => {
    const { prisma, fns } = makePrisma();
    const captured = new Date('2026-10-20T06:30:00.000Z');
    fns.recce.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: 'APPROVED',
        recceMode: 'APP',
        hoReviewStatus: 'PENDING',
        capturedAt: captured,
        site: { code: 'A1', name: 'Site A1', town: 'Pune', vendor: { name: 'Vendor One' } },
        posms: [{ dimensions: { width: 4, height: 3, unit: 'ft' }, posmType: { name: 'Glow Sign Board' } }],
      },
    ]);
    fns.recce.count.mockResolvedValue(1);
    const svc = new ApprovalService(prisma, makeReports().reports);
    const res = await svc.records(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.RECCE });
    expect(res.items[0]).toEqual({
      id: 'r1',
      outletCode: 'A1',
      outletName: 'Site A1',
      town: 'Pune',
      recceId: 'r1',
      status: 'APPROVED',
      recceDate: captured,
      vendorName: 'Vendor One',
      elementSummary: 'Glow Sign Board',
      dimensions: '4 × 3 ft',
      statusLabel: 'ASM approved', // APPROVED + HO PENDING → mid-pipeline (matches the report)
      statusTone: 'approved',
    });
  });
});

describe('ApprovalService.recordsXlsx — delegates to the shared full-column report builder', () => {
  it('a recce stage resolves the matched outlet siteIds and hands them to the report builder (recce mode)', async () => {
    const { prisma, fns } = makePrisma();
    // The stage's matched recces resolve to a DISTINCT siteId set (the outlets the export covers).
    fns.recce.findMany.mockResolvedValueOnce([{ id: 'r1', siteId: 's1' }, { id: 'r2', siteId: 's1' }, { id: 'r3', siteId: 's2' }]);
    const { reports, outletExecutionXlsxStream } = makeReports();
    const svc = new ApprovalService(prisma, reports);

    const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
    const file = await svc.recordsXlsx(u, { stage: RecordsStage.RECCE });
    expect(file).toBeInstanceOf(StreamableFile);

    // The resolution runs against the SAME scoped recce `where` and pulls each matched recce's id + site.
    const resolveCall = fns.recce.findMany.mock.calls[0][0];
    expect(resolveCall.select).toEqual({ id: true, siteId: true });

    // The builder is invoked with the caller, recce mode, the resolved siteIds AND — record-strict —
    // the matched recce ids, so the sheet is EXACTLY those recces.
    expect(outletExecutionXlsxStream).toHaveBeenCalledTimes(1);
    const [callUser, reportQ, opts] = outletExecutionXlsxStream.mock.calls[0] as any[];
    expect(callUser).toBe(u);
    // `all` (not `recce`) so the OUTLETS stage keeps its "Not started" rows; record-strict here anyway.
    expect(reportQ).toEqual({ mode: 'all' });
    expect([...opts.siteIds!].sort()).toEqual(['s1', 's2']);
    expect([...opts.onlyRecceIds!].sort()).toEqual(['r1', 'r2', 'r3']);
  });

  it('the install stage uses installed mode and resolves siteIds from the installations', async () => {
    const { prisma, fns } = makePrisma();
    fns.installation.findMany.mockResolvedValueOnce([{ siteId: 's9', recceId: 'r9' }]);
    const { reports, outletExecutionXlsxStream } = makeReports();
    const svc = new ApprovalService(prisma, reports);

    await svc.recordsXlsx(user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.INSTALLED });
    const [, reportQ, opts] = outletExecutionXlsxStream.mock.calls[0] as any[];
    expect(reportQ).toEqual({ mode: 'installed' });
    expect([...opts.siteIds!]).toEqual(['s9']);
    expect([...opts.onlyRecceIds!]).toEqual(['r9']); // the installations' recces, record-strict
    expect(fns.installation.findMany.mock.calls[0][0].select).toEqual({ siteId: true, recceId: true });
  });

  it('ASM export is TERRITORY-SCOPED (isolation): the siteId resolution query is pinned to site.asmUserId', async () => {
    const { prisma, fns } = makePrisma();
    const { reports } = makeReports();
    const svc = new ApprovalService(prisma, reports);
    await svc.recordsXlsx(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), { stage: RecordsStage.RECCE });
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', site: { asmUserId: 'asm-7' } });
  });
});

// ── Execution-funnel All / App / Manual toggle (FUNNEL-RECCE-MODE-TOGGLE-PLAN.md) ──────────────
describe('ApprovalService — recceMode funnel toggle (waterfall + records)', () => {
  it('waterfall ALL / omitted: identical queries; echoes ALL', async () => {
    const a = makePrisma();
    const b = makePrisma();
    const u = user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' });
    await new ApprovalService(a.prisma, makeReports().reports).waterfall(u);
    const res = await new ApprovalService(b.prisma, makeReports().reports).waterfall(u, RecceModeFilter.ALL);
    expect(b.fns.recce.count.mock.calls).toEqual(a.fns.recce.count.mock.calls);
    expect(b.fns.installation.count.mock.calls).toEqual(a.fns.installation.count.mock.calls);
    expect(b.fns.recce.findMany.mock.calls).toEqual(a.fns.recce.findMany.mock.calls);
    expect(JSON.stringify(a.fns.recce.count.mock.calls)).not.toContain('recceMode');
    expect(res.recceMode).toBe('ALL');
  });

  it('waterfall APP: every recce/install stage narrowed ON TOP of the ASM-territory pin; outlet universe untouched', async () => {
    const { prisma, fns } = makePrisma();
    const res = await new ApprovalService(prisma, makeReports().reports).waterfall(
      user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), RecceModeFilter.APP,
    );
    const pin = { clientId: 'c1', site: { asmUserId: 'asm-7' } };
    expect(fns.site.count.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-7' }); // D2
    const rc = fns.recce.count.mock.calls.map((c: any[]) => c[0].where);
    expect(rc[0]).toEqual({ ...pin, recceMode: 'APP' });
    expect(rc[1]).toEqual({ ...pin, recceMode: 'APP', status: 'APPROVED', approvedById: { not: null } });
    expect(rc[2]).toEqual({ ...pin, recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
    expect(rc[3]).toEqual({ ...pin, status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: null, recceMode: 'APP' });
    const ic = fns.installation.count.mock.calls.map((c: any[]) => c[0].where);
    expect(ic[0]).toEqual({ ...pin, recce: { recceMode: 'APP' } });
    expect(ic[1]).toEqual({
      ...pin, recce: { recceMode: 'APP' },
      AND: [{ OR: [{ status: 'AUDIT_APPROVED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }] }],
    });
    // Distinct-outlet coverage (% tiles inside the Recce / Installed cards) is narrowed too.
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ ...pin, recceMode: 'APP' });
    expect(fns.installation.findMany.mock.calls[0][0].where).toEqual({ ...pin, recce: { recceMode: 'APP' } });
    expect(res.recceMode).toBe('APP');
  });

  it('waterfall MANUAL: ASM-approved is null (N/A — matches summary), no ASM-approved count issued', async () => {
    const { prisma, fns } = makePrisma();
    fns.recce.count.mockResolvedValue(5);
    const res = await new ApprovalService(prisma, makeReports().reports).waterfall(
      user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), RecceModeFilter.MANUAL,
    );
    expect(res.approved).toBeNull();
    expect(res.recceMode).toBe('MANUAL');
    expect(fns.recce.count.mock.calls.some((c: any[]) => 'approvedById' in c[0].where)).toBe(false);
    // Other stages are still counted (narrowed to MANUAL).
    expect(res.recced).toBe(5);
    expect(res.hoApproved).toBe(5);
    // Under APP / ALL it stays a number.
    const app = makePrisma();
    expect(typeof (await new ApprovalService(app.prisma, makeReports().reports).waterfall(user({}), RecceModeFilter.APP)).approved).toBe('number');
  });

  it('records: ho-approved narrows by recceMode; installed by recce.recceMode; outlets IGNORE it (D2)', async () => {
    const asm = user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' });
    const r = makePrisma();
    await new ApprovalService(r.prisma, makeReports().reports).records(asm, { stage: RecordsStage.HO_APPROVED, recceMode: RecceModeFilter.MANUAL });
    expect(r.fns.recce.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', site: { asmUserId: 'asm-7' }, status: 'APPROVED', hoReviewStatus: 'APPROVED', recceMode: 'MANUAL',
    });
    expect(r.fns.recce.count.mock.calls[0][0].where).toEqual(r.fns.recce.findMany.mock.calls[0][0].where);

    const i = makePrisma();
    await new ApprovalService(i.prisma, makeReports().reports).records(asm, { stage: RecordsStage.INSTALLED, recceMode: RecceModeFilter.APP });
    expect(i.fns.installation.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', site: { asmUserId: 'asm-7' }, recce: { recceMode: 'APP' },
    });

    const o = makePrisma();
    await new ApprovalService(o.prisma, makeReports().reports).records(asm, { stage: RecordsStage.OUTLETS, recceMode: RecceModeFilter.APP });
    expect(o.fns.site.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', asmUserId: 'asm-7' });
  });

  it('records.xlsx honours recceMode through the shared plan', async () => {
    const { prisma, fns } = makePrisma();
    const { reports } = makeReports();
    await new ApprovalService(prisma, reports).recordsXlsx(
      user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.RECCE, recceMode: RecceModeFilter.APP },
    );
    expect(fns.recce.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', recceMode: 'APP' });
  });

  it('RecordsQueryDto: recceMode=foo → validation error (400); valid values pass', async () => {
    const bad = await validate(plainToInstance(RecordsQueryDto, { stage: 'recce', recceMode: 'foo' }));
    expect(bad.map((e) => e.property)).toContain('recceMode');
    for (const ok of [undefined, 'ALL', 'APP', 'MANUAL']) {
      expect(await validate(plainToInstance(RecordsQueryDto, { stage: 'recce', recceMode: ok }))).toHaveLength(0);
    }
  });
});

// ── D5: an HO-rejected-then-recaptured APP recce keeps approvedById but stays OUT of the ASM lane ──
describe('ApprovalService — D5: SUBMITTED + approvedById (re-captured after HO reject) is never ASM work', () => {
  // The ASM-lane queries are EVALUATED against a real in-memory dataset (not compared literal-to-literal),
  // so these prove the actual query the service builds excludes a re-captured recce.
  const asm7Site = { id: 's1', clientId: 'c1', asmUserId: 'asm-7', code: 'S1', name: 'S1', town: null, vendor: null };
  const recaptured = mkRecce({ id: 'rRecap', site: asm7Site, status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'PENDING', approvedById: 'asm-1' });
  const genuine = mkRecce({ id: 'rAsm', site: { ...asm7Site, id: 's2' }, status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' });

  it('listQueue: the ACTUAL ASM-queue query returns the genuine ASM-pending recce and NOT the re-captured one (approvedById + PENDING)', async () => {
    const mem = makeMemPrisma({ recces: [recaptured, genuine] });
    const res = await new ApprovalService(mem.prisma, makeReports().reports).listQueue(user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' }), {});
    expect(res.items.map((i) => i.id)).toEqual(['rAsm']);
    expect(res.total).toBe(1);
  });

  it('bulkApprove + approve: a re-captured recce is never a candidate (NOT_FOUND / 404), even though it carries approvedById', async () => {
    const mem = makeMemPrisma({ recces: [recaptured, genuine] });
    const svc = new ApprovalService(mem.prisma, makeReports().reports);
    const asm = user({ role: 'ASM', sub: 'asm-7', clientId: 'c1' });
    const res = await svc.bulkApprove(asm, { ids: ['rRecap'] });
    expect(res).toMatchObject({ approvedCount: 0, skipped: [{ id: 'rRecap', reason: 'NOT_FOUND' }] });
    await expect(svc.approve(asm, 'rRecap')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('ASM-approved records: a SUBMITTED re-capture carrying approvedById is NOT listed as ASM-approved (needs status APPROVED)', async () => {
    const approved = mkRecce({ id: 'rOk', site: asm7Site, status: 'APPROVED', recceMode: 'APP', hoReviewStatus: 'APPROVED', approvedById: 'asm-1' });
    const mem = makeMemPrisma({ recces: [recaptured, approved] });
    const res = await new ApprovalService(mem.prisma, makeReports().reports).records(
      user({ role: 'CLIENT_ADMIN', clientId: 'c1' }), { stage: RecordsStage.ASM_APPROVED },
    );
    expect(res.items.map((i) => i.id)).toEqual(['rOk']);
    expect(res.total).toBe(1);
  });
});

// ── Audit fix: the records Excel is RECORD-STRICT — its row count equals the list total ──────────
describe('ApprovalService.recordsXlsx — row count equals the on-screen list total (every stage × mode)', () => {
  // s1: an ASM-approved+HO-approved+installed APP recce, an HO-approved MANUAL (not installed), and a
  //     MANUAL awaiting HO. s2: an HO-approved+installed MANUAL and an ASM-rejected APP recce.
  // Without record-strict filtering every recce at a matched outlet becomes a row (the dev bug:
  // ho-approved MANUAL list 12 vs Excel 17).
  const s1 = { id: 's1', clientId: 'c1', asmUserId: 'asm-7', code: 'S1', name: 'One', town: null, vendor: null };
  const s2 = { id: 's2', clientId: 'c1', asmUserId: 'asm-7', code: 'S2', name: 'Two', town: null, vendor: null };
  const rA = mkRecce({ id: 'rA', site: s1, recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED', approvedById: 'asm-7', installed: 'iA' });
  const rM1 = mkRecce({ id: 'rM1', site: s1, recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED' });
  const rM2 = mkRecce({ id: 'rM2', site: s1, recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING' });
  const rM3 = mkRecce({ id: 'rM3', site: s2, recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED', installed: 'iM3' });
  const rB = mkRecce({ id: 'rB', site: s2, recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'NONE' });
  const all = [rA, rM1, rM2, rM3, rB];

  const stages = [RecordsStage.RECCE, RecordsStage.ASM_APPROVED, RecordsStage.HO_APPROVED, RecordsStage.PENDING_INSTALL, RecordsStage.INSTALLED];
  const modes = [undefined, RecceModeFilter.ALL, RecceModeFilter.APP, RecceModeFilter.MANUAL];

  for (const stage of stages) {
    for (const recceMode of modes) {
      it(`${stage} × ${recceMode ?? 'omitted'}: Excel data rows === list total`, async () => {
        const mem = makeMemPrisma({ recces: all });
        // A REAL ReportsService over the same in-memory data — the actual outlet-execution row builder.
        const reports = new ReportsService(mem.prisma, {} as never, {} as never);
        const svc = new ApprovalService(mem.prisma, reports);
        const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
        const list = await svc.records(u, { stage, recceMode, limit: 200 });
        const rows = await readStreamedRows(await svc.recordsXlsx(u, { stage, recceMode }));
        expect(rows.length - 1).toBe(list.total); // minus the header row
      });
    }
  }

  it('sanity: ho-approved × MANUAL is 2 records (rM1, rM3) and the Excel has exactly 2 rows, not every recce at s1/s2', async () => {
    const mem = makeMemPrisma({ recces: all });
    const svc = new ApprovalService(mem.prisma, new ReportsService(mem.prisma, {} as never, {} as never));
    const u = user({ role: 'CLIENT_ADMIN', clientId: 'c1' });
    const q = { stage: RecordsStage.HO_APPROVED, recceMode: RecceModeFilter.MANUAL };
    expect((await svc.records(u, q)).total).toBe(2);
    expect((await readStreamedRows(await svc.recordsXlsx(u, q))).length - 1).toBe(2);
  });
});
