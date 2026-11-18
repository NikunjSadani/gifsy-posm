import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { SiteBulkEngine, BulkEngineInput } from '../bulk-jobs/site-bulk.engine';
import { BulkInputError } from '../bulk-jobs/xlsx-stream-reader';
import { isCuid } from '../common/cuid';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Outlet BULK DEACTIVATE — background-job engine. Same semantics as the single soft-delete
 * (status → INACTIVE + a per-site DEACTIVATE audit with old/new snapshots), set-based and in ONE
 * transaction: an already-inactive code is a no-op success (skipped), an unknown/blank/duplicate code
 * is an error row, codes match case-insensitively + trimmed, the 25,000-row cap stops the read.
 */

function buildXlsxBuffer(codes: (string | number)[], header = 'code'): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([[header], ...codes.map((c) => [c])]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function readSheet(report: Buffer, name: string): string[][] {
  const wb = XLSX.read(report, { type: 'buffer' });
  const ws = wb.Sheets[name];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '', raw: false }) as string[][];
}

type SiteRow = {
  id: string; code: string; name: string; status: 'ACTIVE' | 'INACTIVE';
  beatName?: string; address?: string; pincode?: string;
};

function makePrisma(seed: SiteRow[]) {
  const full = (s: SiteRow) => ({
    clientId: 'c1', phone: null, lat: null, lng: null, town: null,
    rsCode: null, vendorId: null, asmUserId: null, beatName: null, address: null, pincode: null, ...s,
  });
  // findSitesByOutletCodesBulk's two scans: (1) lower() the key array, (2) the tenant's outlets + lower(code).
  const lookup = jest.fn().mockImplementation((q: Prisma.Sql) => {
    if (q.text.includes('unnest')) {
      return Promise.resolve([...new Set(((q.values as unknown[])[0] as string[]).map((c) => c.toLowerCase()))].map((k) => ({ k })));
    }
    return Promise.resolve(seed.map((s) => ({ id: s.id, code: s.code, k: s.code.toLowerCase() })));
  });
  const findMany = jest.fn().mockImplementation(({ where }: any) =>
    Promise.resolve(seed.filter((s) => where.clientId === 'c1' && where.id.in.includes(s.id)).map(full)));
  // tx.$queryRaw = the UPDATE … RETURNING "id" (only rows still ACTIVE).
  const txQueryRaw = jest.fn().mockImplementation((q: Prisma.Sql) => {
    const ids = (q.values as unknown[]).find(Array.isArray) as string[];
    return Promise.resolve(seed.filter((s) => ids.includes(s.id) && s.status === 'ACTIVE').map((s) => ({ id: s.id })));
  });
  const executeRaw = jest.fn().mockResolvedValue(1);
  const auditCreate = jest.fn().mockResolvedValue({});
  const tx = { $queryRaw: txQueryRaw, $executeRaw: executeRaw, auditLog: { create: auditCreate } };
  const $transaction = jest.fn().mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
  const prisma = { $queryRaw: lookup, site: { findMany }, $transaction } as unknown as PrismaService;
  return { prisma, lookup, findMany, txQueryRaw, executeRaw, auditCreate, $transaction };
}

const input = (buffer: Buffer): BulkEngineInput => ({
  jobId: 'job9', clientId: 'c1', actorId: 'admin1', fileName: 'x.xlsx', buffer,
});

/** prepare + commit → the FINAL outcome (what the DB actually did), plus totalRows. */
async function run(m: ReturnType<typeof makePrisma>, buffer: Buffer) {
  const prepared = await new SiteBulkEngine(m.prisma).prepareDeactivate(input(buffer));
  const outcome = await prepared.commit();
  return { totalRows: prepared.totalRows, ...outcome };
}

describe('SiteBulkEngine.prepareDeactivate (outlet bulk deactivate job)', () => {
  it('found + ACTIVE → set-based status INACTIVE (tenant-pinned, ACTIVE-guarded) + a DEACTIVATE audit per site', async () => {
    const m = makePrisma([{
      id: 's1', code: 'A1', name: 'Alpha', status: 'ACTIVE',
      beatName: 'Beat 7', address: '=cmd|x', pincode: '560001',
    }]);
    const res = await run(m, buildXlsxBuffer(['A1']));
    expect(res).toMatchObject({ totalRows: 1, updated: 1, skipped: 0, errorCount: 0 });

    const upd = m.txQueryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(upd.text).toContain(`SET "status" = 'INACTIVE'`);
    expect(upd.text).toContain(`"status" = 'ACTIVE'`);
    expect(upd.values).toEqual(['c1', ['s1']]);

    // Per-site audit = the single deactivate's entry: UPDATE, entity SITE, old/new snapshots, event.
    const audit = m.executeRaw.mock.calls[0][0] as Prisma.Sql;
    expect(audit.text).toContain('INSERT INTO "audit_logs"');
    expect(audit.text).toContain(`'UPDATE'::"AuditAction"`);
    const [actor, meta, ids, entityIds, olds, news] = audit.values as [string, string, string[], string[], string[], string[]];
    expect(actor).toBe('admin1');
    expect(JSON.parse(meta)).toMatchObject({ clientId: 'c1', event: 'DEACTIVATE' });
    expect(isCuid(ids[0])).toBe(true);
    expect(entityIds).toEqual(['s1']);
    expect(JSON.parse(olds[0])).toMatchObject({ id: 's1', code: 'A1', status: 'ACTIVE' });
    expect(JSON.parse(news[0])).toMatchObject({ id: 's1', code: 'A1', status: 'INACTIVE' });

    expect(m.auditCreate.mock.calls[0][0].data.metadata).toMatchObject({ event: 'SITE_BULK_DEACTIVATE', successCount: 1 });
    const rows = readSheet(res.report, 'Deactivated');
    expect(rows[0]).toEqual(['code', 'name', 'beat_name', 'address', 'pincode', 'action']);
    // The outlet's current beat/address/pincode; a formula-looking value is neutralised.
    expect(rows[1]).toEqual(['A1', 'Alpha', 'Beat 7', "'=cmd|x", '560001', 'Deactivated']);
  });

  it('not-found code → an error row, no update', async () => {
    const m = makePrisma([]);
    const res = await run(m, buildXlsxBuffer(['GHOST']));
    expect(res).toMatchObject({ updated: 0, errorCount: 1 });
    expect(m.txQueryRaw).not.toHaveBeenCalled();
    const rows = readSheet(res.report, 'Errors');
    expect(rows[0]).toEqual(['row_number', 'code', 'error_remarks']);
    expect(rows[1]).toEqual(['2', 'GHOST', 'outlet code not found']);
  });

  it('already-INACTIVE → a no-op success counted as skipped, labelled Already inactive', async () => {
    const m = makePrisma([{ id: 's2', code: 'B1', name: 'Beta', status: 'INACTIVE' }]);
    const res = await run(m, buildXlsxBuffer(['B1']));
    expect(res).toMatchObject({ updated: 0, skipped: 1, errorCount: 0 });
    expect(m.txQueryRaw).not.toHaveBeenCalled();
    expect(readSheet(res.report, 'Deactivated')[1]).toEqual(['B1', 'Beta', '', '', '', 'Already inactive']);
  });

  it('case-insensitive + trimmed: " shop1 " deactivates the stored "SHOP1"; a case-variant repeat is a duplicate', async () => {
    const m = makePrisma([{ id: 's2', code: 'SHOP1', name: 'Upper', status: 'ACTIVE' }]);
    const res = await run(m, buildXlsxBuffer([' shop1 ', 'SHOP1']));
    expect((m.lookup.mock.calls[0][0] as Prisma.Sql).values).toEqual([['shop1', 'SHOP1']]);
    expect((m.lookup.mock.calls[1][0] as Prisma.Sql).values).toEqual(['c1']);
    expect(m.findMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: { in: ['s2'] } });
    expect(res).toMatchObject({ updated: 1, errorCount: 1 });
    expect(readSheet(res.report, 'Deactivated')[1]).toEqual(['SHOP1', 'Upper', '', '', '', 'Deactivated']);
    expect(readSheet(res.report, 'Errors')[1].at(-1)).toMatch(/duplicate code/i);
  });

  it('an outlet deactivated by someone else between parse and commit: no audit, counted + reported "Already inactive"', async () => {
    const m = makePrisma([
      { id: 's1', code: 'A1', name: 'Alpha', status: 'ACTIVE' },
      { id: 's2', code: 'A2', name: 'Able', status: 'ACTIVE' },
    ]);
    m.txQueryRaw.mockResolvedValueOnce([{ id: 's2' }]); // s1 was flipped concurrently — not returned
    const prepared = await new SiteBulkEngine(m.prisma).prepareDeactivate(input(buildXlsxBuffer(['A1', 'A2'])));
    expect(prepared.updated).toBe(2); // the PLAN
    let persisted: { updated: number } | undefined;
    const outcome = await prepared.commit(async (o) => { persisted = o; });
    expect(outcome).toMatchObject({ updated: 1, skipped: 1, errorCount: 0 }); // what actually happened
    expect(persisted).toBe(outcome); // the report persisted inside the tx is the FINAL one
    expect(readSheet(outcome.report, 'Deactivated').slice(1)).toEqual([
      ['A1', 'Alpha', '', '', '', 'Already inactive'],
      ['A2', 'Able', '', '', '', 'Deactivated'],
    ]);
    const audit = m.executeRaw.mock.calls[0][0] as Prisma.Sql;
    expect((audit.values as unknown[])[3]).toEqual(['s2']); // entityIds: only the outlet we flipped
    expect(m.auditCreate.mock.calls[0][0].data.metadata).toMatchObject({ deactivatedCount: 1 });
  });

  it('persistReport runs INSIDE the transaction — if it fails, the commit fails (nothing saved)', async () => {
    const m = makePrisma([{ id: 's1', code: 'A1', name: 'Alpha', status: 'ACTIVE' }]);
    const prepared = await new SiteBulkEngine(m.prisma).prepareDeactivate(input(buildXlsxBuffer(['A1'])));
    await expect(prepared.commit(async () => { throw new Error('GCS down'); })).rejects.toThrow('GCS down');
  });

  it('ALL-OR-NOTHING: an audit-insert failure rejects the commit (the UPDATE in the same tx rolls back)', async () => {
    const m = makePrisma([{ id: 's1', code: 'A1', name: 'Alpha', status: 'ACTIVE' }]);
    m.executeRaw.mockRejectedValueOnce(new Error('db blip'));
    const prepared = await new SiteBulkEngine(m.prisma).prepareDeactivate(input(buildXlsxBuffer(['A1'])));
    await expect(prepared.commit()).rejects.toThrow('db blip');
    expect(m.$transaction).toHaveBeenCalledTimes(1);
    expect(m.auditCreate).not.toHaveBeenCalled();
  });

  it('17,000 codes (single-column, SheetJS-written, COMPRESSED — the staging hang shape) → prepare + commit FINISH, all deactivated', async () => {
    const seed: SiteRow[] = Array.from({ length: 17_000 }, (_, i) => ({ id: `s${i}`, code: `OUT${i}`, name: `N${i}`, status: 'ACTIVE' as const }));
    const m = makePrisma(seed);
    const ws = XLSX.utils.aoa_to_sheet([['code'], ...seed.map((s) => [s.code])]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;

    const t0 = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      run(m, buffer),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('deactivate did not finish in 150 s')), 150_000); }),
    ]).finally(() => clearTimeout(timer));
    expect(res).toMatchObject({ totalRows: 17_000, updated: 17_000, skipped: 0, errorCount: 0 });
    expect(m.txQueryRaw).toHaveBeenCalledTimes(17); // 17 set-based UPDATE chunks of 1,000
    expect(m.executeRaw).toHaveBeenCalledTimes(17); // 17 audit inserts
    expect(m.findMany).toHaveBeenCalledTimes(4); // 5,000-id load chunks
    expect(Date.now() - t0).toBeGreaterThanOrEqual(0); // (timing printed by the engine's phase log)
  }, 240_000);

  it('25,001 codes → BulkInputError before any DB work', async () => {
    const m = makePrisma([]);
    const many = Array.from({ length: 25_001 }, (_, i) => `C${i}`);
    await expect(new SiteBulkEngine(m.prisma).prepareDeactivate(input(buildXlsxBuffer(many))))
      .rejects.toThrow(/Too many rows/);
    expect(m.lookup).not.toHaveBeenCalled();
  }, 60_000);

  it('missing `code` column → BulkInputError', async () => {
    const m = makePrisma([]);
    await expect(new SiteBulkEngine(m.prisma).prepareDeactivate(input(buildXlsxBuffer(['X'], 'outlet'))))
      .rejects.toBeInstanceOf(BulkInputError);
  });
});
