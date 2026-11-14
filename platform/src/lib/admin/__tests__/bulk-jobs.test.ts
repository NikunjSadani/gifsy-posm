import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  startSiteBulkUpload,
  startSiteBulkDeactivate,
  validateBulkJobFile,
  bulkJobResultUrl,
  jobCountItems,
  formatMb,
} from '@/lib/admin/bulk-jobs';
import { sitesApi, usersApi } from '@/lib/admin/api';
import { HELP_CONTENT } from '@/lib/help/content';

const res = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, statusText: '', json: async () => body });
const makeFile = (name: string, size: number): File => {
  const f = new File(['x'], name);
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

/** Minimal XMLHttpRequest stand-in: records the request; the test drives progress + the response. */
class FakeXHR {
  static last: FakeXHR | null = null;
  static all: FakeXHR[] = [];
  method = '';
  url = '';
  body: unknown = null;
  headers: Record<string, string> = {};
  status = 0;
  statusText = '';
  responseText = '';
  upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  constructor() {
    FakeXHR.last = this;
    FakeXHR.all.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  send(body: unknown) {
    this.body = body;
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = body == null ? '' : JSON.stringify(body);
    this.onload?.();
  }
}

const installXhr = () => {
  FakeXHR.last = null;
  FakeXHR.all = [];
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('outlet bulk jobs client (XHR)', () => {
  it('bulk upload POSTs multipart to /api/sites/bulk-upload, reports upload progress, and returns the jobId on 202', async () => {
    installXhr();
    const onProgress = vi.fn();
    const p = startSiteBulkUpload(makeFile('a.xlsx', 10), onProgress);
    const xhr = FakeXHR.last!;
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/sites/bulk-upload');
    expect(xhr.body).toBeInstanceOf(FormData);
    expect(xhr.headers).toEqual({}); // never set Content-Type / Authorization manually
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 5, total: 10 } as ProgressEvent);
    expect(onProgress).toHaveBeenCalledWith(0.5);
    xhr.respond(202, { success: true, data: { jobId: 'job-1' } });
    expect(await p).toEqual({ success: true, data: { jobId: 'job-1' } });
  });

  it('sitesApi.bulkUpload / bulkDeactivate are the background-job starters', async () => {
    installXhr();
    void sitesApi.bulkUpload(makeFile('a.xlsx', 1));
    void sitesApi.bulkDeactivate(makeFile('a.xlsx', 1));
    void startSiteBulkDeactivate(makeFile('a.xlsx', 1));
    expect(FakeXHR.all.map((x) => x.url)).toEqual([
      '/api/sites/bulk-upload',
      '/api/sites/bulk-deactivate',
      '/api/sites/bulk-deactivate',
    ]);
  });

  it('409 keeps the status, the server message and the running job id', async () => {
    installXhr();
    const p = startSiteBulkUpload(makeFile('a.xlsx', 1));
    FakeXHR.last!.respond(409, { success: false, error: 'Already running', data: { jobId: 'run-9' } });
    expect(await p).toEqual({ success: false, error: 'Already running', status: 409, jobId: 'run-9' });
  });

  it('400 keeps the status + message; a network error resolves with a clear message', async () => {
    installXhr();
    const p = startSiteBulkUpload(makeFile('a.xlsx', 1));
    FakeXHR.last!.respond(400, { success: false, error: 'More than 25,000 rows' });
    expect(await p).toEqual({ success: false, error: 'More than 25,000 rows', status: 400 });

    const q = startSiteBulkUpload(makeFile('a.xlsx', 1));
    FakeXHR.last!.onerror!();
    const out = await q;
    expect(out.success).toBe(false);
    if (!out.success) expect(out.error).toMatch(/Network error/);
  });

  it('validates type and size client-side', () => {
    expect(validateBulkJobFile(makeFile('a.xlsx', 8 * 1024 * 1024))).toBeNull();
    expect(validateBulkJobFile(makeFile('a.xlsx', 8 * 1024 * 1024 + 1))).toMatch(/larger than 8 MB/);
    expect(validateBulkJobFile(makeFile('a.xls', 1))).toMatch(/\.xlsx/);
    expect(validateBulkJobFile(makeFile('a.csv', 1))).toMatch(/\.xlsx/);
  });

  it('builds the report URL and formats MB', () => {
    expect(bulkJobResultUrl('abc')).toBe('/api/bulk-jobs/abc/result');
    expect(formatMb(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatMb(10)).toBe('< 0.1 MB');
  });

  it('per-kind count labels: upload = Created/Updated/Errors; deactivate = Deactivated/Already inactive/Errors', () => {
    const base = { created: 3, updated: 4, skipped: 5, errorCount: 0 };
    expect(jobCountItems({ kind: 'SITE_UPLOAD', ...base }).map((c) => [c.label, c.value, c.tone])).toEqual([
      ['Created', 3, 'good'],
      ['Updated', 4, 'good'],
      ['Errors', 0, 'neutral'],
    ]);
    expect(jobCountItems({ kind: 'SITE_DEACTIVATE', ...base, errorCount: 2 }).map((c) => [c.label, c.value, c.tone])).toEqual([
      ['Deactivated', 4, 'good'],
      ['Already inactive', 5, 'neutral'],
      ['Errors', 2, 'bad'],
    ]);
  });
});

describe('users bulk upload is unaffected (still synchronous fetch)', () => {
  it('usersApi.bulkUpload returns the synchronous BulkUploadResult from /api/users/bulk-upload', async () => {
    const data = { batchId: 'b', rowCount: 2, successCount: 2, errorCount: 0, errorFileBase64: null, successFileBase64: 'AA' };
    const fetchMock = vi.fn(async () => res(200, { success: true, data }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await usersApi.bulkUpload(makeFile('u.xlsx', 1));
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/users/bulk-upload');
    expect(out).toEqual({ success: true, data });
  });

  it('usersApi.bulkDeactivate still posts to /api/users/bulk-deactivate', async () => {
    const fetchMock = vi.fn(async () => res(200, { success: true, data: { batchId: 'b', rowCount: 0, successCount: 0, errorCount: 0, errorFileBase64: null, successFileBase64: null } }));
    vi.stubGlobal('fetch', fetchMock);
    await usersApi.bulkDeactivate(makeFile('u.xlsx', 1));
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/users/bulk-deactivate');
  });
});

describe('help guide reflects the single-entry tab', () => {
  it('no longer claims there is no one-by-one add form', () => {
    const text = JSON.stringify(HELP_CONTENT);
    expect(text).not.toMatch(/no one-by-one add form/);
    expect(text).not.toMatch(/never a single-record form/);
    expect(text).toMatch(/Single entry/);
  });
});
