import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { SiteBulkEngine, BulkEngineInput } from '../bulk-jobs/site-bulk.engine';
import { BulkInputError } from '../bulk-jobs/xlsx-stream-reader';
import * as bulkReport from '../bulk-jobs/bulk-report';
import { SITE_UPLOAD_HEADERS } from './sites.constants';
import { isCuid } from '../common/cuid';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Outlet BULK UPLOAD — background-job engine (bulk-jobs/site-bulk.engine.ts). Ported from the old
 * synchronous SitesService.bulkUpload spec: the SAME validation, messages and report columns, now
 * proven against the set-based save (one INSERT … unnest for new rows, one UPDATE … FROM unnest for
 * existing rows — a NULL value = blank cell = keep the stored value) inside ONE transaction.
 */

type Row = Record<string, string | number>;

function buildXlsxBuffer(dataRows: Row[], headers: readonly string[] = SITE_UPLOAD_HEADERS, trailingBlank = 0): Buffer {
  const aoa: unknown[][] = [
    [...headers],
    ...dataRows.map((r) => headers.map((h) => (r[h] ?? '') as string | number)),
    ...Array.from({ length: trailingBlank }, () => headers.map(() => '')),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sites');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function readSheet(report: Buffer, name: string): string[][] {
  const wb = XLSX.read(report, { type: 'buffer' });
  const ws = wb.Sheets[name];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '', raw: false }) as string[][];
}

const INSERT_COLS = ['id', 'code', 'name', 'lat', 'lng', 'region', 'state', 'cluster', 'town', 'rsCode',
  'rsName', 'asmIdCode', 'beatName', 'channel', 'address', 'pincode', 'vendorId', 'asmUserId',
  'gsbAllowed', 'status'] as const;
const UPDATE_COLS = ['id', 'name', 'lat', 'lng', 'region', 'state', 'cluster', 'town', 'rsCode', 'rsName',
  'asmIdCode', 'beatName', 'channel', 'address', 'pincode', 'vendorId', 'asmUserId', 'gsbAllowed',
  'status'] as const;

/** Decode the bound unnest arrays of an INSERT/UPDATE into row objects. */
function decode(sql: Prisma.Sql, cols: readonly string[], offset: number): Array<Record<string, string | null>> {
  const arrays = (sql.values as unknown[]).slice(offset, offset + cols.length) as Array<Array<string | null>>;
  return arrays[0].map((_, i) => Object.fromEntries(cols.map((c, k) => [c, arrays[k][i]])));
}

type StoredSite = { id: string; code: string; beatName?: string; address?: string; pincode?: string };

function makePrisma(opts: { existing?: StoredSite[] } = {}) {
  const existing = opts.existing ?? [];
  // findSitesByOutletCodesBulk's two scans: (1) lower() the key array, (2) the tenant's outlets + lower(code).
  const lookup = jest.fn().mockImplementation((q: Prisma.Sql) => {
    if (q.text.includes('unnest')) {
      return Promise.resolve([...new Set(((q.values as unknown[])[0] as string[]).map((c) => c.toLowerCase()))].map((k) => ({ k })));
    }
    return Promise.resolve(existing.map((s) => ({ id: s.id, code: s.code, k: s.code.toLowerCase() })));
  });
  const vendorFindMany = jest.fn().mockImplementation(({ where }) =>
    Promise.resolve((where.code.in as string[]).includes('VC1') ? [{ id: 'v1', code: 'VC1' }] : []));
  const userFindMany = jest.fn().mockImplementation(({ where }) => {
    const all = [
      { id: 'asm1', email: 'asm@kw.in', role: 'ASM' },
      { id: 'u2', email: 'field@kw.in', role: 'VENDOR_FIELD' },
    ];
    return Promise.resolve(all.filter((u) => (where.email.in as string[]).includes(u.email)));
  });
  const executeRaw = jest.fn().mockResolvedValue(1);
  // The UPDATE … RETURNING: emulate COALESCE(new, stored) for the read-back report fields.
  const storedById = new Map(existing.map((s) => [s.id, s]));
  const txQueryRaw = jest.fn().mockImplementation((q: Prisma.Sql) => {
    if (!q.text.trim().startsWith('UPDATE')) return Promise.resolve([]);
    return Promise.resolve(decode(q, UPDATE_COLS, 0).map((v) => {
      const s = storedById.get(v.id as string);
      return {
        id: v.id,
        beatName: v.beatName ?? s?.beatName ?? null,
        address: v.address ?? s?.address ?? null,
        pincode: v.pincode ?? s?.pincode ?? null,
      };
    }));
  });
  const auditCreate = jest.fn().mockResolvedValue({});
  const tx = { $executeRaw: executeRaw, $queryRaw: txQueryRaw, auditLog: { create: auditCreate } };
  const $transaction = jest.fn().mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
  const prisma = {
    $queryRaw: lookup,
    vendor: { findMany: vendorFindMany },
    user: { findMany: userFindMany },
    $transaction,
  } as unknown as PrismaService;
  const statements = () => executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql);
  const updateStatements = () => txQueryRaw.mock.calls.map((c) => c[0] as Prisma.Sql)
    .filter((s) => s.text.trim().startsWith('UPDATE'));
  const inserts = () => statements().filter((s) => s.text.trim().startsWith('INSERT'))
    .flatMap((s) => decode(s, INSERT_COLS, 1));
  const updates = () => updateStatements().flatMap((s) => decode(s, UPDATE_COLS, 0));
  return {
    prisma, lookup, vendorFindMany, userFindMany, executeRaw, txQueryRaw, auditCreate, $transaction,
    inserts, updates, updateStatements,
  };
}

const input = (buffer: Buffer, over: Partial<BulkEngineInput> = {}): BulkEngineInput => ({
  jobId: 'job1', clientId: 'c1', actorId: 'admin1', fileName: 'sites.xlsx', buffer, ...over,
});

/** prepare + commit → the FINAL outcome, plus totalRows. */
async function run(m: ReturnType<typeof makePrisma>, buffer: Buffer) {
  const prepared = await new SiteBulkEngine(m.prisma).prepareUpload(input(buffer));
  const outcome = await prepared.commit();
  return { totalRows: prepared.totalRows, ...outcome };
}

describe('SiteBulkEngine.prepareUpload (outlet bulk upload job)', () => {
  it('accepts a good row, rejects bad rows, and writes a sanitised Errors sheet (same columns as before)', async () => {
    const m = makePrisma({
      existing: [{ id: 'sA1', code: 'A1' }, { id: 'sA2', code: 'A2' }, { id: 'sA3', code: 'A3' }],
    });
    const res = await run(m, buildXlsxBuffer([
      { code: 'A1', name: 'Alpha', lat: 12.9, lng: 77.6, town: 'Town1', rs_code: 'RS1', vendor_code: 'VC1', asm_email: 'asm@kw.in', status: 'ACTIVE' },
      { name: 'NoCode' },
      { code: 'A2', name: 'Beta', lat: 999, lng: 77 },
      { code: 'A3', name: "=cmd|'/c calc'!A1", status: 'BOGUS' },
    ]));
    expect(res.totalRows).toBe(4);
    expect(res.updated).toBe(1);
    expect(res.created).toBe(0);
    expect(res.errorCount).toBe(3);

    const rows = readSheet(res.report, 'Errors');
    expect(rows[0]).toEqual([
      'row_number', 'code', 'name', 'lat', 'lng',
      'region', 'state', 'cluster', 'town', 'rs_code', 'rs_name', 'asm_id',
      'beat_name', 'channel', 'address', 'pincode',
      'vendor_code', 'asm_email', 'gsb_allowed', 'status', 'error_remarks',
    ]);
    const remarks = rows.slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/code is required/i);
    expect(remarks[1]).toMatch(/lat/i);
    expect(remarks[2]).toMatch(/status/i);
    expect(rows[1][0]).toBe('3');
    expect(rows[3][0]).toBe('5');
    expect(rows.find((r) => r[0] === '5')![2]).toBe("'=cmd|'/c calc'!A1");

    // The good row is an UPDATE of the stored outlet, with every filled cell written.
    expect(m.updates()).toEqual([expect.objectContaining({
      id: 'sA1', name: 'Alpha', lat: '12.9', lng: '77.6', town: 'Town1', rsCode: 'RS1',
      vendorId: 'v1', asmUserId: 'asm1', status: 'ACTIVE',
    })]);
    // ONE transaction, with a raised timeout, + the batch IMPORT audit inside it.
    expect(m.$transaction).toHaveBeenCalledTimes(1);
    expect(m.$transaction.mock.calls[0][1].timeout).toBeGreaterThanOrEqual(60_000);
    expect(m.auditCreate).toHaveBeenCalledTimes(1);
    expect(m.auditCreate.mock.calls[0][0].data).toMatchObject({
      action: 'IMPORT', entityType: 'SITE', entityId: 'job1', actorId: 'admin1',
      metadata: { event: 'SITE_BULK_UPLOAD', clientId: 'c1', fileName: 'sites.xlsx', rowCount: 4, successCount: 1, errorCount: 3 },
    });
  });

  it('report: a mixed batch lists each imported row as Created / Updated', async () => {
    const m = makePrisma({ existing: [{ id: 'sU', code: 'UPD1' }] });
    const res = await run(m, buildXlsxBuffer([
      { code: 'UPD1', name: 'Updated Outlet' },
      { code: 'NEW1', name: 'New Outlet', rs_code: 'RS1', beat_name: 'Beat 1' },
    ]));
    expect(res).toMatchObject({ created: 1, updated: 1, errorCount: 0 });
    const rows = readSheet(res.report, 'Imported');
    expect(rows[0]).toEqual(['code', 'name', 'beat_name', 'address', 'pincode', 'action']);
    const byCode = new Map(rows.slice(1).map((r) => [r[0], r[5]]));
    expect(byCode.get('UPD1')).toBe('Updated');
    expect(byCode.get('NEW1')).toBe('Created');
    expect(readSheet(res.report, 'Errors')).toEqual([]); // no Errors sheet when nothing was rejected
  });

  it('Imported sheet: beat/address/pincode AS SAVED — a blank cell on an Updated row shows the stored value', async () => {
    const m = makePrisma({
      existing: [{ id: 'sU', code: 'UPD1', beatName: 'Old Beat', address: 'Old Addr', pincode: '560001' }],
    });
    const seen: Buffer[] = [];
    const prepared = await new SiteBulkEngine(m.prisma).prepareUpload(input(buildXlsxBuffer([
      { code: 'UPD1', name: 'U', address: 'New Addr' }, // beat_name + pincode blank → kept
      { code: 'NEW1', name: 'N', rs_code: 'RS1', beat_name: 'Beat 1', address: '=HYPERLINK("x")', pincode: '400001' },
    ])));
    const outcome = await prepared.commit(async (o) => { seen.push(o.report); });
    expect(seen[0]).toBe(outcome.report); // the persisted report IS the final (read-back) one
    const rows = readSheet(outcome.report, 'Imported');
    const byCode = new Map(rows.slice(1).map((r) => [r[0], r]));
    expect(byCode.get('UPD1')).toEqual(['UPD1', 'U', 'Old Beat', 'New Addr', '560001', 'Updated']);
    // Created row: inserted exactly as given; a formula-looking cell is neutralised in the xlsx.
    expect(byCode.get('NEW1')).toEqual(['NEW1', 'N', 'Beat 1', `'=HYPERLINK("x")`, '400001', 'Created']);
    // The UPDATE reads the saved values back.
    expect(m.updateStatements()[0].text).toContain('RETURNING s."id", s."beatName", s."address", s."pincode"');
  });

  it('report is written COMPRESSED (zip entries deflated, not stored) and is far smaller than a stored one', async () => {
    const m = makePrisma();
    const many = Array.from({ length: 2000 }, (_, i) => ({ name: `N${i} ${'x'.repeat(100)}` })); // all rejected
    const res = await run(m, buildXlsxBuffer(many));
    expect(res.errorCount).toBe(2000);
    // ZIP local file header: bytes 8-9 = compression method (8 = deflate, 0 = store).
    expect(res.report.readUInt16LE(8)).toBe(8);
    const stored = XLSX.write(XLSX.read(res.report, { type: 'buffer' }), { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    expect(res.report.length).toBeLessThan(stored.length / 2);
    // Builds + re-encodes a 2,000-row workbook: ~1 s alone, but slower under full-suite load.
  }, 30000);

  it('an all-error batch writes no outlet but still records the IMPORT audit', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer([{ name: 'NoCode' }]));
    expect(res).toMatchObject({ created: 0, updated: 0, errorCount: 1 });
    expect(m.executeRaw).not.toHaveBeenCalled();
    expect(m.auditCreate).toHaveBeenCalledTimes(1);
    expect(readSheet(res.report, 'Imported')).toEqual([]);
  });

  it('rejects an unknown vendor code (ONE batched vendor lookup for the whole sheet)', async () => {
    const m = makePrisma({ existing: [{ id: 's1', code: 'B1' }, { id: 's2', code: 'B2' }] });
    const res = await run(m, buildXlsxBuffer([
      { code: 'B1', name: 'Beta', vendor_code: 'NOPE' },
      { code: 'B2', name: 'Gamma', vendor_code: 'VC1' },
    ]));
    expect(res.errorCount).toBe(1);
    expect(m.vendorFindMany).toHaveBeenCalledTimes(1);
    expect(m.vendorFindMany.mock.calls[0][0].where).toEqual({ clientId: 'c1', code: { in: ['NOPE', 'VC1'] } });
    expect(readSheet(res.report, 'Errors')[1].at(-1)).toMatch(/vendor code .* not found/i);
  });

  it('rejects a within-file duplicate code (case-insensitive)', async () => {
    const m = makePrisma({ existing: [{ id: 's1', code: 'DUP' }] });
    const res = await run(m, buildXlsxBuffer([{ code: 'DUP', name: 'First' }, { code: 'dup', name: 'Second' }]));
    expect(res).toMatchObject({ updated: 1, errorCount: 1 });
    expect(readSheet(res.report, 'Errors')[1].at(-1)).toMatch(/duplicate code/i);
  });

  it('a case-variant of an EXISTING code (" upd1 " vs stored "UPD1") UPDATES that outlet by id — never a 2nd outlet', async () => {
    const m = makePrisma({ existing: [{ id: 'sU', code: 'UPD1' }] });
    const res = await run(m, buildXlsxBuffer([{ code: ' upd1 ', name: 'Renamed' }]));
    // ONE bulk lookup (2 single-table scans): codes trimmed + bound as a single array; tenant-pinned scan.
    expect(m.lookup).toHaveBeenCalledTimes(2);
    expect((m.lookup.mock.calls[0][0] as Prisma.Sql).values).toEqual([['upd1']]);
    expect((m.lookup.mock.calls[1][0] as Prisma.Sql).values).toEqual(['c1']);
    expect(res.updated).toBe(1);
    expect(m.inserts()).toEqual([]);
    expect(m.updates()[0]).toMatchObject({ id: 'sU', name: 'Renamed' });
  });

  it('a NEW row using the reserved "MAN-" prefix (any case / padding) is a per-row error', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer([
      { code: 'MAN-1', name: 'A', rs_code: 'RS1', beat_name: 'B1' },
      { code: 'man-2', name: 'B', rs_code: 'RS1', beat_name: 'B1' },
      { code: ' Man-3 ', name: 'C', rs_code: 'RS1', beat_name: 'B1' },
    ]));
    expect(res).toMatchObject({ created: 0, errorCount: 3 });
    for (const r of readSheet(res.report, 'Errors').slice(1)) expect(r.at(-1)).toMatch(/reserved prefix "MAN-"/);
  });

  it('a row matching an EXISTING provisional "MAN-…" outlet is an UPDATE (not refused)', async () => {
    const m = makePrisma({ existing: [{ id: 'sP', code: 'MAN-abc' }] });
    const res = await run(m, buildXlsxBuffer([{ code: 'man-abc', name: 'Fixed name' }]));
    expect(res.updated).toBe(1);
    expect(m.updates()[0].id).toBe('sP');
  });

  it('NEW rows: app-generated cuid ids, stored code trimmed (casing kept), defaults gsbAllowed/status via NULL', async () => {
    const m = makePrisma();
    await run(m, buildXlsxBuffer([{ code: ' new9 ', name: 'N', rs_code: 'RS1', beat_name: 'B1' }]));
    const [ins] = m.inserts();
    expect(isCuid(ins.id)).toBe(true);
    expect(ins).toMatchObject({ code: 'new9', name: 'N', rsCode: 'RS1', beatName: 'B1', gsbAllowed: null, status: null, lat: null, vendorId: null });
    // NULL gsbAllowed/status on INSERT → the SQL defaults (false / ACTIVE).
    const sql = m.executeRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.text).toContain('COALESCE(v."gsbAllowed"::boolean, false)');
    expect(sql.text).toContain(`COALESCE(v."status", 'ACTIVE')::"SiteStatus"`);
    expect((sql.values as unknown[])[0]).toBe('c1'); // tenant bound, never from the sheet
  });

  it('throws a BulkInputError when a required column is missing', async () => {
    const m = makePrisma();
    const ws = XLSX.utils.aoa_to_sheet([['code'], ['A1']]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Sites');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    await expect(new SiteBulkEngine(m.prisma).prepareUpload(input(buffer)))
      .rejects.toThrow(new BulkInputError('Missing required columns: name. Please use the downloaded template.'));
  });

  it('25,001 data rows → BulkInputError "Too many rows" before ANY DB work', async () => {
    const m = makePrisma();
    const many = Array.from({ length: 25_001 }, (_, i) => ({ code: `C${i}`, name: `N${i}` }));
    const buffer = buildXlsxBuffer(many, ['code', 'name']);
    await expect(new SiteBulkEngine(m.prisma).prepareUpload(input(buffer))).rejects.toThrow(/Too many rows.*25,000/);
    expect(m.lookup).not.toHaveBeenCalled();
    expect(m.$transaction).not.toHaveBeenCalled();
  }, 60_000);

  it('25,000 new rows (the cap, compressed) → all inserted in 25 set-based chunks', async () => {
    const m = makePrisma();
    const aoa = [['code', 'name', 'rs_code', 'beat_name'],
      ...Array.from({ length: 25_000 }, (_, i) => [`N${i}`, `Outlet ${i}`, 'RS1', 'B1'])];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sites');
    const res = await run(m, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer);
    expect(res).toMatchObject({ totalRows: 25_000, created: 25_000, errorCount: 0 });
    expect(m.executeRaw).toHaveBeenCalledTimes(25);
    expect(m.inserts()).toHaveLength(25_000);
  }, 240_000);

  it('trailing blank (formatted, empty) rows are ignored — not counted, not rejected', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer(
      [{ code: 'N1', name: 'A', rs_code: 'RS1', beat_name: 'B1' }], SITE_UPLOAD_HEADERS, 500,
    ));
    expect(res.totalRows).toBe(1);
    expect(res).toMatchObject({ created: 1, errorCount: 0 });
  });

  it('F3: a blank cell leaves the stored value unchanged on UPDATE (travels as NULL → COALESCE keeps it)', async () => {
    const m = makePrisma({ existing: [{ id: 'sE', code: 'EXIST' }] });
    await run(m, buildXlsxBuffer([{ code: 'EXIST', name: 'New Name' }]));
    const [u] = m.updates();
    expect(u.name).toBe('New Name');
    for (const k of UPDATE_COLS.filter((c) => c !== 'id' && c !== 'name')) expect(u[k]).toBeNull();
    const sql = m.updateStatements()[0];
    expect(sql.text).toContain('"vendorId" = COALESCE(v."vendorId", s."vendorId")');
    expect(sql.text).toContain('"gsbAllowed" = COALESCE(v."gsbAllowed"::boolean, s."gsbAllowed")');
    expect(sql.text).toContain('s."clientId" = $'); // tenant-pinned update
  });

  it('F3: a NON-empty cell IS written on UPDATE (incl. rsName/pincode/gsbAllowed/asmUserId-from-email)', async () => {
    const m = makePrisma({ existing: [{ id: 'sE', code: 'EXIST' }] });
    await run(m, buildXlsxBuffer([{
      code: 'EXIST', name: 'N', lat: 12.9, lng: 77.6, town: 'T',
      rs_code: 'RS', rs_name: 'Distributor X', pincode: '560001',
      vendor_code: 'VC1', asm_email: 'asm@kw.in', gsb_allowed: 'Yes', status: 'INACTIVE',
    }]));
    expect(m.updates()[0]).toMatchObject({
      name: 'N', lat: '12.9', lng: '77.6', town: 'T', rsCode: 'RS', rsName: 'Distributor X',
      pincode: '560001', vendorId: 'v1', asmUserId: 'asm1', gsbAllowed: 'true', status: 'INACTIVE',
    });
  });

  it('rejects a NEW row missing rs_code or beat_name', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer([
      { code: 'NEW1', name: 'New Outlet', rs_code: 'RS1' },
      { code: 'NEW2', name: 'New Outlet 2' },
    ]));
    expect(res).toMatchObject({ created: 0, errorCount: 2 });
    const remarks = readSheet(res.report, 'Errors').slice(1).map((r) => r.at(-1));
    expect(remarks[0]).toMatch(/beat name is required for a new outlet/i);
    expect(remarks[1]).toMatch(/rs code is required for a new outlet/i);
  });

  it('asm_email: normalized lookup resolves an ASM; non-ASM and unknown emails are per-row errors', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer([
      { code: 'N1', name: 'A', rs_code: 'RS1', beat_name: 'B1', asm_email: '  ASM@KW.in ' },
      { code: 'N2', name: 'B', rs_code: 'RS1', beat_name: 'B1', asm_email: 'field@kw.in' },
      { code: 'N3', name: 'C', rs_code: 'RS1', beat_name: 'B1', asm_email: 'ghost@kw.in' },
    ]));
    expect(m.userFindMany).toHaveBeenCalledTimes(1);
    expect(m.userFindMany.mock.calls[0][0].where).toEqual({
      clientId: 'c1', email: { in: ['asm@kw.in', 'field@kw.in', 'ghost@kw.in'] },
    });
    expect(m.inserts()[0]).toMatchObject({ code: 'N1', asmUserId: 'asm1' });
    const remarks = readSheet(res.report, 'Errors').slice(1).map((r) => r.at(-1));
    expect(remarks[0]).toMatch(/belongs to a non-ASM user/i);
    expect(remarks[1]).toMatch(/ASM email .* not found/i);
  });

  it('gsb_allowed: Yes/TRUE/1 → true, No/false/0 → false, blank → NULL (default), garbage → error', async () => {
    const m = makePrisma();
    const res = await run(m, buildXlsxBuffer([
      { code: 'G1', name: 'A', rs_code: 'R', beat_name: 'B', gsb_allowed: 'Yes' },
      { code: 'G2', name: 'B', rs_code: 'R', beat_name: 'B', gsb_allowed: 'TRUE' },
      { code: 'G3', name: 'C', rs_code: 'R', beat_name: 'B', gsb_allowed: '1' },
      { code: 'G4', name: 'D', rs_code: 'R', beat_name: 'B', gsb_allowed: 'No' },
      { code: 'G5', name: 'E', rs_code: 'R', beat_name: 'B', gsb_allowed: '0' },
      { code: 'G6', name: 'F', rs_code: 'R', beat_name: 'B' },
      { code: 'G7', name: 'G', rs_code: 'R', beat_name: 'B', gsb_allowed: 'maybe' },
    ]));
    expect(m.inserts().map((r) => r.gsbAllowed)).toEqual(['true', 'true', 'true', 'false', 'false', null]);
    expect(readSheet(res.report, 'Errors')[1].at(-1)).toMatch(/invalid gsb allowed value/i);
  });

  it('asm_id is parsed, written on CREATE, echoed in the Errors sheet; a stray phone column is ignored', async () => {
    const m = makePrisma();
    const headers = [...SITE_UPLOAD_HEADERS, 'phone'];
    const res = await run(m, buildXlsxBuffer([
      { code: 'N1', name: 'Alpha', rs_code: 'RS1', beat_name: 'B1', asm_id: 'ASM-42', phone: '9876500000' },
      { name: 'NoCode', asm_id: 'ASM-7' },
    ], headers));
    expect(m.inserts()[0]).toMatchObject({ asmIdCode: 'ASM-42' });
    expect(m.inserts()[0]).not.toHaveProperty('phone');
    const rows = readSheet(res.report, 'Errors');
    expect(rows[1][rows[0].indexOf('asm_id')]).toBe('ASM-7');
  });

  it('ALL-OR-NOTHING: a DB error mid-save (2nd chunk) rejects the whole commit — the audit is never written', async () => {
    const m = makePrisma();
    m.executeRaw
      .mockResolvedValueOnce(1000)
      .mockRejectedValueOnce(new Error('connection reset'));
    const many = Array.from({ length: 1500 }, (_, i) => ({ code: `N${i}`, name: 'x', rs_code: 'R', beat_name: 'B' }));
    const prepared = await new SiteBulkEngine(m.prisma).prepareUpload(input(buildXlsxBuffer(many)));
    expect(prepared.created).toBe(1500);
    await expect(prepared.commit()).rejects.toThrow('connection reset');
    // Everything ran inside the ONE interactive transaction (so Postgres rolls the first chunk back).
    expect(m.$transaction).toHaveBeenCalledTimes(1);
    expect(m.executeRaw).toHaveBeenCalledTimes(2);
    expect(m.auditCreate).not.toHaveBeenCalled();
  });

  it('commit(persistReport) hands the report to the caller INSIDE the transaction and returns the outcome', async () => {
    const m = makePrisma();
    const prepared = await new SiteBulkEngine(m.prisma).prepareUpload(
      input(buildXlsxBuffer([{ code: 'N1', name: 'A', rs_code: 'R', beat_name: 'B' }])));
    const seen: string[] = [];
    m.auditCreate.mockImplementationOnce(async () => { seen.push('audit'); return {}; });
    const outcome = await prepared.commit(async (o) => { seen.push(`report:${o.created}`); });
    expect(seen).toEqual(['audit', 'report:1']);
    expect(outcome).toMatchObject({ created: 1, updated: 0, errorCount: 0 });
    await expect(prepared.commit(async () => { throw new Error('GCS down'); })).rejects.toThrow('GCS down');
  });

  it('the report workbook is built ONCE per job (lazy plan report; final built after the writes)', async () => {
    for (const existing of [[], [{ id: 'sU', code: 'UPD1', beatName: 'Old Beat' }]]) {
      const m = makePrisma({ existing });
      const spy = jest.spyOn(bulkReport, 'buildReportXlsx');
      try {
        const prepared = await new SiteBulkEngine(m.prisma).prepareUpload(input(buildXlsxBuffer([
          { code: 'UPD1', name: 'U', rs_code: 'R', beat_name: 'B' },
          { code: 'NEW1', name: 'N', rs_code: 'R', beat_name: 'B' },
        ])));
        expect(spy).not.toHaveBeenCalled(); // nothing built at parse time
        const persisted: Buffer[] = [];
        const outcome = await prepared.commit(async (o) => { persisted.push(o.report); });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(persisted[0]).toBe(outcome.report);
        expect(readSheet(outcome.report, 'Imported').length).toBe(3); // header + 2
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('progress callback fires every 1,000 rows while parsing', async () => {
    const m = makePrisma();
    const many = Array.from({ length: 2500 }, (_, i) => ({ code: `N${i}`, name: 'x', rs_code: 'R', beat_name: 'B' }));
    const progress: number[] = [];
    await new SiteBulkEngine(m.prisma).prepareUpload(
      input(buildXlsxBuffer(many), { onProgress: (n) => progress.push(n) }),
    );
    expect(progress).toEqual([1000, 2000]);
  });

  it('row numbers in the Errors sheet are the REAL sheet rows even with blank rows in between', async () => {
    const m = makePrisma();
    const aoa = [['code', 'name'], ['', ''], ['X1', '']]; // header row 1, blank row 2, data row 3
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'S');
    const res = await run(m, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(readSheet(res.report, 'Errors')[1][0]).toBe('3');
  });
});
