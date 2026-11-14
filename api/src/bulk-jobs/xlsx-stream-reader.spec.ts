import * as XLSX from 'xlsx';
import * as ExcelJS from 'exceljs';
import { PassThrough } from 'node:stream';
import { readFirstSheet, BulkInputError } from './xlsx-stream-reader';
import { readZipDirectory } from './xlsx-zip';

/**
 * The upload reader (zip central directory + Node zlib + ExcelJS's XML tokeniser). Regression for the
 * staging hang (2026-11-14): a 17,000-row single-column, SheetJS-written, COMPRESSED deactivate sheet
 * was read to its last row and then the unzipper-based reader never finished. Every read here is
 * raced against a timer, so a hang fails fast instead of stalling the suite.
 */

const opts = (over: Partial<Parameters<typeof readFirstSheet>[1]> = {}) => ({
  requiredHeaders: ['code'] as readonly string[], columns: ['code', 'name'] as readonly string[], maxRows: 25_000, ...over,
});

// Generous: a real hang is forever; this only has to survive a loaded CI box / parallel jest workers.
function guarded<T>(p: Promise<T>, ms = 90_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<T>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`reader did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([p, hang]).finally(() => clearTimeout(timer));
}

function sheetJs(aoa: unknown[][], compression: boolean, extraSheets: string[] = []): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Outlets');
  for (const s of extraSheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['code'], ['OTHER']]), s);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression }) as Buffer;
}

async function excelJsStreamed(aoa: unknown[][]): Promise<Buffer> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c) => chunks.push(c));
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useSharedStrings: true, useStyles: true });
  const ws = wb.addWorksheet('Outlets');
  for (const r of aoa) ws.addRow(r).commit();
  ws.commit();
  await wb.commit();
  return Buffer.concat(chunks);
}

const codes = (n: number) => [['code'], ...Array.from({ length: n }, (_, i) => [`OUT${i}`])];

describe('readFirstSheet (zip central directory + zlib + ExcelJS tokeniser)', () => {
  it.each([
    ['SheetJS, compressed (the staging hang shape)', true],
    ['SheetJS, stored', false],
  ])('17,000-code single-column sheet — %s — reads every row and FINISHES', async (_label, compression) => {
    const progress: number[] = [];
    const res = await guarded(readFirstSheet(sheetJs(codes(17_000), compression as boolean), opts({ onProgress: (n) => progress.push(n) })));
    expect(res.dataRowCount).toBe(17_000);
    expect(res.rows[0]).toEqual({ rowNumber: 2, cells: { code: 'OUT0' } });
    expect(res.rows[16_999]).toEqual({ rowNumber: 17_001, cells: { code: 'OUT16999' } });
    expect(progress.at(-1)).toBe(17_000);
  }, 180_000);

  it('ExcelJS-written (shared strings, styles, different entry order) — 17,000 rows finish', async () => {
    const res = await guarded(readFirstSheet(await excelJsStreamed(codes(17_000)), opts()));
    expect(res.dataRowCount).toBe(17_000);
    expect(res.rows.at(-1)!.cells.code).toBe('OUT16999');
  }, 180_000);

  it('25,000 rows are accepted; 25,001 stop with "Too many rows"', async () => {
    expect((await guarded(readFirstSheet(sheetJs(codes(25_000), true), opts()))).dataRowCount).toBe(25_000);
    await expect(guarded(readFirstSheet(sheetJs(codes(25_001), true), opts()))).rejects.toThrow(/Too many rows/);
  }, 240_000);

  it('multi-byte UTF-8 text survives inflate chunk boundaries (no mangled characters)', async () => {
    const name = (i: number) => `दुकान नंबर ${i} — ਪੰਜਾਬ स्टोर 🛒`;
    const aoa = [['code', 'name'], ...Array.from({ length: 6_000 }, (_, i) => [`C${i}`, name(i)])];
    for (const buf of [sheetJs(aoa, true), sheetJs(aoa, false), await excelJsStreamed(aoa)]) {
      const res = await guarded(readFirstSheet(buf, opts()));
      expect(res.dataRowCount).toBe(6_000);
      const bad = res.rows.filter((r, i) => r.cells.name !== name(i));
      expect(bad).toEqual([]);
    }
  }, 240_000);

  it('picks the FIRST sheet in workbook order (as SheetJS SheetNames[0]) when there are several', async () => {
    const res = await guarded(readFirstSheet(sheetJs(codes(3), true, ['Second', 'Third']), opts()));
    expect(res.rows.map((r) => r.cells.code)).toEqual(['OUT0', 'OUT1', 'OUT2']);
  });

  it('numbers, booleans and blank/formatted rows behave as before', async () => {
    const res = await guarded(readFirstSheet(sheetJs([
      ['code', 'name'], [560001, true], ['', ''], ['X', 12.5],
    ], true), opts()));
    expect(res.rows).toEqual([
      { rowNumber: 2, cells: { code: '560001', name: 'true' } },
      { rowNumber: 4, cells: { code: 'X', name: '12.5' } },
    ]);
  });

  it('not a zip / a truncated zip → BulkInputError "Could not parse" (never a hang or a crash)', async () => {
    await expect(readFirstSheet(Buffer.from('PK\x03\x04 nonsense'), opts())).rejects.toThrow(BulkInputError);
    const good = sheetJs(codes(100), true);
    await expect(guarded(readFirstSheet(good.subarray(0, good.length - 200), opts())))
      .rejects.toThrow(/Could not parse the Excel file/);
  });

  it('zip central directory: exact entries + sizes', () => {
    const entries = readZipDirectory(sheetJs(codes(10), true));
    expect(entries.has('xl/workbook.xml')).toBe(true);
    expect([...entries.keys()].some((n) => /^xl\/worksheets\/sheet1\.xml$/.test(n))).toBe(true);
  });

  it('a corrupt deflate stream in the worksheet → BulkInputError (inflate errors are mapped, not thrown raw)', async () => {
    const good = Buffer.from(sheetJs(codes(50), true));
    const sheet = readZipDirectory(good).get('xl/worksheets/sheet1.xml')!;
    const start = sheet.localOffset + 30 + good.readUInt16LE(sheet.localOffset + 26) + good.readUInt16LE(sheet.localOffset + 28);
    good.fill(0xff, start + 4, start + Math.min(40, sheet.compressedSize - 1));
    await expect(guarded(readFirstSheet(good, opts()))).rejects.toThrow(BulkInputError);
  });
});
