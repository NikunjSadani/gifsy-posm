import { describe, it, expect } from 'vitest';
import { filenameFromDisposition } from '../download-file';

describe('filenameFromDisposition', () => {
  it('reads a quoted filename', () => {
    expect(filenameFromDisposition('attachment; filename="outlet report.xlsx"')).toBe('outlet report.xlsx');
  });
  it('reads a bare filename', () => {
    expect(filenameFromDisposition('attachment; filename=r.xlsx')).toBe('r.xlsx');
  });
  it('prefers the RFC 5987 filename* form', () => {
    expect(filenameFromDisposition("attachment; filename=\"x.xlsx\"; filename*=UTF-8''a%20b.xlsx")).toBe('a b.xlsx');
  });
  it('returns null when absent or empty', () => {
    expect(filenameFromDisposition(null)).toBeNull();
    expect(filenameFromDisposition('attachment')).toBeNull();
    expect(filenameFromDisposition('attachment; filename=""')).toBeNull();
  });
});
