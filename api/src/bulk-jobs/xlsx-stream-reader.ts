import * as ExcelJS from 'exceljs';
import { Readable } from 'node:stream';

/**
 * A USER-FACING problem with the uploaded file (bad columns, too many rows, unreadable workbook).
 * The POST maps it to a 400; the worker records it as the job's FAILED message (exit 0 — nothing is
 * wrong with the infrastructure). Anything that is NOT a BulkInputError is an infrastructure error.
 */
export class BulkInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BulkInputError';
  }
}

/** One non-blank data row: its REAL spreadsheet row number + the wanted cells (lower-cased header → text). */
export interface SheetDataRow {
  rowNumber: number;
  cells: Record<string, string>;
}

export interface ReadSheetOptions {
  /** Header names (lower-case) that must be present, else a BulkInputError "Missing required columns". */
  requiredHeaders: readonly string[];
  /** Columns (lower-case) to keep on each row. Others are read (for blank-row detection) but dropped. */
  columns: readonly string[];
  /** Hard cap on non-blank data rows: reading STOPS with a clear error at row maxRows + 1. */
  maxRows: number;
  /** Called every `progressEvery` data rows with the running count (never awaited). */
  onProgress?: (rowsRead: number) => void;
  progressEvery?: number;
  /** When true, only COUNT rows (rows array stays empty) — the request-time pre-check. */
  countOnly?: boolean;
}

export interface ReadSheetResult {
  headers: string[];
  rows: SheetDataRow[];
  dataRowCount: number;
}

const fmt = (n: number) => n.toLocaleString('en-US');

/** "Too many rows" message — same wording family as the old synchronous upload. */
export function tooManyRowsMessage(max: number): string {
  return `Too many rows (more than ${fmt(max)}). The maximum per upload is ${fmt(max)}. ` +
    'Please split the file and upload in batches.';
}

/**
 * The text of a cell, matching what the old SheetJS `sheet_to_json({ raw: true, defval: '' })` +
 * `String(v)` produced: numbers/booleans stringified, dates as their Excel SERIAL (styles are ignored,
 * so ExcelJS never turns a number into a Date — same as SheetJS `cellDates: false`), rich text joined,
 * formulas → their cached result, hyperlinks → their text, errors → the error code ("#N/A").
 */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) {
    return String((v.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000);
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) {
      return (o.richText as Array<{ text?: unknown }>).map((r) => cellText(r.text)).join('');
    }
    if ('formula' in o || 'sharedFormula' in o) return cellText(o.result);
    if ('hyperlink' in o || 'text' in o) return cellText(o.text);
    if ('error' in o) return cellText(o.error);
  }
  return String(v);
}

/**
 * STREAM the FIRST worksheet of an .xlsx (ExcelJS WorkbookReader — never materialises the workbook,
 * styles/hyperlinks ignored) into header + non-blank data rows.
 *
 *  - Header = the first non-blank row; names trimmed + lower-cased (matched case-insensitively, as
 *    before); for a duplicated header the FIRST column wins (SheetJS renamed the rest `x_1`).
 *  - A row whose every cell is blank (incl. thousands of formatted-but-empty trailing rows) is
 *    skipped — exactly like SheetJS `sheet_to_json` (blankrows: false).
 *  - Stops with a BulkInputError at the (maxRows + 1)-th data row — no need to read the rest.
 */
export async function readFirstSheet(buffer: Buffer, opts: ReadSheetOptions): Promise<ReadSheetResult> {
  const every = opts.progressEvery ?? 1000;
  const wanted = new Set(opts.columns);
  let headers: string[] | null = null;
  let colToKey: Map<number, string> | null = null;
  const rows: SheetDataRow[] = [];
  let dataRowCount = 0;
  let sawSheet = false;

  try {
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buffer]), {
      worksheets: 'emit',
      sharedStrings: 'cache',
      hyperlinks: 'ignore',
      styles: 'ignore',
      entries: 'ignore',
    });
    // ExcelJS 4.4 bug: when a worksheet entry comes BEFORE xl/workbook.xml in the zip (SheetJS-written
    // files, and other generators, order entries that way) `_parseWorksheet` dereferences the not-yet-
    // parsed `this.model.sheets` and throws. Seeding an empty model makes that lookup a no-op (only the
    // sheet's display name is lost); workbook.xml, when reached, overwrites it.
    (reader as unknown as { model?: unknown }).model = { sheets: [] };
    for await (const sheet of reader) {
      sawSheet = true;
      for await (const row of sheet) {
        const values = (row as unknown as { values: unknown[] }).values ?? [];
        const rowNumber = (row as unknown as { number: number }).number;
        // values is 1-based and sparse.
        let blank = true;
        const texts = new Map<number, string>();
        for (let c = 1; c < values.length; c++) {
          const t = cellText(values[c]).trim();
          if (t !== '') blank = false;
          texts.set(c, t);
        }
        if (blank) continue;

        if (headers === null) {
          headers = [];
          colToKey = new Map();
          const seen = new Set<string>();
          for (const [c, t] of texts) {
            const key = t.toLowerCase();
            if (key === '') continue;
            headers.push(key);
            if (seen.has(key)) continue; // first occurrence wins
            seen.add(key);
            if (wanted.has(key)) colToKey.set(c, key);
          }
          const missing = opts.requiredHeaders.filter((h) => !seen.has(h));
          if (missing.length > 0) {
            throw new BulkInputError(
              `Missing required columns: ${missing.join(', ')}. Please use the downloaded template.`,
            );
          }
          continue;
        }

        dataRowCount++;
        if (dataRowCount > opts.maxRows) throw new BulkInputError(tooManyRowsMessage(opts.maxRows));
        if (!opts.countOnly) {
          const cells: Record<string, string> = {};
          for (const [c, key] of colToKey!) cells[key] = texts.get(c) ?? '';
          rows.push({ rowNumber, cells });
        }
        if (opts.onProgress && dataRowCount % every === 0) opts.onProgress(dataRowCount);
      }
      break; // FIRST worksheet only
    }
  } catch (e) {
    if (e instanceof BulkInputError) throw e;
    throw new BulkInputError('Could not parse the Excel file. Please use the template.');
  }

  if (!sawSheet || headers === null) {
    throw new BulkInputError('The Excel file appears to be empty.');
  }
  if (dataRowCount === 0) {
    throw new BulkInputError('The Excel file has no data rows (only a header row found).');
  }
  return { headers, rows, dataRowCount };
}
