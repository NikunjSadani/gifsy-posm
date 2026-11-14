/* ─── Background bulk jobs (outlet bulk upload / bulk deactivate) ─────────────
   The outlet bulk upload and bulk deactivate no longer return their result in the
   request: the API stores the file, starts a background job and answers 202 { jobId }.
   The browser then polls GET /api/bulk-jobs/:id for progress and downloads the report
   from GET /api/bulk-jobs/:id/result (same-origin — the proxy injects auth).
   The USERS bulk upload/deactivate is NOT a background job (still synchronous).
─────────────────────────────────────────────────────────────────────────────── */

import { api } from '@/lib/api-client';

export type BulkJobKind = 'SITE_UPLOAD' | 'SITE_DEACTIVATE';
export type BulkJobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export interface BulkJob {
  id: string;
  kind: BulkJobKind;
  status: BulkJobStatus;
  fileName: string | null;
  /** Unknown (null/0) until the worker has counted the sheet. */
  totalRows: number | null;
  processedRows: number | null;
  created: number | null;
  updated: number | null;
  skipped: number | null;
  errorCount: number | null;
  /** A report .xlsx is downloadable from /api/bulk-jobs/:id/result. */
  hasResult: boolean;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdByName?: string | null;
}

/** Client-side limits — mirror the API (8 MB file, 25,000 rows, .xlsx only). */
export const BULK_JOB_MAX_BYTES = 8 * 1024 * 1024;
export const BULK_JOB_MAX_ROWS = 25_000;
export const BULK_JOB_LIMITS_COPY =
  'Up to 25,000 rows and 8 MB per file. Large files run in the background — you can leave this page.';

/** Poll cadence while a job is in flight, while the tab is hidden, and the network back-off ceiling. */
export const BULK_JOB_POLL_MS = 2000;
export const BULK_JOB_HIDDEN_POLL_MS = 10_000;
export const BULK_JOB_MAX_BACKOFF_MS = 30_000;

/** Per-kind wording — the deactivate flow never says "upload" (except the file transfer itself). */
export interface BulkJobCopy {
  /** "upload" / "deactivation" */
  noun: string;
  /** "Upload" / "Deactivation" */
  Noun: string;
  /** "An upload" / "A deactivation" */
  aNoun: string;
  plural: string;
  /** Start button label. */
  action: string;
  recentTitle: string;
  /** DOM id of the page's recent-jobs section (success card links here). */
  recentId: string;
}

export const BULK_JOB_COPY: Record<BulkJobKind, BulkJobCopy> = {
  SITE_UPLOAD: {
    noun: 'upload',
    Noun: 'Upload',
    aNoun: 'An upload',
    plural: 'uploads',
    action: 'Upload',
    recentTitle: 'Recent uploads',
    recentId: 'recent-uploads',
  },
  SITE_DEACTIVATE: {
    noun: 'deactivation',
    Noun: 'Deactivation',
    aNoun: 'A deactivation',
    plural: 'deactivations',
    action: 'Deactivate outlets',
    recentTitle: 'Recent bulk deactivations',
    recentId: 'recent-deactivations',
  },
};

export interface CountItem {
  label: string;
  value: number;
  tone: 'good' | 'neutral' | 'bad';
}

/**
 * The counts that mean something for each kind:
 *  - upload:     Created / Updated / Errors (skipped is not used by the upload engine)
 *  - deactivate: Deactivated (= updated) / Already inactive (= skipped) / Errors (created is always 0)
 * "Errors" is only 'bad' (red) when > 0.
 */
export function jobCountItems(job: Pick<BulkJob, 'kind' | 'created' | 'updated' | 'skipped' | 'errorCount'>): CountItem[] {
  const errors = job.errorCount ?? 0;
  const errItem: CountItem = { label: 'Errors', value: errors, tone: errors > 0 ? 'bad' : 'neutral' };
  if (job.kind === 'SITE_DEACTIVATE') {
    return [
      { label: 'Deactivated', value: job.updated ?? 0, tone: 'good' },
      { label: 'Already inactive', value: job.skipped ?? 0, tone: 'neutral' },
      errItem,
    ];
  }
  return [
    { label: 'Created', value: job.created ?? 0, tone: 'good' },
    { label: 'Updated', value: job.updated ?? 0, tone: 'good' },
    errItem,
  ];
}

export function isTerminal(status: BulkJobStatus): boolean {
  return status === 'SUCCEEDED' || status === 'FAILED';
}

/** Validate a picked file before sending. Returns an error message, or null when OK. */
export function validateBulkJobFile(file: File): string | null {
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  if (ext !== 'xlsx') return 'Please choose an .xlsx file (use the template).';
  if (file.size > BULK_JOB_MAX_BYTES) {
    return 'That file is larger than 8 MB. Split it into smaller files (up to 25,000 rows each) and send them one at a time.';
  }
  return null;
}

/** Report download URL (same-origin; the proxy injects the Authorization header). */
export function bulkJobResultUrl(id: string): string {
  return `/api/bulk-jobs/${encodeURIComponent(id)}/result`;
}

export const bulkJobsApi = {
  get: (id: string) => api.get<BulkJob>(`/api/bulk-jobs/${encodeURIComponent(id)}`),
  list: (kind: BulkJobKind, limit = 10) =>
    api.get<{ jobs: BulkJob[] }>(`/api/bulk-jobs?kind=${kind}&limit=${limit}`),
};

/** Result of starting a job. A 409 carries the running job's id (`jobId`) when the API sends it. */
export type StartJobResult =
  | { success: true; data: { jobId: string } }
  | { success: false; error: string; status?: number; jobId?: string };

/** Fraction 0..1 of the file sent so far. */
export type UploadProgress = (fraction: number) => void;

/**
 * Start a background job: multipart POST (field `file`) via XMLHttpRequest so the file transfer
 * reports real progress (`upload.onprogress`). Never sets Content-Type (the browser adds the
 * boundary) or Authorization (same-origin cookie → the proxy injects it).
 * 202 → { jobId }. Errors keep their HTTP status so a 409 (already running — with the running
 * job's id) is distinguishable from a 400 (bad file).
 */
export function startBulkJob(endpoint: string, file: File, onProgress?: UploadProgress): Promise<StartJobResult> {
  return new Promise((resolve) => {
    let xhr: XMLHttpRequest;
    try {
      xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint);
    } catch (err) {
      resolve({ success: false, error: err instanceof Error ? err.message : 'Network error' });
      return;
    }
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e: ProgressEvent) => {
        if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
      };
    }
    const networkError = () =>
      resolve({
        success: false,
        error: 'Network error — the file could not be sent. Check your connection and try again.',
      });
    xhr.onerror = networkError;
    xhr.onabort = networkError;
    xhr.ontimeout = networkError;
    xhr.onload = () => {
      type Envelope = { success?: boolean; data?: { jobId?: string }; error?: string; jobId?: string };
      let body: Envelope | null = null;
      try {
        body = xhr.responseText ? (JSON.parse(xhr.responseText) as Envelope) : null;
      } catch {
        body = null;
      }
      const status = xhr.status;
      const jobId = body?.data?.jobId ?? body?.jobId;
      if (status < 200 || status >= 300) {
        const fallback =
          status === 413
            ? 'That file is too large to send (max 8 MB).'
            : status === 403
              ? "You don't have permission to do that"
              : xhr.statusText || 'The file could not be sent. Please try again.';
        resolve({ success: false, error: body?.error ?? fallback, status, ...(jobId ? { jobId } : {}) });
        return;
      }
      if (!jobId) {
        resolve({ success: false, error: 'The server did not return a job id.', status });
        return;
      }
      resolve({ success: true, data: { jobId } });
    };
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}

export const startSiteBulkUpload = (file: File, onProgress?: UploadProgress) =>
  startBulkJob('/api/sites/bulk-upload', file, onProgress);
export const startSiteBulkDeactivate = (file: File, onProgress?: UploadProgress) =>
  startBulkJob('/api/sites/bulk-deactivate', file, onProgress);

/** en-IN grouping (17,000 · 1,00,000) — the app's audience. */
export function formatCount(n: number | null | undefined): string {
  return (n ?? 0).toLocaleString('en-IN');
}

/** "2.3 MB" (one decimal; "< 0.1 MB" for tiny files). */
export function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb < 0.1 ? '< 0.1 MB' : `${mb.toFixed(1)} MB`;
}
