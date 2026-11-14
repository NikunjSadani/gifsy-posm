import { createInflateRaw, inflateRawSync } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import { BulkInputError } from './xlsx-errors';

/**
 * A minimal, IN-MEMORY zip reader for .xlsx uploads — Node core only (zlib), no unzipper.
 *
 * WHY: ExcelJS's streaming WorkbookReader unzips with `unzipper` (0.10.x), a forward-only stream
 * parser. On staging (Node 22, Cloud Run) a 17,000-row bulk-deactivate sheet was read to its last row
 * and then the read NEVER finished — the worksheet entry stream never emitted `end`, so the job sat
 * idle (no CPU, no SQL) until the 15-min task timeout. The upload file (another zip layout) was fine.
 * The whole upload is already in memory (≤ 8 MB), so we read the zip's CENTRAL DIRECTORY (exact
 * offsets + sizes, no signature scanning, any entry order) and inflate each needed entry with Node's
 * built-in zlib — a stream that always ends. Only the XML tokenising stays in ExcelJS.
 */

export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

const parseError = () => new BulkInputError('Could not parse the Excel file. Please use the template.');
const tooBigError = () =>
  new BulkInputError('The Excel file is too large once unpacked. Please split it into smaller files.');

/** Read the central directory. Throws a BulkInputError for anything that is not a sane zip. */
export function readZipDirectory(buf: Buffer): Map<string, ZipEntry> {
  if (buf.length < 22) throw parseError();
  // End-of-central-directory record: signature 0x06054b50, within the last 22 + 65535 bytes.
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw parseError();
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, ZipEntry>();
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw parseError();
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/^\/+/, '');
    entries.set(name, {
      name,
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** The raw (still compressed) bytes of an entry, located via its local header. */
function entryData(buf: Buffer, e: ZipEntry): Buffer {
  if (e.flags & 0x1) throw parseError(); // zip-level encryption
  if (e.method !== 0 && e.method !== 8) throw parseError(); // only stored / deflate exist in xlsx
  const lo = e.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw parseError();
  const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
  const end = start + e.compressedSize;
  if (end > buf.length) throw parseError();
  return buf.subarray(start, end);
}

/** A small entry (workbook.xml, rels) fully inflated to text, capped at `maxBytes`. */
export function readEntryText(buf: Buffer, e: ZipEntry, maxBytes: number): string {
  const data = entryData(buf, e);
  if (e.method === 0) {
    if (data.length > maxBytes) throw tooBigError();
    return data.toString('utf8');
  }
  try {
    return inflateRawSync(data, { maxOutputLength: maxBytes }).toString('utf8');
  } catch (err) {
    if (err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooBigError();
    throw parseError();
  }
}

/**
 * A (possibly large) entry streamed as UTF-8 TEXT chunks — inflated incrementally by Node's zlib and
 * decoded with a StringDecoder, so a multi-byte character split across two inflate chunks is never
 * garbled (ExcelJS's own per-chunk decode would mangle it). Aborts past `maxBytes` (zip-bomb guard).
 */
export async function* entryTextChunks(buf: Buffer, e: ZipEntry, maxBytes: number): AsyncGenerator<string> {
  const data = entryData(buf, e);
  const decoder = new StringDecoder('utf8');
  if (e.method === 0) {
    if (data.length > maxBytes) throw tooBigError();
    for (let i = 0; i < data.length; i += 1 << 20) {
      const s = decoder.write(data.subarray(i, i + (1 << 20)));
      if (s) yield s;
    }
  } else {
    const inflate = createInflateRaw();
    inflate.end(data);
    let total = 0;
    try {
      for await (const chunk of inflate as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > maxBytes) throw tooBigError();
        const s = decoder.write(chunk);
        if (s) yield s;
      }
    } catch (err) {
      inflate.destroy();
      if (err instanceof BulkInputError) throw err;
      throw parseError();
    }
  }
  const tail = decoder.end();
  if (tail) yield tail;
}
