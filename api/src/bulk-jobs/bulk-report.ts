import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '../common/xlsx';

export interface ReportSheet {
  name: string;
  headers: readonly string[];
  rows: unknown[][];
}

/**
 * Build the job's report workbook — CSV-injection-safe (aoaToSheetSafe) and written COMPRESSED
 * (SheetJS `compression: true`): an uncompressed 25k-row rejection report is ~33 MB base64, over the
 * Cloud Run 32 MiB response cap; compressed it is a few MB. Empty sheets are dropped, but at least one
 * sheet is always written (a workbook must have one).
 */
export function buildReportXlsx(sheets: ReportSheet[]): Buffer {
  const wb = XLSX.utils.book_new();
  const keep = sheets.filter((s) => s.rows.length > 0);
  for (const s of keep.length > 0 ? keep : sheets.slice(0, 1)) {
    const headers = [...s.headers];
    const ws = aoaToSheetSafe([headers, ...s.rows]);
    ws['!cols'] = headers.map((h) => ({ wch: h === 'error_remarks' ? 60 : h.length + 6 }));
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}
