import { BulkInputError } from './xlsx-errors';
import { entryTextChunks, readEntryText, readZipDirectory, ZipEntry } from './xlsx-zip';

export { BulkInputError };

// ExcelJS internals (exceljs is a declared dependency; no `exports` map, so deep paths resolve). We use
// ONLY its XML tokeniser + worksheet row builder — never its unzipper-based WorkbookReader (see
// xlsx-zip.ts for why). Typed locally: these modules ship no .d.ts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const parseSax: (chunks: AsyncIterable<string>) => AsyncIterable<Array<{ eventType: string; value: any }>> = require('exceljs/lib/utils/parse-sax');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const WorksheetReader: new (args: {
  workbook: unknown; id: number; iterator: AsyncIterable<string>; options: Record<string, string>;
}) => AsyncIterable<{ number: number; values: unknown[] }> = require('exceljs/lib/stream/xlsx/worksheet-reader');

/** Unpacked-size caps (zip-bomb guards): small XML parts, shared strings, the worksheet stream. */
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_SHARED_STRINGS_BYTES = 256 * 1024 * 1024;
const MAX_SHEET_BYTES = 768 * 1024 * 1024;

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

/** `<Relationship Id=… Target=… Type=…/>` entries of a .rels part (attribute order varies). */
function parseRels(xml: string): Array<{ id: string; target: string; type: string }> {
  const out: Array<{ id: string; target: string; type: string }> = [];
  for (const m of xml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)) {
    const attr = (n: string) => new RegExp(`\\b${n}="([^"]*)"`).exec(m[1])?.[1] ?? '';
    out.push({ id: attr('Id'), target: attr('Target'), type: attr('Type') });
  }
  return out;
}

/** Resolve a rels Target (relative to xl/, or absolute "/xl/…") to a zip entry name. */
function resolveTarget(target: string): string {
  if (target.startsWith('/')) return target.replace(/^\/+/, '');
  const parts = `xl/${target}`.split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

/**
 * Locate the FIRST worksheet (workbook order, as Excel / SheetJS `SheetNames[0]`) and the shared
 * strings part. Falls back to the lowest-numbered `xl/worksheets/sheetN.xml` if the workbook parts
 * are missing or unusual.
 */
function locateParts(buf: Buffer, entries: Map<string, ZipEntry>): { sheet: ZipEntry | undefined; sst: ZipEntry | undefined } {
  let sheetName: string | undefined;
  let sstName: string | undefined;
  const wb = entries.get('xl/workbook.xml');
  const wbRels = entries.get('xl/_rels/workbook.xml.rels');
  if (wb && wbRels) {
    const rels = parseRels(readEntryText(buf, wbRels, MAX_PART_BYTES));
    const firstSheet = /<(?:\w+:)?sheet\b[^>]*\br:id="([^"]+)"/.exec(readEntryText(buf, wb, MAX_PART_BYTES));
    const rel = firstSheet ? rels.find((r) => r.id === firstSheet[1]) : undefined;
    if (rel) sheetName = resolveTarget(rel.target);
    const sstRel = rels.find((r) => /\/sharedStrings$/.test(r.type));
    if (sstRel) sstName = resolveTarget(sstRel.target);
  }
  let sheet = sheetName ? entries.get(sheetName) : undefined;
  if (!sheet) {
    sheet = [...entries.values()]
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
      .sort((a, b) => Number(/\d+/.exec(a.name.slice(14))![0]) - Number(/\d+/.exec(b.name.slice(14))![0]))[0];
  }
  return { sheet, sst: entries.get(sstName ?? 'xl/sharedStrings.xml') };
}

/**
 * The shared-strings table: one string per `<si>`, the concatenation of its `<t>` runs (rich text
 * flattened, phonetic `<rPh>` runs excluded — what Excel displays). Streamed through ExcelJS's tokeniser.
 */
async function readSharedStrings(buf: Buffer, e: ZipEntry): Promise<string[]> {
  const out: string[] = [];
  let cur: string | null = null;
  let inT = false;
  let inPhonetic = false;
  for await (const events of parseSax(entryTextChunks(buf, e, MAX_SHARED_STRINGS_BYTES))) {
    for (const { eventType, value } of events) {
      if (eventType === 'opentag') {
        if (value.name === 'si') cur = '';
        else if (value.name === 't') inT = true;
        else if (value.name === 'rPh') inPhonetic = true;
      } else if (eventType === 'text') {
        if (inT && !inPhonetic && cur !== null) cur += value;
      } else if (eventType === 'closetag') {
        if (value.name === 't') inT = false;
        else if (value.name === 'rPh') inPhonetic = false;
        else if (value.name === 'si') { out.push(cur ?? ''); cur = null; }
      }
    }
  }
  return out;
}

/**
 * STREAM the FIRST worksheet of an .xlsx into header + non-blank data rows. The zip is read from its
 * central directory and inflated with Node's zlib (xlsx-zip.ts — NOT unzipper, which hung on staging);
 * the sheet XML is tokenised + turned into rows by ExcelJS's WorksheetReader. Never materialises the
 * workbook; styles/hyperlinks ignored.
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
    const entries = readZipDirectory(buffer);
    const { sheet: sheetEntry, sst } = locateParts(buffer, entries);
    if (sheetEntry) {
      sawSheet = true;
      const workbook = {
        sharedStrings: sst ? await readSharedStrings(buffer, sst) : [],
        // Styles are ignored (like SheetJS cellDates:false): no number is ever turned into a Date.
        styles: { getStyleModel: () => undefined },
        properties: {},
      };
      const sheet = new WorksheetReader({
        workbook,
        id: 1,
        iterator: entryTextChunks(buffer, sheetEntry, MAX_SHEET_BYTES),
        options: { worksheets: 'emit', hyperlinks: 'ignore', styles: 'ignore', sharedStrings: 'cache' },
      });
      for await (const row of sheet) {
        const values = row.values ?? [];
        const rowNumber = row.number;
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
